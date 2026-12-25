/**
 * Contracts of the unified event pipeline: what a router decides and which
 * hooks a host may observe. The pipeline itself lives in `pipeline/unified.ts`.
 */
import type { ThreadContextItem, VegaEvent } from './vegaEvent.js'

export type RouteVerdict = 'update' | 'none' | 'uncertain'

/** The router's answer for one event. (`RouteDecision` is the name of the legacy router's type.) */
export interface RoutingDecision {
  /** `update`: the event advances a working session. `none`: nothing to do there. `uncertain`: the router could not decide. */
  verdict: RouteVerdict
  /** The working session for `update`. Ignored for the other verdicts. */
  sessionId?: string
  /** Verbatim substring of the event, its context or the session's material that justifies `update`. */
  evidence?: string
}

export interface RouteRequest {
  /** One debounce batch: events of the same thread, oldest first (1–8 events). */
  events: readonly VegaEvent[]
  /** Earlier messages of the same thread, oldest first, when the connector could load them. */
  context: readonly ThreadContextItem[]
  signal: AbortSignal
}

/** Decides, for every event of a batch, which working session it advances. */
export interface EventRouter {
  /** Returns one decision per event, in the same order. */
  route(request: RouteRequest): Promise<RoutingDecision[]>
}

export interface PipelineHooks {
  /** Observes every processed batch before routing. */
  index?: (events: readonly VegaEvent[], context: readonly ThreadContextItem[]) => Promise<void> | void
  /**
   * Receives every batch once it is settled: `work` reached a working
   * session, `main` went to the main session (unmatched, or refused by the
   * working session), `held` was kept back from every model. A batch whose
   * outcome is unknown is not reported.
   */
  settled?: (events: readonly VegaEvent[], outcome: 'work' | 'main' | 'held') => Promise<void> | void
}

/*
 * Storage tables of the kernel. Names are lower snake case: some hosts only
 * accept `[a-z][a-z0-9_]*` as table names.
 */
/** Delivery ledger of the pipeline. */
export const EVENT_LEDGER_TABLE = 'event_ledger'
/** Working session that last took a thread. */
export const THREAD_ROUTES_TABLE = 'thread_routes'
/** Recall cards of the working sessions. */
export const TOPIC_PROFILES_TABLE = 'topic_profiles'

export interface ThreadRoute {
  sessionId: string
  /** Unix epoch ms of the last delivery. */
  at: number
}

/**
 * Ledger state of one ingested event:
 *
 *   reserved (taken, not yet delivered) → submitting → accepted
 *                                         ↘ uncertain (demoted from submitting on a restart; never resent blindly)
 *   reserved / submitting → ignored (released, or the routing became invalid)
 *
 * A terminal state is kept for seven days and then cleaned up.
 */
export type DeliveryState = 'reserved' | 'submitting' | 'accepted' | 'uncertain' | 'ignored'

/** One row of the delivery ledger of the pipeline. */
export interface Delivery {
  /** Hex digest of HMAC(partition, connector, event id). */
  key: string
  /** Connector id. */
  source: string
  messageId: string
  conversationId: string
  partition?: string
  sessionId?: string
  state: DeliveryState
  /** Unix epoch ms of the last change. */
  at: number
  reason?: string
}

export const threadRouteKey = (connector: string, threadId: string): string => `route:${connector}:${threadId}`
