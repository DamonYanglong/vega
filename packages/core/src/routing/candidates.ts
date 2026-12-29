/**
 * Candidate working sessions for one inbound batch and the local prefilter.
 *
 * The prefilter never decides a route. It ranks the sessions a fast model
 * will read: sessions bound to the event's thread, explicit expectations and
 * the recently active thread always take part; other active sessions take
 * part through their card, a known collaborator or a term overlap; dormant
 * sessions only through an identifier they share with the event. With more
 * than 30 candidates only the best 10 are shown to the model.
 */
import type { BindingEvidence } from '../bindings.js'
import { threadRouteKey } from '../contracts/pipeline.js'
import type { ThreadContextItem, VegaEvent } from '../contracts/vegaEvent.js'
import type { TopicProfile } from './profile.js'
import { buildDocFreq, clean, equiv, isUnsafeText, overlap, snippet, strongAnchor, terms } from './terms.js'

export interface TopicCandidate {
  sessionId: string
  title: string
  /** Verbatim transcript snippets, newest last. */
  excerpts: string[]
  /** Identifiers found in the transcript. */
  anchors: string[]
  profile?: TopicProfile
  bindings: BindingEvidence[]
  /** Questions the session asked and waits for. */
  expectations: Array<{ peer?: string; question: string }>
  /** Active sessions match loosely; dormant sessions only through identifiers. */
  routable: boolean
  /** Latest thread delivery timestamp (summary view and direct unit-test fixtures). */
  activeThread?: { at: number }
  /** Exact thread-to-timestamp map (`threadRouteKey(connector, threadId)` -> `at`) for thread-isolated continuity. */
  recentThreads?: Readonly<Record<string, number>>
  updatedAt: number
}

export const FULL_LIMIT = 30
export const PREFILTER = 10
const THREAD_WINDOW_MS = 4 * 3_600_000
/**
 * A one-to-one chat is one matter for longer: the session that took it in the evening is the one the chat continues
 * with the next morning. A group thread changes subject more often and keeps the short window.
 */
const DM_THREAD_WINDOW_MS = 24 * 3_600_000
const RECENT_CONTEXT = 4
const RECENT_CONTEXT_WINDOW_MS = 300_000

/** How long a thread route of this event's kind keeps a session eligible for continuity. */
export function threadWindowFor(event: VegaEvent | undefined): number {
  return event?.thread?.kind === 'dm' ? DM_THREAD_WINDOW_MS : THREAD_WINDOW_MS
}

/** Resolves thread continuity strictly for the incoming event's own connector and thread id. */
export function activeThreadFor(candidate: TopicCandidate, event: VegaEvent | undefined, now: number): { at: number } | undefined {
  if (!candidate.routable) return undefined
  const window = threadWindowFor(event)
  if (candidate.recentThreads !== undefined) {
    if (!event?.thread?.id) return undefined
    const at = candidate.recentThreads[threadRouteKey(event.origin.connector, event.thread.id)]
    return at !== undefined && at <= now + 120_000 && now - at <= window ? { at } : undefined
  }
  if (candidate.activeThread !== undefined) {
    const { at } = candidate.activeThread
    return at <= now + 120_000 && now - at <= window ? candidate.activeThread : undefined
  }
  return undefined
}

/** Text of the event the router reads: summary plus quote. */
export const saidOf = (events: readonly VegaEvent[]): string => events.map(event => `${event.summary} ${event.body.slice(0, 500)} ${event.thread?.quote?.text ?? ''}`).join(' ')

/** True when a binding of the session names the event's thread or one of its coordinates. */
export function boundToEvent(binding: BindingEvidence, event: VegaEvent): boolean {
  if (binding.threadId !== undefined && binding.threadId === event.thread?.id) return true
  if (binding.key === event.thread?.id) return true
  const coordinates = event.origin.coordinates
  const values = coordinates && typeof coordinates === 'object' ? Object.values(coordinates) : []
  return values.some(value => typeof value === 'string' && (value === binding.key || value.includes(binding.key!)))
}

const nameKeys = (name: string): string[] => {
  const key = name.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
  if (key.length < 2) return []
  return key.length >= 3 && /^\p{Script=Han}+$/u.test(key) ? [key, key.slice(-2)] : [key]
}

/** Strict: the name itself must occur in one of the texts. */
export function namedIn(name: string | undefined, texts: readonly string[]): boolean {
  const keys = nameKeys(name ?? '')
  if (!keys.length) return false
  return texts.some(text => { const eq = equiv(text); return keys.some(key => eq.includes(key)) })
}

