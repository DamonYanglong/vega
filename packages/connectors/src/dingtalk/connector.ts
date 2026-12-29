/**
 * `DingTalkConnector`: the DingTalk (dws CLI) implementation of the
 * `EventConnector` contract.
 *
 * - `preflight()` checks that the `dws` binary is installed and an account is logged in.
 * - `start()` runs the subscription processes and pushes every chat event into
 *   the kernel as a `VegaEvent` with full `origin` coordinates.
 * - `loadThreadContext()` reads earlier messages of a conversation.
 * - `observeOutbound()` turns a successful `dws chat message send|reply` tool
 *   receipt into a session binding after read-back verification.
 *
 * The connector owns everything DingTalk-specific; the kernel only sees the
 * envelope. Nothing here interprets message content.
 */
import type { ConnectorEnv, ConnectorRuntimeContext, EventConnector, ObservedToolExecution, SessionBindingInput, ThreadContextItem, VegaEvent, EventAck, PreflightReport } from '@vega/core'
import { PreflightError, defineReport } from '@vega/core'
import type { HostPorts, RoutedEvent, SourceAck, VegaConfig, VegaStatus } from '../shared/sourceContracts.js'
import { ignoreList, isIgnoredSender } from './ignoreSenders.js'
import { confirmOutbound } from './confirm.js'
import { toVegaEvent, CONNECTOR_ID, TOOL_NAME } from './envelope.js'
import { isValidId, messageListArgs, profileId } from './args.js'
import { isSendCommand, parseDwsSend, parseScriptedDwsSend } from './parseCommand.js'
import { preflightDingTalk } from './preflight.js'
import type { DwsOptions } from './source.js'
import { DwsSource } from './source.js'

export type DingTalkPorts = Pick<HostPorts, 'store' | 'now' | 'log' | 'secret'>

export interface DingTalkConnectorOptions {
  /** Persistent storage for subscription checkpoints and the learned self id. */
  ports: DingTalkPorts
  config: Pick<VegaConfig, 'corpId' | 'accountId' | 'listen' | 'staleAfterMs' | 'artifactTtlMs'> & Partial<Pick<VegaConfig, 'dwsBinary'>>
  /** Configured executable: a bare name or an absolute path. */
  dwsCommand?: string
  /** Pinned account (`corpId:userId`); omitted selects the single current account. */
  profile?: string
  /** The learned open id of the owner, used to mark self messages. */
  selfOpenId?(): string | undefined
  /** Optional backfill hook; the unified pipeline uses `emit` directly. */
  hooks?: Partial<Pick<DwsOptions, 'onBackfill'>>
  /** Replaces the wait between read-back retries (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>
}

/** History row as returned by `dws chat message list` (camelCase). */
type HistoryRow = Record<string, unknown>

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Message rows of a `dws` list response; the CLI may wrap the payload once or twice. */
export function historyRows(payload: unknown): HistoryRow[] | undefined {
  let node = payload
  for (let depth = 0; depth < 3 && typeof node === 'object' && node !== null; depth++) {
    const record = node as { success?: unknown; result?: unknown }
    if (record.success === false) return undefined
    if (Array.isArray(record.result)) return record.result.filter((row): row is HistoryRow => typeof row === 'object' && row !== null)
    node = record.result
  }
  return undefined
}

/** Converts one history row into a thread context item; `undefined` when the row is not a readable message. */
export function toThreadItem(row: HistoryRow, selfOpenId?: string): ThreadContextItem | undefined {
  const id = text(row.messageId) ?? text(row.openMessageId)
  const at = typeof row.createTime === 'number' ? row.createTime : typeof (row.createTime as string | undefined) === 'string' ? Date.parse(String(row.createTime)) : NaN
  if (!id || !Number.isFinite(at)) return undefined
  const senderId = text(row.senderOpenDingTalkId)
  const self = row.isSelf === true || (selfOpenId !== undefined && senderId === selfOpenId)
  return {
    id,
    at,
    ...(text(row.sender) ?? senderId ? { author: text(row.sender) ?? senderId } : {}),
    text: text(row.content) ?? text(row.text) ?? '',
    isSelf: self,
  }
}

const ACK: Record<EventAck, SourceAck> = {
  processed: 'processed', duplicate: 'duplicate', ignored: 'ignored', uncertain: 'uncertain', failed: 'failed',
}

export class DingTalkConnector implements EventConnector {
  readonly id = CONNECTOR_ID
  readonly displayName = { en: 'DingTalk', zh: '钉钉' } as const
  readonly toolName = TOOL_NAME

