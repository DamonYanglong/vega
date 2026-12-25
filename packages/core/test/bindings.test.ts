/**
 * Unified `bindings` table operations. All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bindingEvidence, bindingKey, bindingSummary, isBindingActive, listBindings, registerBinding, setBindingState, settleReplies, sweepBindings, transferBindings,
} from '../src/bindings.js'
import { BINDING_SUMMARY_MAX } from '../src/contracts/sessionBinding.js'
import { memoryKv } from './support/helpers.js'
import type { SessionBindingInput } from '../src/contracts/sessionBinding.js'
import type { SessionBinding } from '../src/contracts/sessionBinding.js'

const T0 = Date.UTC(2026, 11, 19, 2, 0, 0)
const HOUR = 3600_000

test('registerBinding writes a redacted binding and refreshes the same key for the same session', async () => {
  const table = memoryKv<SessionBinding>()
  const first = await registerBinding(table, 'sess-a', {
    connector: 'chat', kind: 'outbound_message', key: 'msg-out-1', partition: 'acct-demo', threadId: 'cid-1', peer: 'Alice',
    summary: 'Demo moved; token=abc123def456\nsecond line', extra: { deliveryId: 'd-1' },
  }, T0)
  assert.equal(first.created, true)
  assert.match(first.binding.id, /^bind-[0-9a-f-]{36}$/)
  assert.equal(first.binding.state, 'open')
  assert.equal(first.binding.expiresAt, T0 + 24 * HOUR)
  assert.equal(first.binding.summary, 'Demo moved; token=[REDACTED] second line')
  assert.equal(first.binding.extra?.deliveryId, 'd-1')
  assert.equal((await table.entries()).length, 1)
  assert.ok((await table.entries()).some(([key]) => key === bindingKey(first.binding.id)))

  // Same session, same external key: refreshed in place, never duplicated, expiry only grows.
  const second = await registerBinding(table, 'sess-a', {
    connector: 'chat', kind: 'outbound_message', key: 'msg-out-1', partition: 'acct-demo', summary: 'Updated', extra: { ack: true },
  }, T0 + HOUR, HOUR)
  assert.equal(second.created, false)
  assert.equal(second.binding.id, first.binding.id)
  assert.equal(second.binding.summary, 'Updated')
  assert.equal(second.binding.expiresAt, T0 + 24 * HOUR)
  assert.equal(second.binding.extra?.ack, true)
  assert.equal(second.binding.extra?.deliveryId, 'd-1')
  assert.equal((await table.entries()).length, 1)

  // Another session registering the same key keeps its own evidence row.
  const other = await registerBinding(table, 'sess-b', { connector: 'chat', kind: 'outbound_message', key: 'msg-out-1', partition: 'acct-demo' }, T0)
  assert.equal(other.created, true)
  assert.notEqual(other.binding.id, first.binding.id)
  assert.equal((await table.entries()).length, 2)
})

test('listBindings filters by session, partition, state and expiry', async () => {
  const table = memoryKv<SessionBinding>()
  const byKey = async (filter: Parameters<typeof listBindings>[1], now?: number) => (await listBindings(table, filter, now)).map(binding => binding.key).sort()
  await registerBinding(table, 'sess-a', { connector: 'chat', kind: 'expectation', key: 'peer-bob', partition: 'p1', peer: 'Bob' }, T0)
  await registerBinding(table, 'sess-a', { connector: 'code', kind: 'merge_request', key: 'acme/web!42', partition: 'p1', threadId: 'acme/web' }, T0)
  await registerBinding(table, 'sess-a', { connector: 'code', kind: 'merge_request', key: 'acme/web!7', partition: 'p2' }, T0)
  const paused = await registerBinding(table, 'sess-b', { connector: 'tracker', kind: 'issue', key: 'ACME-1', partition: 'p1', state: 'paused' }, T0)
  await registerBinding(table, 'sess-b', { connector: 'tracker', kind: 'issue', key: 'ACME-2', partition: 'p1' }, T0, 1000)
  const closable = await registerBinding(table, 'sess-b', { connector: 'tracker', kind: 'issue', key: 'ACME-3', partition: 'p1' }, T0)
  await setBindingState(table, closable.binding.id, 'closed')

  const now = T0 + 10
  assert.deepEqual(await byKey({ sessionId: 'sess-a' }, now), ['acme/web!42', 'acme/web!7', 'peer-bob'])
  assert.deepEqual(await byKey({ sessionId: 'sess-a', connector: 'code', partition: 'p1' }, now), ['acme/web!42'])
  assert.deepEqual(await byKey({ threadId: 'acme/web' }, now), ['acme/web!42'])
  // Paused rows still count as active; closed rows are hidden; short-lived rows expire.
  assert.deepEqual(await byKey({ sessionId: 'sess-b' }, now), ['ACME-1', 'ACME-2'])
  assert.deepEqual(await byKey({ sessionId: 'sess-b' }, T0 + 2000), ['ACME-1'])
  assert.deepEqual(await byKey({ sessionId: 'sess-b', states: ['closed'] }, now), ['ACME-3'])
  assert.deepEqual(await byKey({ states: ['open', 'paused', 'closed'] }), ['ACME-1', 'ACME-2', 'ACME-3', 'acme/web!42', 'acme/web!7', 'peer-bob'])
  assert.equal(isBindingActive(paused.binding, now), true)
  assert.equal(await setBindingState(table, 'missing', 'closed'), undefined)
})

test('settleReplies closes the open waits of one session that an answer reached, by thread or by sender, and counts the answer', async () => {
  const table = memoryKv<SessionBinding>()
  const wait = (sessionId: string, input: Omit<SessionBindingInput, 'partition'>) => registerBinding(table, sessionId, { partition: 'demo', ...input }, T0).then(result => result.binding)
  const sent = await wait('sess-work', { connector: 'dingtalk', kind: 'outbound_message', key: 'mid-out-1', threadId: 'cid-1', peer: 'Alice', summary: '请确认联调时间' })
  const expected = await wait('sess-work', { connector: 'dingtalk', kind: 'expectation', key: 'expect:1', peer: 'Alice', summary: '联调时间定在哪天？' })
  const otherThread = await wait('sess-work', { connector: 'dingtalk', kind: 'outbound_message', key: 'mid-out-2', threadId: 'cid-2', peer: 'Bob', summary: '另一个群' })
  const paused = await wait('sess-work', { connector: 'dingtalk', kind: 'outbound_message', key: 'mid-out-3', threadId: 'cid-3', peer: 'Alice', summary: '暂停跟进' })
  await setBindingState(table, paused.id, 'paused')
  const otherSession = await wait('sess-other', { connector: 'dingtalk', kind: 'outbound_message', key: 'mid-out-4', threadId: 'cid-1', peer: 'Alice', summary: '别的会话' })
  const object = await wait('sess-work', { connector: 'gitlab', kind: 'merge_request', key: 'acme/web!42', threadId: 'acme/web!42', summary: 'Add ledger sync' })
  const expired = await wait('sess-work', { connector: 'dingtalk', kind: 'outbound_message', key: 'mid-out-5', threadId: 'cid-1', peer: 'Alice', summary: '已过期', expiresAt: T0 + 1 })
  const row = async (id: string) => (await table.get(bindingKey(id)))!

  // An answer that names neither a thread nor a sender settles nothing.
  assert.equal(await settleReplies(table, 'sess-work', { sender: [] }, T0 + 60_000), 0)
  // Alice answers in the first thread: the message of that thread settles; the expectation on Alice settles by sender although it names no thread.
  assert.equal(await settleReplies(table, 'sess-work', { threadId: 'cid-1', sender: ['Alice', 'ou-alice'] }, T0 + 60_000), 2)
  const stateOf = async (id: string) => { const { state, extra } = await row(id); return [state, extra?.answerCount] }
  assert.deepEqual([await stateOf(sent.id), await stateOf(expected.id)], [['closed', 1], ['closed', 1]])
  // Another thread, a paused wait, another session, a tracked object and an expired wait stay as they are.
  assert.deepEqual((await Promise.all([otherThread, paused, otherSession, object, expired].map(item => row(item.id)))).map(item => item.state), ['open', 'paused', 'open', 'open', 'open'])
  // The same answer settles nothing more; a resumed wait is settled by the next answer of its sender, in another thread.
  assert.equal(await settleReplies(table, 'sess-work', { threadId: 'cid-1', sender: ['Alice', 'ou-alice'] }, T0 + 60_000), 0)
  await setBindingState(table, paused.id, 'open')
  assert.equal(await settleReplies(table, 'sess-work', { sender: ['Alice'] }, T0 + 60_000), 1)
  assert.equal((await row(paused.id)).extra?.answerCount, 1)
})

test('transferBindings moves every active binding of a session in one batch', async () => {
  const table = memoryKv<SessionBinding>()
  await registerBinding(table, 'sess-old', { connector: 'chat', kind: 'outbound_message', key: 'msg-1', partition: 'p1' }, T0)
  await registerBinding(table, 'sess-old', { connector: 'tracker', kind: 'expectation', key: 'ACME-9', partition: 'p1' }, T0)
  const closed = await registerBinding(table, 'sess-old', { connector: 'tracker', kind: 'issue', key: 'ACME-8', partition: 'p1' }, T0)
  await setBindingState(table, closed.binding.id, 'closed')
  await registerBinding(table, 'sess-other', { connector: 'code', kind: 'merge_request', key: 'acme/api!3', partition: 'p1' }, T0)

  const moved = await transferBindings(table, 'sess-old', 'sess-new', T0 + 1)
  assert.equal(moved, 2)
  assert.deepEqual((await listBindings(table, { sessionId: 'sess-new' })).map(binding => binding.key).sort(), ['ACME-9', 'msg-1'])
  assert.deepEqual((await listBindings(table, { sessionId: 'sess-old' })), [])
  assert.equal((await listBindings(table, { sessionId: 'sess-other' })).length, 1)
  // The closed row stays with the original session.
  assert.equal((await listBindings(table, { sessionId: 'sess-old', states: ['closed'] }))[0].key, 'ACME-8')
  // Idempotent for a second call.
  assert.equal(await transferBindings(table, 'sess-old', 'sess-new', T0 + 2), 0)
})

test('sweepBindings expires overdue rows and bindingEvidence projects the model-facing shape', async () => {
  const table = memoryKv<SessionBinding>()
  await registerBinding(table, 'sess-a', { connector: 'tracker', kind: 'issue', key: 'ACME-1', partition: 'p1', peer: 'Bob', summary: 'Billing reconciliation' }, T0, HOUR)
  await registerBinding(table, 'sess-a', { connector: 'code', kind: 'merge_request', key: 'acme/web!42', partition: 'p1' }, T0)
  assert.equal(await sweepBindings(table, T0 + HOUR), 1)
  assert.equal(await sweepBindings(table, T0 + HOUR), 0)
  const live = await listBindings(table, { sessionId: 'sess-a' })
  assert.deepEqual(bindingEvidence(live), [{ kind: 'merge_request', connector: 'code', key: 'acme/web!42', state: 'open' }])
  assert.deepEqual(bindingEvidence(await listBindings(table, { states: ['expired'] })), [
    { kind: 'issue', connector: 'tracker', key: 'ACME-1', peer: 'Bob', summary: 'Billing reconciliation', state: 'expired' },
  ])
})

test('bindingSummary cleans, redacts and truncates to the documented limit', () => {
  assert.equal(bindingSummary(undefined), undefined)
  assert.equal(bindingSummary('   '), undefined)
  assert.equal(bindingSummary(' password: hunter2seek\nnext'), 'password=[REDACTED] next')
  assert.equal(Array.from(bindingSummary('x'.repeat(BINDING_SUMMARY_MAX + 20)) ?? '').length, BINDING_SUMMARY_MAX)
})
