/**
 * Operations on the unified `bindings` table (`RouteStore.bindings`).
 *
 * Bindings are evidence for the fast model and the unit of work for
 * `vega_handoff`; nothing here interprets their content. Every function is
 * O(n) over the table (the table holds at most a few hundred rows).
 */
import { randomUUID } from 'node:crypto'
import type { KvTable } from './contracts/kv.js'
import type { BindingKind, BindingState, SessionBinding } from './contracts/sessionBinding.js'
import { BINDING_SUMMARY_MAX, DEFAULT_BINDING_TTL_MS, type SessionBindingInput } from './contracts/sessionBinding.js'
import { escapeStructured, truncate } from './contracts/text.js'

export const BINDING_ID_PREFIX = 'bind-'

/** Storage key of a binding row. */
export function bindingKey(id: string): string {
  return `bind:${id}`
}

/** States in which a binding still counts as evidence for its session. */
const LIVE_STATES: ReadonlySet<BindingState> = new Set(['open', 'paused'])

/** True when the binding is open or paused and has not expired at `now`. */
export function isBindingActive(binding: SessionBinding, now: number): boolean {
  return LIVE_STATES.has(binding.state) && binding.expiresAt > now
}

export interface BindingFilter {
  sessionId?: string
  partition?: string
  connector?: string
  /** Restrict to these states. When omitted, only open/paused rows that have not expired at `now` (default: no expiry) are returned. */
  states?: BindingState[]
  threadId?: string
  /** Binding kind, e.g. `merge_request`. */
  kind?: BindingKind
  /** Binding key inside its kind, e.g. the merge request reference. */
  key?: string
}

export interface RegisterResult {
  binding: SessionBinding
  /** `true` when a new row was written. */
  created: boolean
}

function matches(binding: SessionBinding, filter: BindingFilter): boolean {
  if (filter.sessionId !== undefined && binding.sessionId !== filter.sessionId) return false
  if (filter.partition !== undefined && binding.partition !== filter.partition) return false
  if (filter.connector !== undefined && binding.connector !== filter.connector) return false
  if (filter.threadId !== undefined && binding.threadId !== filter.threadId) return false
  if (filter.kind !== undefined && binding.kind !== filter.kind) return false
  if (filter.key !== undefined && binding.key !== filter.key) return false
  return true
}

/** Cleans a free-text summary: credentials redacted, single line, at most 300 code points. */
export function bindingSummary(summary: string | undefined): string | undefined {
  if (summary === undefined) return undefined
  const clean = escapeStructured(summary).replace(/\s+/g, ' ').trim()
  return clean ? truncate(clean, BINDING_SUMMARY_MAX) : undefined
}

/**
 * Registers a binding for `sessionId`.
 *
 * Idempotent for the same session: an active row with the same
 * (connector, partition, key) owned by the same session is refreshed
 * instead of duplicated. A row owned by another session is never taken
 * over; a second row is created so both sessions keep their evidence.
 */
export async function registerBinding(
  table: KvTable<SessionBinding>, sessionId: string, input: SessionBindingInput, now: number, ttlMs = DEFAULT_BINDING_TTL_MS,
): Promise<RegisterResult> {
  const summary = bindingSummary(input.summary)
  for (const [key, existing] of await table.entries()) {
    if (existing.connector === input.connector && existing.partition === input.partition && existing.key === input.key &&
      existing.sessionId === sessionId && isBindingActive(existing, now)) {
      const refreshed: SessionBinding = {
        ...existing,
        state: input.state ?? existing.state,
        summary: summary ?? existing.summary,
        threadId: input.threadId ?? existing.threadId,
        peer: input.peer ?? existing.peer,
        expiresAt: Math.max(existing.expiresAt, input.expiresAt ?? now + ttlMs),
        extra: input.extra ? { ...existing.extra, ...input.extra } : existing.extra,
      }
      if (!refreshed.peer) delete refreshed.peer
      if (!refreshed.threadId) delete refreshed.threadId
      if (!refreshed.summary) delete refreshed.summary
      if (!refreshed.extra) delete refreshed.extra
      await table.put(key, refreshed)
      return { binding: refreshed, created: false }
    }
  }
  const createdAt = input.createdAt ?? now
  const binding: SessionBinding = {
    id: `${BINDING_ID_PREFIX}${randomUUID()}`,
    sessionId,
    connector: input.connector,
    partition: input.partition,
    kind: input.kind,
    key: input.key,
    state: input.state ?? 'open',
    createdAt,
    expiresAt: input.expiresAt ?? createdAt + ttlMs,
  }
  if (input.threadId !== undefined) binding.threadId = input.threadId
  if (input.peer !== undefined) binding.peer = input.peer
  if (summary !== undefined) binding.summary = summary
  if (input.extra !== undefined) binding.extra = input.extra
  await table.put(bindingKey(binding.id), binding)
  return { binding, created: true }
}

