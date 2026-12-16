import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { ZCode } from '../src/zcode.js'
import type { Operation } from '../src/types.js'

const sid = 'sess_synthetic'
const prompt = '模拟群消息\n演示时间是十点 ✅'
type Data = Record<string, unknown>

function fixture(dataPath = join(tmpdir(), 'dingrelay-fake-plugin')) {
  const project = { kind: 'app', sourceServerId: 'local', projectId: 'test-project' }
  const session = { kind: 'app', workspacePath: join(dataPath, 'workspace'),
    project, sessionId: sid, sourceServerId: 'local' }
  const operation = { session, sessionId: sid, commandId: 'test-command' }
  const calls: string[] = []
  const summary: Data = { session, archived: false, availableActions: ['sendToSession'] }
  const response: Data = { session, operation, requestId: 'test-request',
    admission: 'accepted', delivery: 'start_now' }
  const snapshot: Data = { sessionId: sid, mode: 'build' }
  const completed: Data = { status: 'completed', operations: [{ operation, status: 'completed' }] }
  const api = {
    async readSession(input: Data): Promise<unknown> {
      calls.push('read')
      assert.deepEqual(input, { sessionId: sid, view: 'summary' })
      return { view: 'summary', summary }
    },
    async readRows(input: Data): Promise<unknown> {
      calls.push('load')
      assert.deepEqual(input, { sessionId: sid, limit: 1 })
      return { rows: [{ content: 'private' }] }
    },
    onDidChangeInteractions(input: Data, listener: (event: Data) => void, _onError: (error: unknown) => void) {
      calls.push('subscribe')
      assert.deepEqual(input, { sessionId: sid })
      listener(snapshot)
      return { dispose() { calls.push('dispose') } }
    },
    async createSession(input: Data): Promise<unknown> {
      calls.push('create')
      assert.deepEqual(input, { mode: 'build', prompt })
      return { ...response, creation: 'created', firstInput: response.admission }
    },
    async sendToSession(input: Data): Promise<unknown> {
      calls.push('send')
      assert.equal(input.session, session)
      assert.equal(input.prompt, prompt)
      return response
    },
    async waitSessions(input: { operations: Operation[] }): Promise<unknown> {
      calls.push('wait')
      assert.equal(input.operations[0], operation)
      return completed
    }
  }
  const ctx = { extension: { id: 'fake', dataPath }, sessions: api,
    grants: { request: async (): Promise<unknown> => ({ granted: ['sessions.write'] }) } }
  const host = new ZCode(ctx, 100, 100)
  return { ctx, host, api, session, project, summary, snapshot, response, operation, completed, calls }
}

test('ZCode requires an explicit grant and never forwards SDK errors', async () => {
  const { ctx, host, calls } = fixture()
  assert.throws(() => new ZCode({}), /^Error: UNSUPPORTED$/)
  await assert.rejects(host.target(), /^Error: AUTH$/)
  ctx.grants.request = async () => ({ granted: ['sessions.read'] })
  assert.equal(await host.grant(), false)
  ctx.grants.request = async () => { throw Object.assign(new Error('private'), { code: 'host-unavailable' }) }
  await assert.rejects(host.grant(), /^Error: OFFLINE$/)
  assert.deepEqual(calls, [])
})

test('create carries the first prompt once and binds a concrete project before waiting', async () => {
  const { host, calls, project, operation } = fixture()
  await host.grant()
  const target = await host.target()
  assert.equal(target.projectId, 'plugin:own')
  await host.prepare(target)
  const receipt = await host.send(target, prompt)
  assert.equal(receipt.admission, 'accepted')
  assert.equal(receipt.created, true)
  assert.equal(receipt.sessionId, sid)
  assert.equal(receipt.projectId, project.projectId)
  assert.equal(receipt.operation, operation)
  assert.equal(await host.wait({ ...target, projectId: project.projectId, sessionId: sid }, operation), 'completed')
  assert.deepEqual(calls, ['create', 'wait'])
})

