/**
 * HostPorts.secret：去重密钥的生成与持久化。
 * - 有 credentials 服务：以 grant 记录存放在 `dsh-vega/dedup-hmac`，重复 init 读回同一密钥。
 * - 无 credentials 服务：退回 vega 域的 secrets 表。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createHostPorts } from '../src/ports.js'
import { FakeStorageDomain, fakeCredentials, fakeLogger, fakeSessions } from './helpers.js'

test('credentials 路径：首次 init 生成 32 字节并写入一次，再次 init 读回同一密钥', async () => {
  const credentials = fakeCredentials()
  const ports = createHostPorts({ storageDomain: new FakeStorageDomain(), sessions: fakeSessions(), credentials, logger: fakeLogger() })
  const ephemeral = ports.secret()
  assert.equal(ephemeral.byteLength, 32, 'init 之前也有临时密钥，核心不会拿到空值')
  await ports.init()
  const first = ports.secret()
  assert.equal(first.byteLength, 32)
  assert.notDeepEqual(first, ephemeral, 'init 后应换成持久化的密钥')
  assert.equal(credentials.writes, 1)
  const record = credentials.records.get('dsh-vega/dedup-hmac') as { kind: string; payload: { v: number; algo: string; key: string } }
  assert.equal(record.kind, 'grant')
  assert.deepEqual({ v: record.payload.v, algo: record.payload.algo }, { v: 1, algo: 'hmac-sha256' })
  assert.equal(Buffer.from(record.payload.key, 'base64').byteLength, 32)
  await ports.dispose()
  const second = createHostPorts({ storageDomain: new FakeStorageDomain(), sessions: fakeSessions(), credentials, logger: fakeLogger() })
  await second.init()
  assert.deepEqual(second.secret(), first, '重启后读回同一密钥')
  assert.equal(credentials.writes, 1, '已有记录时不再写入')
})

test('credentials 里已有畸形记录（算法或 base64 不合规）：被新密钥替换', async () => {
  const credentials = fakeCredentials()
  credentials.records.set('dsh-vega/dedup-hmac', { kind: 'grant', payload: { v: 1, algo: 'x', key: 'not-base64!!' } })
  const ports = createHostPorts({ storageDomain: new FakeStorageDomain(), sessions: fakeSessions(), credentials, logger: fakeLogger() })
  await ports.init()
  assert.equal(credentials.writes, 1)
  assert.equal(ports.secret().byteLength, 32)
  const record = credentials.records.get('dsh-vega/dedup-hmac') as { payload: { algo: string } }
  assert.equal(record.payload.algo, 'hmac-sha256')
})

test('无 credentials 服务：密钥退回 vega 域 secrets 表，并记一条 info', async () => {
  const storageDomain = new FakeStorageDomain()
  const logger = fakeLogger()
  const ports = createHostPorts({ storageDomain, sessions: fakeSessions(), logger })
  await ports.init()
  const first = ports.secret()
  assert.equal(first.byteLength, 32)
  const stored = storageDomain.opened[0]!.table('secrets').get('dedup-hmac') as { v: number; key: string }
  assert.deepEqual(Buffer.from(stored.key, 'base64'), Buffer.from(first))
  assert.ok(logger.entries.some((entry) => entry.level === 'info' && entry.text.includes('dedup secret stored in the vega storage domain')))
})

test('域内已有密钥时以它为准（credentials 可用也只做镜像），重启后密钥不漂移', async () => {
  const storageDomain = new FakeStorageDomain()
  const credentials = fakeCredentials()
  const first = createHostPorts({ storageDomain, sessions: fakeSessions(), logger: fakeLogger() })
  await first.init()
  await first.dispose()
  // 第二次启动：credentials 服务"晚到"可用，域内密钥必须保持不变，并镜像进 credentials
  const second = createHostPorts({ storageDomain, sessions: fakeSessions(), credentials, logger: fakeLogger() })
  await second.init()
  assert.deepEqual(second.secret(), first.secret(), '重启后密钥不变')
  assert.equal(credentials.writes, 1, '域内已有、credentials 没有：补写一份镜像')
  const record = credentials.records.get('dsh-vega/dedup-hmac') as { payload: { key: string } }
  assert.equal(Buffer.from(record.payload.key, 'base64').compare(Buffer.from(first.secret())), 0)
  await second.dispose()
  // 第三次启动：credentials 不可用，仍读域内同一把
  const third = createHostPorts({ storageDomain, sessions: fakeSessions(), logger: fakeLogger() })
  await third.init()
  assert.deepEqual(third.secret(), first.secret())
})

test('域内密钥畸形：重新生成并覆盖，credentials 里同步替换', async () => {
  const storageDomain = new FakeStorageDomain()
  const credentials = fakeCredentials()
  const ports = createHostPorts({ storageDomain, sessions: fakeSessions(), credentials, logger: fakeLogger() })
  await ports.store()
  storageDomain.opened[0]!.table('secrets').put('dedup-hmac', { v: 1, algo: 'hmac-sha256', key: '%%%not-base64%%%' })
  await ports.init()
  assert.equal(ports.secret().byteLength, 32)
  const stored = storageDomain.opened[0]!.table('secrets').get('dedup-hmac') as { key: string }
  assert.equal(Buffer.from(stored.key, 'base64').compare(Buffer.from(ports.secret())), 0, '域内已覆盖为新密钥')
  assert.equal(credentials.writes, 1)
})

test('log()：按级别输出，带 vega-host 前缀，消息中的 % 不被当作占位符', () => {
  const logger = fakeLogger()
  const ports = createHostPorts({ sessions: fakeSessions(), logger })
  ports.log('warn', '100% 完成', { id: 'x' })
  assert.deepEqual(logger.entries, [{ level: 'warn', text: 'vega-host: 100% 完成 {"id":"x"}' }])
})
