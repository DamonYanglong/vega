import { setTimeout as wait } from 'node:timers/promises'
import type { RoutedEvent, HostPorts, SourceId } from '../shared/sourceContracts.js'
import type { RunOptions, SpawnHandle, SpawnSink } from '@vega/core'
import type { ListenerPlan } from './plan.js'
import { consumeArgs, MAX_LINE_BYTES, PENDING_BYTES, PENDING_MAX } from './plan.js'
import type { EventContext } from './parseEvent.js'
import { EVENT_KEYS, parseEventLine } from './parseEvent.js'

/**
 * DWS event listener: one listener plan corresponds to one supervised `dws event consume` subprocess.
 *
 * Subprocess contract (event.md "Subprocess contract" + verified locally, see probe report):
 * - The ready signal arrives on stderr: for a single event, `[event] ready event_key=<key> bus_pid=<pid> subscribe_id=<id>`;
 *   for multiple events, one `[event] subscription event_key=… subscribe_id=…` line per event first, then `[event] ready event_count=<n> bus_pid=<pid>`.
 *   `[event] bus … state=connected` appears only after ready, so we do not depend on it; consume does not print the subscription list.
 * - stdout emits one flat event JSON per line; events may arrive before the ready line, so they are buffered first and replayed later.
 * - Shutdown: the host's `kill()` should end consume with "close stdin + SIGTERM" (never kill -9, which skips unsubscription);
 *   do not touch `dws event _bus` — it exits by itself after consume exits.
 *
 * Only real-time subscriptions and continuous full-group scopes keep backing off on transient failures; they stop on explicit
 * rejection or auth failure and wait for the user to retry. Legacy backoff budget: pre-ready failures follow stderr's `retryable`
 * (true → retry up to 2 more times, unknown → 1, false → stop); a regular process that exits after ready gets at most 5 retries;
 * a time-limited full-group scope recovers independently, stops after 12 consecutive instant exits, and resets the counter after a stable 60 seconds.
 * The server's `retry_after_seconds` / `next_retry_at` cooldown always takes precedence over local backoff.
 */

export type ListenerPhase = 'starting' | 'ready' | 'partial' | 'retrying' | 'stopped' | 'failed'

export interface ListenerStatus {
  source: SourceId
  scope: string
  ready: boolean
  restarts: number
  phase: ListenerPhase
  /** Stable reason code for the most recent failure (AUTH / UNSUPPORTED / OFFLINE). */
  code?: string
}

/** Injectable timers: fake implementations for tests, the real defaults for production. */
export interface ListenerTimers {
  sleep(ms: number, signal: AbortSignal): Promise<void>
  alarm(ms: number, fn: () => void): { cancel(): void }
}

export interface ListenerHandlers {
  onEvent(event: RoutedEvent): void
  /** Reports only disconnections and reconnections after them. The first connected received after ready is not a reconnection. */
  onTransport?(connected: boolean): void
  /** Context read while parsing each event (e.g. my own open ID may change across runs). */
  context(): Omit<EventContext, 'rule' | 'groupId' | 'subscriptions'>
}

export interface ListenerOptions {
  /** dws executable, defaults to `dws` (resolved via the host PATH). */
  binary?: string
  /** Upper bound for waiting for ready, default 45 seconds. */
  startupTimeoutMs?: number
  /** Upper bound for stop() waiting for process exit, default 12 seconds. */
  stopTimeoutMs?: number
  timers?: ListenerTimers
  env?: Record<string, string>
  /**
    * Called when the phase enters ready / partial / failed / stopped, letting the caller await "ready or failure"
    * inside start() instead of polling. Not called during backoff retries (the phase stays retrying).
    */
  onSettle?: (status: ListenerStatus) => void
}

/** Default timers. sleep does not keep the process alive (unref). */
const realTimers: ListenerTimers = {
  sleep: (ms, signal) => wait(ms, undefined, { ref: false, signal }),
  alarm: (ms, fn) => { const timer = setTimeout(fn, ms); return { cancel: () => clearTimeout(timer) } },
}

