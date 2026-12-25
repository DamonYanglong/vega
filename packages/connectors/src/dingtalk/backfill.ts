import type { RoutedEvent, Rule, ChatType, RouteStore, VegaConfig } from '../shared/sourceContracts.js'
import { belongsToProfile, checkpointKey, listValues, touchCheckpoint, BASE_SCOPE } from '../shared/sourceContracts.js'
import type { RunResult } from '@vega/core'
import { parseInstant } from '@vega/core'
import { isValidId, messageListArgs, RUN_OPTIONS } from './args.js'

/**
 * Backfill: after a restart, read newer messages in conversations that still have open credentials
 * according to their checkpoints, convert them into events, and hand them to ingest
 * (dedup is guaranteed by the ledger).
 *
 * The scope is deliberately narrow (migrating the phase-1 `INSTALL.md` lesson of
 * "not backfilling chats missed while offline"):
 * - Only read conversations with open credentials: one-to-one chats by the peer open ID
 *   (credentials lacking a peer ID cannot locate the conversation and are skipped),
 *   groups by conversation ID, and only if still present in the listen config;
 * - Start from the checkpoint, or when absent from the send time of the conversation's earliest
 *   open credential, clamped to `now - staleAfterMs`;
 * - Read only one page (`--limit`, default 50); when `hasMore`, the next backfill continues;
 * - Messages from self, robots, and recalled messages are dropped outright; the rest go to ingest,
 *   which dedups against the ledger before matching.
 * Any read failure is only counted; it neither interrupts other conversations nor throws.
 */

export interface BackfillDeps {
  /** Aborts reads and deliveries that have not started yet; the last message of an interrupted page is not used to advance the checkpoint. */
  signal?: AbortSignal
  ports: import('../shared/sourceContracts.js').HostPorts
  store: RouteStore
  config: Pick<VegaConfig, 'corpId' | 'accountId' | 'listen'>
  ingest: (event: RoutedEvent) => Promise<unknown>
  selfOpenId?: string
  limit?: number
  staleAfterMs?: number
  /** dws executable, defaults to `dws`. */
  binary?: string
}

export interface BackfillReport {
  /** Number of conversations read successfully. */
  conversations: number
  /** Number of events handed to ingest. */
  events: number
  /** Number of conversations that failed to read. */
  failed: number
}

type Row = Record<string, unknown>
const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)

function id(x: Row, ...names: string[]): string | undefined {
  const values = names.map(k => x[k]).filter(v => v !== undefined && v !== null && v !== '')
  const value = values[0]
  return isValidId(value) && values.every(v => v === value) ? value : undefined
}

