/**
 * The DSH implementation of `HostPorts`: the capabilities the adapter offers,
 * mapped to the services of DSH.
 *
 * The mapping (host services of DSH 0.3.0-rc.4; see dsh-capabilities.md):
 * - `store`  → `ctx.storageDomain.open(defineDomain(...))`: the persistent KV domain `vega`, validated with zod.
 * - `run`    → `ctx.subprocess.spawn` (collect mode): `argv[0]` is the executable, with the
 *              semantics of `shell:false`; a body travels through arguments only, and a timeout
 *              is an AbortSignal that makes the provider escalate its termination.
 * - `spawn`  → `ctx.subprocess.spawn` (pipe mode): stdout and stderr are split into lines for the sink.
 * - `deliver`→ `ctx.sessionController.resolveAgent` → `agent.followup(createUserMessage(...))`
 *              → `ctx.sessions.flush`; the source marker `source.kind = 'webhook'` marks a non-user origin.
 * - `secret` → `ctx.credentials.modifyRecord` (the grant record); without a credentials service it
 *              falls back to the `secrets` table of the domain.
 * - `log`    → `ctx.logger[level]`.
 *
 * Only types come from `@vega/core` here: at runtime this module depends on `./contract.ts` and the DSH services alone.
 *
 * @module dsh-vega/ports
 */
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { Domain, DomainSpec, KvTable as StorageKvTable } from '@deepseek-ai/dsh-storage-domain'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

import type { KvTable, SessionBinding } from '@vega/core'
import type {
  Artifact,
  Checkpoint,
  DeliverOptions,
  DeliverOutcome,
  Delivery,
  HostPorts,
  OutboundMessage,
  RouteStore,
  RunOptions,
  RunResult,
  SpawnSink,
  Task,
  Watch,
} from './contract.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * A Vega delivery: the origin is an external event (a reply, a task result, a relay), not
     * the user. The `webhook` source kind is built into the client of DSH, so the title of the
     * waking row is its "external event received" text (`dsh-client-ui-chat/src/client/locale.ts:67`,
     * `turn-trigger.ts:65-70`) rather than the "execution requested" text a custom kind would get.
     * `form:'notice'` + `summary`: a non-user source becomes a context node, which Chat renders as
     * a collapsed notice row (`conversation-nodes/message.ts:96`, `ContextBody.tsx:602-607`), not a
     * user bubble.
     */
    webhook: { kind: 'webhook'; provider: string; form: 'notice'; summary: string }
  }
}

/** Log levels, the same as `HostPorts.log`. */
type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** The smallest logger shape: `format, ...params` (cordis `ctx.logger` satisfies it). */
export interface HostLogger {
  debug(format: unknown, ...params: unknown[]): void
  info(format: unknown, ...params: unknown[]): void
  warn(format: unknown, ...params: unknown[]): void
  error(format: unknown, ...params: unknown[]): void
}

