import type { RoutedEvent, HostPorts, VegaConfig } from '../shared/sourceContracts.js'
import { formatBeijing, parseInstant } from '@vega/core'
import { isValidId } from './args.js'
import { convert } from './backfill.js'
import { mgetAuthor } from './mget.js'

type Row = Record<string, unknown>
const row = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
type Lane = 'at' | 'o2o' | 'group'
interface Request {
  ports: HostPorts
  config: VegaConfig
  profile: string
  self: string
  from: number
  to: number
  active(): boolean
}
type Candidate = { event: RoutedEvent; needsQuote: boolean }

/** The pagination limit is a separate error from general read failures; when exceeded, retry after narrowing the window. */
export class HistoryOverflow extends Error {}

/** Only paginated searches bound to the account are read. The CLI may report success while containing only partial pages, so this must not be used to advance the checkpoint. */
async function read(req: Request, args: string[]): Promise<Row> {
  if (!req.active()) throw new Error('CLOSED')
  const result = await req.ports.run(req.config.dwsBinary ?? 'dws',
    [...args, '--profile', req.profile, '--format', 'json'], { timeoutMs: 20_000 })
  if (!req.active() || result.code !== 0) throw new Error('READ')
  const data: unknown = JSON.parse(result.stdout)
  if (!row(data) || data.success === false || data.error || data.complete === false) throw new Error('READ')
  const payload = row(data.result) ? data.result : data
  for (const part of [data, payload, data.paging, payload.paging]) {
    if (!row(part)) continue
    if (part.truncated === true || part.hasMore === true) throw new HistoryOverflow()
    if (part.complete === false || part.partial === true || part.success === false || part.error) throw new Error('INCOMPLETE')
  }
  return payload
}

function candidate(req: Request, channel: Lane, chat: Row, message: Row): Candidate | undefined {
  if (message.corpId != null && message.corpId !== req.config.corpId) return
  if (channel === 'at' && (message.atAll === true || message.at_all === true || message.isAtAll === true)) return
  // sendType=robot is also used for system notifications and alerts. Filter only by explicit robot markers, consistent with the realtime path.
  const { event } = convert(message, { rule: channel, chatType: channel === 'o2o' ? 'o2o' : 'group',
    accountId: req.config.accountId, selfOpenId: req.self })
  if (!event || event.sentAt < req.from || event.sentAt > req.to || event.conversationId !== chat.openConversationId) return
  if (channel !== 'o2o' && typeof chat.title === 'string') event.groupName = chat.title
  event.recovered = true
  // When a quote object exists but does not belong to this conversation, degrading to no-quote is forbidden; otherwise the message could be misdelivered to the most recent work session.
  if ((message.quotedMessage != null || message.quoted_message != null) && !event.quote) return
  return { event, needsQuote: !event.quote && /^reply$/i.test(String(message.messageType)) }
}

/** Replies returned by search may lack quote details. Only messages inside this authorization window are queried; they participate in routing only after ownership is verified. */
async function attachQuotes(req: Request, events: RoutedEvent[]): Promise<void> {
  for (let i = 0; i < events.length; i += 50) {
    const batch = events.slice(i, i + 50)
    const ids = batch.map(e => e.messageId).join(',')
    const result = await read(req, ['chat', '+messages-mget', '--msg-ids', ids, '--no-reactions'])
    if (!Array.isArray(result.messages)) throw new Error('DETAIL')
    const found = new Map<string, Row>()
    for (const item of result.messages) {
      if (!row(item)) throw new Error('DETAIL')
      const key = item.messageId ?? item.openMessageId
      if (!isValidId(key) || found.has(key)) throw new Error('DETAIL')
      found.set(key, item)
    }
    for (const event of batch) {
      const detail = found.get(event.messageId)
      if (!detail) throw new Error('DETAIL')
      const author = mgetAuthor(detail, event.senderId)
      const { event: checked } = convert({ ...detail, senderOpenDingTalkId: author }, {
        rule: event.rule!, chatType: event.chatType,
        accountId: req.config.accountId, selfOpenId: req.self })
      if (!checked || checked.conversationId !== event.conversationId || checked.messageId !== event.messageId ||
        checked.senderId !== event.senderId || Math.abs(checked.sentAt - event.sentAt) >= 1000 || !checked.quote) {
        // After re-reading, the message was recalled or the quote cannot be verified: do not deliver, and do not fall back to same-author matching.
        event.recalled = true
        continue
      }
      event.quote = checked.quote
      if (checked.text) event.text = checked.text
    }
  }
}

/** Each lane only takes its authorized type; in-group @ precedes group replay, and ordinary group rows from search results must not become mentions. O(n log n). */
export async function* history(req: Request): AsyncGenerator<RoutedEvent> {
  const { o2o, atMe } = req.config.listen
  const groups = [...new Set(req.config.listen.groups ?? [])].filter(isValidId)
  const groupSet = new Set(groups)
  const lanes: Lane[] = []
  if (o2o) lanes.push('o2o')
  if (atMe) lanes.push('at')
  if (groups.length) lanes.push('group')
  for (const channel of lanes) {
    const single = channel === 'o2o'
    const args = ['chat', 'message', 'search-advanced', '--conversation-type', single ? 'single' : 'group',
      ...(channel === 'at' ? ['--at-me'] : []),
      ...(channel === 'group' ? ['--conversation-ids', groups.join(',')] : []),
      '--start', formatBeijing(req.from), '--end', formatBeijing(req.to),
      '--limit', '50', '--page-all', '--page-limit', '20']
    let result = await read(req, args)
    // DWS sometimes returns an empty successful page first, and the same range only becomes queryable afterwards. Re-check the same range once, only for this gap.
    if (result.hasMore === false && Array.isArray(result.conversationMessagesList) && !result.conversationMessagesList.length) {
      result = await read(req, args)
    }
    if (!Array.isArray(result.conversationMessagesList) || result.hasMore !== false) throw new Error('PAGE')
    const candidates: Candidate[] = []
    for (const chat of result.conversationMessagesList) {
      if (!row(chat) || !Array.isArray(chat.messages) || typeof chat.singleChat !== 'boolean' ||
          !isValidId(chat.openConversationId)) throw new Error('PAGE')
      if (chat.singleChat !== single || (chat.corpId != null && chat.corpId !== req.config.corpId)) continue
      if (channel === 'group' && !groupSet.has(String(chat.openConversationId))) continue
      for (const message of chat.messages) {
        if (!row(message) || parseInstant(message.createTime) === undefined) throw new Error('PAGE')
        const item = candidate(req, channel, chat, message)
        if (item) {
          if (channel === 'group') item.event.whitelisted = true
          candidates.push(item)
        }
      }
    }
    await attachQuotes(req, candidates.filter(c => c.needsQuote).map(c => c.event))
    for (const { event } of candidates.sort((a, b) => a.event.sentAt - b.event.sentAt)) {
      if (!event.recalled && event.text.trim()) yield event
    }
  }
}
