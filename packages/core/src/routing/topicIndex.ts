/**
 * `TopicIndex`: what the kernel knows about every working session, built on
 * demand from what the host and the bindings table already hold.
 *
 * For the router it yields the candidate sessions with their card, their
 * verbatim excerpts, their identifiers, their bindings and the questions
 * they wait for. An active session (changed recently, card not closed) may
 * be matched through its topic; a dormant one only through an identifier.
 */
import { bindingEvidence, listBindings } from '../bindings.js'
import { THREAD_ROUTES_TABLE, threadRouteKey } from '../contracts/pipeline.js'
import type { ThreadRoute } from '../contracts/pipeline.js'
import type { HarnessPorts, LlmPort, SessionDescriptor, SessionTurnRecord } from '../contracts/harnessPorts.js'
import type { BindingEvidence, BindingFilter } from '../bindings.js'
import type { KvTable } from '../contracts/kv.js'
import type { SessionBinding } from '../contracts/sessionBinding.js'
import type { VegaEvent } from '../contracts/vegaEvent.js'
import { anchorsOfTurns } from './anchors.js'
import { boundToEvent, knownPeer } from './candidates.js'
import type { TopicCandidate } from './candidates.js'
import { buildTopicProfile, ProfileScheduler } from './profile.js'
import type { TopicProfile, TopicProfileStore } from './profile.js'
import { equiv, isUnsafeText, overlap, snippet, strongAnchor, terms } from './terms.js'

