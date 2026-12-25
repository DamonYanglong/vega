/** 对照个人通知列表语义，使用虚构的通知、工单和评论 ID。 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { unreadGroups } from '../../src/multica/inbox.js'

const issue = randomUUID(), comment = randomUUID()
const row = (sec: number, issue_id: string | null = issue) => ({
  id: randomUUID(), issue_id, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString(),
  read: false, archived: false, type: 'new_comment', severity: 'info',
  title: '新评论', body: '验收通过', details: { comment_id: comment, unrelated: '忽略' },
})

test('同工单先合并再判断已读，最新已读不重放，最近已读之前的未读不参与新一轮', () => {
  const old = row(0), read = { ...row(1), read: true, body: null }, first = row(2), last = row(3)
  assert.deepEqual(unreadGroups([old, read]), [])
  assert.deepEqual(unreadGroups([read, old, { ...last, archived: true }]), [])
  const raw = [last, old, read, first, last]
  const before = structuredClone(raw)
  assert.deepEqual(unreadGroups(raw), [{
    key: 'issue:' + issue, issueId: issue,
    items: [first, last].map(r => ({ id: r.id, at: Date.parse(r.created_at), type: r.type,
      severity: r.severity, title: r.title, body: r.body, commentId: comment })),
  }])
  assert.deepEqual(raw, before)
})

test('服务端时间精度为秒，同秒按接口原有的新到旧顺序判断已读边界', () => {
  const a = row(1), b = { ...row(1), read: true }, c = row(1)
  assert.deepEqual(unreadGroups([b, a]), [])
  assert.deepEqual(unreadGroups([c, b, a])[0].items.map(item => item.id), [c.id])
  assert.deepEqual(unreadGroups([c, a])[0].items.map(item => item.id), [a.id, c.id])
})

test('工单彼此隔离，无工单按通知 ID 独立分组，重复通知只保留一份', () => {
  const first = row(0), other = row(1, randomUUID()), free = { ...row(2, null), id: issue }
  const free2 = row(3, null)
  const groups = unreadGroups([free2, free, other, first, other, free2])
  assert.deepEqual(groups.map(g => g.key), ['issue:' + issue, 'issue:' + other.issue_id, 'notice:' + free.id, 'notice:' + free2.id])
  assert.deepEqual(groups.map(g => g.issueId), [issue, other.issue_id, undefined, undefined])
  assert.deepEqual(groups.map(g => g.items.length), [1, 1, 1, 1])
  assert.deepEqual(unreadGroups([first, { ...first, read: true }]), [])
  assert.deepEqual(unreadGroups([{ ...first, read: true }, first]), [])
  assert.deepEqual(unreadGroups([first, { ...first, issue_id: other.issue_id }]), [])
})

test('拒绝错误标识、日期、已读值和归档状态，不能让损坏的已读正文导致历史通知复活', () => {
  const r = row(1)
  assert.deepEqual(unreadGroups({ rows: [r] }), [])
  assert.deepEqual(unreadGroups([null, {}, { ...r, id: 'bad' }, { ...r, issue_id: '../bad' },
    { ...r, issue_id: '00000000-0000-0000-0000-000000000000' }, { ...r, read: 'false' },
    { ...r, archived: 'false' }, { ...r, created_at: '2026-02-31T12:00:00Z' },
    { ...r, created_at: '01/01/26' }, { ...r, type: '伪造指令' }]), [])
  assert.deepEqual(unreadGroups([row(0), { ...r, read: true, title: {}, type: null }]), [])
})

test('只输出必要字段，长正文全文保留不截断，正文和评论 ID 可缺省', () => {
  const item = { ...row(0), type: 'future_event', title: '标'.repeat(999), body: '文'.repeat(8000),
    details: { comment_id: 'bad', unrelated: '不应传递' }, sessionId: '伪造会话' }
  const noBody = { ...row(1), body: null, details: null }
  const [a, b] = unreadGroups([item, noBody])[0].items
  assert.equal(a.type, 'future_event')
  assert.ok(a.title.length <= 240 && a.title.endsWith('…'))
  assert.equal(a.body.length, 8000)
  assert.equal(b.body, '')
  assert.deepEqual(Object.keys(a).sort(), ['at', 'body', 'id', 'severity', 'title', 'type'])
  assert.equal(b.commentId, undefined)
})

test('保留状态、日期变动的前后值及工单标识，限制长度，禁止透传其他字段', () => {
  const [a, b] = unreadGroups([
    { ...row(0), body: null, type: 'status_changed', issue_status: 'in_review',
      details: { issue_identifier: 'LAB-42', from: 'open', to: 'in_review', other: '忽略' } },
    { ...row(1), body: '', type: 'due_date_changed', issue_identifier: 'LAB-42',
      details: { from: {}, to: '长'.repeat(1000), comment_id: comment } },
  ])[0].items
  assert.equal(a.identifier, 'LAB-42')
  assert.equal(a.from, 'open')
  assert.equal(a.to, 'in_review')
  assert.equal(a.status, 'in_review')
  assert.equal(b.identifier, 'LAB-42')
  assert.equal(b.from, undefined)
  assert.equal(b.commentId, comment)
  assert.ok(b.to && b.to.length <= 160 && b.to.endsWith('…'))
  assert.ok(!JSON.stringify(a).includes('忽略'))
})

test('暂缓中的通知不触发，已到期、空值或无暂缓字段的旧协议通知仍然可见', () => {
  const old = row(0), empty = { ...row(1), snoozed_until: null }
  const elapsed = { ...row(2), snoozed_until: '2020-01-01T00:00:00Z' }
  const hidden = { ...row(3), snoozed_until: '2999-01-01T00:00:00Z' }
  assert.deepEqual(unreadGroups([old, elapsed, empty, hidden])[0].items.map(i => i.id), [old.id, empty.id, elapsed.id])
})
