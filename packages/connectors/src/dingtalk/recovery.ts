import { digestOf } from '@vega/core'
import type { RoutedEvent, HostPorts, RouteStore, SourceContext, VegaConfig } from '../shared/sourceContracts.js'
import { isValidId } from './args.js'
import { history, HistoryOverflow } from './history.js'

const HEARTBEAT = 30_000

// The domains the kernel used for these keys before the cutover: marks and rows written earlier still match.
/** Deduplication key of one message, under the account it belongs to. */
const messageKey = (secret: Uint8Array, corpId: string, accountId: string, conversationId: string, messageId: string): string =>
  digestOf(secret, 'vega/v2/message', corpId, accountId, conversationId, messageId)
/** Key of a subject of a source partition; without a subject it names the partition alone. */
const streamKey = (secret: Uint8Array, source: string, partition: string, subject?: string, id?: string): string =>
  digestOf(secret, 'vega/v2/stream', source, partition, subject, id)
const HOUR = 3_600_000
const MAX_MARKS = 2048
type Mark = { at: number; mention: boolean }
type Options = {
  ports: HostPorts
  config: VegaConfig
  store: RouteStore
  selfOpenId(): string | undefined
  profile: string
  revision: string
  signal: AbortSignal
  ctx: SourceContext<RoutedEvent>
  ready(): boolean
}

/** The checkpoint records the last confirmed continuously-online moment, not the newest message time, so fresh callbacks cannot jump over a gap. Only times and keyed digests are persisted. */
export class DwsRecovery {
  readonly #key: string
  readonly #scope: string
  readonly #seen = new Map<string, Mark>()
  readonly #emitting = new Map<string, Promise<void>>()
  readonly #offline = new Set<string>()
  #since = 0
  #through = 0
  #lastTick = 0
  #pending = false
  #generation = 0
  #retryAt = 0
  #failures = 0
  #timer?: ReturnType<typeof setTimeout>
  #running?: Promise<void>

  constructor(private readonly options: Options) {
    const { ports, profile, config, revision } = options
    const { o2o, atMe, groups } = config.listen
    const listed = [...new Set(groups ?? [])].filter(isValidId).sort()
    this.#key = 'dws-recovery:v1:' + streamKey(ports.secret(), 'dingtalk', profile)
    this.#scope = streamKey(ports.secret(), 'dws-recovery', profile, revision, JSON.stringify([o2o, atMe, ...listed]))
  }

