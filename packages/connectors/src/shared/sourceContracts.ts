/**
 * Contracts of the source layer the built-in connectors were built on: the
 * inbound event a listener normalizes, the outbound record a read-back
 * confirms, the checkpoints a backfill resumes from, and the listen scopes a
 * subscription is planned from.
 *
 * They lived in the kernel while the legacy router existed. The unified
 * pipeline needs none of them, so they belong to the connectors that still
 * use them. The kernel imports nothing from here.
 */
import type { Delivery, KvTable, RunOptions, RunResult, SessionBinding, SpawnHandle, SpawnSink } from '@vega/core'

/** Source identifier: the id of a connector, or any id a host registers. */
export type SourceId = 'dingtalk' | (string & {})

/** What a source got back for one record it emitted. */
export type SourceAck = 'processed' | 'duplicate' | 'ignored' | 'uncertain' | 'failed' | 'invalid' | 'stopped'

/** Transport state of a stream. */
export type SourceState = 'ready' | 'retrying' | 'failed'

/** What a running source may do: emit records, checkpoint its position and report its transport state. */
export interface SourceContext<T = unknown> {
  readonly signal: AbortSignal
  readonly cursor?: string
  /** Waits for the processing to complete in order. On error the source must not advance past the current cursor. */
  emit(event: T, cursor?: string): Promise<SourceAck>
  /** Only for positions that produce no business event, such as the first mount or blank lines. */
  checkpoint(cursor: string): Promise<void>
  status(state: SourceState, error?: string): void
}

/** Each start gets an independent context. Returns once resources are bound; continuous subscriptions are released by `stop`. */
export interface SourceAdapter<T = unknown> {
  start(ctx: SourceContext<T>): Promise<void>
  /** Tells sources that connect on demand when local watches are paused, resumed or closed. Must not block routing. */
  watchesChanged?(): void
  stop(): Promise<void>
}

/** Dispatch credential verified by the host. The time comes from the source service and is never replaced by the local registration time. */
export interface DispatchBinding {
  label: string
  owner: string
  since: number
}

/** Chat type: direct message or group. */
export type ChatType = 'o2o' | 'group'

/** Source-agnostic inbound event: what a listener normalizes a raw message into. */
export interface InboundEvent {
  source: SourceId
  /** Source-side event id, for short-term correlation only, not a deduplication key. */
  eventId: string
  /** Source-side message id; part of the deduplication key. */
  messageId: string
  conversationId: string
  chatType: ChatType
  /** Sender id (the open id of the sender). */
  senderId: string
  senderName?: string
  /** Whether the owner sent it. Owner messages are always ignored. */
  isSelf: boolean
  isRobot?: boolean
  recalled?: boolean
  /** Time the message was sent, epoch ms. */
  sentAt: number
  text: string
  /** The message quoted by the sender. */
  quote?: {
    messageId: string
    conversationId: string
    senderId?: string
    text?: string
    sentAt?: number
  }
}

/** Which listening rule delivered the event: all direct chats, group mentions, or a whitelisted group. */
export type Rule = 'o2o' | 'at' | 'group'

/**
 * An event annotated with the rule that delivered it. The rule is stamped by
 * the listener and decides whether the event is in listening scope; when the
 * host builds an event itself it may omit the rule.
 */
export interface RoutedEvent extends InboundEvent {
  rule?: Rule
  /** Stamped only by history queries made from verified bindings and checkpoints; the original send time is preserved. */
  recovered?: true
  /** For index display only; never infers a group name from the group id and does no extra lookups. */
  groupName?: string
  /** Stamped on an ordinary group message of a group the owner listed: it enters Vega like a mention, whatever it says. */
  whitelisted?: true
}

/** Outbound credential: an object a session sent out that the source side can reference. */
export interface Artifact {
  /** Outbound id, unique within the source. */
  id: string
  /** Organization and account verified at the outbound confirmation (`corp:user`). Older records omit it and cannot be used for a group-wide backfill. */
  ownerProfile?: string
  sessionId: string
  source: SourceId
  chatType: ChatType
  conversationId: string
  /** Open id of the direct-message peer. */
  peerId?: string
  /** Group id (present for group chats; may equal the conversation id). */
  groupId?: string
  /** Title summary of the verified session, for the activity panel only; it takes no part in matching. */
  peerName?: string
  /** Summary of the verified outbound text, for the panel and the topic judgment of the same direct chat; never written into a relay or a log. */
  outboundSummary?: string
  sentAt: number
  expiresAt: number
  state: 'open' | 'closed' | 'expired'
  /** While paused there is no automatic matching or backfill; the original expiry is unchanged. */
  paused?: boolean
  replyCount: number
  lastReplyAt?: number
  /** Restricted display summary of the most recent reply. */
  lastReply?: string
  /** Sender id of the most recent matching reply, for the same-sender follow-up of a group. When missing, only quotes count. */
  lastReplySenderId?: string
  /** Short topic the model or the owner gave this expectation, for logs and status only. */
  topic?: string
}