test('existing target is verified and loaded without reading transcripts or opening the UI', async () => {
  const { host, calls, response } = fixture()
  await host.grant()
  const target = await host.target(sid)
  assert.equal(target.sessionId, sid)
  await host.prepare(target)
  response.delivery = 'queued'
  const receipt = await host.send(target, prompt)
  assert.equal(receipt.delivery, 'queued')
  assert.equal(receipt.admission, 'accepted')
  const check = ['read', 'load', 'subscribe', 'dispose']
  assert.deepEqual(calls, ['read', ...check, ...check, 'send'])
})

test('unknown, archived, remote, mismatched and out-of-project targets cannot receive data', async () => {
  const { host, session, calls, summary } = fixture()
  await host.grant()
  await assert.rejects(host.target(''), /STALE/)
  const target = await host.target(sid)
  for (const field of ['workspace', 'host', 'projectId', 'sessionId']) {
    const result = await host.send({ ...target, [field]: 'sess_swapped' }, prompt)
    assert.equal(result.admission, 'rejected')
  }
  for (const patch of [{ project: undefined }, { sourceServerId: 'remote' },
    { workspacePath: '/other' }, { sessionId: 'sess_swapped' }, { kind: 'cli' }]) {
    summary.session = { ...session, ...patch }
    await assert.rejects(host.target(sid), /UNSUPPORTED|STALE/)
  }
  summary.session = session
  summary.archived = true
  await assert.rejects(host.prepare(target), /STALE/)
  assert.ok(!calls.includes('load') && !calls.includes('send') && !calls.includes('create'))
})

