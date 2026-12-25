/** Personal notifications are grouped only within the current account's activity list; the read or archived state on Multica is never changed. */
import { z } from 'zod'

export interface InboxNotice {
  id: string
  at: number
  type: string
  title: string
  body: string
  severity: string
  commentId?: string
  from?: string
  to?: string
  identifier?: string
  status?: string
}

export interface InboxGroup {
  key: string
  issueId?: string
  items: InboxNotice[]
}

const uuid = z.guid().toLowerCase().refine(id => id !== '00000000-0000-0000-0000-000000000000')
const header = z.object({
  id: uuid, issue_id: uuid.nullable(), created_at: z.iso.datetime({ offset: true }),
  archived: z.literal(false), read: z.boolean(),
  snoozed_until: z.iso.datetime({ offset: true }).nullish(),
})
const value = z.string().trim().optional().catch(undefined)
const content = z.object({
  type: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  severity: z.enum(['info', 'attention', 'action_required']).catch('info'),
  title: z.string(), body: z.string().nullish(),
  issue_identifier: value, issue_status: value,
  details: z.object({
    comment_id: uuid.optional().catch(undefined), issue_identifier: value, from: value, to: value,
  }).optional().catch(undefined),
})
const clip = (v: string, limit: number) => {
  const s = v.trim()
  return s.length <= limit ? s : s.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}
type Entry = { id: string; issueId?: string; at: number; read: boolean; raw: unknown }

/** Groups by issue like the Multica list; the most recent read row also cuts off the history analyzed in this round. */
export function unreadGroups(raw: unknown): InboxGroup[] {
  return activeGroups(raw, true)
}

/** Auto mark-as-read only affects the Multica badge. Actual analysis is not cut off at read rows and still respects archived and snoozed items. */
export function activeGroups(raw: unknown, onlyUnread = false): InboxGroup[] {
  if (!Array.isArray(raw)) return []
  const entries = new Map<string, Entry>()
  const conflicts = new Set<string>()
  const now = Date.now()
  for (const row of raw) {
    const parsed = header.safeParse(row)
    if (!parsed.success) continue
    const { id, issue_id, created_at, read, snoozed_until } = parsed.data
    if (snoozed_until && Date.parse(snoozed_until) > now) continue
    const at = Date.parse(created_at)
    if (!(at > 0)) continue
    const issueId = issue_id ?? undefined
    const previous = entries.get(id)
    if (previous) {
      if (previous.issueId !== issueId || previous.at !== at) conflicts.add(id)
      if (read) previous.read = true
    } else entries.set(id, { id, issueId, at, read, raw: row })
  }
  const groups = new Map<string, Entry[]>()
  for (const entry of entries.values()) {
    if (conflicts.has(entry.id)) continue
    const key = entry.issueId ? 'issue:' + entry.issueId : 'notice:' + entry.id
    const list = groups.get(key) ?? []
    list.push(entry)
    groups.set(key, list)
  }
  const result: InboxGroup[] = []
  for (const [key, list] of groups) {
    // The API returns rows in descending database time, but serialized to seconds. Ties keep the original order, matching Multica's newest row.
    list.sort((a, b) => b.at - a.at)
    const items: InboxNotice[] = []
    for (const entry of list) {
      if (onlyUnread && entry.read) break
      const parsed = content.safeParse(entry.raw)
      if (!parsed.success) continue
      const { type, title, body, severity, details, issue_identifier, issue_status } = parsed.data
      const notice: InboxNotice = { id: entry.id, at: entry.at, type, title: clip(title, 240),
        body: (body ?? '').trim(), severity }
      // Change notifications may have no body; only presentable fields are taken. The issue number may sit at the top level in some versions.
      const identifier = details?.issue_identifier || issue_identifier
      if (identifier) notice.identifier = clip(identifier, 64)
      if (issue_status) notice.status = clip(issue_status, 64)
      if (details?.comment_id) notice.commentId = details.comment_id
      if (details?.from) notice.from = clip(details.from, 160)
      if (details?.to) notice.to = clip(details.to, 160)
      items.push(notice)
    }
    if (items.length) result.push({ key, issueId: list[0].issueId, items: items.reverse() })
  }
  return result.sort((a, b) => a.items[0].at - b.items[0].at || a.key.localeCompare(b.key))
}
