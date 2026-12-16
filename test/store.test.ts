import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Store } from '../src/store.js'
import type { AppConfig, MessageKey, Receipt, Target } from '../src/types.js'

const key: MessageKey = {
  corpId: 'demo-organization', userId: 'demo-reader', conversationId: 'one-chat', messageId: '001'
}
const second = { ...key, messageId: '002' }
const other = { ...key, conversationId: 'another-chat' }
const fresh: Target = { host: 'zcode-demo', workspace: 'private-demo-workspace', projectId: 'plugin:own' }
const target = { ...fresh, sessionId: 'demo-session', projectId: 'assigned-project' }
const accepted: Receipt = {
  admission: 'accepted', delivery: 'start_now', sessionId: target.sessionId, projectId: target.projectId
}
const unknown: Receipt = { admission: 'unknown', delivery: 'unknown' }
const rejected: Receipt = { admission: 'rejected', delivery: 'none' }
const week = 7 * 86_400_000

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dingrelay-test-'))
  const file = join(dir, 'state.sqlite')
  const secret = randomBytes(32)
  const handles: Store[] = []
  const open = (clock: () => number = Date.now) => {
    const store = new Store(file, secret, clock)
    handles.push(store)
    return store
  }
  t.after(() => {
    for (const db of handles) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { open, file, dir, secret }
}

test('N05, B02: message identity uses full opaque tuple, independent of binding changes', t => {
  const { open } = fixture(t)
  const a = open()
  for (const message of [
    key, other, { ...key, corpId: 'another-org' }, { ...key, userId: 'another-user' },
    { ...key, messageId: '1' }, { ...key, conversationId: 'a:b', messageId: 'c' },
    { ...key, conversationId: 'a', messageId: 'b:c' }
  ]) {
    assert.equal(a.claim(message), true)
    assert.equal(a.claim(message), false)
    a.ignore(message)
  }
  assert.throws(() => a.claim({ ...key, userId: '' }), /INVALID/)
  assert.equal(a.ignored(key), true)
  a.close()
  const b = open()
  assert.equal(b.claim(key), false)
  assert.equal(b.ignored(key), true)
  assert.throws(() => b.begin(key, target), /STALE/)
  assert.throws(() => b.ignore(key), /STALE/)
  b.clear()
  assert.equal(b.claim(key), true)
  b.release(key)
  assert.equal(b.claim(key), true)
})

test('N04, B07, N11: independent source queues, target lock and real project assignment', t => {
  const store = fixture(t).open()
  for (const k of [key, second, other]) assert(store.claim(k))
  const id = store.begin(key, fresh)
  assert.throws(() => store.begin(second, fresh), /BLOCKED/)
  assert.throws(() => store.clear(), /BLOCKED/)
  assert.throws(() => store.unbind(key), /BLOCKED/)
  const existing = { ...target, sessionId: 'explicit-session' }
  const concurrent = store.begin(other, existing)
  assert.deepEqual(store.binding(other), existing)
  store.settle(concurrent, { ...accepted, sessionId: existing.sessionId })
  store.settle(id, { ...accepted, created: true })
  assert.deepEqual(store.binding(second), target)
  assert.throws(() => store.begin(second, fresh), /STALE/)
  assert.throws(() => store.begin(second, { ...target, workspace: 'changed' }), /STALE/)
  assert.throws(() => store.begin(second, { ...target, projectId: '' }), /INVALID/)
  const appendId = store.begin(second, target)
  store.settle(appendId, accepted)
  store.finish(appendId, 'completed')
  assert.equal(store.receipt(second)?.outcome, 'completed')
  assert.throws(() => store.finish(appendId, 'failed'), /STALE/)
  store.unbind(key)
  assert.equal(store.binding(key), undefined)
  assert.equal(store.claim(key), false)
  assert.deepEqual(store.binding(other), existing)
  assert.throws(() => store.finish(id, 'completed'), /STALE/)
})

test('B13: target ownership survives restarts and unbinding, including a new project alias', t => {
  const { open } = fixture(t)
  const a = open()
  a.claim(key)
  a.claim(other)
  const id = a.begin(key, target)
  assert.throws(() => a.begin(other, target), /BLOCKED/)
  a.settle(id, accepted)
  a.unbind(key)
  a.close()
  const b = open()
  b.claim(other)
  assert.throws(() => b.begin(other, { ...target, projectId: 'other-project' }), /BLOCKED/)
  const attempt = b.begin(other, fresh)
  assert.throws(() => b.settle(attempt, { ...accepted, created: true }), /UNCERTAIN/)
  assert.equal(b.binding(other), undefined)
  assert.equal(b.pending().length, 1)
  b.resolve(attempt, 'abandon')
  b.clear()
  assert(b.claim(other))
  b.begin(other, target)
})

test('F04, F13: explicit rejection requires a fresh preview, never recreates a known session', t => {
  const s = fixture(t).open()
  s.claim(key)
  const id = s.begin(key, fresh)
  s.settle(id, { ...rejected, created: true, sessionId: target.sessionId, projectId: target.projectId })
  assert.deepEqual(s.binding(key), target)
  assert.equal(s.claim(key), false)
  s.reopen(key)
  assert.equal(s.claim(key), true)
  assert.throws(() => s.begin(key, fresh), /STALE/)
  const retry = s.begin(key, target)
  s.settle(retry, { ...rejected, reason: 'proto.sessionNotFound', sessionId: target.sessionId })
  assert.deepEqual(s.binding(key), target)
  assert.equal(s.receipt(key)?.reason, 'proto.sessionNotFound')
  s.reopen(key)
  s.claim(key)
  s.settle(s.begin(key, target), { ...rejected, reason: 'AUTH' })
  assert.equal(s.receipt(key)?.admission, 'rejected')
  assert.throws(() => s.settle(id, accepted), /STALE/)
})

test('N06, F14, F15: accepted and queued stays accepted despite lost operation result', t => {
  const { open } = fixture(t)
  const a = open()
  a.claim(key)
  const id = a.begin(key, target)
  a.settle(id, { ...accepted, delivery: 'queued' })
  a.finish(id, 'unknown')
  a.close()
  const b = open()
  assert.deepEqual(b.receipt(key), { ...accepted, delivery: 'queued', outcome: 'unknown' })
  assert.deepEqual(b.pending(), [])
  assert.throws(() => b.resolve(id, 'missing'), /STALE/)
  assert.throws(() => b.reopen(key), /STALE/)
  b.release(key)
  assert.equal(b.claim(key), false)
  b.finish(id, 'failed')
  assert.equal(b.receipt(key)?.outcome, 'failed')
  assert.equal(b.claim(key), false)
  b.claim(second)
  const next = b.begin(second, target)
  b.settle(next, accepted)
  b.unbind(second)
  assert.throws(() => b.finish(next, 'completed'), /STALE/)
})

test('F05: unknown write freezes one source only and survives the deduplication horizon', t => {
  let now = 500
  const { open } = fixture(t)
  const s = open(() => now)
  for (const k of [key, second, other]) s.claim(k)
  const id = s.begin(key, fresh)
  s.settle(id, unknown)
  assert.throws(() => s.begin(second, target), /BLOCKED/)
  assert.throws(() => s.unbind(key), /BLOCKED/)
  s.ignore(other)
  now += week - 1
  assert.equal(s.claim(other), false)
  ++now
  assert.equal(s.claim(other), true)
  s.close()
  const b = open(() => now)
  assert.deepEqual(b.pending(), [{ id, key, target: fresh, receipt: unknown }])
  assert.equal(b.claim(key), false)
  assert.throws(() => b.clear(), /BLOCKED/)
  assert.throws(() => b.resolve(id, 'missing'), /BLOCKED/)
  assert.throws(() => b.resolve(id, 'received', { ...target, host: 'elsewhere' }), /STALE/)
  b.resolve(id, 'received', target)
  assert.deepEqual(b.binding(key), target)
  assert.equal(b.claim(key), false)
  assert.throws(() => b.settle(id, { ...accepted, created: true }), /STALE/)
  assert.deepEqual(b.pending(), [])
})

test('F16: target or status contradiction persists before throwing and never overwrites a binding', t => {
  const s = fixture(t).open()
  for (const receipt of [
    { ...accepted, sessionId: 'wrong' }, { ...accepted, projectId: 'wrong' },
    { ...accepted, sessionId: undefined }, { ...accepted, delivery: 'none' as const },
    { ...rejected, delivery: 'start_now' as const }, { ...accepted, created: true }
  ]) {
    assert(s.claim(key))
    const id = s.begin(key, target)
    assert.throws(() => s.settle(id, receipt), /UNCERTAIN/)
    assert.equal(s.receipt(key)?.admission, 'unknown')
    assert.equal(s.pending()[0].id, id)
    assert.deepEqual(s.binding(key), target)
    s.resolve(id, 'missing')
    assert.throws(() => s.resolve(id, 'missing'), /STALE/)
    assert.throws(() => s.settle(id, accepted), /STALE/)
  }
  assert(s.claim(key))
  const id = s.begin(key, target)
  s.settle(id, unknown)
  s.settle(id, accepted)
  assert.equal(s.claim(key), false)
  assert.deepEqual(s.pending(), [])
})

test('F06: 10 abrupt exits recover unfinished writes without replaying acknowledged inputs', t => {
  const worker = `
    import { Store } from ${JSON.stringify(new URL('../src/store.js', import.meta.url).href)}
    const { key, file, target, secret, accepted } = JSON.parse((await import('node:fs')).readFileSync(0, 'utf8'))
    const s = new Store(file, Buffer.from(secret, 'hex'))
    for (const stage of ['claim', 'intent', 'sent-no-reply', 'receipt', 'finished']) {
      const k = { ...key, conversationId: stage }
      s.claim(k)
      if (stage === 'claim') continue
      const sessionId = 'session-' + stage
      const id = s.begin(k, { ...target, sessionId })
      if (stage === 'intent' || stage === 'sent-no-reply') continue
      s.settle(id, { ...accepted, sessionId })
      if (stage === 'finished') s.finish(id, 'completed')
    }
    process.kill(process.pid, 'SIGKILL')
  `
  for (let cycle = 0; cycle < 10; cycle++) {
    const { open, file, secret } = fixture(t)
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', worker], {
      input: JSON.stringify({ key, target, file, secret: secret.toString('hex'), accepted }),
      timeout: 10_000
    })
    assert.equal(child.signal, 'SIGKILL')
    const s = open()
    assert.deepEqual(s.pending().map(r => r.key.conversationId), ['intent', 'sent-no-reply'])
    for (const stage of ['claim', 'intent', 'sent-no-reply', 'receipt', 'finished']) {
      assert.equal(s.claim({ ...key, conversationId: stage }), stage === 'claim')
    }
    assert.equal(s.receipt({ ...key, conversationId: 'finished' })?.outcome, 'completed')
    for (const r of s.pending()) {
      s.resolve(r.id, 'abandon')
      assert(s.ignored(r.key))
    }
    s.close()
  }
})

