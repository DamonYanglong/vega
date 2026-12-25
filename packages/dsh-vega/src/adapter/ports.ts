/**
 * `HarnessPorts` for the DeepSeek Harness (DSH): the thin adapter through
 * which the kernel reaches this host. Everything that crosses the boundary
 * is plain JSON; no host class instance is handed to the kernel.
 *
 *   storage  → the `vega` storage domain (`bindings`, `event_ledger`, `thread_routes`, `topic_profiles`, ...)
 *   llm      → one tool-free completion on the model route of the anchor session
 *   sessions → the session directory, the session event log, delivery and visible session creation
 *   process  → the host subprocess port
 *
 * The session directory and the event log are read defensively: whatever the
 * host does not provide stays absent instead of being guessed. The proof of
 * the owner's turn is issued here per tool call and checked against the
 * session event log.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { BINDINGS_TABLE, EVENT_LEDGER_TABLE, THREAD_ROUTES_TABLE, TOPIC_PROFILES_TABLE } from '@vega/core'
import type {
  CreateVisibleSessionInput, CreatedVisibleSession, DeliverOptions, DeliverOutcome, DeliverPayload, HarnessPorts, KvTable, LlmPort,
  OwnerTurnProof, PortableLlmRequest, PortableModelInfo, ProcessPort, SessionDescriptor, SessionPort, SessionTurnRecord, SessionToolCall,
  StoragePort, TurnReadOptions,
} from '@vega/core'
import { isolatedText } from './llm.js'
import { currentOwner, sessionOwnerTurn } from './ownerTurn.js'
import type { Owner, Question } from './ownerTurn.js'
import type { HostPorts, OutboundMessage } from '../contract.js'
import { vegaDomain, type HostServices } from '../ports.js'

/** A row of the host session directory; only the fields listed are read. */
export interface DirectoryRow {
  sessionId: string
  title?: string
  cwd?: string
  model?: string
  updatedAt?: number
  blank?: boolean
  origin?: string
  archived?: boolean
  hidden?: boolean
  formatStatus?: string
  projections?: { values?: { title?: string } }
  header?: { cwd?: string }
}

export interface SessionEventRow {
  type: string
  seq?: number
  time?: number
  data?: unknown
}

export interface SessionLease {
  cursor: number
  inheritedEventCount?: number
  data: { readEvents(from: number, to: number): Promise<readonly SessionEventRow[]> }
  dispose?(): void
  [Symbol.dispose]?(): void
}

/** The host services this adapter reads on top of `HostServices`. All optional: tests pass plain objects. */
export interface HarnessAdapterServices extends HostServices {
  sessionController?: HostServices['sessionController'] & {
    create?(input: { sessionId: string; cwd: string }): Promise<unknown>
    list?(request: Record<string, never>, signal: AbortSignal): Promise<{ items: readonly DirectoryRow[] }>
    observeSession?(sessionId: string, options: { projectionMode: 'none'; signal: AbortSignal }): Promise<SessionLease>
  }
  workspaceRegistry?: HostServices['workspaceRegistry'] & {
    create?(path: string, title: string): Promise<{ title?: string; sessionIds: readonly string[]; attachSession(sessionId: string): Promise<void> }>
    resolveByPath?(path: string): Promise<{ title?: string; sessionIds: readonly string[]; attachSession(sessionId: string): Promise<void> } | undefined>
  }
  sessionTitle?: { rename(session: unknown, title: string): unknown; get?(session: unknown): { title?: string } | undefined }
}

/** The session an agent stands for and the model selection the host exposes for it. */
interface HostAgent {
  id: string
  session: { id: string }
  model?: { current?(): { provider?: string; model?: string; reasoningEffort?: string } | undefined; select?(selection: object): unknown }
}

