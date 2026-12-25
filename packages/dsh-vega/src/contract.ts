/**
 * Host-side contract of the DSH adapter: the tables of the storage domain of
 * the plugin, the capabilities the adapter offers (`HostPorts`) and the views
 * the panel and the status tool read.
 *
 * The kernel owns the contracts of the pipeline (`VegaEvent`, `SessionBinding`,
 * `HarnessPorts` in `@vega/core`) and the source layer of the built-in
 * connectors owns its own (`@vega/connectors`). Nothing here mirrors another
 * file: what remains is what this host persists, delivers or shows.
 *
 * All times are epoch milliseconds.
 */
import type { KvTable, SessionBinding } from '@vega/core'

/** Connector id a stored row or a delivered message names. */
export type SourceId = 'dingtalk' | (string & {})

/** Chat type of a stored outbound record: direct message or group. */
export type ChatType = 'o2o' | 'group'

/** Dispatch credential verified by the host. Legacy rows only; the time comes from the source service. */
export interface DispatchBinding {
  label: string
  owner: string
  since: number
}

/**
 * Outbound credential of the builds before the unified bindings: an object a
 * session sent out that the source side can reference. No longer written;
 * the rows are kept so that an older build still reads its storage and
 * `adapter/migration.ts` can carry them over.
 */
export interface Artifact {
  /** Outbound id unique within the source (DingTalk openMessageId). */
  id: string
  /** Organization and account verified at outbound confirmation (corpId:userId). Legacy credentials omit it. */
  ownerProfile?: string
  sessionId: string
  source: SourceId
  chatType: ChatType
  conversationId: string
  /** Open id of the direct-message peer. */
  peerId?: string
  /** Group id (present for group chats; may equal conversationId). */
  groupId?: string
  /** Title summary of the verified session, used only for activity panel display. */
  peerName?: string
  /** Summary of verified owner outbound text, limited to panel display; never written into relays or logs. */
  outboundSummary?: string
  sentAt: number
  expiresAt: number
  state: 'open' | 'closed' | 'expired'
  paused?: boolean
  replyCount: number
  lastReplyAt?: number
  /** Restricted display summary of the most recent reply. */
  lastReply?: string
  lastReplySenderId?: string
  /** Short topic the model or user gave this expectation, used only for logs and status display. */
  topic?: string
}

/**
 * Explicit watch of the builds before the unified bindings (`vega_watch`).
 * No longer written; kept for the same reason as `Artifact`.
 */
export interface Watch {
  binding?: DispatchBinding
  id: string
  sessionId: string
  source: SourceId
  /** Direct-chat peer, group id, or topic keyword; at least one of the three. */
  selector: { peerId?: string; groupId?: string; topic?: string; subject?: string; eventType?: string }
  partition?: string
  paused?: boolean
  replyCount?: number
  lastReplyAt?: number
  createdAt: number
  expiresAt: number
  state: 'open' | 'closed' | 'expired'
}

/** State of a row of the delivery ledger of the builds before the event ledger of the kernel. */
export type DeliveryState = 'reserved' | 'submitting' | 'accepted' | 'uncertain' | 'ignored'

/** Row of the legacy delivery ledger. The kernel keeps its own ledger (`event_ledger`). */
export interface Delivery {
  key: string
  source: SourceId
  messageId: string
  conversationId: string
  artifactId?: string
  watchId?: string
  partition?: string
  sessionId?: string
  state: DeliveryState
  at: number
  reason?: string
}

/** Listener checkpoint: the backfill of a connector resumes from here after a restart. */
export interface Checkpoint {
  cursor?: string
  source: SourceId
  /** Listening scope key, e.g. `o2o+at` or `group:<id>`; the `self:<corpId>:<accountId>` entry stores the learned owner open id. */
  scope: string
  lastEventAt?: number
  lastMessageId?: string
  /** Owner open id, learned from the outbound read-back; used to mark `isSelf` when parsing events. */
  selfOpenId?: string
}

/**
 * A task opened from the Vega conversation: one task maps to one session, and
 * the result is relayed back to the Vega conversation on completion. A task
 * is work the Vega conversation delegated, not a wait for a reply.
 */
export interface Task {
  /** Task session id. */
  id: string
  /** The Vega conversation that opened this task. */
  dotSessionId: string
  title: string
  /** First instruction (task description written by the model). Keeps the storage contract; never enters the timeline, activity snapshot, or relay. */
  instruction: string
  createdAt: number
  state: 'running' | 'waiting' | 'decision' | 'completed' | 'failed'
  /** Last state or activity change; may be missing on legacy tasks. */
  updatedAt?: number
  /** The most recent 50 summaries in recorded order; never the original task instruction or outbound text. */
  timeline?: Array<{
    at: number
    kind: 'created' | 'running' | 'waiting' | 'decision' | 'completed' | 'failed' | 'reply' | 'sent' | 'progress'
    text: string
  }>
  settledAt?: number
  /** Most recent task report or final result (truncated). */
  lastText?: string
}

