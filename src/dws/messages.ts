import type { Incoming, Profile, Reading, Rule, TextMessage } from '../types.js'

type Row = Record<string, unknown>
export function row(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// IDs go into single-value flags, including DWS's CSV-aware --msg-ids.
// Keep them opaque, without trimming, re-encoding or dropping leading zeros.
export function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
    !/^(-|null$|none$|undefined$)|[,"\s\p{Cc}\p{Cf}]/iu.test(value)
}

function id(record: Row, ...names: string[]) {
  const values = names.map(k => record[k]).filter(v => v !== undefined && v !== null && v !== '')
  const value = values[0]
  return validId(value) && values.every(v => v === value) ? value : undefined
}

const messageId = (x: Row) => id(x, 'messageId', 'openMessageId', 'message_id')
const conversationId = (x: Row) => id(x, 'conversationId', 'openConversationId', 'conversation_id')
const authorId = (x: Row) => id(x, 'senderId', 'senderOpenDingTalkId', 'senderOpenDingtalkId', 'sender_open_dingtalk_id')

function holds(array: unknown) {
  return Array.isArray(array) && array.length > 0
}

function inactive(x: Row) {
  return x.recalled === true || x.isRecalled === true || x.isDeleted === true || x.deleted === true ||
    x.revoked === true || x.isRevoked === true || x.truncated === true
}

function bot(x: Row) {
  return x.isRobot === true || x.isBot === true || /^(robot|bot|chatbot|chat_bot|dingtalk_robot)$/i.test(String(x.senderType ?? x.sender_type))
}

function self(profile: Profile, x: Row) {
  return x.isSelf === true || x.is_self === true || x.senderUserId === profile.userId ||
    x.sender_user_id === profile.userId || authorId(x) === profile.userId
}

function textual(x: Row) {
  const kind = x.messageType ?? x.msgType
  return !inactive(x) && !holds(x.resourceRefs) && !holds(x.forwarded) && !holds(x.forwardMessages) &&
    !holds(x.forward_messages) && (kind == null || /^(text|markdown)$/i.test(String(kind)))
}

const offset = 8 * 3600_000
// DWS wall times without an explicit zone use Asia/Shanghai (UTC+8 for
// contemporary dates), independent of the local machine's time zone.
function instant(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return
  const input = String(value)
  let ms: number
  if (/^\d{10}(?:\d{3})?$/.test(input)) ms = Number(input) * (input.length === 10 ? 1000 : 1)
  else {
    const match = input.match(/^(\d{4})[-/](\d\d)[-/](\d\d)[ T](\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)?$/)
    if (!match) return
    const [, y, m, d, clock, fraction, zone] = match
    const date = [y, m, d].join('-')
    const wallTime = date + 'T' + clock
    const utc = Date.parse(wallTime + 'Z')
    if (!Number.isFinite(utc) || !new Date(utc).toISOString().startsWith(wallTime)) return
    ms = Date.parse(wallTime + (fraction || '') + (zone || '+08:00'))
  }
  return Number.isSafeInteger(ms) && ms >= 1e12 && ms < 1e13 ? ms : undefined
}

function quoteKey(quote: unknown, cid: string) {
  if (!row(quote) || conversationId(quote) !== cid || inactive(quote)) return
  return messageId(quote)
}

export function eventMessage(profile: Profile, x: unknown, rule: Rule): Incoming | undefined {
  if (!row(x) || bot(x) || inactive(x) || self(profile, x)) return
  if (x.corp_id != null && x.corp_id !== profile.corpId) return
  if (rule === 'mention' && (x.at_all === true || x.atAll === true || x.is_at_all === true)) return
  const { conversation_id: cid, message_id: mid } = x
  const time = instant(x.create_time)
  const peerId = authorId(x)
  if (!validId(cid) || !validId(mid) || !time || !peerId || peerId !== x.sender_open_dingtalk_id) return
  const quoteId = quoteKey(x.quoted_message, cid)
  return {
    corpId: profile.corpId, userId: profile.userId, conversationId: cid, messageId: mid,
    rule, time, peerId, sender: typeof x.sender === 'string' ? x.sender : '',
    text: typeof x.content === 'string' ? x.content : '',
    ...(quoteId ? { quoteId } : {}),
    meta: { quoted: !!x.quoted_message, unsupported: !textual(x) }
  }
}

function records(data: Row) {
  if (!Array.isArray(data.messages) || data.success === false) throw new Error('UNVERIFIED')
  return data.messages.filter(row)
}

function earlier(x: Row, item: Incoming): TextMessage | undefined {
  const id = messageId(x)
  const time = instant(x.createTime)
  const text = x.text ?? x.content
  if (!id || id === item.messageId || !time || conversationId(x) !== item.conversationId ||
      Math.floor(time / 1000) >= Math.floor(item.time / 1000) || item.time - time > 30 * 60_000 ||
      bot(x) || !textual(x) || typeof text !== 'string' || !text.trim() ||
      typeof x.sender !== 'string' || !x.sender.trim()) return
  return { corpId: item.corpId, userId: item.userId, conversationId: item.conversationId,
    messageId: id, sender: x.sender, text, time }
}

export async function readMessage(profile: Profile, item: Incoming, history: boolean,
  query: (args: string[]) => Promise<Row>): Promise<Reading> {
  const { corpId, userId, conversationId: cid, messageId: mid, sender, time, text, peerId, meta } = item
  if (profile.corpId !== corpId || profile.userId !== userId ||
      !validId(cid) || !validId(mid) || !validId(peerId) || !instant(time)) throw new Error('INVALID')
  const current: TextMessage = { corpId, userId, conversationId: cid, messageId: mid, sender, text, time }
  const reading: Reading = { current, verified: false, history: [], gaps: [] }
  const refuse = (gap: string) => {
    reading.gaps.push(gap)
    return reading
  }

  const response = await query(['chat', '+messages-mget', '--msg-ids', mid, '--no-reactions'])
  const matches = records(response).filter(x => messageId(x) === mid)
  const detail = matches[0]
  if (matches.length !== 1 || response.complete === false || inactive(detail)) return refuse('UNVERIFIED')
  if (conversationId(detail) !== cid || authorId(detail) !== peerId ||
      instant(detail.createTime) !== time || sender && detail.sender && sender !== detail.sender) {
    return refuse('MISMATCH')
  }
  if (bot(detail) || self(profile, detail)) throw new Error('SCOPE')
  if (!textual(detail) || (row(meta) && meta.unsupported)) return refuse('UNSUPPORTED')
  if (typeof detail.text !== 'string' || !detail.text.trim()) return refuse('UNVERIFIED')
  if (detail.text !== text) {
    // An edit, an alternate rendering and an abbreviated event are not generally
    // distinguishable. Only accept a strict prefix with explicit truncation.
    const prefix = text.replace(/(?:…|\.{3})$/, '')
    if (!prefix || prefix === text || !detail.text.startsWith(prefix) || detail.updateTime) return refuse('MISMATCH')
    current.text = detail.text
    reading.gaps.push('DETAIL')
  }
  if (Buffer.byteLength(current.text) > 32 * 1024) return refuse('LIMIT')
  // Keep the reference stable when a user deselects all context. Never copy
  // embedded quote text; only the scoped history can supply that body.
  const quote = quoteKey(detail.quotedMessage, cid)
  const conflict = (item.quoteId && quote && quote !== item.quoteId) ||
    (row(meta) && meta.quoted && !item.quoteId) || (detail.quotedMessage && !quote)
  const wanted = conflict ? undefined : quote ?? item.quoteId
  if (wanted && wanted !== mid && validId(wanted)) current.quoteId = wanted
  reading.verified = true
  if (!history) return reading

  const anchor = new Date(time + offset).toISOString().slice(0, 19).replace('T', ' ')
  const target = item.rule === 'direct' ? ['--open-dingtalk-id', peerId] : ['--conversation-id', cid]
  let page
  try {
    page = records(await query(['chat', 'message', 'list', ...target,
      '--time', anchor, '--direction', 'older', '--limit', '11']))
  } catch (err) {
    if (err instanceof Error && err.message === 'AUTH') throw err
    return refuse('PARTIAL')
  }
  const candidates = new Map<string, TextMessage>()
  let partial = !!conflict
  for (const x of page) {
    const message = earlier(x, item)
    if (!message) {
      if (messageId(x) !== mid) partial = true
      continue
    }
    candidates.set(message.messageId, message)
  }
  const rows = [...candidates.values()].sort((a, b) => b.time - a.time)
  const quoted = wanted && candidates.get(wanted)
  if (wanted && !quoted) partial = true
  let bytes = 0
  for (const entry of quoted ? [quoted, ...rows.filter(m => m !== quoted)] : rows) {
    const size = Buffer.byteLength(entry.text)
    if (reading.history.length >= 10 || bytes + size > 16 * 1024) {
      partial = true
      continue
    }
    bytes += size
    reading.history.push(entry)
  }
  reading.history.sort((a, b) => a.time - b.time)
  if (partial) reading.gaps.push('PARTIAL')
  return reading
}
