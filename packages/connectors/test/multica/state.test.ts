import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decision, hint, reviewText } from '../../src/multica/state.js'

const binding = { label: 'LAB-5', owner: 'squad:demo-team', since: Date.parse('2026-01-01T00:00:00Z') }
const issue = { status: 'in_progress', updated_at: '2026-01-01T00:02:00Z', identifier: 'LAB-5',
  assignee_id: 'demo-team', assignee_type: 'squad', id: 'demo', workspace_id: 'local' }
const run = { id: 'run', issue_id: 'demo', workspace_id: 'local', created_at: '2026-01-01T00:00:01Z', status: 'completed',
  completed_at: '2026-01-01T00:01:00Z', result: '产物已交付', attempt: 1, max_attempts: 3 }
test('服务端状态优先，子任务结束、待自动重试、旧执行不提前结束验收等待', () => {
  assert.equal(decision(issue, binding, [run]), undefined)
  assert.equal(decision(issue, binding, [{ ...run, status: 'failed' }]), undefined)
  const failed = { ...run, status: 'failed', attempt: 3 }
  assert.equal(decision(issue, binding, [failed]), 'failed')
  assert.equal(decision(issue, binding, [failed, { ...run, id: 'later', status: 'running', created_at: '2026-01-01T00:01:10Z' }]), undefined)
  assert.equal(decision(issue, binding, [{ ...failed, created_at: '2025-12-31T23:59:50Z' }]), undefined)
  assert.equal(decision(issue, binding, [{ ...failed, retry_pending: true }]), undefined)
  for (const status of ['in_review', 'done']) assert.equal(decision({ ...issue, status }, binding, []), 'review')
  for (const status of ['blocked', 'cancelled']) assert.equal(decision({ ...issue, status }, binding, []), 'blocked')
  for (const patch of [{ assignee_id: 'other' }, { identifier: 'OTHER' }, { updated_at: 'bad' },
    { updated_at: '2025-12-30T00:00:00Z' }]) assert.equal(decision({ ...issue, status: 'done', ...patch }, binding, []), undefined)
})

test('WS 只做提示，未命中、跨工作区、评论和待重试失败不拉取', () => {
  const key = (type: string, payload: object) => hint({ type, payload }, 'local')
  assert.equal(key('issue:updated', { issue }), issue.id)
  assert.equal(key('issue:updated', { issue: { ...issue, workspace_id: 'other' } }), undefined)
  assert.equal(key('task:completed', { issue_id: 'demo' }), 'demo')
  assert.equal(key('task:failed', { issue_id: 'demo', retry_pending: true }), undefined)
  assert.equal(key('comment:created', { issue_id: 'demo' }), undefined)
})

test('材料只含当前工单派工后的结果和评论，长评论全文保留不截断，未知字段和旧内容不出站', () => {
  const comment = { issue_id: 'demo', created_at: run.completed_at, content: '验收附件' }
  const longText = 'x'.repeat(10_000)
  const value = reviewText('review', issue, binding, [run], [comment, { ...comment, issue_id: 'other', content: '错单' },
    { ...comment, created_at: '2025-12-30T00:00:00Z', content: '过期' }, { ...comment, content: longText }])
  assert.match(value, /验收附件/)
  assert.match(value, /产物已交付/)
  assert.doesNotMatch(value, /错单|过期/)
  assert.ok(value.includes(longText))
})

test('真实服务把结果放在 result.output，丢弃未核实字段，不能把旧失败覆盖在新的重试上', () => {
  const completed = { ...run, result: { output: '只读交付摘要', other: '不要显示' } }
  const text = reviewText('review', issue, binding, [completed], [])
  assert.match(text, /只读交付摘要/)
  assert.doesNotMatch(text, /不要显示/)
  const failed = { ...run, status: 'failed', attempt: 3 }
  assert.equal(decision(issue, binding, [failed, { ...run, id: 'another', status: 'running' }]), undefined)
})
