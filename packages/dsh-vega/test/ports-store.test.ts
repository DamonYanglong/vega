/**
 * HostPorts.store：storageDomain 域 `vega` 的打开、表适配与 schema 校验。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Artifact } from '../src/contract.js'
import { createHostPorts, vegaDomain } from '../src/ports.js'
import { FakeStorageDomain, fakeLogger, fakeSessions } from './helpers.js'

const sample: Artifact = {
  id: 'msg-out-1',
  sessionId: 'sess-1',
  source: 'dingtalk',
  chatType: 'group',
  conversationId: 'cid-1',
  groupId: 'cid-1',
  sentAt: 1_000,
  expiresAt: 2_000,
  state: 'open',
  replyCount: 0,
}

test('store() 打开 vega 域一次，并暴露全部契约表（含 Dot 入口的 tasks / meta 与统一绑定表 bindings）', async () => {
  const storageDomain = new FakeStorageDomain()
  const ports = createHostPorts({ storageDomain, sessions: fakeSessions() }, { now: () => 42 })
  const first = await ports.store()
  const second = await ports.store()
  assert.equal(first, second, 'store() 应返回同一个 RouteStore')
  assert.equal(storageDomain.opened.length, 1)
  assert.equal(storageDomain.opened[0]?.name, 'vega')
  assert.equal(vegaDomain.version, 1)
  // 内核统一管线的表（账本、线程归属、标签卡、早报、洞察）与 bindings 一样按表名存取，旧数据里没有就是空表。
  assert.deepEqual(Object.keys(vegaDomain.tables).sort(), [
    'artifacts', 'bindings', 'briefings', 'checkpoints', 'deliveries', 'event_ledger', 'insights', 'meta', 'secrets', 'tasks', 'thread_routes', 'topic_profiles', 'watches',
  ])
  for (const name of Object.keys(vegaDomain.tables)) assert.match(name, /^[a-z][a-z0-9_]*$/, `${name} 必须是宿主接受的表名`)
  for (const name of ['artifacts', 'watches', 'deliveries', 'checkpoints', 'tasks', 'meta', 'bindings'] as const) {
    assert.equal(await first[name].size(), 0, `${name} 初始应为空`)
  }
  assert.equal(ports.now(), 42)
})

test('KV 表：put / get / entries / size / delete 往返，核心的异步契约成立', async () => {
  const ports = createHostPorts({ storageDomain: new FakeStorageDomain(), sessions: fakeSessions() })
  const store = await ports.store()
  await store.artifacts.put(sample.id, sample)
  assert.deepEqual(await store.artifacts.get(sample.id), sample)
  assert.equal(await store.artifacts.size(), 1)
  assert.deepEqual([...await store.artifacts.entries()], [[sample.id, sample]])
  assert.equal(await store.artifacts.delete(sample.id), undefined)
  assert.equal(await store.artifacts.get(sample.id), undefined)
  assert.equal(await store.artifacts.size(), 0)
})

test('写入不符合 zod schema 的记录会被拒绝，且不落库', async () => {
  const ports = createHostPorts({ storageDomain: new FakeStorageDomain(), sessions: fakeSessions() })
  const store = await ports.store()
  await assert.rejects(
    store.artifacts.put('bad', { ...sample, chatType: 'channel' } as unknown as Artifact),
    /invalid record/,
  )
  assert.equal(await store.artifacts.size(), 0)
  // 允许额外字段（.loose()）：核心以后加字段，旧读端仍可读。
  await store.artifacts.put('extra', { ...sample, id: 'extra', topic: '虚构主题', futureField: 1 } as Artifact)
  assert.deepEqual(await store.artifacts.get('extra'), { ...sample, id: 'extra', topic: '虚构主题', futureField: 1 })
})

test('dispose() 关闭域；之后再 store() 被拒绝', async () => {
  const storageDomain = new FakeStorageDomain()
  const ports = createHostPorts({ storageDomain, sessions: fakeSessions() })
  await ports.store()
  await ports.dispose()
  assert.equal(storageDomain.opened[0]?.closed, true)
  await assert.rejects(ports.store(), /disposed/)
})

test('没有 storageDomain 服务时 store() 抛出明确错误', async () => {
  const ports = createHostPorts({ sessions: fakeSessions(), logger: fakeLogger() })
  await assert.rejects(ports.store(), /storageDomain is not mounted/)
})