/** Message the adapter delivers to a session. The body is already wrapped by the kernel; the adapter only adds the source marker. */
export interface OutboundMessage {
  /** Topic update for a work session: `text` is JSON holding only the messages of this target. */
  kind?: 'topic-update'
  text: string
  /**
   * One line for the collapsed row: the first line of the external body, control
   * characters removed, whitespace collapsed, cut at 60 characters. Shown only in
   * the host's collapsed notification row; never the full body.
   */
  summary: string
  meta: {
    source: SourceId
    conversationId: string
    messageId: string
    chatType: ChatType | 'event'
    senderName?: string
    sentAt: number
  }
}

export type DeliverOutcome = 'accepted' | 'queued' | 'failed'

/** `wake` (default) opens a new turn and wakes the session; `wake: false` only places the message into the model context. */
export interface DeliverOptions {
  wake?: boolean
}

/** Execution result of one external command. The adapter runs it with `shell:false`; the body never goes into arguments. */
export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

export interface SpawnHandle {
  kill(): void
}

export interface SpawnSink {
  onStdoutLine(line: string): void
  onStderrLine(line: string): void
  onExit(code: number | null, signal: string | null): void
}

export interface RunOptions {
  timeoutMs?: number
  env?: Record<string, string>
  cwd?: string
}

/**
 * What the adapter offers: storage, processes, delivery, the clock, the
 * deduplication key and the log. `src/ports.ts` implements it with the
 * services of DSH.
 */
export interface HostPorts {
  store(): Promise<RouteStore>
  run(cmd: string, args: string[], opts?: RunOptions): Promise<RunResult>
  spawn(cmd: string, args: string[], opts: RunOptions, sink: SpawnSink): SpawnHandle
  /**
   * Wake the target session from a non-user source: `accepted` when the
   * session took it, `queued` when it is busy, `failed` when it definitely did
   * not take it. A delivery that was submitted but cannot be confirmed throws;
   * it is never resent blindly.
   */
  deliver(sessionId: string, message: OutboundMessage, options?: DeliverOptions): Promise<DeliverOutcome>
  now(): number
  /** Key of the deduplication digests, at least 16 bytes, generated and persisted by the adapter. */
  secret(): Uint8Array
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>): void
}

/** The tables of the `vega` storage domain the legacy rows, the tasks, the plugin state and the bindings live in. */
export interface RouteStore {
  artifacts: KvTable<Artifact>
  watches: KvTable<Watch>
  deliveries: KvTable<Delivery>
  checkpoints: KvTable<Checkpoint>
  /** Tasks opened by the Vega conversation. */
  tasks: KvTable<Task>
  /** Plugin-level small state (e.g. the Vega conversation's session id), key → string value. */
  meta: KvTable<{ value: string }>
  /** Unified session bindings (outbound records, explicit waits, issues, merge requests). */
  bindings: KvTable<SessionBinding>
}

/** One subscription process of a connector, as the status tool lists it. `state` is absent for a row that neither retries nor failed. */
export interface ListenerRow {
  source: string
  scope: string
  ready: boolean
  restarts: number
  state?: 'ready' | 'retrying' | 'failed'
  error?: string
}

/** Read-only view for the activity panel; contains no task instructions, full quotes, or executable commands. */
export interface ActivitySnapshot {
  now: number
  dotSessionId?: string
  waiting: Array<{
    id: string; sessionId: string; source?: string; topic?: string; peer: string; sentAt: number; expiresAt: number
    paused: boolean; replyCount: number; lastReplyAt?: number; lastReply?: string
  }>
  tasks: Array<Pick<Task, 'id' | 'title' | 'state' | 'createdAt' | 'updatedAt' | 'timeline' | 'settledAt' | 'lastText'>>
  inbox: Array<{
    id: string; source?: string; kind: 'ambiguous' | 'unmatched'; sender: string; text: string; sentAt: number; sessionIds: string[]
  }>
}

/** A command on a wait. Only `deliver` takes a session, and the host validates access to it. */
export interface ActivityAction {
  action: 'pause' | 'resume' | 'close' | 'ignore' | 'deliver'
  id: string
  sessionId?: string
}

/** Input when opening a task: after creating the session, the host hands its id to the journal for registration. */
export interface TaskInput {
  sessionId: string
  title: string
  instruction: string
}

/** How long an outbound record counts, in ms. The same value is the default TTL of a binding in the kernel. */
export const DEFAULT_ARTIFACT_TTL_MS = 24 * 3600_000
/** How far an event may lag the checkpoint before it counts as stale, in ms. */
export const DEFAULT_STALE_AFTER_MS = 48 * 3600_000
/** Listening scope for a host with an explicit configuration. */
export const DEFAULT_LISTEN: { o2o: boolean; atMe: boolean; groups: string[] } = { o2o: true, atMe: true, groups: [] }
