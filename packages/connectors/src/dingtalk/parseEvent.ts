import type { RoutedEvent, Rule } from '../shared/sourceContracts.js'
import { parseInstant } from '@vega/core'
import { isValidId } from './args.js'

/**
 * Parses one line of `dws event consume --flatten -f ndjson` into a source-agnostic inbound event.
 *
 * The field set has been verified against `event schema --flatten` of local dws v1.0.61
 * (see the probe report):
 * `type, event_id, event_time, timestamp, subscribe_id, conversation_id, message_id, content,
 * sender, sender_open_dingtalk_id, create_time, quoted_message?, forward_messages?`.
 * Fields such as `at_all / is_robot / corp_id / msg_type` do not exist; checks on them are merely "use if present".
 *
 * Validation principle (migrated from phase 1 `dws/messages.ts:155-177`): missing fields, conflicting
 * identifiers, and quotes whose attribution cannot be proven are all skipped, never replaced by nicknames
 * or times. Robot, recalled, and self messages do not interrupt parsing; they are handed to ingest with
 * flags so it can ignore them by reason, keeping all inbound messages on the same ledger path.
 */

/** DWS event keys for the listen rules. */
export const EVENT_KEYS: Record<Rule, string> = {
  o2o: 'user_im_message_receive_o2o_all',
  at: 'user_im_message_receive_at',
  group: 'user_im_message_receive_group',
}

export interface EventContext {
  corpId: string
  /** Self open ID. `undefined` until learned from outbound read-back, in which case no self filtering is applied. */
  selfOpenId?: string
  /** Which rule should deliver this event. */
  rule: Rule
  /** Group ID bound to the group listener process (`group` rule only). */
  groupId?: string
  /** Ready subscriptions: event key → subscribe_id. */
  subscriptions?: ReadonlyMap<string, string>
}

export type ParsedEvent = { event: RoutedEvent } | { skipped: string }

type Row = Record<string, unknown>

const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)

/** Take the first non-empty value; multiple aliases of the same identifier (snake_case / camelCase) must agree and be valid. */
function id(x: Row, ...names: string[]): string | undefined {
  const values = names.map(k => x[k]).filter(v => v !== undefined && v !== null && v !== '')
  const value = values[0]
  return isValidId(value) && values.every(v => v === value) ? value : undefined
}

function inactive(x: Row): boolean {
  return x.recalled === true || x.isRecalled === true || x.isDeleted === true || x.deleted === true ||
    x.revoked === true || x.isRevoked === true
}

function robot(x: Row): boolean {
  return x.isRobot === true || x.isBot === true || /^(robot|bot|chatbot|chat_bot|dingtalk_robot)$/i.test(String(x.senderType ?? x.sender_type))
}

/** Media descriptions may carry download location info (mediaId etc.), which is not carried out as message text. */
const MEDIA = /\[(?:图片|视频|文件|语音)消息\]\(|mediaId\s*=@|!\[[^\][\r\n]*\]\(|<img\b/i

interface QuoteView {
  messageId: string
  conversationId: string
  senderId?: string
  text?: string
  sentAt?: number
}

type QuoteResult = { quote: QuoteView } | { conflict: true } | undefined

/**
 * Quote attribution: undefined means no quote; it must be provable that the quoted message belongs
 * to the same conversation, is not recalled, has a valid ID, and is not the current message itself.
 * `messageType=reply` without a quote object is likewise treated as a conflict.
 */
function quoteOf(x: Row, cid: string, mid: string): QuoteResult {
  const present = x.quoted_message !== undefined && x.quoted_message !== null
  if (!present) return /^reply$/i.test(String(x.messageType ?? x.msg_type ?? '')) ? { conflict: true } : undefined
  const q = x.quoted_message
  if (!isRow(q)) return { conflict: true }
  const qmid = id(q, 'message_id', 'messageId')
  if (id(q, 'conversation_id', 'conversationId') !== cid || !qmid || qmid === mid || inactive(q)) return { conflict: true }
  const text = typeof q.content === 'string' && !MEDIA.test(q.content) ? q.content : undefined
  const senderId = id(q, 'sender_open_dingtalk_id', 'senderOpenDingtalkId', 'senderOpenDingTalkId')
  if (!senderId && (q.sender_open_dingtalk_id || q.senderOpenDingtalkId || q.senderOpenDingTalkId)) return { conflict: true }
  const sentAt = parseInstant(q.create_time)
  return {
    quote: {
      messageId: qmid,
      conversationId: cid,
      ...(senderId !== undefined ? { senderId } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(sentAt !== undefined ? { sentAt } : {}),
    },
  }
}

export function parseEventLine(line: string, ctx: EventContext): ParsedEvent {
  let x: unknown
  try { x = JSON.parse(line) } catch { return { skipped: 'invalid-json' } }
  if (!isRow(x)) return { skipped: 'invalid-json' }

  const type = x.type
  if (type !== EVENT_KEYS[ctx.rule]) return { skipped: 'type' }
  if (ctx.subscriptions && typeof x.subscribe_id === 'string' && ctx.subscriptions.get(type) !== x.subscribe_id) {
    return { skipped: 'subscribe' }
  }
  if (ctx.rule === 'group' && x.conversation_id !== ctx.groupId) return { skipped: 'conversation' }
  if ((x.corp_id != null && x.corp_id !== ctx.corpId) || (x.corpId != null && x.corpId !== ctx.corpId)) return { skipped: 'corp' }
  // Received via the @me rule but @-mentioning everyone: whether this specifically mentions me cannot be determined
  if (ctx.rule === 'at' && (x.at_all === true || x.atAll === true || x.is_at_all === true)) return { skipped: 'at-all' }

  const cid = id(x, 'conversation_id', 'conversationId')
  const mid = id(x, 'message_id', 'messageId')
  const senderId = id(x, 'sender_open_dingtalk_id')
  if (!cid || !mid || !senderId) return { skipped: 'ids' }

  const sentAt = parseInstant(x.create_time) ?? parseInstant(x.event_time) ?? parseInstant(x.timestamp)
  if (sentAt === undefined) return { skipped: 'time' }

  const quote = quoteOf(x, cid, mid)
  if (quote && 'conflict' in quote) return { skipped: 'quote-conflict' }
  const groupName = ctx.rule === 'o2o' ? undefined : [x.group_name, x.groupName, x.conversation_title, x.conversationTitle]
    .find((name): name is string => typeof name === 'string' && !!name.trim())

  const event: RoutedEvent = {
    source: 'dingtalk',
    eventId: typeof x.event_id === 'string' ? x.event_id : '',
    messageId: mid,
    conversationId: cid,
    chatType: ctx.rule === 'o2o' ? 'o2o' : 'group',
    senderId,
    ...(typeof x.sender === 'string' ? { senderName: x.sender } : {}),
    ...(groupName ? { groupName } : {}),
    isSelf: ctx.selfOpenId !== undefined && senderId === ctx.selfOpenId,
    ...(robot(x) ? { isRobot: true } : {}),
    ...(inactive(x) ? { recalled: true } : {}),
    sentAt,
    text: typeof x.content === 'string' ? x.content : '',
    ...(quote ? { quote: quote.quote } : {}),
    rule: ctx.rule,
  }
  return { event }
}