export interface HarnessAdapterOptions {
  ctx: Context
  services: HarnessAdapterServices
  /** Subprocess, delivery, clock, secret and log of the host. */
  host: Pick<HostPorts, 'run' | 'spawn' | 'deliver' | 'now' | 'secret' | 'log'>
  /** Shares an already-opened `vega` domain handle so `storageDomain.open` is never called twice in one process. */
  domain?(): Promise<{ table(name: string): unknown }>
  /** The session whose model route the kernel uses; `undefined` when there is none yet. */
  anchorSession(): Promise<string | undefined>
  /**
   * What the kernel's default fast model means on this host: `''` picks a
   * flash model of the same provider automatically, `'off'` keeps the model
   * of the session, anything else names `model` or `provider:model`. Read at
   * every request, so a setting of the owner applies at once.
   */
  fastModel?(): string | undefined
  /** Replaces the creation of visible sessions (tests). */
  createVisibleSession?(input: CreateVisibleSessionInput): Promise<CreatedVisibleSession>
  /**
   * Tells whether a session is a task the Vega conversation delegated. Only
   * in a task session can a turn Vega opened be the instruction of the owner;
   * read for a tool receipt that ran outside the owner's own turn.
   */
  taskOf?(sessionId: string): Promise<boolean>
}

/** The tables of the `vega` domain the kernel and the host-side journals use; any other name is refused instead of being created by accident. */
const DOMAIN_TABLES = new Set([
  BINDINGS_TABLE, EVENT_LEDGER_TABLE, THREAD_ROUTES_TABLE, TOPIC_PROFILES_TABLE,
  // Kept by the host itself: the main session id, the handoff links and the tasks of the Vega conversation.
  'meta', 'tasks',
])
/**
 * Model id that asks for the fast model the way the host picks it (same provider as the anchor session, low reasoning
 * effort, primary model as fallback inside the host); any other id names a model explicitly.
 */
export const HOST_DEFAULT_FAST_MODEL = 'auto'
const EVENT_WINDOW = 4_096
const HARD_STOP_GRACE_MS = 5_000
const OWNER_TOKENS_MAX = 64

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => record(block)?.type === 'text' && typeof block.text === 'string').map(block => String(block.text)).join('\n')
}

const NON_OWNER_SOURCES = new Set([
  'agent-instructions', 'skill-catalog', 'runtime-context', 'time-context', 'ame',
  'system-reminder', 'repeat-tool-reminder', 'tool-registry', 'model-selection',
])

const parseToolInput = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw === 'string') {
    if (!raw.trim() || raw.length > 65_536) return undefined
    try { return record(JSON.parse(raw)) } catch { return undefined }
  }
  return record(raw)
}

/** Turns of a session from its event log: what the owner and the assistant said, and which tools ran. */
export function turnsOfEvents(events: readonly SessionEventRow[]): SessionTurnRecord[] {
  const turns: SessionTurnRecord[] = []
  const pending: Array<SessionToolCall & { callId?: string }> = []
  let turn = -1
  let ownerStarted = true
  const flushTools = () => {
    if (!pending.length) return
    const calls: SessionToolCall[] = pending.map(({ name, input, ok }) => ({
      name,
      ...(input !== undefined ? { input } : {}),
      ...(ok !== undefined ? { ok } : {}),
    }))
    pending.length = 0
    const last = [...turns].reverse().find(item => item.role === 'assistant' && item.index === Math.max(turn, 0))
      ?? [...turns].reverse().find(item => item.role === 'assistant')
    if (last) last.toolCalls = [...(last.toolCalls ?? []), ...calls]
  }
  for (const event of events) {
    const data = record(event.data)
    if (event.type === 'turn/start') {
      flushTools()
      turn++
      ownerStarted = true
    } else if (event.type === 'user/message') {
      // Runtime context blocks injected alongside the user's message are skipped; external wakeups mark the turn non-owner.
      const kind = record(data?.source)?.kind
      if (typeof kind === 'string' && NON_OWNER_SOURCES.has(kind)) continue
      if (typeof kind === 'string' && kind !== 'user') {
        ownerStarted = false
        continue
      }
      const text = textOf(data?.content ?? record(data?.message)?.content)
      if (text.trim()) turns.push({ index: Math.max(turn, 0), role: 'user', text, ...(typeof event.time === 'number' ? { at: event.time } : {}) })
    } else if (event.type === 'assistant/message') {
      if (data?.interrupted === true || !ownerStarted) continue
      const message = record(data?.message)
      const text = textOf(message?.content ?? data?.content)
      if (text.trim()) turns.push({ index: Math.max(turn, 0), role: 'assistant', text, ...(typeof event.time === 'number' ? { at: event.time } : {}) })
    } else if (event.type === 'tool/call') {
      if (!ownerStarted || typeof data?.name !== 'string') continue
      const input = parseToolInput(data.input ?? data.arguments)
      const callId = typeof data.callId === 'string' ? data.callId : undefined
      pending.push({ name: data.name, ...(input !== undefined ? { input } : {}), ...(callId ? { callId } : {}) })
    } else if (event.type === 'tool/result') {
      const message = record(data?.message)
      const callId = typeof message?.toolCallId === 'string' ? message.toolCallId : typeof data?.callId === 'string' ? data.callId : undefined
      const call = (callId ? pending.find(item => item.callId === callId && item.ok === undefined) : undefined)
        ?? pending.find(item => item.ok === undefined)
      if (!call) continue
      if (data?.ok !== undefined) call.ok = data.ok === true
      else if (message?.isError !== undefined) call.ok = message.isError === false
    } else if (event.type === 'turn/end') {
      flushTools()
    }
  }
  flushTools()
  return turns
}