interface Failure {
  code: string
  ready: boolean
  readyAt?: number
  retryable?: boolean
  /** Earliest time a retry is allowed (epoch ms). */
  after: number
}

/** Extracts retry semantics from a stderr line (migrated from phase-1 `dws/consume.ts:76-94`). */
function failureInfo(line: string, state: Failure, now: number): void {
  if (/terminal_hold|in_flight|retryable["']?[ :=]+"?false/i.test(line)) state.retryable = false
  if (/retryable["']?[ :=]+"?true/i.test(line)) state.retryable ??= true
  if (state.code !== 'AUTH' && /\b(unknown|unsupported)[ _-](flag|option|command|event[ _-]key)\b/i.test(line)) {
    state.retryable = false
    state.code = 'UNSUPPORTED'
  }
  if (/unauthorized|forbidden|access.denied|permission.denied|login.required|invalid.token|not.logged.in|token.expired|未登录|登录已过期|权限不足|无权限|未授权/i.test(line)) {
    state.retryable = false
    state.code = 'AUTH'
  }
  const seconds = line.match(/retry_after_seconds["']?[ :=]+"?(\d+(?:\.\d+)?)/i)
  const next = line.match(/next_retry_at["']?[ :=]+"?([\dTZ:.+-]+)/i)
  if (seconds) state.after = Math.max(state.after, now + Number(seconds[1]) * 1000)
  if (next) {
    const value = next[1]
    const ms = /^\d+$/.test(value) ? Number(value) * (value.length <= 10 ? 1000 : 1) : Date.parse(value)
    if (Number.isFinite(ms)) state.after = Math.max(state.after, ms)
    else state.retryable = false
  }
  // Cooldown hint without a parseable time: treat as non-retryable and wait for manual handling
  if (!state.after && /cooldown|next_retry_at|retry_after_seconds/.test(line)) state.retryable = false
}

const isRow = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export class DwsListener {
  #phase: ListenerPhase = 'stopped'
  #code: string | undefined
  #restarts = 0
  #stopRequested = false
  #loop?: Promise<void>
  #handle?: SpawnHandle
  #startup?: { cancel(): void }
  #wake?: () => void
  readonly #timers: ListenerTimers
  readonly #binary: string
  readonly #startupTimeoutMs: number
  readonly #stopTimeoutMs: number
  readonly #opts: RunOptions
  readonly #onSettle: ((status: ListenerStatus) => void) | undefined

  constructor(
    private readonly ports: HostPorts,
    readonly plan: ListenerPlan,
    private readonly profile: string,
    private readonly handlers: ListenerHandlers,
    options: ListenerOptions = {},
  ) {
    this.#timers = options.timers ?? realTimers
    this.#binary = options.binary ?? 'dws'
    this.#startupTimeoutMs = options.startupTimeoutMs ?? 45_000
    this.#stopTimeoutMs = options.stopTimeoutMs ?? 12_000
    this.#opts = options.env ? { env: options.env } : {}
    this.#onSettle = options.onSettle
    // Configuration errors surface at construction time
    consumeArgs(plan, profile)
  }

  status(): ListenerStatus {
    return {
      source: 'dingtalk',
      scope: this.plan.scope,
      ready: !this.#stopRequested && (this.#phase === 'ready' || this.#phase === 'partial'),
      restarts: this.#restarts,
      phase: this.#phase,
      ...(this.#code !== undefined ? { code: this.#code } : {}),
    }
  }

  /** Idempotent; a stopped listener will not start again (a new instance is required). */
  start(): void {
    if (this.#loop || this.#stopRequested) return
    this.#loop = this.#run()
  }

  #requestStop(): void {
    if (this.#stopRequested) return
    this.#stopRequested = true
    this.#startup?.cancel()
    this.#wake?.()
    this.#handle?.kill()
  }

  /** Requests shutdown and waits for the loop to end. A backoff wait is woken immediately; process exit waits at most stopTimeoutMs. */
  async stop(): Promise<void> {
    this.#requestStop()
    if (!this.#loop) return
    let timer: { cancel(): void } | undefined
    await Promise.race([
      this.#loop,
      new Promise<void>(resolve => { timer = this.#timers.alarm(this.#stopTimeoutMs, resolve) }),
    ])
    timer?.cancel()
  }

  #set(phase: ListenerPhase, code?: string): void {
    this.#phase = phase
    this.#code = code
    if (phase === 'ready' || phase === 'partial' || phase === 'failed' || phase === 'stopped') {
      try { this.#onSettle?.(this.status()) } catch { /* Observer exceptions do not affect the listener loop */ }
    }
  }

  /** Backoff wait: can be interrupted immediately by stop(). */
  async #backoff(ms: number): Promise<void> {
    let wake: () => void = () => {}
    const stopped = new Promise<void>(resolve => { wake = resolve })
    const controller = new AbortController()
    this.#wake = () => { wake(); controller.abort() }
    try { await Promise.race([this.#timers.sleep(ms, controller.signal), stopped]) }
    finally { this.#wake = undefined }
  }

  async #run(): Promise<void> {
    let starts = 0
    let exits = 0
    const persistent = this.plan.liveOnly === true
    let maxRetries = 2
    const expected = this.plan.rules.map(rule => EVENT_KEYS[rule])
    while (!this.#stopRequested) {
      this.#set('starting')
      const failure = await this.#runOnce(expected)
      this.#handle = undefined
      if (this.#stopRequested) break
      if (persistent || failure.ready) {
        // Persistent mode does not distinguish startup failure from exit right after ready; both share the backoff counter and recover once stable.
        const stable = persistent && failure.readyAt !== undefined && this.ports.now() - failure.readyAt >= 60_000
        exits = stable ? 1 : Math.min(exits + 1, persistent ? 7 : 12)
      } else {
        starts++
        // Unknown failures shrink the budget for the same logical subscription; switching processes does not reset it
        if (failure.retryable === undefined) maxRetries = 1
      }
      const retry = failure.retryable !== false && (persistent || (failure.ready ? exits < 5 : starts <= maxRetries))
      const backoff = persistent ? Math.min(60_000, 1000 * 2 ** (exits - 1)) : 1000 * 2 ** (starts + exits - 1)
      const delay = Math.max(failure.after - this.ports.now(), backoff)
      if (!retry || delay > 2_147_483_647) {
        this.#set('failed', failure.code)
        return
      }
      this.#restarts++
      this.#set('retrying', failure.code)
      await this.#backoff(delay)
    }
    this.#set('stopped')
  }

  /** Runs one consume process; resolves with failure/ready info on exit. Never rejects. */
  #runOnce(expected: string[]): Promise<Failure> {
    const { ports, plan } = this
    const args = consumeArgs(plan, this.profile)
    return new Promise<Failure>(resolve => {
      const failure: Failure = { code: 'OFFLINE', ready: false, after: 0 }
      const subscriptions = new Map<string, string>()
      const pending: string[] = []
      let pendingBytes = 0
      let disconnected = false
      let stopping = false
      let exited = false
      let handle: SpawnHandle | undefined
      const alarm = this.#startup = this.#timers.alarm(this.#startupTimeoutMs, stop)

      const dispatch = (line: string): void => {
        if (this.#stopRequested) return
        let x: unknown
        try { x = JSON.parse(line) } catch { return }
        if (!isRow(x)) return
        const type = typeof x.type === 'string' ? x.type : ''
        const rule = plan.rules.find(r => EVENT_KEYS[r] === type)
        // Accept only events of subscriptions that are ready; when subscribe_id exists it must match what the ready / subscription lines recorded
        if (!rule || !subscriptions.has(type)) return
        if (typeof x.subscribe_id === 'string' && x.subscribe_id !== subscriptions.get(type)) return
        const parsed = parseEventLine(line, {
          ...this.handlers.context(), rule, subscriptions,
          ...(plan.group ? { groupId: plan.group } : {}),
        })
        if ('event' in parsed) this.handlers.onEvent(parsed.event)
      }

      /** Control lines on stderr: subscription / ready / subscription stopped. */
      const control = (line: string): void => {
        const state = /^\[event\]\s+bus\b.*?\bstate=(\w+)/.exec(line)?.[1]
        if (state && failure.ready) {
          if (state === 'connected') {
            if (disconnected) this.handlers.onTransport?.(true)
            disconnected = false
          } else if (!disconnected) {
            disconnected = true
            this.handlers.onTransport?.(false)
          }
        }
        const marker = line.match(/^\[event\]\s+(ready|subscription stopped|subscription)\s+/)
        if (!marker) return
        const key = line.match(/(?:^|\s)event_key=(\S+)/)?.[1]
        const sub = line.match(/(?:^|\s)subscribe_id=(\S+)/)?.[1]
        if (marker[1] === 'subscription stopped') {
          // Subscription stopped externally: do not rebuild; enter partial readiness if other subscriptions remain, otherwise end the process
          if (failure.ready && key && sub && subscriptions.get(key) === sub) {
            subscriptions.delete(key)
            failure.retryable = false
            if (subscriptions.size) this.#set('partial')
            else stop()
          }
          return
        }
        if (failure.ready) return
        if (key && sub && expected.includes(key)) subscriptions.set(key, sub)
        if (marker[1] !== 'ready') return
        const ok = expected.length === 1
          ? key === expected[0]
          : Number(line.match(/\bevent_count=(\d+)\b/)?.[1]) === expected.length
        if (!ok || subscriptions.size !== expected.length) {
          failure.code = 'UNSUPPORTED'
          failure.retryable = false
          stop()
          return
        }
        alarm.cancel()
        failure.ready = true
        failure.readyAt = ports.now()
        this.#set('ready')
        for (const buffered of pending.splice(0)) dispatch(buffered)
        pendingBytes = 0
      }

      const sink: SpawnSink = {
        onStdoutLine: line => {
          if (stopping || this.#stopRequested) return
          const bytes = Buffer.byteLength(line)
          if (bytes > MAX_LINE_BYTES) return
          if (failure.ready) return dispatch(line)
          // stdout and stderr are separate pipes: events may arrive before the ready line
          if (pending.length >= PENDING_MAX || pendingBytes + bytes > PENDING_BYTES) return
          pending.push(line)
          pendingBytes += bytes
        },
        onStderrLine: line => {
          if (this.#stopRequested || stopping) return
          failureInfo(line, failure, ports.now())
          control(line)
        },
        onExit: () => {
          if (exited) return
          exited = true
          // The retry budget is computed on the next microtask turn; the moment the process exits, ready is no longer reported outward.
          if (failure.ready && !this.#stopRequested) {
            this.#set('retrying', failure.code)
            this.handlers.onTransport?.(false)
          }
          stopping = true
          alarm.cancel()
          resolve(failure)
        },
      }

      function stop(): void {
        if (stopping) return
        stopping = true
        alarm.cancel()
        handle?.kill()
      }

      try {
        handle = ports.spawn(this.#binary, args, this.#opts, sink)
      } catch {
        alarm.cancel()
        resolve({ code: 'UNSUPPORTED', ready: false, retryable: false, after: 0 })
        return
      }
      this.#handle = handle
      // Fake ports or hosts that fail immediately may emit control lines synchronously before spawn returns the handle.
      if (stopping && !exited) handle.kill()
      else if (this.#stopRequested) stop()
    })
  }
}