/** An explicit watch: when the outbound action happened outside the host, the session declares the expectation. */
export interface Watch {
  binding?: DispatchBinding
  id: string
  sessionId: string
  source: SourceId
  /** Direct-chat peer, group id or topic keyword; at least one of them. */
  selector: { peerId?: string; groupId?: string; topic?: string; subject?: string; eventType?: string }
  partition?: string
  paused?: boolean
  replyCount?: number
  lastReplyAt?: number
  createdAt: number
  expiresAt: number
  state: 'open' | 'closed' | 'expired'
}

/** Listener checkpoint: a backfill resumes from here after a restart. */
export interface Checkpoint {
  cursor?: string
  source: SourceId
  /** Listening scope key, e.g. `o2o+at` or `group:<id>`; the `self:<corp>:<account>` entry only stores the owner open id that was learned. */
  scope: string
  lastEventAt?: number
  lastMessageId?: string
  /** Owner open id, written once it was learned from an outbound read-back, to mark the owner's own messages. */
  selfOpenId?: string
}

/** A task the Vega conversation opened: one task maps to one session, and the result travels back to the conversation. */
export interface Task {
  /** Task session id. */
  id: string
  /** The Vega conversation that opened this task. */
  dotSessionId: string
  title: string
  /** First instruction (the task description the model wrote); it never enters a timeline, an activity snapshot or a relay. */
  instruction: string
  createdAt: number
  state: 'running' | 'waiting' | 'decision' | 'completed' | 'failed'
  /** Last state or activity change; may be missing on old rows. */
  updatedAt?: number
  /** The most recent 50 summaries, in recorded order; never the instruction or an outbound text. */
  timeline?: Array<{
    at: number
    kind: 'created' | 'running' | 'waiting' | 'decision' | 'completed' | 'failed' | 'reply' | 'sent' | 'progress'
    text: string
  }>
  settledAt?: number
  /** Most recent task report or final result (truncated). */
  lastText?: string
}

/** Why an event was ignored. */
export type IgnoreReason = 'self' | 'robot' | 'recalled' | 'empty' | 'out-of-scope' | 'stale'

/** What a source layer concluded for one event. */
export type RouteDecision =
  | { kind: 'observed' }
  | { kind: 'ignore'; reason: IgnoreReason }
  | { kind: 'duplicate'; key: string }
  | { kind: 'deliver'; sessionId: string; artifactId?: string; watchId?: string; via: 'quote' | 'identity' }
  | { kind: 'unmatched'; candidates: number }
  | { kind: 'ambiguous'; sessionIds: string[] }

/** Message handed to a session. The body is already wrapped; the host only adds the source marker and delivers. */
export interface OutboundMessage {
  /** Topic update for a working session: `text` is JSON holding only the messages of this target; the host attaches a read-only hint. */
  kind?: 'topic-update'
  text: string
  /** One line for the collapsed row: the first line of the external body, control characters removed, whitespace collapsed, cut at 60 characters. */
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

/** Delivery mode: wake (default) opens a new turn and wakes the session; `wake: false` only places the message into the model context. */
export interface DeliverOptions {
  wake?: boolean
}

/** The host capabilities the source layer needs. */
export interface HostPorts {
  store(): Promise<RouteStore>
  run(cmd: string, args: string[], opts?: RunOptions): Promise<RunResult>
  spawn(cmd: string, args: string[], opts: RunOptions, sink: SpawnSink): SpawnHandle
  /**
   * Wakes the target session from a non-user source. `accepted` when the
   * session took it, `queued` when it is busy, `failed` when it definitely
   * did not take it; a delivery that was submitted but cannot be confirmed
   * throws, and it is never resent blindly.
   */
  deliver(sessionId: string, message: OutboundMessage, options?: DeliverOptions): Promise<DeliverOutcome>
  now(): number
  /** HMAC key for deduplication keys, at least 16 bytes, generated and persisted by the host. */
  secret(): Uint8Array
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>): void
}

/** The tables of the host storage the source layer reads and writes. */
export interface RouteStore {
  artifacts: KvTable<Artifact>
  watches: KvTable<Watch>
  deliveries: KvTable<Delivery>
  checkpoints: KvTable<Checkpoint>
  /** Tasks opened by the Vega conversation. */
  tasks: KvTable<Task>
  /** Plugin-level small state (e.g. the session id of the Vega conversation), key to string value. */
  meta: KvTable<{ value: string }>
  /** Unified session bindings (outbound records, explicit waits, issues, merge requests). */
  bindings: KvTable<SessionBinding>
}