/**
 * Checks whether the event's actor appears in the session's material or among
 * its bound collaborators. Used by the prefilter only, never as standalone evidence.
 */
export function knownPeer(name: string | undefined, texts: readonly string[], bindings: readonly BindingEvidence[]): boolean {
  return namedIn(name, [...texts, ...bindings.map(binding => binding.peer ?? '')])
}

/** A working session that may own an event nothing is bound to, with the signals that say so. */
export interface RecallCandidate {
  sessionId: string
  title: string
  goal?: string
  /** One short phrase per signal: an identifier in the message or in the thread, the sender among the session's peers, an open question to that sender. */
  why: string[]
}

/**
 * The sessions that may own an event on strong signals only: the message quotes one the session sent, the session
 * holds an open registration for the thread or the object, it took the thread recently, an identifier of the session
 * (transcript or card) occurs in the message or in the thread, the sender is one of its peers, or it waits for an
 * answer from the sender. Weak signals such as shared words are left to the model, which reads the candidates with
 * `vega_session_read` and hands the matter over with `vega_forward`. Registrations route nothing by themselves.
 */
export function recallCandidates(input: PrefilterInput, limit = 4): RecallCandidate[] {
  const { candidates, events, context, now } = input
  if (!events.length) return []
  const first = events[0]!
  const said = equiv(saidOf(events))
  const contextSaid = equiv(context.filter(item => !isUnsafeText(item.text)).map(item => item.text).join(' '))
  const sender = first.actor?.name ?? first.actor?.id
  const quoted = first.thread?.replyToId
  const scored: Array<RecallCandidate & { score: number }> = []
  for (const candidate of candidates) {
    const profile = candidate.profile
    const why: string[] = []
    // The registrations: a quoted message of the session is the strongest signal; an open registration on the thread or the object is next.
    // An open registration is the session's own claim whatever its activity; the other signals need a session that is still active.
    const open = candidate.bindings.filter(binding => binding.state === 'open')
    const quotes = quoted !== undefined && open.some(binding => binding.key === quoted)
    if (quotes) why.push('the message quotes a message the session sent')
    for (const binding of open.filter(item => boundToEvent(item, first)).slice(0, 2)) {
      why.push(binding.kind === 'outbound_message' ? `the session sent a message in this thread and awaits its answer (${binding.key})` : `the session follows ${binding.key}`)
    }
    if (!why.length && !candidate.routable) continue
    // The thread: a session that took it recently is a candidate when nothing stronger names one.
    const took = activeThreadFor(candidate, first, now) !== undefined
    if (took) why.push(`the session took this thread within the last ${first.thread?.kind === 'dm' ? 'day' : 'hours'}`)
    // Identifiers of the transcript and of the card, in the message or in the thread.
    const anchors = [...new Set([...candidate.anchors, ...(profile?.anchors ?? []), ...(profile?.tags ?? [])])]
    const identifiers = anchors.filter(anchor => {
      const key = equiv(anchor.trim())
      return strongAnchor(anchor) && (said.includes(key) || contextSaid.includes(key))
    })
    for (const anchor of identifiers.slice(0, 2)) why.push(`identifier ${anchor.trim()} ${said.includes(equiv(anchor.trim())) ? 'in the message' : 'in the thread'}`)
    // The sender among the session's peers, and the session's open questions to that sender.
    const peers = [...(profile?.peers ?? []), ...candidate.bindings.map(binding => binding.peer ?? '')]
    const peer = sender !== undefined && namedIn(sender, peers)
    if (peer) why.push(`${sender} is a peer of the session`)
    const expecting = sender === undefined ? [] : candidate.expectations.filter(item => item.peer !== undefined && namedIn(sender, [item.peer]))
    if (expecting.length) why.push(`the session waits for ${expecting.length === 1 ? 'an answer' : 'answers'} from ${sender}`)
    if (!why.length) continue
    const registered = why.some(item => item.startsWith('the session follows') || item.startsWith('the session sent'))
    scored.push({
      sessionId: candidate.sessionId,
      title: candidate.title,
      ...(profile?.goal && !isUnsafeText(profile.goal) ? { goal: snippet(profile.goal, 160) } : {}),
      why,
      score: (quotes ? 6 : 0) + identifiers.length * 3 + (expecting.length ? 2 : 0) + (peer ? 2 : 0) + (registered ? 2 : 0) + (took ? 1 : 0),
    })
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _score, ...rest }) => rest)
}

export interface PrefilterInput {
  candidates: readonly TopicCandidate[]
  events: readonly VegaEvent[]
  context: readonly ThreadContextItem[]
  /** Unix epoch ms of the newest event. */
  now: number
}

