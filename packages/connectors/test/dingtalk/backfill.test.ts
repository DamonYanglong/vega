import test from 'node:test'
import assert from 'node:assert/strict'
import { backfill } from '../../src/dingtalk/backfill.js'
import type { RoutedEvent } from '../../src/shared/sourceContracts.js'
import { BASE_SCOPE, checkpointKey } from '../../src/shared/sourceContracts.js'
import type { RecordedRun } from '../support/helpers.js'
import { ACCOUNT, CORP, PROFILE, SELF_OPEN, artifact, fakePorts, fakeStore, ok } from '../support/helpers.js'
import type { RunResult } from '@vega/core'

const T0 = Date.UTC(2026, 11, 19, 2, 0, 0)
const DAY = 24 * 3600_000
const HOUR = 3600_000

function history(rows: unknown[]) { return ok({ hasMore: false, messages: rows }) }
function msg(o: Record<string, unknown> = {}) {
  return { messageId: o.id ?? 'h1', openMessageId: o.id ?? 'h1', conversationId: 'cid-o2o-alice', openConversationId: 'cid-o2o-alice', createTime: o.createTime ?? '2026-12-19 10:30:00',
    sender: o.sender ?? 'Alice', senderOpenDingTalkId: o.senderId ?? 'ou-alice-0001', text: o.text ?? '好的，周五可以', messageType: 'text', ...o }
}

function setup(steps: Array<(call: RecordedRun) => RunResult>) {
  const store = fakeStore()
  const fp = fakePorts({ runScript: steps.map(s => (call: RecordedRun) => s(call)) })
  const ingested: RoutedEvent[] = []
  const deps = () => ({
    ports: fp.ports, store, config: { corpId: CORP, accountId: ACCOUNT, listen: { o2o: true, atMe: true, groups: [] as string[] } },
    ingest: async (e: RoutedEvent) => { ingested.push(e) }, selfOpenId: SELF_OPEN,
  })
  return { store, fp, ingested, deps }
}

test('单聊：按检查点读取对端会话里更新的消息，转成事件交给 ingest（去重由账本保证），并把检查点推进到最新一条', async () => {
  const { store, fp, ingested, deps } = setup([call => history([
    msg({ id: 'h0', createTime: '2026-12-19 10:29:00' }),                              // 早于检查点（含在页首）
    msg({ id: 'h1', createTime: '2026-12-19 10:30:00' }),
    msg({ id: 'h2', createTime: '2026-12-19 10:31:00', senderId: SELF_OPEN, sender: 'Me', senderUserId: ACCOUNT, isSelf: true }),
    msg({ id: 'h3', createTime: '2026-12-19 10:32:00', isRobot: true }),
    msg({ id: 'h4', createTime: '2026-12-19 10:33:00', isRecalled: true }),
    msg({ id: 'h5', createTime: '2026-12-19 10:34:00', quotedMessage: { messageId: 'mid-out-0001', conversationId: 'cid-o2o-alice', senderOpenDingTalkId: SELF_OPEN, createTime: '2026-12-19 10:00:00', text: '请验收' } }),
  ])])
  await store.artifacts.put('dingtalk:mid-out-0001', artifact())
  await store.checkpoints.put(checkpointKey('dingtalk', BASE_SCOPE), { source: 'dingtalk', scope: BASE_SCOPE, lastEventAt: T0 + 29 * 60_000, lastMessageId: 'h0' })
  const report = await backfill(deps(), T0 + HOUR)
  assert.deepEqual(report, { conversations: 1, events: 3, failed: 0 })
  assert.deepEqual(fp.runs[0].args, ['chat', 'message', 'list', '--open-dingtalk-id', 'ou-alice-0001', '--time', '2026-12-19 10:29:00', '--direction', 'newer', '--limit', '50', '--profile', PROFILE, '--format', 'json'])
  assert.deepEqual(ingested.map(e => [e.messageId, e.isSelf, e.rule, e.chatType]), [['h0', false, 'o2o', 'o2o'], ['h1', false, 'o2o', 'o2o'], ['h5', false, 'o2o', 'o2o']])
  assert.deepEqual(ingested[2].quote, { messageId: 'mid-out-0001', conversationId: 'cid-o2o-alice', senderId: SELF_OPEN, text: '请验收', sentAt: T0 })
  assert.ok(ingested.every(e => e.eventId.startsWith('backfill:')))
  assert.deepEqual(await store.checkpoints.get(checkpointKey('dingtalk', BASE_SCOPE)), { source: 'dingtalk', scope: BASE_SCOPE, lastEventAt: T0 + 34 * 60_000, lastMessageId: 'h5' })
})