  async restore(): Promise<void> {
    const { store, ports } = this.options
    const now = this.#lastTick = ports.now()
    const saved = await store.meta.get(this.#key)
    if (saved) {
      const state = JSON.parse(saved.value)
      if (state?.scope === this.#scope && Number.isSafeInteger(state.through) && state.through > 0 &&
          state.through <= now && Array.isArray(state.seen) && state.seen.length <= MAX_MARKS) {
        for (const [key, mark] of state.seen) {
          if (typeof key === 'string' && /^[0-9a-f]{64}$/.test(key) &&
              Number.isSafeInteger(mark?.at) && mark.at <= now && typeof mark.mention === 'boolean') this.#seen.set(key, mark)
        }
        this.#since = Number.isSafeInteger(state.since) && state.since > 0 && state.since <= state.through
          ? state.since : state.through
        this.#through = state.through
        this.#pending = true
        return
      }
    }
    // First binding, manual disable-then-restore, and scope changes all create a new checkpoint; history from before authorization is not read back.
    this.#since = now
    await this.#save(now)
  }

  async #save(through: number): Promise<void> {
    // DWS timestamps are second-precision. Only the initial authorization keeps the exact boundary; afterwards re-read from whole seconds and dedup by message key.
    if (this.#through) through = Math.max(this.#through, Math.floor(through / 1000) * 1000)
    const seen = [...this.#seen].filter(([, mark]) => mark.at >= through - 120_000)
    const value = JSON.stringify({ scope: this.#scope, since: this.#since, through, seen })
    await this.options.store.meta.put(this.#key, { value })
    this.#through = through
  }

  /** The same history message and realtime callback contend for the same key; the source is upgraded only when the all-group delivery arrives first and the @ delivery later. */
  async emit(event: RoutedEvent): Promise<void> {
    const { ports, config, ctx, signal } = this.options
    // Backlogged callbacks from before the current authorization cannot cross a manual pause. Realtime create_time is second-precision; history queries are validated separately at millisecond precision.
    if (event.sentAt < Math.floor(this.#since / 1000) * 1000) return
    // After a system wake-up, DWS may deliver backlogged callbacks earlier than this machine's heartbeat; treat them by the same recovered-per-checkpoint rule.
    if (!event.recovered && event.sentAt >= this.#through && (this.#pending || ports.now() - this.#lastTick > HEARTBEAT * 1.5)) {
      event = { ...event, recovered: true }
    }
    const key = messageKey(ports.secret(), config.corpId, config.accountId, event.conversationId, event.messageId)
    while (this.#emitting.has(key)) await this.#emitting.get(key)
    if (signal.aborted) return
    const previous = this.#seen.get(key)
    if (previous && (previous.mention || event.rule !== 'at')) return
    const work = ctx.emit(event).then(ack => {
      if (ack === 'failed' || ack === 'stopped' || ack === 'invalid') throw new Error('NOT_ACCEPTED')
      this.#seen.set(key, { at: ports.now(), mention: event.rule === 'at' })
      if (this.#seen.size > MAX_MARKS) this.#seen.delete(this.#seen.keys().next().value!)
    })
    this.#emitting.set(key, work)
    try { await work }
    catch (error) { this.#gap(); throw error }
    finally { this.#emitting.delete(key) }
  }

  #gap(): void { this.#generation++; this.#pending = true }

  transport(scope: string, connected: boolean): void {
    if (!connected) {
      this.#offline.add(scope)
      this.#gap()
    } else {
      this.#offline.delete(scope)
      this.#pulse()
    }
  }

  #online(): boolean { return !this.options.signal.aborted && !this.#offline.size && this.options.ready() }

  /** While normally online, only the local heartbeat is updated; a gap is read only when a continuous subscription drops, the bus reconnects, or sleep delays the heartbeat. */
  start(): void {
    const tick = () => {
      if (this.options.signal.aborted) return
      const now = this.options.ports.now()
      if (now - this.#lastTick > HEARTBEAT * 1.5 || !this.#online()) this.#gap()
      this.#lastTick = now
      this.#pulse()
      this.#timer = setTimeout(tick, HEARTBEAT)
      this.#timer.unref()
    }
    tick()
  }

  #pulse(): void {
    if (!this.#online() || this.#running || this.options.ports.now() < this.#retryAt) return
    this.#running = this.#process().then(() => { this.#failures = 0; this.#retryAt = 0 }, () => {
      if (this.options.signal.aborted) return
      this.#gap()
      this.#retryAt = this.options.ports.now() + Math.min(300_000, HEARTBEAT * 2 ** Math.min(4, this.#failures++))
      try { this.options.ports.log('warn', 'vega.dws: backfill incomplete; checkpoint kept for a later retry') } catch { /* Diagnostic failure does not affect the realtime listeners. */ }
    }).finally(() => { this.#running = undefined })
  }

  async #process(): Promise<void> {
    const { ports, config, profile } = this.options
    const now = ports.now()
    const generation = this.#generation
    const active = () => this.#online() && generation === this.#generation
    if (now <= this.#through) return
    await Promise.all(this.#emitting.values())
    if (!active()) return
    if (!this.#pending) return this.#save(now)
    const self = this.options.selfOpenId()
    if (!isValidId(self)) throw new Error('SELF_UNKNOWN')
    let from = Math.max(this.#through, now - Math.min(config.staleAfterMs, 48 * HOUR))
    let step = HOUR
    while (from < now && active()) {
      const to = Math.min(now, from + step)
      try {
        for await (const event of history({ ports, config, profile, self, from, to, active })) {
          if (!active()) return
          await this.emit(event)
        }
      } catch (error) {
        if (!(error instanceof HistoryOverflow) || to - from <= 120_000) throw error
        step = Math.floor((to - from) / 2)
        continue
      }
      if (!active()) return
      await this.#save(to)
      from = to
    }
    if (active()) this.#pending = false
  }

  async stop(): Promise<void> {
    clearTimeout(this.#timer)
    await this.#running
    // Save the digests of acknowledged callbacks, but never treat the process stop time as the end of continuous listening.
    if (this.#through) await this.#save(this.#through)
  }
}