  readonly #options: DingTalkConnectorOptions
  #source?: DwsSource
  #context?: ConnectorRuntimeContext
  #lastReport?: PreflightReport
  /** Open id learned from a verified outbound message. */
  #learnedSelfOpenId?: string

  constructor(options: DingTalkConnectorOptions) {
    this.#options = options
  }

  /** The owner's open id: the learned one wins over the host-provided getter. */
  selfOpenId(): string | undefined {
    return this.#learnedSelfOpenId ?? this.#options.selfOpenId?.()
  }

  /** Partition key of the pinned account. */
  partition(): string {
    return profileId(this.#options.config.corpId, this.#options.config.accountId) ?? `${this.#options.config.corpId}:${this.#options.config.accountId}`
  }

  /** Report of the last preflight or recheck. */
  report(): PreflightReport | undefined {
    return this.#lastReport
  }

  async preflight(ctx: ConnectorEnv): Promise<PreflightReport> {
    const command = this.#options.dwsCommand ?? this.#options.config.dwsBinary ?? TOOL_NAME
    try {
      this.#lastReport = await preflightDingTalk(ctx.process.run, { dwsCommand: command, profile: this.#options.profile })
    } catch (error) {
      this.#lastReport = defineReport(this.id, { status: 'error', binary: command, message: String(error).split('\n')[0].slice(0, 160) }, ctx.now())
    }
    return this.#lastReport
  }

  async start(ctx: ConnectorRuntimeContext): Promise<void> {
    if (ctx.signal.aborted) return
    if (this.#source) return
    this.#context = ctx
    const { ports: storage, config, hooks = {} } = this.#options
    const ports = { ...storage, run: ctx.process.run, spawn: ctx.process.spawn } as HostPorts
    // The deny-list of direct-chat senders is read once: a message of a listed sender is dropped here, before the ledger.
    const ignored = ignoreList(config.listen.ignoreSenders)
    const emit = (event: RoutedEvent): Promise<SourceAck> => {
      if (ctx.signal.aborted) return Promise.resolve('stopped')
      if (isIgnoredSender(event, ignored)) {
        ctx.log('debug', 'dingtalk: a direct-chat message of an ignored sender was dropped')
        return Promise.resolve('ignored')
      }
      const normalized = event.rule === 'group' && !event.whitelisted ? { ...event, whitelisted: true as const } : event
      const pending = ctx.emit(toVegaEvent(normalized, this.partition())).then(ack => ACK[ack] ?? 'failed')
      pending.catch(() => ctx.log('warn', 'dingtalk: processing a live message failed'))
      return pending
    }
    const source = new DwsSource({
      ports,
      store: await storage.store(),
      config: config as VegaConfig,
      selfOpenId: () => this.selfOpenId(),
      onBackfill: hooks.onBackfill ?? ((event: RoutedEvent) => emit(event).then(() => ({ kind: 'observed' as const }))),
    })
    this.#source = source
    await source.start({
      signal: ctx.signal,
      emit,
      // dws keeps its own per-scope checkpoints in the storage domain.
      checkpoint: async () => { throw new Error('UNSUPPORTED_CURSOR') },
      status: (state, error) => ctx.status?.(state, error),
    })
    ctx.log('info', 'dingtalk: listener started')
  }

  async stop(): Promise<void> {
    const source = this.#source
    this.#source = undefined
    this.#context = undefined
    await source?.stop()
  }

  /** Listener rows of the running subscription: what the status and the connection view of the host show. */
  listeners(): VegaStatus['listeners'] {
    return this.#source?.listeners() ?? []
  }

  /** Reads the messages preceding the newest event of a conversation. */
  async loadThreadContext(events: readonly VegaEvent[], ctx: ConnectorEnv): Promise<ThreadContextItem[]> {
    const mine = events.filter(event => event.origin.connector === this.id && isValidId(event.origin.coordinates.conversationId))
    if (!mine.length) return []
    const latest = [...mine].sort((a, b) => b.timestamp - a.timestamp)[0]
    const profile = profileId(this.#options.config.corpId, this.#options.config.accountId)
    if (!profile) return []
    const binary = this.#binary()
    const { chatType, senderId } = latest.origin.coordinates
    const target = chatType === 'group' ? { group: String(latest.origin.coordinates.conversationId) } : { openDingtalkId: String(senderId) }
    if (!('group' in target) && !isValidId(senderId)) return []
    const args = messageListArgs(target, latest.timestamp - 1, 'older', 20, profile)
    const result = await ctx.process.run(binary, args, { timeoutMs: 20_000 })
    if (result.code !== 0) return []
    let payload: unknown
    try { payload = JSON.parse(result.stdout) } catch { return [] }
    const rows = historyRows(payload)
    if (!rows) return []
    const self = this.selfOpenId()
    const items = rows.map(row => toThreadItem(row, self))
    return items.filter((item): item is ThreadContextItem => item !== undefined).sort((a, b) => a.at - b.at)
  }

  /** Executable to call: the one preflight located, else the configured one. */
  #binary(): string {
    return this.#lastReport?.binary ?? this.#options.dwsCommand ?? this.#options.config.dwsBinary ?? TOOL_NAME
  }

  /**
   * Sniffs a tool receipt. Only a successful send/reply that passes read-back
   * verification yields a binding; anything else is ignored without throwing.
   */
  async observeOutbound(call: ObservedToolExecution, ctx: ConnectorEnv): Promise<SessionBindingInput[]> {
    // The same rule for every connector: only a successful shell run in the owner's turn binds the session.
    if (call.exitCode !== 0 || call.ownerTurn !== true || !isShellExecution(call)) return []
    let parsed = parseDwsSend(call.command)
    let scripted = false
    if (!isSendCommand(parsed) && parsed.kind === 'unparsed') {
      const extracted = parseScriptedDwsSend(call.command)
      if (extracted) {
        parsed = extracted
        scripted = true
      }
    }
    if (!isSendCommand(parsed)) return []
    const { config } = this.#options
    const binary = this.#binary()
    const result = await confirmOutbound({
      ports: { run: ctx.process.run },
      config: { corpId: config.corpId, accountId: config.accountId, artifactTtlMs: config.artifactTtlMs },
      observedAt: call.at ?? ctx.now(),
      selfOpenId: this.selfOpenId(),
      binary,
      ...(this.#options.sleep ? { sleep: this.#options.sleep } : {}),
    }, { sessionId: call.sessionId, parsed, stdout: call.stdout, exitCode: call.exitCode, ...(scripted ? { scripted: true } : {}) })
    if (result.kind !== 'artifact') return []
    const artifact = result.artifact
    if (result.selfOpenId !== undefined) this.#learnedSelfOpenId = result.selfOpenId
    const peer = artifact.peerName ?? artifact.peerId ?? artifact.groupId
    const input: SessionBindingInput = {
      connector: this.id,
      kind: 'outbound_message',
      key: artifact.id,
      partition: this.partition(),
      createdAt: artifact.sentAt,
      expiresAt: artifact.expiresAt,
      threadId: artifact.conversationId,
      extra: { chatType: artifact.chatType, ...(artifact.groupId ? { groupId: artifact.groupId } : {}), ...(scripted ? { scripted: true } : {}) },
    }
    if (peer !== undefined) input.peer = peer
    if (artifact.outboundSummary !== undefined) input.summary = artifact.outboundSummary
    return [input]
  }
}

/** Normalized tool name for shell-like tools, as reported by the host. */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(['Bash', 'bash', 'shell', 'Shell'])

/** `true` when a tool execution could carry a shell command. */
export function isShellExecution(call: Pick<ObservedToolExecution, 'toolName'>): boolean {
  return SHELL_TOOL_NAMES.has(call.toolName)
}

export { PreflightError }