function inactive(x: Row): boolean {
  return x.recalled === true || x.isRecalled === true || x.isDeleted === true || x.deleted === true ||
    x.revoked === true || x.isRevoked === true || x.isTruncated === true || x.is_truncated === true
}
function robot(x: Row): boolean {
  return x.isRobot === true || x.isBot === true || x.is_robot === true || x.is_bot === true ||
    /^(robot|bot|chatbot|chat_bot)$/i.test(String(x.senderType ?? x.sender_type))
}
const MEDIA = /\[(?:图片|视频|文件|语音)消息\]\(|mediaId\s*=@|!\[[^\][\r\n]*\]\(|<img\b/i

interface Target {
  scope: string
  rule: Rule
  chatType: ChatType
  target: { group: string } | { openDingtalkId: string }
  /** Starting time when no checkpoint exists: the send time of the conversation's earliest open credential. */
  from: number
}

/** Find the conversations that need backfilling. O(n), where n is the number of outbound credentials. */
async function planBackfill(store: RouteStore, listen: VegaConfig['listen'], now: number, profile: string): Promise<Target[]> {
  const artifacts = (await listValues(store.artifacts))
    .filter(a => belongsToProfile(a, profile) && a.source === 'dingtalk' && a.state === 'open' && !a.paused && a.expiresAt > now)
  const peers = new Map<string, number>()
  const groups = new Map<string, number>()
  for (const a of artifacts) {
    if (a.chatType === 'o2o' && listen.o2o && a.peerId !== undefined) {
      peers.set(a.peerId, Math.min(peers.get(a.peerId) ?? Infinity, a.sentAt))
    } else if (a.chatType === 'group' && listen.groups.includes(a.conversationId)) {
      groups.set(a.conversationId, Math.min(groups.get(a.conversationId) ?? Infinity, a.sentAt))
    }
  }
  const targets: Target[] = []
  for (const [peer, from] of peers) targets.push({ scope: BASE_SCOPE, rule: 'o2o', chatType: 'o2o', target: { openDingtalkId: peer }, from })
  for (const [group, from] of groups) targets.push({ scope: `group:${group}`, rule: 'group', chatType: 'group', target: { group }, from })
  for (const t of targets) {
    const checkpoint = await store.checkpoints.get(checkpointKey('dingtalk', t.scope))
    if (checkpoint?.lastEventAt !== undefined) t.from = checkpoint.lastEventAt
  }
  return targets
}

interface Converted {
  event?: RoutedEvent
  /** This message's time and ID within the page: used to advance the checkpoint whether or not it converts into an event. */
  sentAt?: number
  id?: string
}

/** History message (camelCase) → event. Self / robot / recalled / invalid-ID messages only advance the checkpoint and produce no event. */
export function convert(row: Row, ctx: { rule: Rule; chatType: ChatType; accountId: string; selfOpenId?: string }): Converted {
  const mid = id(row, 'messageId', 'openMessageId')
  const sentAt = parseInstant(row.createTime)
  if (!mid || sentAt === undefined) return {}
  const cid = id(row, 'conversationId', 'openConversationId')
  const sender = id(row, 'senderOpenDingTalkId')
  if (!cid || !sender || inactive(row) || robot(row)) return { sentAt, id: mid }
  const userId = row.senderUserId ?? row.sender_user_id
  const self = row.isSelf === true || row.is_self === true || userId === ctx.accountId ||
    (ctx.selfOpenId !== undefined && sender === ctx.selfOpenId)
  if (self) return { sentAt, id: mid }

  let quote: RoutedEvent['quote']
  const q = isRow(row.quotedMessage) ? row.quotedMessage : isRow(row.quoted_message) ? row.quoted_message : undefined
  if (q) {
    const qid = id(q, 'messageId', 'openMessageId')
    const text = typeof q.text === 'string' && !MEDIA.test(q.text) ? q.text : typeof q.content === 'string' && !MEDIA.test(q.content) ? q.content : undefined
    const qSender = id(q, 'senderOpenDingTalkId', 'sender_open_dingtalk_id')
    const qTime = parseInstant(q.createTime)
    // When quote attribution cannot be proven, drop the quote and treat it as no quote (better to miss a match than carry a wrong quote)
    if (qid && qid !== mid && id(q, 'conversationId', 'openConversationId') === cid && !inactive(q)) {
      quote = { messageId: qid, conversationId: cid, ...(qSender ? { senderId: qSender } : {}), ...(text !== undefined ? { text } : {}), ...(qTime !== undefined ? { sentAt: qTime } : {}) }
    }
  }
  return {
    sentAt, id: mid,
    event: {
      source: 'dingtalk', eventId: `backfill:${mid}`, messageId: mid, conversationId: cid, chatType: ctx.chatType,
      senderId: sender, ...(typeof row.sender === 'string' ? { senderName: row.sender } : {}), isSelf: false,
      sentAt, text: typeof row.text === 'string' ? row.text : typeof row.content === 'string' ? row.content : '',
      ...(quote ? { quote } : {}), rule: ctx.rule,
    },
  }
}

export async function backfill(deps: BackfillDeps, now: number): Promise<BackfillReport> {
  const report: BackfillReport = { conversations: 0, events: 0, failed: 0 }
  const profile = `${deps.config.corpId}:${deps.config.accountId}`
  const staleAfterMs = deps.staleAfterMs ?? 48 * 3600_000
  const limit = deps.limit ?? 50
  const targets = await planBackfill(deps.store, deps.config.listen, now, profile)

  for (const t of targets) {
    if (deps.signal?.aborted) break
    // The start point is never earlier than now - staleAfterMs: earlier events would be ignored by ingest as stale anyway
    const anchor = Math.max(t.from, now - staleAfterMs)
    let result: RunResult
    try {
      result = await deps.ports.run(deps.binary ?? 'dws', messageListArgs(t.target, anchor, 'newer', limit, profile), RUN_OPTIONS)
    } catch { report.failed++; continue }
    if (deps.signal?.aborted) break
    if (result.code !== 0) { report.failed++; continue }
    let data: unknown
    try { data = JSON.parse(result.stdout) } catch { report.failed++; continue }
    // The `message list` message array lives at the top level in `messages[]`; some variants put it in `result.messages` — both are accepted
    if (!isRow(data) || data.success === false) { report.failed++; continue }
    const list = Array.isArray(data.messages) ? data.messages : isRow(data.result) && Array.isArray(data.result.messages) ? data.result.messages : undefined
    if (!list) { report.failed++; continue }
    report.conversations++

    const converted = list.filter(isRow)
      .map(row => convert(row, { rule: t.rule, chatType: t.chatType, accountId: deps.config.accountId, selfOpenId: deps.selfOpenId }))
      .filter((c): c is Converted & { sentAt: number; id: string } => c.sentAt !== undefined && c.id !== undefined)
      .sort((a, b) => a.sentAt - b.sentAt)
    for (const c of converted) {
      if (deps.signal?.aborted) return report
      if (!c.event) continue
      try { await deps.ingest(c.event); report.events++ } catch { /* ingest does not throw by itself; if it ever does, the remaining messages are unaffected */ }
    }
    if (deps.signal?.aborted) break
    const latest = converted.at(-1)
    if (latest) await touchCheckpoint(deps.store.checkpoints, 'dingtalk', t.scope, { sentAt: latest.sentAt, messageId: latest.id })
  }
  return report
}