test('the dedicated workspace cannot be replaced with a symlink', async t => {
  const path = mkdtempSync(join(tmpdir(), 'dingrelay-test-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  const { host, calls } = fixture(path)
  await host.grant()
  const target = await host.target()
  symlinkSync(tmpdir(), target.workspace, 'dir')
  assert.equal((await host.send(target, prompt)).admission, 'rejected')
  assert.deepEqual(calls, [])
})

test('mode changes and revocation between preview and dispatch prevent new writes', async () => {
  const { host, api, snapshot, calls } = fixture()
  await host.grant()
  const target = await host.target(sid)
  await host.prepare(target)
  for (const mode of ['guarded', 'yolo', 'plan', 'unknown', undefined]) {
    snapshot.mode = mode
    assert.equal((await host.send(target, prompt)).reason, 'UNSUPPORTED')
  }
  api.readSession = async () => { throw Object.assign(new Error('private'), { code: 'not-granted' }) }
  assert.equal((await host.send(target, prompt)).reason, 'AUTH')
  await assert.rejects(host.target(), /AUTH/)
  assert.equal(calls.filter(c => c === 'dispose').length, 6)
  assert.ok(!calls.includes('send'))
})

test('another session snapshot never authorizes this session, even on timeout', async () => {
  const { ctx, snapshot, calls } = fixture()
  snapshot.sessionId = 'sess_elsewhere'
  const host = new ZCode(ctx, 15)
  await host.grant()
  assert.equal((await host.send(await host.target(sid), prompt)).reason, 'OFFLINE')
  assert.equal(calls.at(-1), 'dispose')
  assert.ok(!calls.includes('send'))
})

test('a rejected first input retains the new binding, a cold rejection neither retries nor recreates', async () => {
  const { host, response, calls } = fixture()
  await host.grant()
  Object.assign(response, { admission: 'rejected', delivery: 'none', reason: 'private' })
  const first = await host.send(await host.target(), prompt)
  assert.equal(first.created, true)
  assert.equal(first.sessionId, sid)
  assert.equal(first.reason, 'REJECTED')
  response.reason = 'proto.sessionNotFound'
  const next = await host.send(await host.target(sid), prompt)
  assert.equal(next.reason, 'proto.sessionNotFound')
  assert.equal(next.admission, 'rejected')
  assert.deepEqual(calls.filter(c => ['send', 'create'].includes(c)), ['create', 'send'])
})

test('contradictory, mismatched and missing replies are uncertain; no automatic retry', async () => {
  const { host, api, session, response, operation } = fixture()
  await host.grant()
  const target = await host.target(sid)
  for (const patch of [{ session: { ...session, sessionId: 'sess_other' } },
    { delivery: 'none' }, { operation: { ...operation, sessionId: 'sess_other' } }]) {
    api.sendToSession = async () => ({ ...response, ...patch })
    assert.equal((await host.send(target, prompt)).admission, 'unknown')
  }
  api.sendToSession = async () => ({ ...response, operation: undefined })
  assert.equal((await host.send(target, prompt)).admission, 'accepted')
  api.sendToSession = async () => { throw new Error('private') }
  assert.deepEqual(await host.send(target, prompt), { admission: 'unknown', delivery: 'unknown' })
})

test('wait requires a matching operation, target and completed status at both levels', async () => {
  const { host, completed, operation, calls } = fixture()
  await host.grant()
  const target = await host.target(sid)
  assert.equal(await host.wait({ ...target, sessionId: 'sess_swapped' }, operation), 'unknown')
  assert.ok(!calls.includes('wait'))
  completed.status = 'timed_out'
  assert.equal(await host.wait(target, operation), 'unknown')
  completed.status = 'completed'
  completed.operations = [{ status: 'completed', operation: { ...operation, commandId: 'other' } }]
  assert.equal(await host.wait(target, operation), 'unknown')
  completed.operations = [{ status: 'failed', operation }]
  assert.equal(await host.wait(target, operation), 'failed')
  completed.operations = [{ status: 'completed', operation }]
  assert.equal(await host.wait(target, operation), 'completed')
})

test('readiness failures stop loading and cannot trigger a write', async () => {
  const { host, api, calls } = fixture()
  await host.grant()
  const target = await host.target(sid)
  api.readRows = async () => ({ rows: null })
  await assert.rejects(host.prepare(target), /UNSUPPORTED/)
  api.readRows = async () => ({ rows: [] })
  api.onDidChangeInteractions = (_request, notify) => {
    notify({ sessionId: sid, mode: 'build' })
    notify({ sessionId: sid, mode: 'guarded' })
    return { dispose() { calls.push('dispose') } }
  }
  assert.equal((await host.send(target, prompt)).reason, 'UNSUPPORTED')
  api.onDidChangeInteractions = (_request, _notify, onError) => {
    onError({ code: 'forbidden' })
    return { dispose() { calls.push('dispose') } }
  }
  assert.equal((await host.send(target, prompt)).reason, 'UNSUPPORTED')
  assert.deepEqual(calls, ['read', 'read', 'read', 'dispose', 'read', 'dispose'])
})

test('late write, cancellation, lost grant and absent operation cannot trigger a replay', async () => {
  const { ctx, api, calls } = fixture()
  const host = new ZCode(ctx, 100, 10)
  ctx.grants.request = async () => { throw { code: 'cancelled' } }
  assert.equal(await host.grant(), false)
  ctx.grants.request = async () => ({ granted: ['sessions.write'] })
  await host.grant()
  const target = await host.target()
  assert.equal((await host.send(target, '   ')).admission, 'rejected')
  api.createSession = async () => { calls.push('create'); return new Promise(() => {}) }
  assert.equal((await host.send(target, prompt)).admission, 'unknown')
  assert.deepEqual(calls, ['create'])
  api.createSession = async () => ({ creation: 'rejected', firstInput: 'rejected', delivery: 'none' })
  assert.equal((await host.send(target, prompt)).admission, 'rejected')
  api.createSession = async () => { throw { code: 'not-granted' } }
  assert.equal((await host.send(target, prompt)).reason, 'AUTH')
  await assert.rejects(host.prepare(target), /AUTH/)
})

test('wait rejects completion from another project and ignores a transport error', async () => {
  const { host, completed, operation, api } = fixture()
  await host.grant()
  const target = await host.target(sid)
  const wrong = { ...operation.session, project: { ...operation.session.project, projectId: 'swapped' } }
  completed.operations = [{ status: 'completed', operation: { ...operation, session: wrong } }]
  assert.equal(await host.wait(target, operation), 'unknown')
  api.waitSessions = async () => { throw { code: 'not-granted', message: 'private' } }
  assert.equal(await host.wait(target, operation), 'unknown')
  await assert.rejects(host.prepare(target), /AUTH/)
})
