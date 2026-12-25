/**
 * The unified `SessionBinding`: one row per external object or wait that ties
 * a working session to the outside world, and the input a connector or a tool
 * hands over to have one registered.
 */

/** Binding category: what kind of external object ties a session to the outside world. */
export type BindingKind = 'outbound_message' | 'expectation' | 'issue' | 'merge_request' | 'watch'

/** Lifecycle of a binding. */
export type BindingState = 'open' | 'paused' | 'closed' | 'expired'

/**
 * Unified session binding of the `bindings` table. Every outbound record a
 * connector produces (a sent chat message, an assigned issue, a created or
 * merged merge request) and every explicit wait a session registers is
 * stored here. The router passes the bindings of a candidate session to the
 * fast model as structured evidence; it never matches on them mechanically.
 * A handoff moves every open binding of a session to the new one in a batch.
 */
export interface SessionBinding {
  /** Unique id, `bind-<uuid>`. */
  id: string
  /** Owning work session. */
  sessionId: string
  /** Connector id (or `custom` for a wait a host registered). */
  connector: string
  /** Account or workspace partition. */
  partition: string
  kind: BindingKind
  /** External entity id, e.g. a message id, an issue key or `group/project!42`. */
  key: string
  /** Conversation, group or project path; narrows the candidate set for group mentions. */
  threadId?: string
  /** Display name or id of the collaborating counterpart. */
  peer?: string
  /** Outbound summary, pending question or issue title. At most 300 code points, credentials redacted. */
  summary?: string
  state: BindingState
  /** Unix epoch ms. */
  createdAt: number
  /** Unix epoch ms; the binding is swept to `expired` afterwards. */
  expiresAt: number
  /** Connector-specific state (e.g. a merge commit sha or pipeline status). */
  extra?: Record<string, unknown>
}

/** Maximum length of `SessionBinding.summary`, in code points. */
export const BINDING_SUMMARY_MAX = 300

/** Default lifetime of a binding (24 hours), in ms. */
export const DEFAULT_BINDING_TTL_MS = 24 * 3600_000

/**
 * What a connector's `observeOutbound` or a tool returns to register a
 * binding for the session that performed the outbound action.
 */
export interface SessionBindingInput {
  connector: string
  kind: BindingKind
  key: string
  partition: string
  threadId?: string
  peer?: string
  summary?: string
  /** Initial state; defaults to `open`. */
  state?: Extract<SessionBinding['state'], 'open' | 'paused'>
  /** Unix epoch ms; defaults to the caller's `now`. */
  createdAt?: number
  /** Unix epoch ms; defaults to `createdAt + ttlMs`. */
  expiresAt?: number
  extra?: Record<string, unknown>
}