/** Lists bindings, ordered by `createdAt` descending. */
export async function listBindings(table: KvTable<SessionBinding>, filter: BindingFilter = {}, now = 0): Promise<SessionBinding[]> {
  const rows: SessionBinding[] = []
  for (const [, binding] of await table.entries()) {
    if (!matches(binding, filter)) continue
    if (filter.states) { if (!filter.states.includes(binding.state)) continue }
    else if (!isBindingActive(binding, now)) continue
    rows.push(binding)
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt)
}

/** Moves every active binding of `fromSessionId` to `toSessionId`. Returns the number moved. */
export async function transferBindings(table: KvTable<SessionBinding>, fromSessionId: string, toSessionId: string, now: number): Promise<number> {
  let moved = 0
  for (const [key, binding] of await table.entries()) {
    if (binding.sessionId !== fromSessionId || !isBindingActive(binding, now)) continue
    await table.put(key, { ...binding, sessionId: toSessionId })
    moved++
  }
  return moved
}

/** Marks active rows whose `expiresAt` has passed as `expired`. Returns the number swept. */
export async function sweepBindings(table: KvTable<SessionBinding>, now: number): Promise<number> {
  let swept = 0
  for (const [key, binding] of await table.entries()) {
    if (!LIVE_STATES.has(binding.state) || binding.expiresAt > now) continue
    await table.put(key, { ...binding, state: 'expired' })
    swept++
  }
  return swept
}

/**
 * Settles the waits of a session that an answer reached: the open
 * `outbound_message` and `expectation` rows of `sessionId` that name the
 * thread of the answer, or its sender, become `closed` and count the answer.
 * A paused wait is left alone: the owner stopped following it. Returns the
 * number of rows settled. Complexity O(n) over the table.
 */
export async function settleReplies(
  table: KvTable<SessionBinding>, sessionId: string, answer: { threadId?: string; sender: readonly string[] }, at: number,
): Promise<number> {
  if (answer.threadId === undefined && !answer.sender.length) return 0
  const senders = new Set(answer.sender.filter(Boolean))
  let settled = 0
  for (const [key, binding] of await table.entries()) {
    if (binding.sessionId !== sessionId || binding.state !== 'open' || binding.expiresAt <= at) continue
    if (binding.kind !== 'outbound_message' && binding.kind !== 'expectation') continue
    const byThread = answer.threadId !== undefined && binding.threadId === answer.threadId
    const bySender = binding.peer !== undefined && senders.has(binding.peer)
    if (!byThread && !bySender) continue
    const extra = { ...binding.extra, answerCount: (typeof binding.extra?.answerCount === 'number' ? binding.extra.answerCount : 0) + 1 }
    await table.put(key, { ...binding, state: 'closed', extra })
    settled++
  }
  return settled
}

/** Updates the state of one binding. Returns the updated row, or `undefined` when it does not exist. */
export async function setBindingState(table: KvTable<SessionBinding>, id: string, state: BindingState): Promise<SessionBinding | undefined> {
  for (const [key, binding] of await table.entries()) {
    if (binding.id !== id) continue
    const updated = { ...binding, state }
    await table.put(key, updated)
    return updated
  }
  return undefined
}

/** Compact evidence row handed to the fast model with a candidate session's topic card. */
export interface BindingEvidence {
  kind: SessionBinding['kind']
  connector: string
  key: string
  peer?: string
  summary?: string
  threadId?: string
  state: BindingState
}

/** Projects bindings onto the evidence shape used by topic cards. */
export function bindingEvidence(bindings: readonly SessionBinding[]): BindingEvidence[] {
  return bindings.map(binding => ({
    kind: binding.kind,
    connector: binding.connector,
    key: binding.key,
    state: binding.state,
    ...(binding.peer !== undefined ? { peer: binding.peer } : {}),
    ...(binding.summary !== undefined ? { summary: binding.summary } : {}),
    ...(binding.threadId !== undefined ? { threadId: binding.threadId } : {}),
  }))
}
