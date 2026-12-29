/**
 * `BindingRouter`: the deterministic router of the pipeline. An event goes
 * to the working session that follows its object (an open binding), or that
 * took its thread within the last hours. Anything else goes to the main
 * session, which recalls the matching working session itself with its tools
 * and hands the matter over; that hand-over binds the object, so the next
 * event of the object comes here directly. No model is asked on the way.
 */
import type { EventRouter, RouteRequest, RoutingDecision } from '../contracts/pipeline.js'
import { activeThreadFor, boundToEvent } from './candidates.js'
import type { TopicCandidate } from './candidates.js'

export interface BindingRouterOptions {
  /** The working sessions with their bindings and thread routes; the main session is left out by the caller. */
  candidates(): Promise<TopicCandidate[]>
  now(): number
}

export class BindingRouter implements EventRouter {
  readonly #options: BindingRouterOptions

  constructor(options: BindingRouterOptions) {
    this.#options = options
  }

  async route(request: RouteRequest): Promise<RoutingDecision[]> {
    const none: RoutingDecision[] = request.events.map(() => ({ verdict: 'none' }))
    let candidates: TopicCandidate[]
    try {
      candidates = await this.#options.candidates()
    } catch {
      return none
    }
    // The session updated most recently wins when several follow the same object.
    candidates = [...candidates].sort((a, b) => b.updatedAt - a.updatedAt)
    const now = this.#options.now()
    return request.events.map(event => {
      // A session that follows the object receives its events whatever its activity: the binding is the owner's choice and expires on its own.
      const follower = candidates.find(candidate => candidate.bindings.some(binding => binding.state === 'open' && boundToEvent(binding, event)))
      if (follower) {
        const binding = follower.bindings.find(item => item.state === 'open' && boundToEvent(item, event))!
        return { verdict: 'update', sessionId: follower.sessionId, evidence: `the session follows ${binding.key}` }
      }
      // Thread continuity needs a session that may still be matched: recent and not closed (`activeThreadFor` checks).
      const taker = candidates.find(candidate => activeThreadFor(candidate, event, now) !== undefined)
      const evidence = `this session took this thread within the last ${event.thread?.kind === 'dm' ? 'day' : 'hours'}`
      return taker ? { verdict: 'update', sessionId: taker.sessionId, evidence } : { verdict: 'none' }
    })
  }
}