const modelOf = (agents: { get?(id: string): HostAgent | undefined } | undefined, sessionId: string): string | undefined => {
  const route = agents?.get?.(sessionId)?.model?.current?.()
  return route?.provider && route.model ? `${route.provider}:${route.model}` : undefined
}

/**
 * Creates a session that is visible in the host's session tree and writes
 * the opening text into it as a first turn started by Vega.
 */
export async function createVisibleDshSession(services: HarnessAdapterServices, input: CreateVisibleSessionInput, deliver: HostPorts['deliver'], now: number): Promise<CreatedVisibleSession> {
  const controller = services.sessionController
  if (!controller?.create) throw new Error('the host cannot create sessions')
  const sessionId = `session-${randomUUID()}`
  const cwd = input.cwd ?? process.cwd()
  await controller.create({ sessionId, cwd })
  const resolved = await controller.resolveAgent(sessionId)
  if ('error' in resolved) throw resolved.error instanceof Error ? resolved.error : new Error(String(resolved.error))
  // The model of the source session, when the host offers a selection for the new one.
  const selection = input.model?.split(':')
  const target = resolved.agent as unknown as HostAgent
  if (selection && selection.length === 2 && target.model?.select) {
    try {
      target.model.select({ provider: selection[0], model: selection[1] })
    } catch {
      /* The host keeps its default model; the handoff itself is not at risk. */
    }
  }
  let workspaceTitle = input.workspaceTitle ?? input.title
  const registry = services.workspaceRegistry
  if (registry) {
    try {
      const workspace = (await registry.resolveByPath?.(cwd)) ?? (await registry.create?.(cwd, workspaceTitle))
      if (workspace?.title?.trim()) workspaceTitle = workspace.title.trim()
      if (workspace && !workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
    } catch {
      /* Without a workspace entry the session still runs. */
    }
  }
  try {
    services.sessionTitle?.rename?.(target.session, input.title)
  } catch {
    /* The host then derives a title from the first turn. */
  }
  if (input.openingText) {
    const message: OutboundMessage = {
      text: input.openingText, summary: `会话交接 · ${input.title}`,
      meta: { source: 'vega', chatType: 'o2o', conversationId: sessionId, messageId: `handoff:${now}`, sentAt: now },
    }
    await deliver(sessionId, message, { wake: true })
  }
  return { sessionId, workspaceTitle }
}

export interface HarnessAdapter {
  ports: HarnessPorts
  /** Registers the tool call that runs now and returns the token the kernel checks the owner's turn by. */
  issueOwnerToken(agent: HostAgent, exec: ToolRunContext): string
  releaseOwnerToken(token: string): void
  /**
   * Whether the current turn of a session was started by the owner: by their
   * own message, or, in a task the Vega conversation delegated, by the
   * instruction Vega handed it on that message. Read for a tool receipt
   * before a connector binds a session to it: a turn woken by an event, or a
   * subagent, binds nothing.
   */
  ownerTurn(session: Owner['session']): Promise<Question | undefined>
}

/** Builds the kernel ports over the DSH host services. */
export function createHarnessAdapter(options: HarnessAdapterOptions): HarnessAdapter {
  const { ctx, services, host } = options
  /** Owner-turn proofs in use, by token: what the kernel checks and the tool run it belongs to. */
  const ownerTurns = new Map<string, { sessionId: string; agent: { id: string; session: { id: string } }; exec: ToolRunContext }>()
  let sequence = 0
  let domain: Promise<{ table(name: string): unknown } & { close(): Promise<void> }> | undefined

  const openDomain = () => {
    if (options.domain) return options.domain()
    domain ??= (async () => {
      if (!services.storageDomain) throw new Error('vega-host: ctx.storageDomain is not mounted')
      return services.storageDomain.open(vegaDomain) as Promise<{ table(name: string): unknown } & { close(): Promise<void> }>
    })()
    return domain
  }

  const storage: StoragePort = {
    async table<T>(name: string): Promise<KvTable<T>> {
      if (!DOMAIN_TABLES.has(name)) throw new Error(`harness-adapter: unknown storage table "${name}"`)
      const table = (await openDomain()).table(name) as { get(key: string): T | undefined; put(key: string, value: T): Promise<void>; delete(key: string): Promise<void>; entries(): Iterable<[string, T]>; readonly size: number }
      return {
        get: async key => table.get(key),
        put: async (key, value) => { await table.put(key, value) },
        delete: async key => { await table.delete(key) },
        entries: async () => [...table.entries()],
        size: async () => table.size,
      }
    },
    secret: async () => host.secret(),
  }

  const llm: LlmPort = {
    async complete(request: PortableLlmRequest): Promise<string> {
      const controller = new AbortController()
      // The kernel enforces its own limit; this one only frees the request if a host ignores cancellation.
      const timer = setTimeout(() => controller.abort(), (request.timeoutMs ?? 25_000) + HARD_STOP_GRACE_MS)
      try {
        // No model id is the kernel's primary-model fallback: the anchor session's own route, without a fast-model detour.
        const fastModel = request.model === HOST_DEFAULT_FAST_MODEL ? (options.fastModel?.()?.trim() ?? '') : request.model
        return await isolatedText(ctx, (await options.anchorSession()) ?? '', request, controller.signal,
          request.model === undefined ? { preferFast: false } : { fastModel })
      } finally {
        clearTimeout(timer)
      }
    },
    async listModels(): Promise<PortableModelInfo[]> {
      const service = ctx.get('llm') as unknown as { listModels?: (provider: string) => Promise<readonly { id: string }[]> } | undefined
      const provider = modelOf(ctx.get('agents'), (await options.anchorSession()) ?? '')?.split(':')[0]
      if (!service?.listModels || !provider) return []
      return (await service.listModels(provider).catch(() => [])).map(item => ({ id: item.id, provider }))
    },
  }

  const sessions: SessionPort = {
    async list(): Promise<SessionDescriptor[]> {
      const directory = services.sessionController
      const list = directory?.list?.bind(directory)
      if (!list) return []
      const archived = new Set(services.workspaceRegistry?.archivedSessionIds ?? [])
      const agents = ctx.get('agents')
      const { items } = await list({}, AbortSignal.timeout(10_000))
      return items
        .filter(row => row && typeof row.sessionId === 'string' && !row.blank)
        .map(row => {
          const title = row.projections?.values?.title?.trim() || row.title?.trim()
          const cwd = row.cwd ?? row.header?.cwd
          const model = row.model ?? modelOf(agents, row.sessionId)
          // Subagents, side sessions, archived sessions, Multica sandboxes and sessions awaiting migration are not working sessions.
          const isMulticaSandbox = Boolean(cwd?.split('/').includes('multica_workspaces'))
          const hidden = row.hidden === true || archived.has(row.sessionId) || row.origin === 'subagent' || row.origin === 'side' || row.formatStatus === 'migration-required' || isMulticaSandbox
          // A time the host does not report stays unknown (0): the kernel then recalls the session through identifiers only.
          const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : 0
          return {
            id: row.sessionId,
            ...(title ? { title } : {}),
            ...(cwd ? { cwd } : {}),
            ...(model ? { model } : {}),
            updatedAt,
            ...(hidden ? { hidden: true } : {}),
          }
        })
    },
    async readTurns(sessionId: string, options: TurnReadOptions = {}): Promise<SessionTurnRecord[]> {
      const sessionQuery = ctx.get?.('sessionQuery') as { observeSession?(id: string, opts: { projectionMode: 'none'; signal: AbortSignal }): Promise<SessionLease> } | undefined
      const fromQuery = typeof sessionQuery?.observeSession === 'function'
      const observer = fromQuery
        ? sessionQuery.observeSession!.bind(sessionQuery)
        : services.sessionController?.observeSession?.bind(services.sessionController)
      if (!observer) return []
      const lease = await observer(sessionId, { projectionMode: 'none', signal: AbortSignal.timeout(10_000) })
      try {
        // Real `sessionQuery.observeSession` reports a 0-based inclusive event seq (`cursor`), while test stubs report array length.
        const end = fromQuery ? lease.cursor + 1 : lease.cursor
        const start = Math.max(lease.inheritedEventCount ?? 0, end - EVENT_WINDOW)
        if (!(end > start)) return []
        const rows = turnsOfEvents([...await lease.data.readEvents(start, end)])
        const roles = options.roles ? new Set(options.roles) : undefined
        return rows.filter(row => !roles || roles.has(row.role)).slice(-(options.limit ?? rows.length))
      } finally {
        lease[Symbol.dispose]?.()
        lease.dispose?.()
      }
    },
    async deliver(sessionId: string, payload: DeliverPayload, deliverOptions: DeliverOptions = {}): Promise<DeliverOutcome> {
      const sentAt = host.now()
      // The kernel's frame is delivered verbatim: the host renders a `vega` source as is, and its own busy-session policy applies.
      const message: OutboundMessage = {
        text: payload.text, summary: payload.summary,
        meta: { source: 'vega', chatType: 'o2o', conversationId: sessionId, messageId: `unified:${sentAt}:${sequence++}`, sentAt },
      }
      return host.deliver(sessionId, message, { wake: deliverOptions.wake })
    },
    ...(options.createVisibleSession ? { createVisibleSession: options.createVisibleSession } : {}),
    async verifyOwnerTurn(execToken: string, sessionId: string): Promise<OwnerTurnProof | undefined> {
      const entry = ownerTurns.get(execToken)
      if (!entry || entry.sessionId !== sessionId) return undefined
      const question = await currentOwner(entry.agent, entry.exec)
      return question ? { userText: question.text, turn: question.time, at: question.time } : undefined
    },
  }
  if (!options.createVisibleSession && services.sessionController?.create) {
    sessions.createVisibleSession = input => createVisibleDshSession(services, input, host.deliver, host.now())
  }

  const process: ProcessPort = { run: (cmd, args, opts) => host.run(cmd, args, opts), spawn: (cmd, args, opts, sink) => host.spawn(cmd, args, opts, sink) }

  const ports: HarnessPorts = {
    storage, llm, sessions, process,
    capabilities: { backgroundWake: true, visibleSessionHandoff: sessions.createVisibleSession !== undefined, turnTailCards: true },
    now: () => host.now(),
    log: (level, message, extra) => host.log(level, `unified: ${message}`, extra),
  }

  return {
    ports,
    issueOwnerToken(agent, exec) {
      if (ownerTurns.size >= OWNER_TOKENS_MAX) {
        const oldest = ownerTurns.keys().next().value
        if (oldest !== undefined) ownerTurns.delete(oldest)
      }
      const token = `owner:${randomUUID()}`
      ownerTurns.set(token, { sessionId: agent.id, agent: { id: agent.id, session: agent.session }, exec })
      return token
    },
    releaseOwnerToken(token) {
      ownerTurns.delete(token)
    },
    ownerTurn: session => sessionOwnerTurn(session, options.taskOf),
  }
}