/** The structural type of `ctx.subprocess`; the real `SubprocessRuntime` satisfies it. */
export interface HostSubprocess {
  resolveExecutable?(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle
}

/** What happens when the target session is busy. */
export type BusyDeliveryMode = 'follow-dsh' | 'steer' | 'wait-idle' | 'queue'

/** The part of an Agent that `deliver` needs: identity, busy state and the waking methods. The real `Agent` satisfies it. */
export interface DeliverableAgent {
  /** Session-backed identity: the session id. */
  readonly id: string
  /** The session it belongs to (`deliver` hands it to `sessions.flush` for its id only). */
  readonly session: { readonly id: string }
  readonly status: Agent['status']
  followup(message: UserMessage): void
  /** Interjects at the next step boundary; opens a new turn while idle. */
  steer?(message: UserMessage): void
  /** Waits for the active turn to become idle. */
  whenIdle?(): Promise<void>
  /** Only places the message into the model context, without waking (task reports and low-priority injections). */
  inject(message: UserMessage): void
}

/** What `ctx.sessionController.resolveAgent` returns: the agent, or an error. */
export type ResolveAgentResult = { agent: DeliverableAgent } | { error: unknown }

/** The subset of the DSH host services this adapter uses; cordis `Context` satisfies it structurally, and tests pass doubles. */
export interface HostServices {
  storageDomain?: {
    open<S extends DomainSpec>(spec: S): Promise<Domain<S>>
  }
  subprocess?: HostSubprocess
  workspaceRegistry?: { readonly archivedSessionIds?: readonly string[] }
  settings?: {
    describe?(): ReadonlyArray<{ readonly ns: string; readonly value?: unknown }>
  }
  sessionController?: {
    resolveAgent(sessionId: string): Promise<ResolveAgentResult>
  }
  sessions: {
    flush(session: { readonly id: string }): Promise<boolean>
  }
  credentials?: {
    modifyRecord(
      key: ReturnType<typeof credentialKey>,
      mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
    ): Promise<CredentialRecord | undefined>
  }
  logger?: HostLogger
}

/** Tunables of `createHostPorts`. */
export interface HostPortsOptions {
  /** Working directory of child processes; `process.cwd()` by default. dws does not depend on it. */
  cwd?: string
  /** Default timeout of `run`, in ms. */
  defaultTimeoutMs?: number
  /** What happens when the target session is busy; `follow-dsh` by default follows the `ui-conversation.busyEnter` setting of DSH. */
  busyDelivery?: BusyDeliveryMode | (() => BusyDeliveryMode)
  /** Largest output `run` collects from one stream (only the tail is kept). */
  maxOutputBytes?: number
  /** Grace period before a process of `run` is terminated, in ms; the provider escalates to SIGKILL afterwards. */
  graceMs?: number
  /**
   * Grace period of a streaming listener (`spawn`), in ms: `kill()` first closes stdin so that
   * dws unsubscribes and exits by itself; only a process still alive after this long gets SIGTERM,
   * and the provider escalates to SIGKILL after the same delay again. dws must never be kill -9'd.
   */
  streamGraceMs?: number
  /** The clock behind `now()`; tests inject one. */
  now?: () => number
}

/** Defaults: the 5 s query timeout of the first phase widened to 20 s, and an output limit of 4 MiB. */
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const DEFAULT_GRACE_MS = 1_000
/** dws event consume needs a moment after stdin closes to unsubscribe remotely before it exits. */
const DEFAULT_STREAM_GRACE_MS = 5_000
/** Output lines are awaited for at most this long after the process exit, so that `onExit` follows the last line. */
const DRAIN_BOUND_MS = 1_000

// ---------------------------------------------------------------------------
// The persistent domain `vega`: row schemas are zod (a requirement of DSH storage-domain). The
// fields match the contract; `.loose()` lets a later build add fields while old rows stay readable,
// and unknown fields are kept as they are.
// ---------------------------------------------------------------------------
const chatType = z.enum(['o2o', 'group'])
const openState = z.enum(['open', 'closed', 'expired'])
const deliveryState = z.enum(['reserved', 'submitting', 'accepted', 'uncertain', 'ignored'])

/** Legacy outbound credential of the builds before the unified bindings (a message id of the channel). */
export const artifactSchema: z.ZodType<Artifact> = z.object({
  id: z.string(),
  ownerProfile: z.string().optional(),
  sessionId: z.string(),
  source: z.string(),
  chatType,
  conversationId: z.string(),
  peerId: z.string().optional(),
  peerName: z.string().optional(),
  outboundSummary: z.string().optional(),
  groupId: z.string().optional(),
  sentAt: z.number(),
  expiresAt: z.number(),
  state: openState,
  replyCount: z.number(),
  paused: z.boolean().optional(),
  lastReply: z.string().optional(),
  lastReplyAt: z.number().optional(),
  lastReplySenderId: z.string().optional(),
  topic: z.string().optional(),
}).loose()

/** Legacy explicit watch. */
export const watchSchema: z.ZodType<Watch> = z.object({
  id: z.string(),
  sessionId: z.string(),
  source: z.string(),
  partition: z.string().optional(),
  binding: z.object({ label: z.string().max(128), owner: z.string().max(128), since: z.int().positive() }).optional(),
  paused: z.boolean().optional(),
  replyCount: z.int().nonnegative().optional(),
  lastReplyAt: z.number().optional(),
  selector: z.object({
    peerId: z.string().optional(),
    groupId: z.string().optional(),
    topic: z.string().optional(),
    subject: z.string().optional(),
    eventType: z.string().optional(),
  }).loose(),
  createdAt: z.number(),
  expiresAt: z.number(),
  state: openState,
}).loose()

/** Unified session binding (`RouteStore.bindings`). */
export const bindingSchema: z.ZodType<SessionBinding> = z.object({
  id: z.string(),
  sessionId: z.string(),
  connector: z.string(),
  partition: z.string(),
  kind: z.enum(['outbound_message', 'expectation', 'issue', 'merge_request', 'watch']),
  key: z.string(),
  threadId: z.string().optional(),
  peer: z.string().optional(),
  summary: z.string().optional(),
  state: z.enum(['open', 'paused', 'closed', 'expired']),
  createdAt: z.number(),
  expiresAt: z.number(),
  extra: z.record(z.string(), z.unknown()).optional(),
}).loose()

/** Row of the legacy delivery ledger. */
export const deliverySchema: z.ZodType<Delivery> = z.object({
  key: z.string(),
  source: z.string(),
  partition: z.string().optional(),
  messageId: z.string(),
  conversationId: z.string(),
  artifactId: z.string().optional(),
  watchId: z.string().optional(),
  sessionId: z.string().optional(),
  state: deliveryState,
  at: z.number(),
  reason: z.string().optional(),
}).loose()

/** Listener checkpoint. */
export const checkpointSchema: z.ZodType<Checkpoint> = z.object({
  source: z.string(),
  scope: z.string(),
  cursor: z.string().optional(),
  lastEventAt: z.number().optional(),
  lastMessageId: z.string().optional(),
  selfOpenId: z.string().optional(),
}).loose()

/** A task opened by the Vega conversation. */
export const taskSchema: z.ZodType<Task> = z.object({
  id: z.string(),
  dotSessionId: z.string(),
  title: z.string(),
  instruction: z.string(),
  createdAt: z.number(),
  state: z.enum(['running', 'waiting', 'decision', 'completed', 'failed']),
  updatedAt: z.number().optional(),
  timeline: z.array(z.object({
    at: z.number(), text: z.string(),
    kind: z.enum(['created', 'running', 'waiting', 'decision', 'completed', 'failed', 'reply', 'sent', 'progress']),
  })).optional(),
  settledAt: z.number().optional(),
  lastText: z.string().optional(),
}).loose()

/** Plugin-level small state (e.g. the session id of the Vega conversation). */
export const metaSchema = z.object({ value: z.string() }).loose()

/** Fallback store of the key when there is no credentials service: random bytes in base64. */
const secretSchema = z.object({
  v: z.literal(1),
  algo: z.string(),
  key: z.string(),
})

/** The thread a working session was routed to: one row of `thread_routes`. */
export const threadRouteSchema = z.object({
  sessionId: z.string(),
  at: z.number(),
}).loose()

/** The recall card of a working session: one row of `topic_profiles`. */
export const topicProfileSchema = z.object({
  sessionId: z.string(),
  stamp: z.string(),
  goal: z.string(),
  tags: z.array(z.string()),
  peers: z.array(z.string()),
  open: z.array(z.string()),
  aliases: z.array(z.string()),
  anchors: z.array(z.string()),
  closed: z.boolean().optional(),
  updatedAt: z.number(),
}).loose()

/** Declaration of the `vega` persistent domain: the name has to match UNIT_NAME_RE (usable as a file or SQL name). */
export const vegaDomain = defineDomain({
  name: 'vega',
  version: 1,
  tables: {
    artifacts: { valueSchema: artifactSchema },
    watches: { valueSchema: watchSchema },
    deliveries: { valueSchema: deliverySchema },
    checkpoints: { valueSchema: checkpointSchema },
    secrets: { valueSchema: secretSchema },
    // Two tables added later: the JSON backend stores by table name, and a table missing from old data reads as empty.
    tasks: { valueSchema: taskSchema },
    meta: { valueSchema: metaSchema },
    bindings: { valueSchema: bindingSchema },
    // Two tables of the kernel's unified pipeline: stored by table name like `bindings`; empty when old data has none.
    'event_ledger': { valueSchema: deliverySchema },
    'thread_routes': { valueSchema: threadRouteSchema },
    'topic_profiles': { valueSchema: topicProfileSchema },
    // The insight journal (one row: the rolling state and the sealed retry batch) and the briefing log of the kernel.
    insights: { valueSchema: z.object({ value: z.string() }).loose() },
    briefings: { valueSchema: z.object({}).loose() },
  },
})

type VegaDomain = Domain<typeof vegaDomain>

/** Adapts a synchronously read KV table of DSH to the asynchronous `KvTable<T>`. */
function adaptTable<T>(table: StorageKvTable<string, T>): KvTable<T> {
  return {
    async get(key) {
      return table.get(key)
    },
    async put(key, value) {
      await table.put(key, value)
    },
    async delete(key) {
      await table.delete(key)
    },
    async entries() {
      return [...table.entries()]
    },
    async size() {
      return table.size
    },
  }
}

/** Address of the credentials record of the deduplication key; the scope has to be a lowercase hyphenated identifier. */
const SECRET_RECORD_KEY = credentialKey('dsh-vega', 'dedup-hmac')
const SECRET_ALGO = 'hmac-sha256'
const SECRET_BYTES = 32

/** Reads the key back: the algorithm has to match, the base64 has to round-trip, and the length has to be at least the 16 bytes of the contract; anything else counts as no record. */
function decodeSecret(record: CredentialRecord | undefined): Uint8Array | undefined {
  if (record?.kind !== 'grant') return undefined
  const payload = secretSchema.safeParse(record.payload)
  if (!payload.success || payload.data.algo !== SECRET_ALGO) return undefined
  const bytes = Buffer.from(payload.data.key, 'base64')
  if (bytes.toString('base64') !== payload.data.key || bytes.byteLength < 16) return undefined
  return Uint8Array.from(bytes)
}

function encodeSecret(bytes: Uint8Array): CredentialRecord {
  return { kind: 'grant', payload: { v: 1, algo: SECRET_ALGO, key: Buffer.from(bytes).toString('base64') } }
}

/** Reads the key from the `secrets` table of the domain; a row of another shape counts as no record. */
function decodeStoredSecret(stored: unknown): Uint8Array | undefined {
  return decodeSecret({ kind: 'grant', payload: stored })
}

const encodeStoredSecret = (bytes: Uint8Array): { v: 1; algo: string; key: string } => ({ v: 1, algo: SECRET_ALGO, key: Buffer.from(bytes).toString('base64') })

/** Sources that mark a Vega notice: a frame composed by the kernel or by this adapter, delivered and shown as it is. */
const VEGA_SOURCE = /^vega(?:-|$)/

/**
 * One line for the collapsed notice row: the only text the owner sees without
 * expanding the row. The kernel already names who spoke and what it is about
 * in the summary, so a Vega notice is shown as it is; anything else gets its
 * source in front.
 */
export function noticeSummary(message: OutboundMessage): string {
  if (VEGA_SOURCE.test(message.meta.source)) return message.summary
  return `${message.meta.source} · ${message.summary}`
}

/** Stable prefix written to stderr when `run` fails, so that the caller can classify it. */
const RUN_ERROR_PREFIX = 'vega-host:'

/**
 * Creates the host ports.
 * @param services - The DSH host services (usually the cordis `ctx` itself).
 * @param options - Tunables.
 * @returns `HostPorts` plus the `init` / `dispose` lifecycle methods.
 */
export function createHostPorts(services: HostServices, options: HostPortsOptions = {}): HostPorts & {
  init(): Promise<void>
  dispose(): Promise<void>
  domain(): Promise<VegaDomain>
} {
  const cwd = options.cwd ?? process.cwd()
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
  const streamGraceMs = options.streamGraceMs ?? DEFAULT_STREAM_GRACE_MS
  const now = options.now ?? (() => Date.now())
  const logger = services.logger ?? console

  let domain: Promise<VegaDomain> | undefined
  let store: Promise<RouteStore> | undefined
  /** The deduplication key; a temporary value before `init()` (deduplication is not reliable then, and a failed init logs a warning). */
  let secretBytes = new Uint8Array(randomBytes(SECRET_BYTES))
  let disposed = false

  function openDomain(): Promise<VegaDomain> {
    if (disposed) return Promise.reject(new Error('vega-host: ports already disposed'))
    domain ??= (async () => {
      if (services.storageDomain === undefined) throw new Error('vega-host: ctx.storageDomain is not mounted')
      return services.storageDomain.open(vegaDomain)
    })()
    return domain
  }

  function log(level: LogLevel, message: string, extra?: Record<string, unknown>): void {
    // Delivery diagnostics need the source and the outcome only; the session stays identified by the host session and the route table.
    const safe = extra && Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'sessionId'))
    const text = !safe || !Object.keys(safe).length ? message : `${message} ${JSON.stringify(safe)}`
    // The whole text travels in one '%s', so that a '%' inside a message is not read as a format placeholder.
    logger[level]('%s', `vega-host: ${text}`)
  }

  /** Resolves the executable: the provider looks it up on the (sanitised) PATH first; without that capability the command comes back as it is. */
  async function resolveProgram(command: string, env: Record<string, string> | undefined, signal: AbortSignal): Promise<string> {
    if (services.subprocess?.resolveExecutable === undefined) return command
    return services.subprocess.resolveExecutable(command, env, signal)
  }

  function spawnSpec(program: string, args: readonly string[], opts: RunOptions, signal: AbortSignal, stdio: SubprocessSpawnSpec['stdio']): SubprocessSpawnSpec {
    return {
      argv: [program, ...args],
      cwd: opts.cwd ?? cwd,
      stdio,
      graceMs,
      signal,
      // Only the environment entries given explicitly are passed; the provider merges them into its sanitised parent environment.
      ...(opts.env === undefined ? {} : { env: opts.env }),
    }
  }

  /** The timeout is an AbortSignal; when it fires the provider starts its escalation (SIGTERM, then SIGKILL after the grace period). */
  function deadline(opts: RunOptions): { signal: AbortSignal; timedOut: () => boolean; cancel(): void } {
    const controller = new AbortController()
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      controller.abort(new Error('timeout'))
    }, timeoutMs)
    timer.unref?.()
    return {
      signal: controller.signal,
      timedOut: () => expired,
      cancel: () => clearTimeout(timer),
    }
  }

  async function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const limit = deadline(opts)
    try {
      if (services.subprocess === undefined) throw new Error('ctx.subprocess is not mounted')
      const program = await resolveProgram(cmd, opts.env, limit.signal)
      const handle = services.subprocess.spawn(spawnSpec(program, args, opts, limit.signal, {
        stdin: { data: '' },
        stdout: { maxBytes: maxOutputBytes },
        stderr: { maxBytes: maxOutputBytes },
      }))
      const outcome = await handle.done
      const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
      const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
      if (limit.timedOut()) {
        log('warn', 'command timed out', { cmd, timeoutMs: opts.timeoutMs ?? defaultTimeoutMs })
        return { code: null, stdout, stderr: `${stderr}\n${RUN_ERROR_PREFIX} timed out after ${opts.timeoutMs ?? defaultTimeoutMs}ms`.trim() }
      }
      return { code: outcome.exitCode, stdout, stderr }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      log('warn', 'command failed', { cmd, error: text })
      return { code: null, stdout: '', stderr: `${RUN_ERROR_PREFIX} spawn failed: ${text}` }
    } finally {
      limit.cancel()
    }
  }

  /** Splits one output stream into lines. */
  function followLines(stream: Readable, sink: (line: string) => void): Promise<void> {
    const lines = createInterface({ input: stream, crlfDelay: Infinity })
    lines.on('line', sink)
    return new Promise((resolve) => lines.once('close', () => resolve()))
  }

  function spawn(cmd: string, args: string[], opts: RunOptions, sink: SpawnSink) {
    // RunOptions of the contract has no signal: cancellation goes through SpawnHandle.kill() only.
    const controller = new AbortController()
    let handle: SubprocessHandle | undefined
    let exited = false
    let escalation: ReturnType<typeof setTimeout> | undefined
    const finish = (code: number | null, signal: string | null): void => {
      if (exited) return
      exited = true
      if (escalation !== undefined) clearTimeout(escalation)
      sink.onExit(code, signal)
    }
    void (async () => {
      let drains: Promise<void>[] = []
      try {
        if (services.subprocess === undefined) throw new Error('ctx.subprocess is not mounted')
        const program = await resolveProgram(cmd, opts.env, controller.signal)
        // stdin has to be a pipe: dws takes "stdin closed" as its controlled stop signal (it unsubscribes remotely first, then exits).
        handle = services.subprocess.spawn({ ...spawnSpec(program, args, opts, controller.signal, {
          stdout: 'pipe',
          stderr: 'pipe',
          stdin: 'pipe',
        }), graceMs: streamGraceMs })
        if (handle.stdout !== undefined) drains.push(followLines(handle.stdout, sink.onStdoutLine))
        if (handle.stderr !== undefined) drains.push(followLines(handle.stderr, sink.onStderrLine))
        const outcome: SubprocessOutcome = await handle.done
        // The stream may close after done; the wait is bounded, so that the sink receives every line before exit.
        await Promise.race([Promise.all(drains), new Promise<void>((resolve) => setTimeout(resolve, DRAIN_BOUND_MS).unref?.())])
        finish(outcome.exitCode, outcome.signal)
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        sink.onStderrLine(`${RUN_ERROR_PREFIX} spawn failed: ${text}`)
        finish(null, null)
      }
    })()
    return {
      kill(): void {
        if (exited) return
        // First stage: close stdin and let dws unsubscribe and exit by itself (never kill -9, and never touch the dws event bus).
        handle?.stdin?.end()
        // Second stage: SIGTERM only when it has not exited within the grace period; the provider escalates to SIGKILL after streamGraceMs more.
        escalation = setTimeout(() => {
          // Before the process is up (resolveExecutable) the abort keeps it from spawning; once it is up the provider's SIGTERM → SIGKILL escalation takes over.
          if (handle === undefined) controller.abort(new Error('killed by host'))
          else handle.terminate()
        }, streamGraceMs)
        escalation.unref?.()
      },
    }
  }

  function resolveBusyMode(): 'steer' | 'wait-idle' | 'queue' {
    const raw = typeof options.busyDelivery === 'function' ? options.busyDelivery() : (options.busyDelivery ?? 'follow-dsh')
    if (raw === 'steer' || raw === 'wait-idle' || raw === 'queue') return raw
    try {
      const entry = services.settings?.describe?.().find(item => item.ns === 'ui-conversation')
      const val = entry?.value
      if (val && typeof val === 'object' && 'busyEnter' in val && (val as { busyEnter?: unknown }).busyEnter === 'steer') {
        return 'steer'
      }
    } catch {
      // Falls back to the default queue behaviour of DSH when the host setting cannot be read
    }
    return 'queue'
  }

  async function deliver(sessionId: string, message: OutboundMessage, deliverOptions: DeliverOptions = {}): Promise<DeliverOutcome> {
    if (services.sessionController === undefined) {
      log('error', 'deliver failed: ctx.sessionController is not mounted', { sessionId })
      return 'failed'
    }
    const archived = () => services.workspaceRegistry?.archivedSessionIds?.includes(sessionId)
    if (archived()) return 'failed'
    const resolved = await services.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) {
      log('warn', 'deliver failed: session not resolvable', { sessionId })
      return 'failed'
    }
    const agent = resolved.agent
    if (agent.id !== sessionId || agent.session.id !== sessionId || archived()) return 'failed'
    const userMessage = createUserMessage({
      // The kernel composes the frame of an external event: the host delivers it verbatim and adds the source marker only.
      content: [{ type: 'text', text: message.text }],
      source: { kind: 'webhook', provider: message.meta.source, form: 'notice', summary: noticeSummary(message) },
    })
    if (deliverOptions.wake === false) {
      agent.inject(userMessage)
      const flushed = await services.sessions.flush(agent.session)
      if (!flushed) {
        log('error', 'delivery uncertain: session persistence did not acknowledge', { sessionId })
        throw new Error('session persistence did not acknowledge')
      }
      log('info', 'delivery injected (no wake)', { sessionId, source: message.meta.source })
      return 'accepted'
    }

    let wasRunning = agent.status === 'running'
    let action: 'accepted' | 'queued' | 'steered' = wasRunning ? 'queued' : 'accepted'
    if (wasRunning) {
      const mode = resolveBusyMode()
      if (mode === 'wait-idle' && typeof agent.whenIdle === 'function') {
        await agent.whenIdle()
        if (disposed || archived()) return 'failed'
        wasRunning = agent.status === 'running'
        agent.followup(userMessage)
        action = wasRunning ? 'queued' : 'accepted'
      } else if (mode === 'steer' && typeof agent.steer === 'function') {
        agent.steer(userMessage)
        action = 'steered'
      } else {
        agent.followup(userMessage)
      }
    } else {
      agent.followup(userMessage)
    }

    const flushed = await services.sessions.flush(agent.session)
    if (!flushed) {
      // The delivery happened: nothing may later take it as unsent and wake the same session again.
      log('error', 'delivery uncertain: session persistence did not acknowledge', { sessionId })
      throw new Error('session persistence did not acknowledge')
    }
    log('info', `delivery ${action}`, { sessionId, source: message.meta.source })
    return wasRunning ? 'queued' : 'accepted'
  }

  /**
   * Loads the deduplication key. **The `secrets` table of the `vega` domain is the only source of
   * truth**: after a restart, whatever the state of the credentials service and the order the
   * plugins activate in, the same key is read, so deduplication keys do not drift (a catch-up
   * would otherwise deliver what was already delivered). The credentials service is only mirrored:
   * the first generated key is written there, and a key the domain has but credentials lacks is added.
   */
  async function loadSecret(): Promise<void> {
    const table = (await openDomain()).table('secrets')
    const credentials = services.credentials
    let key = decodeStoredSecret(table.get('dedup-hmac'))
    let fresh = false
    if (key === undefined) {
      if (credentials !== undefined) {
        // A valid record in credentials is reused; without one (or with a malformed one) mutate generates a new key
        const record = await credentials.modifyRecord(SECRET_RECORD_KEY, async (current) => {
          const existing = decodeSecret(current)
          if (existing !== undefined && existing.byteLength >= 16) return undefined
          fresh = true
          return encodeSecret(new Uint8Array(randomBytes(SECRET_BYTES)))
        })
        key = decodeSecret(record)
        if (key === undefined) throw new Error('vega-host: credential record for dedup key is malformed')
      } else {
        key = new Uint8Array(randomBytes(SECRET_BYTES))
        fresh = true
        log('info', 'credentials service absent; dedup secret stored in the vega storage domain')
      }
    } else if (credentials !== undefined) {
      // The domain has a key and credentials has none yet: mirror it, so that both agree
      await credentials.modifyRecord(SECRET_RECORD_KEY, async (current) => decodeSecret(current) !== undefined ? undefined : encodeSecret(key!))
    }
    secretBytes = key
    // Persisted when the domain has none or a malformed one (a fresh install); on the normal path it is the same key, so writing it back is idempotent
    if (fresh || decodeStoredSecret(table.get('dedup-hmac')) === undefined) await table.put('dedup-hmac', encodeStoredSecret(key))
  }

  return {
    domain: () => openDomain(),
    store() {
      store ??= openDomain().then((d) => ({
        artifacts: adaptTable(d.table('artifacts')),
        watches: adaptTable(d.table('watches')),
        deliveries: adaptTable(d.table('deliveries')),
        checkpoints: adaptTable(d.table('checkpoints')),
        tasks: adaptTable(d.table('tasks')),
        meta: adaptTable(d.table('meta')),
        bindings: adaptTable(d.table('bindings')),
      }))
      return store
    },
    run,
    spawn,
    deliver,
    now,
    secret() {
      return secretBytes
    },
    log,
    async init() {
      if (disposed) throw new Error('vega-host: ports already disposed')
      await this.store()
      await loadSecret()
    },
    async dispose() {
      if (disposed) return
      disposed = true
      await domain?.then((d) => d.close()).catch((error: unknown) => log('warn', 'domain close failed', { error: String(error) }))
      domain = undefined
      store = undefined
    },
  }
}

/** cordis `Context` can be passed to `createHostPorts` as it is (a type-level assertion only). */
export type HostContext = Context & HostServices