export function prefilterCandidates(input: PrefilterInput): TopicCandidate[] {
  const { candidates, events, context, now } = input
  if (!events.length) return []
  const first = events[0]!
  const direct = terms(saidOf(events))
  const said = equiv(saidOf(events))
  const safeContext = context.filter(item => !isUnsafeText(item.text))
  const contextSaid = equiv(safeContext.map(item => item.text).join(' '))
  const recentCtx = terms(safeContext.filter(item => Math.abs(now - item.at) <= RECENT_CONTEXT_WINDOW_MS).slice(-RECENT_CONTEXT).map(item => item.text).join(' '))
  const olderCtx = terms(safeContext.map(item => item.text).join(' '))
  const df = buildDocFreq(candidates.map(candidate => [candidate.title, ...candidate.excerpts, ...candidate.anchors].join(' ')))
  const total = candidates.length
  const rank = (text: string) => 6 * overlap(text, direct, df, total) + 3 * overlap(text, recentCtx, df, total) + overlap(text, olderCtx, df, total)
  const scored = candidates.map(candidate => {
    const profile = candidate.profile
    const anchors = [...candidate.anchors, ...(profile?.anchors ?? []), ...(profile?.tags.filter(strongAnchor) ?? [])]
    // An anchor never contains whitespace: what precedes the first space is a label of the source tool.
    const anchorKeys = anchors.map(anchor => { const trimmed = anchor.trim(); const cut = trimmed.indexOf(' '); return equiv(cut === -1 ? trimmed : trimmed.slice(cut + 1)) }).filter(key => key.length >= 5)
    const directAnchor = anchorKeys.some(key => said.includes(key))
    const anchorHit = directAnchor || anchorKeys.some(key => contextSaid.includes(key))
    const bound = candidate.bindings.some(binding => binding.state === 'open' && boundToEvent(binding, first))
    const activeThread = activeThreadFor(candidate, first, now) !== undefined
    const peerPool = [candidate.title, ...candidate.excerpts, ...(profile?.peers ?? []), ...candidate.expectations.map(item => item.peer ?? '')]
    const peerHit = knownPeer(first.actor?.name, peerPool, candidate.bindings) || knownPeer(first.actor?.id, peerPool, candidate.bindings)
    // Snippets that share terms with the event or the recent context, each contributing a new term.
    const snippets: string[] = []
    const snippetScore: number[] = []
    const seen = new Set<string>()
    const ranked = [...new Set(candidate.excerpts.flatMap(excerpt => excerpt.split(/[。！？；→\n]/u)).map(clean))]
      .filter(text => text && !isUnsafeText(text))
      .map(text => ({ text, score: rank(text) }))
      .sort((a, b) => b.score - a.score)
    const limit = profile ? 2 : 4
    for (const row of ranked) {
      if (!row.score || snippets.length >= limit) break
      const words = [...terms(row.text)].filter(word => direct.has(word) || recentCtx.has(word) || olderCtx.has(word))
      if (words.every(word => seen.has(word))) continue
      for (const word of words) seen.add(word)
      snippets.push(row.text)
      snippetScore.push(row.score)
    }
    if (!profile && candidate.excerpts.length) {
      const latest = snippet(candidate.excerpts.at(-1)!, 200)
      if (latest && !isUnsafeText(latest) && !snippets.some(text => text === latest || latest.includes(text))) {
        snippets.push(latest)
        snippetScore.push(0)
      }
    }
    const card = profile ? rank([...profile.tags, ...profile.aliases, ...profile.peers, ...profile.open, profile.goal].join(' ')) : 0
    const expecting = candidate.expectations.map(item => snippet(item.question)).filter(Boolean).slice(0, 4)
    const score = rank(clean(candidate.title).slice(0, 100)) + snippetScore.reduce((sum, value) => sum + value, 0) + card + (expecting.length ? 60 + rank(expecting.join(' ')) : 0) + (activeThread ? 45 : 0) + (bound ? 80 : 0) + (anchorHit ? 50 : 0) + (peerHit ? 20 : 0)
    const include = expecting.length > 0 || activeThread || directAnchor || bound || (candidate.routable && (!!profile || score > 0 || peerHit))
    return { candidate, score: include ? score : -1, include, expecting, activeThread }
  })
  const chosen = scored.filter(item => item.include).sort((a, b) => b.score - a.score || b.candidate.updatedAt - a.candidate.updatedAt)
  return (chosen.length <= FULL_LIMIT ? chosen : chosen.slice(0, PREFILTER)).map(item => item.candidate)
}
