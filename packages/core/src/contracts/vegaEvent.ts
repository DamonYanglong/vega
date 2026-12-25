/**
 * Source-agnostic event envelope.
 *
 * Connectors normalize native payloads into `VegaEvent` before anything
 * reaches the routing pipeline. The pipeline never branches on the connector
 * id; all the context a session needs travels inside the envelope, chiefly
 * the `origin` block: which connector produced the event, which original
 * CLI/MCP tool the session can call to verify or act, the exact machine
 * coordinates, and an English read-only verification hint.
 */
import { oneLine, stripUnsafeControls, truncate } from './text.js'

/** Every event that enters the kernel is routed directly through model-driven session recall. */
export type Attention = 'direct'

export type ThreadKind = 'dm' | 'group' | 'issue' | 'mr' | 'stream'

/** Who triggered the event. Events with `isSelf === true` are dropped at the entry and never wake a session. */
export interface VegaEventActor {
  id?: string
  name?: string
  isSelf?: boolean
  isBot?: boolean
}

/** An explicit quoted or replied message attached to the event. */
export interface VegaEventQuote {
  author?: string
  /** Unix epoch ms. */
  at?: number
  text: string
}

/** The conversation or external object the event belongs to. */
export interface VegaEventThread {
  id: string
  title?: string
  kind?: ThreadKind
  replyToId?: string
  quote?: VegaEventQuote
}

/** Debounce parameters. Absent for events that must pass through immediately. */
export interface VegaEventDebounce {
  key: string
  windowMs: number
  maxWaitMs?: number
}

/** Passed through verbatim to the session model so it can call the original tool. */
export interface VegaEventOrigin {
  connector: string
  /** Original CLI or MCP tool name, e.g. the command a session would run to verify the event. */
  tool?: string
  eventType?: string
  /** Exact machine coordinates as a plain JSON object. */
  coordinates: Record<string, unknown>
  /** English, read-only verification hint written by the connector. */
  toolHint?: string
}

/** Maximum length of `VegaEvent.summary`, in code points. */
export const SUMMARY_MAX_LENGTH = 120

/** Standard event envelope. Every field is plain JSON. */
export interface VegaEvent {
  /** Stable source-side event id. Together with `partition` it forms the HMAC dedupe key. */
  id: string
  /** Account or workspace partition key; prevents cross-account stream mixing. */
  partition: string
  attention: Attention
  /** When the event happened, Unix epoch ms. */
  timestamp: number
  actor?: VegaEventActor
  thread?: VegaEventThread
  debounce?: VegaEventDebounce
  /** Single plain-text line, at most 120 code points, control characters removed. */
  summary: string
  /** Full event body or structured text; key context is never truncated. */
  body: string
  origin: VegaEventOrigin
}

/** A prior message of the same thread, loaded by `EventConnector.loadThreadContext`. */
export interface ThreadContextItem {
  id: string
  /** Unix epoch ms. */
  at: number
  author?: string
  text: string
  isSelf?: boolean
}

/** Acknowledgement returned by the pipeline sink after a connector emits an event. */
export type EventAck = 'processed' | 'duplicate' | 'ignored' | 'uncertain' | 'failed'

/** Input accepted by `defineVegaEvent`; `summary` is derived from the first non-empty line of `body` when omitted. */
export type VegaEventInput = Omit<VegaEvent, 'summary'> & { summary?: string }

/**
 * Builds a normalized envelope: the summary is cleaned, single-line and
 * truncated, and the body keeps its layout minus unsafe control characters.
 *
 * Complexity: O(len(body)).
 */
export function defineVegaEvent(input: VegaEventInput): VegaEvent {
  const { summary, body, ...rest } = input
  const derived = oneLine(body.split(/\r?\n/).find(line => line.trim() !== '') ?? '')
  return {
    ...rest,
    summary: truncate(oneLine(summary ?? derived), SUMMARY_MAX_LENGTH),
    body: stripUnsafeControls(body),
  }
}

/** Type guard for data that arrived from an untrusted boundary (files, RPC, tests). */
export function isVegaEvent(value: unknown): value is VegaEvent {
  if (typeof value !== 'object' || value === null) return false
  const event = value as Record<string, unknown>
  const origin = event.origin as Record<string, unknown> | undefined
  return typeof event.id === 'string' && typeof event.partition === 'string' &&
    event.attention === 'direct' &&
    typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) &&
    typeof event.summary === 'string' && typeof event.body === 'string' &&
    typeof origin === 'object' && origin !== null && typeof origin.connector === 'string' &&
    typeof origin.coordinates === 'object' && origin.coordinates !== null
}