test('F08: second instance, unsafe mode, bad key or unsupported schema never reset the ledger', t => {
  const { open, secret, file, dir } = fixture(t)
  assert.throws(() => new Store(file, Buffer.alloc(0)), /STORAGE/)
  const db = open()
  db.claim(key)
  db.ignore(key)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.throws(() => open(), /BUSY/)
  db.close()
  assert.throws(() => db.claim(key), /STORAGE/)
  chmodSync(file, 0o400)
  assert.throws(() => open(), /STORAGE/)
  chmodSync(file, 0o600)
  symlinkSync(file, join(dir, 'alias'))
  assert.throws(() => new Store(join(dir, 'alias'), secret), /STORAGE/)
  assert.throws(() => new Store(file, randomBytes(32)), /STORAGE/)
  const reopened = open()
  assert.equal(reopened.claim(key), false)
  reopened.close()
  const raw = new DatabaseSync(file)
  raw.exec('PRAGMA user_version = 999')
  raw.close()
  assert.throws(() => open(), /STORAGE/)
  const check = new DatabaseSync(file, { readOnly: true })
  assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 999)
  check.close()
})

test('F10: no content retained, even encrypted, and no account, scope or route in plaintext', t => {
  const { open, dir, file } = fixture(t)
  const body = 'Synthetic private meeting at ten ✅'
  const config: AppConfig = {
    profile: { profile: 'private-profile', corpId: key.corpId, userId: key.userId, name: 'private-person' },
    groups: [{ id: key.conversationId, name: 'private-group-name' }],
    scope: { directMessages: false, mentions: true, selectedGroupIds: [key.conversationId] },
    historyFor: [key.conversationId]
  }
  const a = open()
  a.setConfig({ ...config, secret: body })
  assert.deepEqual(a.getConfig(), config)
  const incoming = { ...key, text: body, meta: body }
  const selected = { ...target, title: body }
  a.claim(incoming)
  const id = a.begin(incoming, selected)
  a.settle(id, { ...unknown, operation: { commandId: 'private-command', prompt: body },
    reason: body, requestId: 'private-request' })
  assert.deepEqual(a.pending(), [{ id, key, target, receipt: { ...unknown,
    commandId: 'private-command', requestId: 'private-request' } }])
  for (const name of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, name))
    for (const value of [body, key.corpId, key.userId, key.conversationId, target.workspace,
      target.sessionId, target.projectId, 'private-', 'demo-reader']) assert(!bytes.includes(value))
  }
  a.close()
  const b = open()
  assert.deepEqual(b.getConfig<AppConfig>(), config)
  b.close()
  const sqlite = new DatabaseSync(file)
  sqlite.exec("UPDATE state SET value=(SELECT value FROM state WHERE name='key-check') WHERE name='config'")
  sqlite.close()
  const c = open()
  assert.throws(() => c.getConfig(), /STORAGE/)
  c.resolve(id, 'abandon')
  c.clear()
  assert.equal(c.getConfig(), undefined)
})

test('abandoning an incomplete creation keeps deduplication without inventing a target', () => {
  const s = new Store(':memory:', randomBytes(32))
  try {
    s.claim(key)
    const id = s.begin(key, fresh)
    assert.throws(() => s.settle(id, { ...accepted, sessionId: undefined, created: true }), /UNCERTAIN/)
    assert.throws(() => s.resolve(id, 'received'), /BLOCKED/)
    s.resolve(id, 'abandon')
    assert.equal(s.binding(key), undefined)
    assert.equal(s.claim(key), false)
  } finally { s.close() }
})