/** A repository path, with or without a merge-request or issue number. */
const REPOSITORY_PATH = /^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)+(?:[!#]\d{1,10})?$/i

export const BINDINGS_TABLE = 'bindings'
export const DEFAULT_ACTIVE_WINDOW_MS = 48 * 3_600_000
/** How long a thread stays attached to the working session that last took it. */
/** Thread routes are read back up to a day: a one-to-one chat continues the next morning, and the window is applied per kind of thread where the routes are used. */
export const THREAD_WINDOW_MS = 24 * 3_600_000
const EXCERPTS_MAX = 6
const TITLE_MAX = 80
const FIRST_SWEEP_MS = 15_000
const DEFAULT_SWEEP_MS = 180_000
const URGENT_PROFILE_TIMEOUT_MS = 8_000

/** One working session as `vega_topics` shows it. */
export interface TopicCard {
  sessionId: string
  title: string
  workspaceTitle?: string
  model?: string
  /** Changed recently and not closed: may be matched through its topic. */
  active: boolean
  closed: boolean
  updatedAt: number
  goal: string
  tags: string[]
  peers: string[]
  open: string[]
  anchors: string[]
  waits: Array<{ id: string; peer?: string; question: string; connector: string; state: SessionBinding['state']; at: number }>
  /** External objects and threads the session owns: merge requests, issues, message threads, watches. */
  bindings: BindingEvidence[]
}

export interface TopicIndexOptions {
  ports: Pick<HarnessPorts, 'storage' | 'sessions' | 'now' | 'log'> & { llm?: LlmPort }
  profiles?: TopicProfileStore
  /** Fast model id used when building recall profile cards. */
  fastModel?: string
  /** Periodic background card-refresh interval in ms (default 3 minutes). */
  sweepIntervalMs?: number
  /** Session ids that never receive events (the main session). */
  exclude?(sessionId: string): boolean
  /** A session is active while it changed within this window (default 48 h). */
  activeWindowMs?: number
  /** Turns read per session (default 24). */
  turnLimit?: number
  /** Overrides the bindings filter; the default lists bindings that are open or paused. */
  bindingFilter?: BindingFilter
}

interface SessionMaterial {
  descriptor: SessionDescriptor
  turns: SessionTurnRecord[]
  bindings: SessionBinding[]
  profile: TopicProfile | undefined
  stamp: string
  /** Latest thread delivery timestamp across all threads this session took within the window. */
  activeThread: number | undefined
  /** Exact thread-route keys (`threadRouteKey(connector, threadId)`) mapped to delivery timestamps. */
  recentThreads: Record<string, number>
}

export class TopicIndex {
  readonly #options: TopicIndexOptions
  readonly #profiles: TopicProfileStore | undefined
  readonly #scheduler = new ProfileScheduler()
  #sweeping?: Promise<void>
  readonly #timers: NodeJS.Timeout[] = []
  #stopped = false

  constructor(options: TopicIndexOptions) {
    this.#options = options
    this.#profiles = options.profiles
  }

  /** Starts periodic background recall-card refreshes when both `profiles` and `ports.llm` are present. */
  start(): void {
    this.#stopped = false
    if (!this.#profiles || !this.#options.ports.llm || this.#timers.length > 0) return
    const intervalMs = this.#options.sweepIntervalMs ?? DEFAULT_SWEEP_MS
    const first = setTimeout(() => { void this.sweep() }, FIRST_SWEEP_MS)
    const every = setInterval(() => { void this.sweep() }, intervalMs)
    first.unref?.()
    every.unref?.()
    this.#timers.push(first, every)
  }

  stop(): void {
    this.#stopped = true
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.length = 0
  }

  async #table(): Promise<KvTable<SessionBinding>> {
    return this.#options.ports.storage.table<SessionBinding>(BINDINGS_TABLE)
  }

  /** Threads the session took within `THREAD_WINDOW_MS`, both by exact route key and latest summary timestamp. */
  async #threadsOf(sessionId: string): Promise<{ latest?: number; map: Record<string, number> }> {
    const map: Record<string, number> = {}
    try {
      const table = await this.#options.ports.storage.table<ThreadRoute>(THREAD_ROUTES_TABLE)
      const now = this.#options.ports.now()
      let latest: number | undefined
      for (const [key, route] of await table.entries()) {
        if (route.sessionId === sessionId && now - route.at <= THREAD_WINDOW_MS) {
          map[key] = Math.max(map[key] ?? 0, route.at)
          latest = Math.max(latest ?? 0, route.at)
        }
      }
      return { ...(latest !== undefined ? { latest } : {}), map }
    } catch {
      return { map }
    }
  }

  #stampOf(descriptor: SessionDescriptor, turns: readonly SessionTurnRecord[]): string {
    const lastTurn = turns.at(-1)?.index ?? 0
    const lastAt = turns.at(-1)?.at ?? descriptor.updatedAt
    return `turn-${turns.length}:${lastTurn}:${lastAt}`
  }

  async #read(descriptor: SessionDescriptor, table: KvTable<SessionBinding>): Promise<SessionMaterial> {
    const { ports } = this.#options
    const [turns, bindings, profile, threads] = await Promise.all([
      ports.sessions.readTurns(descriptor.id, { limit: this.#options.turnLimit ?? 24 }).catch(() => []),
      listBindings(table, { sessionId: descriptor.id, ...this.#options.bindingFilter }, ports.now()),
      this.#profiles?.get(descriptor.id).catch(() => undefined) ?? Promise.resolve(undefined),
      this.#threadsOf(descriptor.id),
    ])
    return {
      descriptor,
      turns,
      bindings,
      profile,
      stamp: this.#stampOf(descriptor, turns),
      activeThread: threads.latest,
      recentThreads: threads.map,
    }
  }

  /** The working sessions, newest activity first. */
  async #sessions(): Promise<SessionMaterial[]> {
    const exclude = this.#options.exclude
    const table = await this.#table()
    const listed = await this.#options.ports.sessions.list().catch(() => [])
    const descriptors = listed.filter(descriptor => !descriptor.hidden && !exclude?.(descriptor.id))
    const materials = await Promise.all(descriptors.map(descriptor => this.#read(descriptor, table)))
    return materials.sort((a, b) => this.#activeAt(b) - this.#activeAt(a))
  }

  /** When the session last changed: the time the host reports, else that of its latest turn; `0` when neither is known. */
  #activeAt(material: SessionMaterial): number {
    let latestTurn = 0
    for (const turn of material.turns) if (typeof turn.at === 'number' && turn.at > latestTurn) latestTurn = turn.at
    return Math.max(material.descriptor.updatedAt > 0 ? material.descriptor.updatedAt : 0, latestTurn)
  }

  #isClosed(material: SessionMaterial): boolean {
    const { profile, stamp } = material
    return profile?.closed === true && (!profile.stamp || !material.turns.length || profile.stamp === stamp)
  }

  #title(material: SessionMaterial): string {
    const titled = material.descriptor.title?.trim()
    if (titled) return snippet(titled, TITLE_MAX)
    if (material.profile?.goal) return snippet(material.profile.goal, TITLE_MAX)
    const first = material.turns.find(turn => turn.role === 'user' && turn.text.trim())
    return first ? snippet(first.text, TITLE_MAX) : material.descriptor.id
  }

  #excerpts(material: SessionMaterial): string[] {
    const excerpts: string[] = []
    for (const turn of material.turns) {
      if (!turn.text.trim() || isUnsafeText(turn.text)) continue
      const text = snippet(turn.text)
      if (text && !excerpts.includes(text)) excerpts.push(text)
    }
    return excerpts.slice(-EXCERPTS_MAX)
  }

  #peers(material: SessionMaterial): string[] {
    return [...new Set([...(material.profile?.peers ?? []), ...material.bindings.flatMap(binding => binding.peer ? [binding.peer] : [])])]
  }

  async #buildOne(material: SessionMaterial, now: number, timeoutMs?: number): Promise<TopicProfile | undefined> {
    const llm = this.#options.ports.llm
    if (!llm || !this.#profiles || this.#stopped) return undefined
    const excerpts = this.#excerpts(material)
    const anchors = anchorsOfTurns(material.turns)
    const profile = await buildTopicProfile(llm, {
      sessionId: material.descriptor.id,
      stamp: material.stamp,
      title: this.#title(material),
      excerpts,
      anchors,
      now,
    }, {
      ...(this.#options.fastModel ? { fastModel: this.#options.fastModel } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    })
    if (profile && !this.#stopped) {
      await this.#profiles.put(profile)
      material.profile = profile
    }
    return profile
  }

  /**
   * Periodic background sweep: refreshes changed, idle working sessions within
   * the hourly rate limit and prunes cards of deleted sessions.
   */
  sweep(): Promise<void> {
    this.#sweeping ??= (async () => {
      const llm = this.#options.ports.llm
      if (!this.#profiles || !llm || this.#stopped) return
      const now = this.#options.ports.now()
      const windowMs = this.#options.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS
      const allListed = await this.#options.ports.sessions.list().catch(() => [])
      const existing = new Set(allListed.map(item => item.id))
      const materials = await this.#sessions()
      for (const material of materials) {
        if (this.#stopped) return
        const activeAt = this.#activeAt(material)
        if (!(activeAt > 0 && now - activeAt <= windowMs)) continue
        const excerpts = this.#excerpts(material)
        const anchors = anchorsOfTurns(material.turns)
        const hasContent = excerpts.length > 0 || anchors.length > 0
        if (!this.#scheduler.due({ stamp: material.stamp, activeAt, hasContent }, material.profile, now)) continue
        if (!this.#scheduler.take(now, false)) break
        await this.#buildOne(material, now)
      }
      if (existing.size > 0 && !this.#stopped) {
        await this.#profiles.prune(id => existing.has(id)).catch(() => 0)
      }
    })().finally(() => {
      this.#sweeping = undefined
    })
    return this.#sweeping
  }

  /**
   * Urgent pre-routing card refresh: builds at most one missing card for a
   * newly active session (or refreshes one stale card for a bound/known
   * collaborator) from the reserved urgent budget.
   */
  async ensureForEvents(events: readonly VegaEvent[]): Promise<void> {
    if (!this.#profiles || !this.#options.ports.llm || !events.length || this.#stopped) return
    const now = this.#options.ports.now()
    const materials = await this.#sessions()
    const windowMs = this.#options.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS
    const first = events[0]!
    const routeKey = first.thread?.id ? threadRouteKey(first.origin.connector, first.thread.id) : undefined
    let target: SessionMaterial | undefined
    for (const material of materials) {
      const activeAt = this.#activeAt(material)
      if (!(activeAt > 0 && now - activeAt <= windowMs)) continue
      const excerpts = this.#excerpts(material)
      const anchors = anchorsOfTurns(material.turns)
      if (!excerpts.length && !anchors.length) continue
      if (material.profile && material.profile.stamp !== material.stamp) {
        const evidence = bindingEvidence(material.bindings)
        const sameThread = routeKey !== undefined && material.recentThreads[routeKey] !== undefined
        const bound = evidence.some(b => b.state === 'open' && boundToEvent(b, first))
        const peerPool = [this.#title(material), ...excerpts, ...material.profile.peers]
        const peer = knownPeer(first.actor?.name, peerPool, evidence) || knownPeer(first.actor?.id, peerPool, evidence)
        if (sameThread || bound || peer) {
          target = material
          break
        }
      }
    }
    if (!target) {
      target = materials.find(material => {
        const activeAt = this.#activeAt(material)
        if (!(activeAt > 0 && now - activeAt <= windowMs) || material.profile !== undefined) return false
        return this.#excerpts(material).length > 0 || anchorsOfTurns(material.turns).length > 0
      })
    }
    if (!target || !this.#scheduler.take(now, true)) return
    await this.#buildOne(target, now, URGENT_PROFILE_TIMEOUT_MS).catch(() => undefined)
  }

  /** Candidate sessions for the router. */
  async candidates(): Promise<TopicCandidate[]> {
    const now = this.#options.ports.now()
    const windowMs = this.#options.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS
    const materials = await this.#sessions()
    return materials.map(material => {
      const { descriptor, profile } = material
      const activeAt = this.#activeAt(material)
      const closed = this.#isClosed(material)
      return {
        sessionId: descriptor.id,
        title: this.#title(material),
        excerpts: this.#excerpts(material),
        anchors: [...new Set([...anchorsOfTurns(material.turns), ...(profile?.anchors ?? [])])],
        ...(profile ? { profile } : {}),
        bindings: bindingEvidence(material.bindings),
        expectations: material.bindings
          .filter(binding => binding.kind === 'expectation')
          .map(binding => ({ ...(binding.peer ? { peer: binding.peer } : {}), question: binding.summary ?? binding.key })),
        routable: activeAt > 0 && now - activeAt <= windowMs && !closed,
        ...(material.activeThread !== undefined ? { activeThread: { at: material.activeThread } } : {}),
        recentThreads: material.recentThreads,
        updatedAt: activeAt,
      }
    })
  }

  /** Every working session with its card, for `vega_topics`. */
  async cards(): Promise<TopicCard[]> {
    const now = this.#options.ports.now()
    const windowMs = this.#options.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS
    return (await this.#sessions()).map(material => {
      const { descriptor, profile } = material
      const activeAt = this.#activeAt(material)
      const closed = this.#isClosed(material)
      return {
        sessionId: descriptor.id,
        title: this.#title(material),
        ...(descriptor.workspaceTitle ? { workspaceTitle: descriptor.workspaceTitle } : {}),
        ...(descriptor.model ? { model: descriptor.model } : {}),
        active: activeAt > 0 && now - activeAt <= windowMs && !closed,
        closed,
        updatedAt: activeAt,
        goal: profile?.goal ?? '',
        tags: [...(profile?.tags ?? [])],
        peers: this.#peers(material),
        open: [...(profile?.open ?? [])],
        anchors: [...new Set([...anchorsOfTurns(material.turns), ...(profile?.anchors ?? [])])].slice(0, 12),
        waits: material.bindings
          .filter(binding => binding.kind === 'expectation')
          .map(binding => ({ id: binding.id, ...(binding.peer ? { peer: binding.peer } : {}), question: binding.summary ?? binding.key, connector: binding.connector, state: binding.state, at: binding.createdAt })),
        bindings: bindingEvidence(material.bindings),
      }
    })
  }

  /**
   * Sessions for a query. An identifier (ticket, merge request, repository
   * path) must occur verbatim; any other query lists the sessions whose
   * material shares a term with it, best first. Without a query every session.
   */
  static search(cards: readonly TopicCard[], query: string): TopicCard[] {
    const trimmed = query.trim()
    if (!trimmed) return [...cards]
    if (strongAnchor(trimmed) || REPOSITORY_PATH.test(trimmed)) {
      const key = equiv(trimmed)
      return cards.filter(card => equiv(searchText(card)).includes(key))
    }
    const wanted = terms(trimmed)
    if (!wanted.size) return []
    return cards
      .map(card => ({ card, score: overlap(searchText(card), wanted) }))
      .filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(row => row.card)
  }
}

/** The searchable text of a card. */
function searchText(card: TopicCard): string {
  return [card.title, card.goal, ...card.tags, ...card.anchors, ...card.peers, ...card.waits.map(wait => wait.question),
    ...card.bindings.map(binding => `${binding.kind} ${binding.connector} ${binding.key} ${binding.summary ?? ''}`)].join(' ')
}
