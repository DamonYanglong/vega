/**
 * `UnifiedEventPipeline`: the single ingestion path of the kernel. Every
 * connector pushes `VegaEvent`s here, whatever the channel:
 *
 *   validate → drop self events → HMAC ledger (dedupe) → debounce per key →
 *   thread context → router → deliver (`[VEGA INBOUND]`)
 *
 * Every accepted batch is routed; an `update` decision delivers to the working
 * session, anything else to the main session. An event whose text tries to
 * steer the assistant skips the model altogether and goes to the main session,
 * labelled as held back. A working session that refuses a delivery gets one
 * fallback to the main session; an unknown outcome is recorded as `uncertain`
 * and never re-sent automatically. An answer that reaches a working session
 * closes the waits that session had on its thread and on its sender.
 */
import { isVegaEvent } from '../contracts/vegaEvent.js'
import type { EventAck, ThreadContextItem, VegaEvent } from '../contracts/vegaEvent.js'
import type { ConnectorEnv, EventConnector } from '../contracts/eventConnector.js'
import type { DeliverPayload, HarnessPorts } from '../contracts/harnessPorts.js'
import type { EventRouter, PipelineHooks, RoutingDecision } from '../contracts/pipeline.js'
import { composeInboundEnvelope, isHeld } from './envelope.js'
import type { InboundInput, InboundTarget } from './envelope.js'
import { settleReplies } from '../bindings.js'
import { BINDINGS_TABLE } from '../routing/topicIndex.js'
import { recallCandidates } from '../routing/candidates.js'
import type { RecallCandidate, TopicCandidate } from '../routing/candidates.js'
import { isUnsafeEvent } from '../security/unsafe.js'
import { EVENT_LEDGER_TABLE, THREAD_ROUTES_TABLE, threadRouteKey } from '../contracts/pipeline.js'
import type { ThreadRoute } from '../contracts/pipeline.js'
import { EventLedger } from './ledger.js'
import type { Delivery } from '../contracts/pipeline.js'
import type { SessionBinding } from '../contracts/sessionBinding.js'

export interface UnifiedPipelineOptions {
  ports: Pick<HarnessPorts, 'storage' | 'sessions' | 'process' | 'now' | 'log'>
  router: EventRouter
  /** The standing main session, resolved at delivery time. */
  mainSession(): Promise<string | undefined>
  /** Looks the emitting connector up, for thread context. */
  connector?(connectorId: string): EventConnector | undefined
  /** The working sessions the router reads; when an event goes to the main session, the index names the ones that may own it in the frame. */
  candidates?(): Promise<TopicCandidate[]>
  hooks?: PipelineHooks
  /** Replaces the delivered payload; tests and hosts with their own frame use it. */
  compose?: (input: InboundInput) => DeliverPayload
  /** Upper bound of a debounce window when the event names none (default 60 s). */
  maxDebounceMs?: number
  /** Storage table of the ledger (default `event_ledger`). */
  ledgerTable?: string
}

/** How a bucket ends: by the window timer, by the max wait, or by an explicit flush. */
interface Bucket {
  events: VegaEvent[]
  timer?: NodeJS.Timeout
  wait?: NodeJS.Timeout
}

const BATCH_MAX = 8
const CONTEXT_MAX = 12
const DEFAULT_MAX_DEBOUNCE_MS = 60_000

export class UnifiedEventPipeline {
  readonly #options: UnifiedPipelineOptions
  readonly #buckets = new Map<string, Bucket>()
  readonly #keys = new Map<string, Promise<string | undefined>>()
  readonly #inflight = new Set<Promise<void>>()
  #abort = new AbortController()
  #ledger?: Promise<EventLedger>
  #ingested = 0
  #delivered = 0
  #duplicates = 0
  /** Ledger keys already handed to the session port; a fallback delivery must not mark them twice. */
  readonly #submitting = new Set<string>()

  constructor(options: UnifiedPipelineOptions) {
    this.#options = options
  }

