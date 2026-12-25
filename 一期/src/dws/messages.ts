import { createHash } from 'node:crypto'
import type { Incoming, MessageKey, Profile, Reading, Rule, TextMessage } from '../types.js'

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

// DWS may hoist resource references from deep within a reply chain.
// Permit only references proven to belong to a different quoted message.
// Never use download metadata to issue commands or to recover text.
function quotedResource(x: Row, ref: unknown) {
  if (!row(ref) || !validId(ref.resourceId) || !row(ref.download) ||
      !row(ref.download.arguments) || typeof x.content !== 'string' ||
      x.content.includes(ref.resourceId) || x.content !== x.text) return false
  const args = ref.download.arguments
  const cid = conversationId(x)
  const owner = args['message-id']
  if (!cid || args['open-conversation-id'] !== cid || !validId(owner) ||
      owner === messageId(x) || args['resource-id'] !== ref.resourceId) return false
  let quoted = x.quotedMessage
  for (let n=0; n<12 && row(quoted); n++) {
    if (conversationId(quoted) !== cid || inactive(quoted)) return false
    if (messageId(quoted) === owner)
      return typeof quoted.content === 'string' && quoted.content.includes(ref.resourceId)
    quoted = quoted.quotedMessage
  }
  return false
}

const hasMedia = (s: unknown) => typeof s === 'string' &&
  /\[(?:图片|视频|文件|语音)消息\]\(|mediaId\s*=@|!\[[^\][\r\n]*\]\(|<img\b/i.test(s)

function textual(x: Row, allowRich = false) {
  const kind = x.messageType ?? x.msgType
  if (hasMedia(x.text) || hasMedia(x.content)) return false
  if (x.messageType != null && x.msgType != null && x.messageType !== x.msgType) return false
  if (kind != null && typeof kind !== 'string') return false
  if (x.text === '[加密消息，无法解码]' || x.content === '[加密消息，无法解码]') return false
  if (kind?.toLowerCase() === 'reply' && !row(x.quotedMessage) && !row(x.quoted_message)) return false
  if (x.resourceRefs != null && !Array.isArray(x.resourceRefs)) return false
  if (Array.isArray(x.resourceRefs) && x.resourceRefs.length &&
      (kind !== 'reply' || !x.resourceRefs.every(ref => quotedResource(x,ref)))) return false
  // 仅单次回信允许无资源、无呈现差异的富文本。只核对文本，不展开内容或访问资源。
  const plainRich = allowRich && kind === 'richText' && typeof x.text === 'string' && x.text === x.content
  return !inactive(x) && !holds(x.forwarded) && !holds(x.forwardMessages) &&
    !holds(x.forward_messages) && (plainRich || kind == null || /^(text|markdown|reply)$/i.test(String(kind)))
}

// 事件可缺资源清单，详情必须有。只核对下载参数的归属，永远不执行其中的命令。
function imageText(x: Row, pushed = false) {
  const raw = pushed ? x.content : x.text
  const kinds = [x.messageType,x.msgType,x.message_type,x.msg_type].filter(v => v != null)
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 32 * 1024 ||
      x.text !== undefined && x.text !== raw || x.content !== undefined && x.content !== raw ||
      !pushed && !kinds.length || kinds.some(k => k !== 'richText') ||
      [x.forwarded,x.forwardMessages,x.forward_messages].some(v => v != null && (!Array.isArray(v) || v.length)) ||
      x.isForwarded || x.is_forwarded || x.isTruncated || x.is_truncated ||
      x.updateTime || x.update_time || x.isEdited || x.is_edited || x.edited || x.is_recalled || x.is_deleted ||
      x.resourceRefs !== undefined && x.resource_refs !== undefined) return
  const refs = x.resourceRefs !== undefined ? x.resourceRefs : x.resource_refs
  const pattern = /\[图片消息\]\(mediaId=(@[\w-]+)\)/g
  const ids = new Set<string>()
  for (const [,id] of raw.matchAll(pattern)) {
    if (!validId(id) || ids.has(id)) return
    ids.add(id)
  }
  if (!ids.size) return
  const prose = raw.replace(pattern,'')
  if (!/[^\s\p{Cf}\p{Cc}]/u.test(prose) || hasMedia(prose) || prose.includes('[加密消息，无法解码]')) return
  for (const id of ids) if (prose.includes(id)) return
  if (!pushed || refs !== undefined) {
    if (!Array.isArray(refs) || refs.length !== ids.size) return
    for (const ref of refs) {
      if (!row(ref) || ref.type !== 'mediaId' || !validId(ref.resourceId) || !ids.delete(ref.resourceId) ||
          !row(ref.download) || !row(ref.download.arguments)) return
      const args = ref.download.arguments
      if (args.type !== 'mediaId' || args['open-conversation-id'] !== conversationId(x) ||
          args['message-id'] !== messageId(x) || args['resource-id'] !== ref.resourceId) return
    }
  }
  return { mediaDigest:createHash('sha256').update(raw).digest('hex'), text:raw.replace(pattern,'[图片未读取]') }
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

// undefined 表示未引用，null 表示有引用但无法证明其归属。两者不可互换。
function quoteKey(message: Row, cid: string, mid: string): string | undefined | null {
  let key: string | undefined
  for (const quote of [message.quoted_message, message.quotedMessage]) {
    if (quote == null) continue
    if (!row(quote) || conversationId(quote) !== cid || inactive(quote)) return null
    const qid = messageId(quote)
    if (!qid || qid === mid || key && key !== qid) return null
    key = qid
  }
  if (!key && /^reply$/i.test(String(message.messageType ?? message.msgType))) return null
  return key
}

export function eventMessage(profile: Profile, x: unknown, rule: Rule): Incoming | undefined {
  if (!row(x) || bot(x) || inactive(x) || self(profile, x)) return
  if (x.corp_id != null && x.corp_id !== profile.corpId) return
  if (rule === 'mention' && (x.at_all === true || x.atAll === true || x.is_at_all === true)) return
  const { conversation_id: cid, message_id: mid } = x
  const time = instant(x.create_time)
  const peerId = authorId(x)
  if (!validId(cid) || !validId(mid) || conversationId(x) !== cid || messageId(x) !== mid ||
      !time || !peerId || peerId !== x.sender_open_dingtalk_id) return
  const quoteId = quoteKey(x, cid, mid)
  const rich = (x.messageType ?? x.msgType) === 'richText'
  const media = hasMedia(x.content) || hasMedia(x.text)
  const image = media && rule === 'direct' ? imageText(x,true) : undefined
  return {
    corpId: profile.corpId, userId: profile.userId, conversationId: cid, messageId: mid,
    rule, time, peerId, sender: typeof x.sender === 'string' ? x.sender : '',
    // 未核实前不把媒体 ID、链接或正文暴露给收件预览。
    text: !media && typeof x.content === 'string' ? x.content : '',
    ...(image ? { mediaDigest:image.mediaDigest } : {}),
    ...(quoteId ? { quoteId } : {}),
    meta: { quoted: quoteId !== undefined, unsupported: media ? !image : !textual(x,true), ...(rich ? { rich } : {}) }
  }
}

function records(data: Row) {
  if (!Array.isArray(data.messages) || data.success === false) throw new Error('UNVERIFIED')
  return data.messages.filter(row)
}

// A user-initiated, single page read for an explicitly subscribed group.
// Pass through the same checks and independent mget as a pushed event.
export function recentGroup(profile: Profile, group: string, data: Row): Incoming[] {
  const incoming: Incoming[] = []
  for (const message of records(data).slice(0, 3)) {
    if (conversationId(message) !== group || self(profile,message) || bot(message) || !textual(message)) continue
    const item = eventMessage(profile, {
      conversation_id: group, message_id: messageId(message), sender: message.sender,
      sender_open_dingtalk_id: authorId(message), create_time: message.createTime,
      content: message.text ?? message.content, quoted_message: message.quotedMessage
    }, 'group')
    if (item) incoming.push({...item, fromRecent:true})
  }
  return incoming.sort((a,b)=>a.time-b.time)
}

function earlier(x: Row, item: Incoming, quoted = false): TextMessage | undefined {
  const id = messageId(x)
  const time = instant(x.createTime)
  const text = x.text ?? x.content
  if (!id || id === item.messageId || !time || conversationId(x) !== item.conversationId ||
      Math.floor(time / 1000) >= Math.floor(item.time / 1000) || !quoted && item.time - time > 30 * 60_000 ||
      bot(x) || !textual(x) || typeof text !== 'string' || !text.trim() ||
      typeof x.sender !== 'string' || !x.sender.trim()) return
  return { corpId: item.corpId, userId: item.userId, conversationId: item.conversationId,
    messageId: id, sender: x.sender, text, time }
}

type Query = (args: string[]) => Promise<Row>

async function lookup(profile: Profile, key: MessageKey, peerId: string | undefined, query: Query) {
  const { corpId, userId, conversationId: cid, messageId: mid } = key
  if (profile.corpId !== corpId || profile.userId !== userId ||
      !validId(cid) || !validId(mid) || !validId(peerId)) throw new Error('INVALID')
  const response = await query(['chat', '+messages-mget', '--msg-ids', mid, '--no-reactions'])
  const matches = records(response).filter(x => messageId(x) === mid)
  if (matches.length === 1 && response.complete !== false && !inactive(matches[0])) return matches[0]
}

function verify(profile: Profile, item: Incoming, detail: Row | undefined, reply: boolean): Reading {
  const { corpId, userId, conversationId: cid, messageId: mid, sender, time, text, peerId, meta } = item
  const media = item.mediaDigest !== undefined || hasMedia(text) || hasMedia(detail?.text) || hasMedia(detail?.content)
  const current: TextMessage = { corpId, userId, conversationId: cid, messageId: mid, sender, text:media?'':text, time }
  const reading: Reading = { current, verified: false, history: [], gaps: [] }
  const refuse = (gap: string) => {
    reading.gaps.push(gap)
    return reading
  }

  if (!detail) return refuse('UNVERIFIED')
  if (conversationId(detail) !== cid || authorId(detail) !== peerId ||
      instant(detail.createTime) !== time || sender && detail.sender && sender !== detail.sender) {
    return refuse('MISMATCH')
  }
  if (bot(detail) || self(profile, detail)) throw new Error('SCOPE')
  const quote = quoteKey(detail, cid, mid)
  if (quote === null || item.quoteId !== undefined &&
      (!validId(item.quoteId) || item.quoteId === mid || quote && quote !== item.quoteId) ||
      row(meta) && meta.quoted && !item.quoteId) reading.quoteConflict = true
  const allowRich = reply === true && item.rule === 'direct'
  if (row(meta) && (meta.unsupported || meta.rich && !allowRich)) return refuse('UNSUPPORTED')
  if (media) {
    const image = allowRich && !reading.quoteConflict && !item.fromRecent && imageText(detail)
    if (!image) return refuse('UNSUPPORTED')
    // 现场事件只有原文摘要；重启恢复后的正文已经过替换，需同时比对摘要，防止同文换图。
    if (item.mediaDigest !== undefined
      ? item.mediaDigest !== image.mediaDigest || text !== '' && text !== image.text
      : text !== detail.text) return refuse('MISMATCH')
    Object.assign(current,image)
  } else if (!textual(detail, allowRich)) return refuse('UNSUPPORTED')
  else if (typeof detail.text !== 'string' || !detail.text.trim()) return refuse('UNVERIFIED')
  else if (detail.text !== text) {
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
  const wanted = quote ?? item.quoteId
  if (!reading.quoteConflict && wanted) current.quoteId = wanted
  reading.verified = true
  return reading
}

// 仅恢复已占位的单条回信，不翻页。调用方还需核对占位时保留的摘要。
export async function recoverMessage(profile: Profile, key: MessageKey, peerId: string,
  query: Query, rule: Rule = 'direct'): Promise<Incoming> {
  if (rule !== 'direct' && rule !== 'group' && rule !== 'mention') throw new Error('SCOPE')
  const detail = await lookup(profile, key, peerId, query)
  const time = instant(detail?.createTime)
  if (!detail || !time || typeof detail.sender !== 'string' || !detail.sender.trim() ||
      typeof detail.text !== 'string') throw new Error('UNVERIFIED')
  const { corpId, userId, conversationId, messageId } = key
  const item: Incoming = { corpId, userId, conversationId, messageId, rule, peerId,
    sender:detail.sender, text:detail.text, time }
  const reading = verify(profile, item, detail, rule === 'direct')
  if (!reading.verified || reading.quoteConflict) throw new Error('UNVERIFIED')
  return { ...item, ...reading.current }
}

// 发送完成和用户读到消息是不同状态。只查这次任务返回的消息，不以正文或最新一条猜测。
export async function sentMessage(profile: Profile, status: Row, selfId: string, startedAt: number, query: Query,
  reference?: { messageId: string; senderId: string }) {
  const mid = messageId(status)
  const cid = conversationId(status)
  if (!mid || !cid || !validId(selfId) || mid === reference?.messageId) throw new Error('UNVERIFIED')
  const { corpId, userId } = profile
  const detail = await lookup(profile, { corpId, userId, conversationId:cid, messageId:mid }, selfId, query)
  const sentAt = instant(detail?.createTime)
  // DWS 的 createTime 可能只精确到秒；旧幂等键命中的历史消息绝不重新登记。
  if (!detail || !sentAt || conversationId(detail) !== cid || authorId(detail) !== selfId || bot(detail) ||
      detail.isSelf === false || detail.is_self === false ||
      [detail.senderUserId,detail.sender_user_id].some(id => id != null && id !== userId) ||
      sentAt < Math.floor(startedAt / 1000) * 1000 || sentAt > Date.now() + 5000) throw new Error('UNVERIFIED')
  // 先用出站回读锁定同一会话的引用 ID。嵌套 sender 仅为显示名，必须再按此 ID 核对原发送者。
  if (quoteKey(detail,cid,mid) !== reference?.messageId) throw new Error('UNVERIFIED')
  if (reference) {
    const key = {corpId,userId,conversationId:cid,messageId:reference.messageId}
    const original = await lookup(profile,key,reference.senderId,query)
    if (!original || conversationId(original) !== cid || authorId(original) !== reference.senderId ||
        reference.senderId !== selfId && self(profile,original)) throw new Error('UNVERIFIED')
  }
  return { corpId, userId, conversationId:cid, outboundId:mid, sentAt, selfId }
}

export async function readMessage(profile: Profile, item: Incoming, history: boolean,
  query: Query, reply = false): Promise<Reading> {
  const { time, peerId } = item
  if (!instant(time) || !validId(peerId)) throw new Error('INVALID')
  const reading = verify(profile, item, await lookup(profile, item, peerId, query), reply)
  if (!reading.verified || !history) return reading
  return historyPage(item, reading, query)
}

// 按需查询只接受可核实的发言者。允许本人说过的话，但不能用显示名来推断身份。
function contextRow(x: Row, item: Incoming) {
  const mid = messageId(x)
  const visible = (v:unknown) => typeof v === 'string' && /[^\s\p{Cc}\p{Cf}]/u.test(v)
  return !!mid && !!authorId(x) && conversationId(x) === item.conversationId &&
    visible(x.sender) && visible(x.text ?? x.content) &&
    (x.senderType == null || x.sender_type == null || x.senderType === x.sender_type) &&
    !/^system$/i.test(String(x.senderType ?? x.sender_type)) &&
    [x.corpId,x.corp_id].every(v => v == null || v === item.corpId) &&
    quoteKey(x,item.conversationId,mid) !== null && !inactive(x) && !bot(x) &&
    !x.is_robot && !x.is_bot && !x.is_recalled && !x.is_deleted && !x.is_revoked &&
    !x.isTruncated && !x.is_truncated && !x.isForwarded && !x.is_forwarded &&
    [x.forwarded,x.forwardMessages,x.forward_messages].every(v => v == null || Array.isArray(v) && !v.length) &&
    [x.message_type,x.msg_type].every(v => v == null || v === (x.messageType ?? x.msgType)) &&
    (x.resource_refs == null || Array.isArray(x.resource_refs) && !x.resource_refs.length) &&
    (x.text == null || x.content == null || x.text === x.content)
}

// 模型只能请求已交接消息的上下文。重新核对原文与引用，不接受预览阶段的截断补齐。
export async function readContext(profile: Profile, item: Incoming, query: Query): Promise<Reading> {
  const { conversationId: cid, messageId: mid, time, peerId, quoteId } = item
  if (!instant(time) || quoteId !== undefined && (!validId(quoteId) || quoteId === mid)) throw new Error('INVALID')
  const detail = await lookup(profile,item,peerId,query)
  const reading = verify(profile,item,detail,true)
  if (!detail || !reading.verified) return reading
  if (reading.quoteConflict || quoteKey(detail,cid,mid) !== quoteId) {
    return {...reading, verified:false, quoteConflict:true, gaps:['QUOTE']}
  }
  if (!contextRow(detail,item) || !item.sender?.trim() || detail.sender !== item.sender ||
      reading.current.text !== item.text || reading.current.mediaDigest !== item.mediaDigest) {
    return {...reading, verified:false, gaps:['MISMATCH']}
  }
  if (!quoteId) return historyPage(item,reading,query,true)

  // 跨时间窗口只允许按已核实的直接引用 ID 读一条，不展开引用链，失败不回退到聊天列表。
  try {
    const original = await lookup(profile,{...item,messageId:quoteId},peerId,query)
    const message = original && contextRow(original,item) && earlier(original,item,true)
    if (message && Buffer.byteLength(message.text) <= 16 * 1024) reading.history.push(message)
  } catch (error) {
    if (error instanceof Error && error.message === 'AUTH') throw error
  }
  if (!reading.history.length) reading.gaps.push('QUOTE')
  return reading
}

async function historyPage(item: Incoming, reading: Reading, query: Query, onDemand = false) {
  const { conversationId: cid, messageId: mid, time, peerId } = item
  if (!validId(peerId)) throw new Error('INVALID')
  const wanted = reading.current.quoteId
  const anchor = new Date(time + offset).toISOString().slice(0, 19).replace('T', ' ')
  const target = item.rule === 'direct' ? ['--open-dingtalk-id', peerId] : ['--conversation-id', cid]
  let page
  try {
    page = records(await query(['chat', 'message', 'list', ...target,
      '--time', anchor, '--direction', 'older', '--limit', '11']))
  } catch (err) {
    if (err instanceof Error && err.message === 'AUTH') throw err
    reading.gaps.push('PARTIAL')
    return reading
  }
  const candidates = new Map<string, TextMessage>()
  const seen = new Set<string>()
  let partial = !!reading.quoteConflict
  for (const x of page) {
    if (onDemand) {
      const id = messageId(x)
      // 同一页重复返回同一消息时，不能靠先后顺序裁决哪个版本仍有效。
      if (id && seen.has(id)) {
        candidates.delete(id)
        partial = true
        continue
      }
      if (id) seen.add(id)
    }
    const date = instant(x.createTime)
    if (date && time - date > 30 * 60_000) continue
    const message = (!onDemand || contextRow(x,item)) && earlier(x, item)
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

// 只在登记时核对指定单聊的最后一条。若已经出现后续消息，交由原会话核实。
export function outbound(page: Row, peerId: string, selfId: string, out: string, topics: string[]) {
  const [m,...more]=records(page)
  const sentAt=m && instant(m.createTime)
  const cid=m && conversationId(m)
  if (!sentAt || !cid || more.length || !validId(out) || !validId(peerId) || !validId(selfId) ||
      peerId===selfId || authorId(m)!==selfId || messageId(m)!==out || inactive(m) || bot(m) ||
      typeof m.text!=='string' || !Array.isArray(topics) || !topics.length ||
      !topics.every(s=>typeof s==='string' && m.text &&
        String(m.text).replace(/\s+/gu,'').includes(s.replace(/\s+/gu,'')))) throw new Error('UNVERIFIED')
  return {outboundId:out,conversationId:cid,sentAt}
}