test('群：只补收仍在监听配置里的群；不在配置的群、缺对端开放 ID 的单聊、已关闭或过期的凭据都不读取', async () => {
  const { store, fp, ingested, deps } = setup([call => history([msg({ id: 'g1', conversationId: 'cid-group-orchard', openConversationId: 'cid-group-orchard', senderId: 'ou-bob-0002', createTime: '2026-12-19 10:20:00' })])])
  await store.artifacts.put('a', artifact({ chatType: 'group', conversationId: 'cid-group-orchard', peerId: undefined, groupId: 'cid-group-orchard', id: 'mid-g' }))
  await store.artifacts.put('b', artifact({ chatType: 'group', conversationId: 'cid-group-other', peerId: undefined, groupId: 'cid-group-other', id: 'mid-o' }))
  await store.artifacts.put('c', artifact({ peerId: undefined, id: 'mid-blind' }))
  await store.artifacts.put('d', artifact({ state: 'closed', id: 'mid-closed' }))
  await store.artifacts.put('e', artifact({ expiresAt: T0 + 1000, id: 'mid-expiring' }))
  await store.artifacts.put('f', artifact({ paused: true, id: 'mid-paused' }))
  const d = deps()
  d.config.listen = { o2o: true, atMe: true, groups: ['cid-group-orchard'] }
  const report = await backfill(d, T0 + HOUR)
  assert.deepEqual(report, { conversations: 1, events: 1, failed: 0 })
  assert.equal(fp.runs.length, 1)
  assert.deepEqual(fp.runs[0].args.slice(0, 8), ['chat', 'message', 'list', '--conversation-id', 'cid-group-orchard', '--time', '2026-12-19 10:00:00', '--direction'])
  assert.deepEqual([ingested[0].rule, ingested[0].chatType, ingested[0].conversationId], ['group', 'group', 'cid-group-orchard'])
  assert.deepEqual(await store.checkpoints.get(checkpointKey('dingtalk', 'group:cid-group-orchard')), { source: 'dingtalk', scope: 'group:cid-group-orchard', lastEventAt: T0 + 20 * 60_000, lastMessageId: 'g1' })
  // o2o 关闭时，单聊凭据也不补收
  d.config.listen = { o2o: false, atMe: true, groups: [] }
  assert.deepEqual(await backfill(d, T0 + HOUR), { conversations: 0, events: 0, failed: 0 })
})

test('没有检查点时从该会话最早的开放凭据出发；出发时间早于 staleAfterMs 时夹到现在减 staleAfterMs', async () => {
  const a = setup([call => history([])])
  await a.store.artifacts.put('x', artifact({ sentAt: T0 - 3 * DAY, expiresAt: T0 + 10 * DAY, id: 'mid-old' }))
  await a.store.artifacts.put('y', artifact({ sentAt: T0 - DAY, expiresAt: T0 + 10 * DAY, id: 'mid-new', sessionId: 'sess-b' }))
  await backfill({ ...a.deps(), staleAfterMs: 2 * DAY }, T0 + HOUR)
  // 最早凭据 T0-3d 早于 now-2d → 夹到 now-2d
  assert.equal(a.fp.runs[0].args[6], '2026-12-17 11:00:00')

  const b = setup([call => history([])])
  await b.store.artifacts.put('x', artifact({ sentAt: T0 - HOUR, id: 'mid-x' }))
  await backfill({ ...b.deps(), staleAfterMs: 2 * DAY }, T0 + HOUR)
  assert.equal(b.fp.runs[0].args[6], '2026-12-19 09:00:00')
})

test('读取失败计入 failed 且不抛出；空页不产生事件；limit 可配置', async () => {
  const { store, fp, ingested, deps } = setup([() => ({ code: 1, stdout: '', stderr: 'boom' }), call => history([])])
  await store.artifacts.put('x', artifact())
  assert.deepEqual(await backfill(deps(), T0 + HOUR), { conversations: 0, events: 0, failed: 1 })
  assert.deepEqual(ingested, [])
  assert.deepEqual(await backfill({ ...deps(), limit: 5 }, T0 + HOUR), { conversations: 1, events: 0, failed: 0 })
  const limitArgs = fp.runs[1].args
  assert.equal(limitArgs[limitArgs.indexOf('--limit') + 1], '5')
  // dws 抛异常同样不外抛
  const boom = setup([])
  boom.fp.ports.run = async () => { throw new Error('x') }
  await boom.store.artifacts.put('x', artifact())
  assert.deepEqual(await backfill(boom.deps(), T0 + HOUR), { conversations: 0, events: 0, failed: 1 })
})
