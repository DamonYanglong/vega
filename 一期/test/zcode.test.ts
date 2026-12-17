import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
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
  const host = new ZCode(ctx, 100, 100, () => 'build')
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

test('pause during final preparation stops both creation and append before dispatch', async () => {
  for (const id of [undefined,sid]) {
    const {host,calls}=fixture()
    await host.grant()
    const target=await host.target(id)
    let active=true
    const pending=host.send(target,prompt,()=>active)
    active=false
    const receipt=await pending
    assert.equal(receipt.admission,'rejected')
    assert.equal(receipt.reason,'STALE')
    assert.ok(!calls.includes('create') && !calls.includes('send'))
  }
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

test('the last user text must match the entire preview in the same dedicated session', async () => {
  const {host,api,session,summary,calls}=fixture()
  await host.grant()
  const target=await host.target(sid)
  const messages = [{role:'user',text:prompt},{role:'assistant',text:'OK'}]
  const result = {session:{...session},messages}
  api.readSession=async ({view})=>view==='summary'?{view,summary}:result
  assert.equal(await host.matchesInput(target,prompt),true)
  assert.equal(await host.matchesInput({...target,projectId:'other'},prompt),false)
  messages.push({role:'user',text:prompt+' changed'})
  assert.equal(await host.matchesInput(target,prompt),false)
  result.session.sessionId='sess_elsewhere'
  assert.equal(await host.matchesInput(target,prompt+' changed'),false)
  assert(!calls.includes('create')&&!calls.includes('send'))
})

test('单会话连续直转时沿游标核对最后一次输入，不能把最早四条误当作最新四条', async () => {
  const { host, api, session, summary, calls } = fixture()
  await host.grant()
  const target = await host.target(sid)
  const cursors: unknown[] = []
  const first = [{role:'user',text:'第一条'},{role:'assistant',text:'已阅'},
    {role:'user',text:'第二条'},{role:'assistant',text:'已阅'}]
  api.readSession = async ({ view, cursor }) => {
    if (view === 'summary') return { view, summary }
    cursors.push(cursor)
    if (cursor === undefined) return { session, messages:first, nextCursor:'page-two' }
    if (cursor === 'page-two') return { session, messages:[{role:'user',text:prompt}], nextCursor:'page-three' }
    return { session, messages:[{role:'assistant',text:'已阅'}] }
  }
  assert.equal(await host.matchesInput(target,prompt),true)
  assert.deepEqual(cursors,[undefined,'page-two','page-three'])
  assert.equal(await host.matchesInput(target,'第二条'),false)
  assert.ok(!calls.includes('create') && !calls.includes('send'))
})

test('后续分页的会话或项目不一致、游标循环与读取超时均不确认，不补投', async () => {
  const { ctx, api, session, project, summary, calls } = fixture()
  const host = new ZCode(ctx, 50)
  await host.grant()
  const target = await host.target(sid)
  const page = { session, messages:[{role:'user',text:prompt}] }
  for (const next of [
    { ...page, session:{...session,sessionId:'sess_other'} },
    { ...page, session:{...session,project:{...project,projectId:'other'}} },
    { ...page, nextCursor:'same' },
    { ...page, nextCursor:{} },
    undefined
  ]) {
    let reads = 0
    api.readSession = async ({view, cursor}) => {
      if (view === 'summary') return { view, summary }
      reads++
      if (cursor === undefined) return { ...page, nextCursor:'same' }
      if (!next) return new Promise(() => {})
      return next
    }
    assert.equal(await host.matchesInput(target,prompt),false)
    assert.equal(reads,2)
  }
  assert.ok(!calls.includes('create') && !calls.includes('send'))
})

function ordinary(t: TestContext) {
  const f = fixture()
  const workspace = mkdtempSync(join(tmpdir(), 'vega-synthetic-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const pin = { workspace, sessionId: sid, projectId: f.project.projectId }
  f.session.workspacePath = workspace
  f.summary.status = 'idle'
  return { ...f, pin, origin: f.host.origin(pin) }
}

test('默认读取预算覆盖 6.8 秒冷启动，上限 20 秒，显式超时仍会阻止迟到的加载触发投递', async t => {
  t.mock.timers.enable({ apis: ['setTimeout','Date'] })
  for (const [timeout,delay,accepted] of [
    [undefined,6800,true],[undefined,19999,true],[undefined,20001,false],[5000,6800,false]
  ] as const) {
    const {ctx,pin,api,calls}=ordinary(t)
    const host=new ZCode(ctx,timeout,100,()=>'build')
    await host.grant()
    const load=api.readRows
    api.readRows=async args=>{
      const result=await load(args)
      await new Promise(resolve=>setTimeout(resolve,delay))
      return result
    }
    const result=host.origin(pin).send(prompt,'test-request',()=>true)
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(calls,['read','load'])
    t.mock.timers.tick(delay)
    const receipt=await result
    assert.equal(receipt.admission,accepted?'accepted':'rejected')
    if (!accepted) assert.equal(receipt.reason,'OFFLINE')
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(calls,accepted?['read','load','read','send']:['read','load'])
  }
})

test('同步索引核对耗尽读取预算时，不再唤醒会话或投递',async t=>{
  t.mock.timers.enable({apis:['Date']})
  const {ctx,pin,calls}=ordinary(t)
  const host=new ZCode(ctx,100,100,()=>{
    t.mock.timers.tick(55)
    return 'build'
  })
  await host.grant()
  const result=await host.origin(pin).send(prompt,'test-request',()=>true)
  assert.equal(result.reason,'OFFLINE')
  assert.deepEqual(calls,['read'])
})

test('仅向绑定的普通会话投递，保留原有专用项目边界和请求标识', async t => {
  const { host, api, calls, origin, pin, operation, session } = ordinary(t)
  await assert.rejects(origin.ready(), /AUTH/)
  await host.grant()
  await assert.rejects(host.target(sid), /UNSUPPORTED/)
  const dedicated = await host.target()
  assert.equal((await host.send({ ...dedicated, ...pin }, prompt)).reason, 'STALE')
  assert.equal(await host.wait({ ...dedicated, ...pin }, operation), 'unknown')
  calls.length = 0
  pin.sessionId = 'sess_changed'
  assert.equal(await origin.ready(), true)
  assert.deepEqual(calls, ['read', 'load', 'read'])
  const send = api.sendToSession
  api.sendToSession = async input => {
    assert.deepEqual(input, { session, prompt, requestId: 'test-request' })
    return send(input)
  }
  const receipt = await origin.send(prompt, 'test-request', () => true)
  assert.equal(receipt.admission, 'accepted')
  assert.equal(receipt.sessionId, sid)
  assert.equal(receipt.created, false)
  assert.equal(receipt.operation, operation)
  assert.equal(await origin.wait(operation), 'completed')
  assert.deepEqual(calls.slice(-3), ['read', 'send', 'wait'])
  assert.ok(!calls.includes('create') && !calls.includes('subscribe'))
})

test('普通会话默认限定 build，只有明确指定 yolo 才能准备、投递和核对该模式的回执',async t=>{
  const {ctx,pin,calls,operation}=ordinary(t)
  let actual:'build'|'yolo'|undefined='yolo'
  const host=new ZCode(ctx,100,100,()=>actual)
  await host.grant()
  assert.throws(()=>host.origin(pin,'guarded' as 'build'),/STALE/)
  const strict=host.origin(pin)
  const explicit=host.origin(pin,'yolo')
  await assert.rejects(strict.ready(),/STALE/)
  assert.equal((await strict.send(prompt,'test-request',()=>true)).reason,'STALE')
  assert.equal(await strict.wait(operation),'unknown')
  assert.deepEqual(calls,[])
  assert.equal(await explicit.ready(),true)
  assert.equal((await explicit.send(prompt,'test-request',()=>true)).admission,'accepted')
  assert.equal(await explicit.wait(operation),'completed')
  actual='build'
  await assert.rejects(explicit.ready(),/STALE/)
  assert.equal((await explicit.send(prompt,'test-request',()=>true)).reason,'STALE')
  assert.equal(await explicit.wait(operation),'unknown')
  assert.equal(await strict.ready(),true)
  actual=undefined
  await assert.rejects(strict.ready(),/STALE/)
  assert.equal(calls.filter(c=>c==='send').length,1)
  assert.equal(calls.filter(c=>c==='wait').length,1)
})

test('模式在摘要、加载、复核或最终回调期间变化，拒绝进入下一步',async t=>{
  for (const expected of ['build','yolo'] as const) for (const phase of ['first','load','second','active']) {
    const {ctx,pin,calls,api}=ordinary(t)
    let actual:'build'|'yolo'=expected
    const drift=()=>{actual=expected==='build'?'yolo':'build'}
    const host=new ZCode(ctx,100,100,()=>actual)
    await host.grant()
    const read=api.readSession,load=api.readRows
    api.readSession=async input=>{
      const result=await read(input)
      if (phase===(calls.includes('load')?'second':'first')) drift()
      return result
    }
    api.readRows=async input=>{
      const result=await load(input)
      if (phase==='load') drift()
      return result
    }
    let invoked=false
    const result=await host.origin(pin,expected).send(prompt,'test-request',()=>{
      invoked=true
      if (phase==='active') drift()
      return true
    })
    assert.equal(result.reason,'STALE',phase)
    assert.equal(invoked,phase==='active')
    assert.deepEqual(calls,phase==='first'?['read']:phase==='load'?['read','load']:['read','load','read'])
  }
})

test('繁忙或待审批时不加载，加载后或发送前变忙都不写入', async t => {
  const { host, origin, api, calls, summary } = ordinary(t)
  await host.grant()
  for (const status of ['running', 'needs_attention']) {
    summary.status = status
    assert.equal(await origin.ready(), false)
    assert.equal((await origin.send(prompt, 'test-request', () => true)).reason, 'BUSY')
  }
  assert.ok(!calls.includes('load'))
  summary.status = 'idle'
  const load = api.readRows
  api.readRows = async input => {
    summary.status = 'running'
    return load(input)
  }
  assert.equal(await origin.ready(), false)
  api.readRows = load
  summary.status = 'idle'
  assert.equal(await origin.ready(), true)
  summary.executionId = 'test-execution'
  assert.equal((await origin.send(prompt, 'test-request', () => true)).reason, 'BUSY')
  assert.ok(!calls.includes('send') && !calls.includes('create'))
})

test('路径、项目、会话、归档和宿主可用性必须逐次核实', async t => {
  const { host, pin, session, summary, calls, origin, project, api } = ordinary(t)
  await host.grant()
  for (const patch of [{ workspace: '.' }, { sessionId: '' }, { projectId: 'plugin:own' }]) {
    assert.throws(() => host.origin({ ...pin, ...patch }), /STALE/)
  }
  for (const patch of [
    { kind: 'cli' }, { sessionId: 'sess_changed' }, { sourceServerId: 'remote' },
    { project: undefined }, { project: { ...project, projectId: 'unbound' } },
    { project: { ...project, sourceServerId: 'remote' } }, { workspacePath: '/other' }
  ]) {
    summary.session = { ...session, ...patch }
    await assert.rejects(origin.ready(), /STALE|UNSUPPORTED/)
  }
  summary.session = session
  summary.archived = true
  await assert.rejects(origin.ready(), /STALE/)
  summary.archived = false
  summary.status = 'unknown'
  await assert.rejects(origin.ready(), /UNSUPPORTED/)
  summary.status = 'idle'
  summary.availableActions = []
  await assert.rejects(origin.ready(), /UNSUPPORTED/)
  assert.ok(!calls.includes('load'))
  summary.availableActions = ['sendToSession']
  api.readRows = async () => ({ rows: [] })
  await assert.rejects(origin.ready(), /UNSUPPORTED/)
  assert.ok(!calls.includes('send') && !calls.includes('create'))
})

test('投递前再次检查本地授权，暂停、撤权或缺失请求标识都不发送', async t => {
  const { host, origin, calls, api } = ordinary(t)
  await host.grant()
  assert.equal(await origin.ready(), true)
  assert.equal((await origin.send(prompt, 'test-request', () => false)).reason, 'STALE')
  assert.equal((await origin.send(prompt, '', () => true)).admission, 'rejected')
  api.readSession = async () => { throw { code: 'not-granted', message: 'private' } }
  assert.equal((await origin.send(prompt, 'test-request', () => true)).reason, 'AUTH')
  assert.equal(host.authorized(), false)
  assert.ok(!calls.includes('send') && !calls.includes('create'))
})

test('绑定的原会话只需要核对、追加和查询回执，不依赖新建或控制审批能力', async t => {
  const { api, host, origin, operation, pin, calls } = ordinary(t)
  Object.assign(api, { createSession: undefined, onDidChangeInteractions: undefined })
  await host.grant()
  await assert.rejects(host.target(sid), /UNSUPPORTED/)
  assert.equal(await origin.ready(), true)
  assert.equal((await origin.send(prompt, 'test-request', () => true)).admission, 'accepted')
  assert.equal(await origin.wait(operation), 'completed')
  rmSync(pin.workspace, { recursive: true })
  symlinkSync(tmpdir(), pin.workspace, 'dir')
  assert.equal(await origin.wait(operation), 'unknown')
  assert.equal((await origin.send(prompt, 'test-request', () => true)).reason, 'STALE')
  assert.equal(calls.filter(call => call === 'wait').length, 1)
  assert.equal(calls.filter(call => call === 'send').length, 1)
})

test('普通会话拒绝跨项目回执和其他请求的结果，不对异常自动重试', async t => {
  const { host, session, origin, operation, api, response, calls, completed } = ordinary(t)
  await host.grant()
  const other = { ...operation, session: { ...session, workspacePath: '/other' } }
  assert.equal(await origin.wait(other), 'unknown')
  assert.ok(!calls.includes('wait'))
  completed.operations = [{ status: 'completed', operation: other }]
  assert.equal(await origin.wait(operation), 'unknown')
  for (const patch of [{ requestId: 'other' }, { operation: other }, { operation: undefined }]) {
    api.sendToSession = async () => ({ ...response, ...patch })
    assert.equal((await origin.send(prompt, 'test-request', () => true)).admission, 'unknown')
  }
  api.sendToSession = async () => { calls.push('send'); throw new Error('private') }
  assert.deepEqual(await origin.send(prompt, 'test-request', () => true),
    { admission: 'unknown', delivery: 'unknown' })
  assert.equal(calls.filter(call => call === 'send').length, 1)
  api.sendToSession = async () => { throw { code: 'not-granted' } }
  assert.equal((await origin.send(prompt, 'test-request', () => true)).admission, 'unknown')
  assert.equal(host.authorized(), false)
})