  #env(): ConnectorEnv {
    const ports = this.#options.ports
    return { process: ports.process, config: {}, now: () => ports.now(), log: (level, message, extra) => ports.log?.(level, message, extra) }
  }

  #ledgerOf(): Promise<EventLedger> {
    if (!this.#ledger) {
      this.#ledger = this.#options.ports.storage.table<Delivery>(this.#options.ledgerTable ?? EVENT_LEDGER_TABLE).then(table => new EventLedger(table, () => this.#options.ports.storage.secret()))
    }
    return this.#ledger
  }

  /** Counts for `vega_status`. */
  stats(): { ingested: number; delivered: number; duplicates: number; pending: number } {
    let pending = 0
    for (const bucket of this.#buckets.values()) pending += bucket.events.length
    return { ingested: this.#ingested, delivered: this.#delivered, duplicates: this.#duplicates, pending }
  }

  /**
   * Receives one event. Events without a debounce window are processed before
   * returning and the delivery acknowledgement is returned; debounced events
   * are acknowledged with `processed` once they are reserved and queued.
   */
  async ingest(event: VegaEvent): Promise<EventAck> {
    if (this.#abort.signal.aborted) return 'failed'
    if (!isVegaEvent(event)) return 'ignored'
    // The owner's own messages never wake a session, whatever a connector reports.
    if (event.actor?.isSelf === true) return 'ignored'
    const ledger = await this.#ledgerOf()
    const key = await ledger.reserve(event.partition, event.origin.connector, event.id, event.thread?.id ?? '', this.#options.ports.now())
    if (key === undefined) {
      this.#duplicates++
      return 'duplicate'
    }
    this.#keys.set(`${event.origin.connector}:${event.id}`, Promise.resolve(key))
    this.#ingested++
    const windowMs = event.debounce?.windowMs ?? 0
    if (!(windowMs > 0)) return this.#process([event])
    const key2 = event.debounce?.key ?? event.id
    const bucket = this.#buckets.get(key2) ?? { events: [] }
    bucket.events.push(event)
    this.#buckets.set(key2, bucket)
    if (bucket.events.length >= BATCH_MAX) {
      await this.#drain(key2, bucket)
    } else {
      if (!bucket.timer) bucket.timer = this.#later(() => { void this.#drain(key2, bucket) }, windowMs)
      const maxWait = event.debounce?.maxWaitMs ?? this.#options.maxDebounceMs ?? DEFAULT_MAX_DEBOUNCE_MS
      if (!bucket.wait) bucket.wait = this.#later(() => { void this.#drain(key2, bucket) }, Math.max(windowMs, maxWait))
    }
    return 'processed'
  }

  #later(run: () => void, ms: number): NodeJS.Timeout {
    const timer = setTimeout(run, ms)
    timer.unref?.()
    return timer
  }

  async #drain(name: string, bucket: Bucket): Promise<void> {
    if (this.#buckets.get(name) !== bucket) return
    clearTimeout(bucket.timer)
    clearTimeout(bucket.wait)
    this.#buckets.delete(name)
    if (!bucket.events.length) return
    const work = this.#process(bucket.events).then(() => undefined, () => undefined)
    this.#inflight.add(work)
    await work
    this.#inflight.delete(work)
  }

  /** Processes every queued bucket now (shutdown, tests). */
  async flush(): Promise<void> {
    for (const [name, bucket] of [...this.#buckets.entries()]) await this.#drain(name, bucket)
    while (this.#inflight.size) await Promise.all([...this.#inflight])
  }

  async stop(): Promise<void> {
    await this.flush()
    this.#abort.abort()
  }

  /** Ledger recovery after a restart: drops reserved rows, marks interrupted deliveries uncertain, prunes old rows. */
  async recover(): Promise<{ dropped: number; uncertain: number; pruned: number }> {
    return (await this.#ledgerOf()).recover(this.#options.ports.now())
  }

  async #context(events: readonly VegaEvent[]): Promise<ThreadContextItem[]> {
    const first = events[0]!
    const connector = this.#options.connector?.(first.origin.connector)
    if (!connector?.loadThreadContext) return []
    try {
      const items = await connector.loadThreadContext(events, this.#env())
      return items.slice(-CONTEXT_MAX)
    } catch {
      this.#options.ports.log?.('warn', 'pipeline: thread context unavailable', { connector: first.origin.connector })
      return []
    }
  }

  async #keyOf(event: VegaEvent): Promise<string | undefined> {
    return this.#keys.get(`${event.origin.connector}:${event.id}`)
  }

  /** Processes a batch that shares one thread. Resolves when every event is settled. */
  async #process(events: VegaEvent[]): Promise<EventAck> {
    const { ports, hooks } = this.#options
    const ledger = await this.#ledgerOf()
    const context = await this.#context(events)
    const compose = this.#options.compose ?? composeInboundEnvelope
    try {
      await hooks?.index?.(events, context)
    } catch {
      ports.log?.('warn', 'pipeline: index hook failed')
    }
    // Steering text never reaches a working session and is never shown to a model as a request: it goes straight to the main session.
    const held = events.filter(isUnsafeEvent)
    const routed = events.filter(event => !held.includes(event))
    const acks: EventAck[] = []
    if (held.length) {
      acks.push(await this.#submit(held, context, { kind: 'main', reason: 'the text tried to steer the assistant', held: true }, compose, ledger))
    }
    if (routed.length) acks.push(...await this.#route(routed, context, compose, ledger))
    return acks[0] ?? 'processed'
  }

  /** Routes one batch that shares a thread. Resolves when every event is settled. */
  async #route(events: VegaEvent[], context: ThreadContextItem[], compose: NonNullable<UnifiedPipelineOptions['compose']>, ledger: EventLedger): Promise<EventAck[]> {
    const { ports, router } = this.#options
    let decisions: RoutingDecision[]
    try {
      decisions = await router.route({ events, context, signal: this.#abort.signal })
    } catch {
      ports.log?.('warn', 'pipeline: router failed, deferring to the main session')
      decisions = []
    }
    if (decisions.length !== events.length) decisions = events.map(() => ({ verdict: 'uncertain' }))
    const acks: EventAck[] = []
    // The frame to the main session names the sessions the index found on strong signals, so the recall does not depend on the model's memory.
    const recall = this.#options.candidates && decisions.some(decision => decision.verdict !== 'update')
      ? await this.#recall(events, context)
      : []
    // Consecutive events with the same destination travel in one message.
    let group: VegaEvent[] = []
    let target: InboundTarget | undefined
    const send = async () => {
      if (!group.length || !target) return
      const ack = await this.#submit(group, context, target, compose, ledger)
      acks.push(...group.map(() => ack))
      group = []
    }
    for (const [index, event] of events.entries()) {
      const decision = decisions[index]!
      const next: InboundTarget = decision.verdict === 'update' && decision.sessionId
        ? { kind: 'work', sessionId: decision.sessionId, ...(decision.evidence ? { evidence: decision.evidence } : {}) }
        : { kind: 'main', reason: decision.verdict === 'uncertain' ? 'routing was uncertain' : 'every event reaches the Vega conversation first', ...(recall.length ? { recall } : {}) }
      if (!target || target.kind !== next.kind || (target.kind === 'work' && next.kind === 'work' && target.sessionId !== next.sessionId)) await send()
      target = next
      group.push(event)
    }
    await send()
    return acks
  }

  /** The sessions that may own the batch; a failing index leaves the frame without the block, never without the event. */
  async #recall(events: VegaEvent[], context: ThreadContextItem[]): Promise<RecallCandidate[]> {
    const candidates = this.#options.candidates
    if (!candidates || !events.length) return []
    try {
      const now = Math.max(...events.map(event => event.timestamp))
      return recallCandidates({ candidates: await candidates(), events, context, now })
    } catch {
      this.#options.ports.log?.('warn', 'pipeline: the index did not answer, the frame names no candidate')
      return []
    }
  }

  /** Closes the waits of the session on the thread and on the senders of the events that reached it. */
  async #settleWaits(events: readonly VegaEvent[], sessionId: string): Promise<void> {
    const threadId = events[0]!.thread?.id
    const sender = events.flatMap(event => [event.actor?.name, event.actor?.id]).filter((name): name is string => typeof name === 'string' && name !== '')
    try {
      await settleReplies(await this.#options.ports.storage.table<SessionBinding>(BINDINGS_TABLE), sessionId, { ...(threadId !== undefined ? { threadId } : {}), sender }, this.#options.ports.now())
    } catch {
      this.#options.ports.log?.('warn', 'pipeline: waits of the session were not settled')
    }
  }

  /** Tells the host how a batch ended; a hook that fails changes nothing. */
  async #settled(events: readonly VegaEvent[], outcome: 'work' | 'main' | 'held'): Promise<void> {
    if (!events.length) return
    try {
      await this.#options.hooks?.settled?.(events, outcome)
    } catch {
      this.#options.ports.log?.('warn', 'pipeline: settled hook failed')
    }
  }

  /** Remembers which working session last took a thread, so the next message of that thread finds it again. */
  async #remember(events: readonly VegaEvent[], sessionId: string): Promise<void> {
    try {
      const table = await this.#options.ports.storage.table<ThreadRoute>(THREAD_ROUTES_TABLE)
      const now = this.#options.ports.now()
      for (const event of events) {
        if (!event.thread?.id) continue
        await table.put(threadRouteKey(event.origin.connector, event.thread.id), { sessionId, at: now })
      }
    } catch {
      this.#options.ports.log?.('warn', 'pipeline: thread route not recorded')
    }
  }

  /** Delivers one message and settles its events. A refused working session falls back to the main session once. */
  async #submit(events: VegaEvent[], context: ThreadContextItem[], target: InboundTarget, compose: NonNullable<UnifiedPipelineOptions['compose']>, ledger: EventLedger): Promise<EventAck> {
    const { ports } = this.#options
    const keys = (await Promise.all(events.map(event => this.#keyOf(event)))).filter((key): key is string => key !== undefined)
    const now = () => ports.now()
    const settle = (state: 'accepted' | 'uncertain' | 'ignored', reason?: string) =>
      Promise.all(keys.map(key => ledger.settle(key, state, now(), reason).catch(() => undefined)))
    const sessionId = target.kind === 'work' ? target.sessionId : await this.#options.mainSession()
    if (!sessionId) {
      await settle('ignored', 'no-main-session')
      return 'ignored'
    }
    const reason = isHeld(target) ? 'unsafe' : undefined
    // The row is marked before the host is called: a crash in between leaves it `uncertain` after the restart.
    for (const key of keys) {
      if (this.#submitting.has(key)) continue
      await ledger.markSubmitting(key, now(), sessionId)
      this.#submitting.add(key)
    }
    try {
      const outcome = await ports.sessions.deliver(sessionId, compose({ events, context, target }))
      if (outcome === 'failed') {
        // A working session that cannot take the event does not lose it: the main session gets one try.
        if (target.kind === 'work') return this.#submit(events, context, { kind: 'main', reason: 'the working session could not take the event' }, compose, ledger)
        await settle('ignored', reason ?? 'deliver-failed')
        await this.#settled(events, 'main')
        return 'failed'
      }
      await settle('accepted', reason)
      this.#delivered += events.length
      if (target.kind === 'work') {
        await this.#remember(events, sessionId)
        await this.#settleWaits(events, sessionId)
      }
      await this.#settled(events, isHeld(target) ? 'held' : target.kind)
      return 'processed'
    } catch {
      await settle('uncertain', 'deliver-unknown')
      ports.log?.('warn', 'pipeline: delivery outcome unknown', { connector: events[0]!.origin.connector })
      return 'uncertain'
    }
  }
}
