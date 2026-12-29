import type { EventRouter, RouteRequest, RoutingDecision } from '../contracts/pipeline.js'

/**
 * Every event reaches the Vega conversation first. The frame it receives names the working sessions the index found
 * on strong signals (a quoted message, a registration, a thread route, an identifier, a peer, an open question), and
 * the conversation hands the matter over with `vega_forward`. Nothing reaches a working session without that
 * decision: registrations and thread routes feed the signals, they route nothing by themselves.
 */
export class VegaFirstRouter implements EventRouter {
  route(request: RouteRequest): Promise<RoutingDecision[]> {
    return Promise.resolve(request.events.map(() => ({ verdict: 'none' as const })))
  }
}