/** Tunable parameters. The host exposes them as the configuration of the plugin. */
export interface VegaConfig {
  /** Whether the channel CLI is enabled. When it is disabled explicitly, the account field may be empty and event streams run in their own partitions. */
  dwsEnabled?: boolean
  /** With the CLI disabled, having no other source is allowed; the session capabilities still work. */
  allowIdle?: boolean
  /** Owner account, used to identify the messages of the owner. */
  accountId: string
  /** Organization; part of the deduplication key. */
  corpId: string
  /** Outbound credential TTL, 24 hours by default. */
  artifactTtlMs: number
  /** Follow-up window without a quote (same sender), 30 minutes by default. */
  followupWindowMs: number
  /** Retention of settled ledger entries, 7 days by default. */
  retentionMs: number
  /** Listening scope. */
  listen: {
    o2o: boolean
    atMe: boolean
    /** Whitelisted groups; each gets its own subscription and enters Vega directly. */
    groups: string[]
    /** Deny-list of direct-chat senders (display name or open id): the connector drops their messages before the ledger. */
    ignoreSenders?: string[]
    /** Managed connections are isolated per account and disable the backfill path keyed by sending credentials. */
    liveOnly?: boolean
    /** Recovery from checkpoints requires the same authorization revision; a first enablement or a scope change starts from the current position. */
    recoveryRevision?: string
  }
  /** How long an event time may lag the checkpoint before it is considered stale. */
  staleAfterMs: number
  /** Known owner open id. When the host can look it up, the listener marks the messages of the owner from the start. */
  selfOpenId?: string
  /** CLI executable: a bare name on PATH or an absolute path. */
  dwsBinary?: string
  /** Display names of direct-chat senders whose messages are only injected into the main session context, never waking it. */
  silentSenders?: string[]
}

export const DEFAULT_CONFIG: Omit<VegaConfig, 'accountId' | 'corpId'> = {
  artifactTtlMs: 24 * 3600_000,
  followupWindowMs: 30 * 60_000,
  retentionMs: 7 * 24 * 3600_000,
  listen: { o2o: true, atMe: true, groups: [] },
  staleAfterMs: 48 * 3600_000,
}

/** Status of a source layer, as a status tool shows it: counters and listener rows, never a message. */
export interface VegaStatus {
  running: boolean
  listeners: Array<{ source: SourceId; scope: string; ready: boolean; restarts: number; state?: SourceState; error?: string }>
  artifacts: { open: number; expired: number }
  deliveries: { accepted: number; uncertain: number }
  /** Session id of the Vega conversation; absent until one is designated. */
  dotSessionId?: string
  tasks: { running: number; waiting?: number; decision?: number; completed: number; failed: number }
  lastEventAt?: number
}

/** Scope key of the base process that carries direct chats and mentions. */
export const BASE_SCOPE = 'o2o+at'

/** Checkpoint key: `source:scopeKey`. */
export function checkpointKey(source: SourceId, scope: string): string {
  return `${source}:${scope}`
}

/** Lists every value of a table. O(n). */
export async function listValues<T>(table: KvTable<T>): Promise<T[]> {
  return (await table.entries()).map(([, value]) => value)
}

/** Checkpoints only move forward: earlier events from out-of-order or backfilled delivery cannot pull them back. */
export async function touchCheckpoint(
  table: KvTable<Checkpoint>, source: SourceId, scope: string, event: { sentAt: number; messageId: string },
): Promise<void> {
  const key = checkpointKey(source, scope)
  const current = await table.get(key)
  if (current && current.lastEventAt !== undefined && current.lastEventAt >= event.sentAt) return
  await table.put(key, { source, scope, lastEventAt: event.sentAt, lastMessageId: event.messageId })
}

/** Live mode claims only the records of its own account; the compatibility policy of the first version applies to the other modes. */
export function belongsToProfile(a: Artifact, profile?: string, liveOnly = false): boolean {
  if (liveOnly) return !!profile && a.ownerProfile === profile
  return profile === undefined || a.ownerProfile === undefined || a.ownerProfile === profile
}

const SUMMARY_MAX = 60

/**
 * One-line summary for a collapsed row: the first line of the text, without
 * control characters and bidirectional marks, whitespace collapsed, and cut
 * when too long. A summary is shown in a UI, so it must hold no character
 * that can change the display order.
 */
export function summarize(text: string): string {
  const firstLine = text.split(/\r?\n/)[0] ?? ''
  const cleaned = firstLine.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim()
  return cleaned.length > SUMMARY_MAX ? cleaned.slice(0, SUMMARY_MAX) + '…' : cleaned
}
