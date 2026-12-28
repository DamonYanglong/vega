/**
 * Vega 对话（Dot 入口）的宿主侧编排：找到或创建常驻会话并挂到工作区、开任务、
 * 给 Vega 对话的 agent 装人设与工具、任务结束时回传。全部用假宿主服务与 Vega 对话宿主的替身。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { DELEGATION_LINE } from '../src/adapter/ownerTurn.js'
import type { Task } from '../src/contract.js'

import { DEFAULT_DOT_CONFIG, DOT_PERSONA, DOT_TITLE, ensureDotSession, installDotAgent, openTask, resolveDotCwd, type DotAgent, type DotAgentContext, type DotDeps, type DotHostServices } from '../src/dot.js'
import { fakeDotHost, fakeLogger, fakeSessions, fakeCtx, FakeSessionController, ownerTurn, textOf, wokenTurn, type FakeCtx, type FakeAgent, type FakeDotHost, type HostEvent } from './helpers.js'

interface Harness {
  ctx: FakeCtx
  controller: FakeSessionController
  core: FakeDotHost
  deps: DotDeps
  tasks: Map<string, Task>
  cwd: string
  workspaces: Array<{ path: string; title?: string; attached: string[] }>
  pinned: string[]
  renamed: Array<{ sessionId: string; title: string }>
  agentScope: Map<string, { sections: unknown[]; tools: ToolDefinition[] }>
  announce(agent: DotAgent): Promise<void>
}

/** 带工作区注册与标题服务的假宿主。 */
function harness(options: { withRegistry?: boolean } = {}): Harness {
  const cwd = mkdtempSync(join(tmpdir(), 'vega-dot-unit-'))
  const controller = new FakeSessionController()
  const core = fakeDotHost()
  const workspaces: Harness['workspaces'] = []
  const pinned: string[] = []
  const renamed: Harness['renamed'] = []
  const agentScope = new Map<string, { sections: unknown[]; tools: ToolDefinition[] }>()
  // 宿主按 serial 方式等待所有 agent/created 监听器，复用活动 agent 时则不会再次发事件。
  const announce = async (agent: DotAgent) => {
    for (const listener of ctx.listeners.get('agent/created') ?? []) await listener({ agent } as never)
  }
  // 给每个假 agent 一个带 systemPrompt / tools 的作用域，模拟 agent.ctx
  const originalCreate = controller.create.bind(controller)
  controller.create = async (request) => {
    const result = await originalCreate(request)
    const agent = controller.agents.get(request.sessionId) as FakeAgent & { ctx?: DotAgentContext }
    const scope = { sections: [] as unknown[], tools: [] as ToolDefinition[] }
    agentScope.set(request.sessionId, scope)
    agent.ctx = {
      systemPrompt: { getSectionOrder: () => 10, section: (s: unknown) => { scope.sections.push(s); return () => { const i = scope.sections.indexOf(s); if (i >= 0) scope.sections.splice(i, 1) } } },
      tools: { register: (tool: ToolDefinition) => { scope.tools.push(tool); return () => { const i = scope.tools.indexOf(tool); if (i >= 0) scope.tools.splice(i, 1) } } },
    }
    await announce(agent)
    return result
  }
  const ctx = fakeCtx({
    sessionController: controller,
    sessions: fakeSessions(),
    ...(options.withRegistry === false ? {} : {}),
  }) as FakeCtx
  // workspaceRegistry / sessionTitle 是可选服务，通过 ctx.get 暴露
  const asWorkspace = (path: string) => ({ id: 'ws-' + path, get sessionIds() { return workspaces.find(w => w.path === path)!.attached }, attachSession: async (id: string) => { workspaces.find(w => w.path === path)!.attached.push(id) } })
  const registry = {
    async resolveByPath(path: string) { return workspaces.find(w => w.path === path) ? asWorkspace(path) : undefined },
    async create(path: string, title?: string) { workspaces.push({ path, title, attached: [] }); return asWorkspace(path) },
    async pinSession(id: string) { pinned.push(id) },
  }
  const titles = { rename: (session: { id: string }, title: string) => { renamed.push({ sessionId: session.id, title }) } }
  ;(ctx as unknown as { get: unknown }).get = (name: string) => name === 'workspaceRegistry' ? registry : name === 'sessionTitle' ? titles : undefined
  const logger = fakeLogger()
  const vega = core.host
  const deps: DotDeps = { services: { sessionController: controller, sessions: ctx.sessions, workspaceRegistry: registry, sessionTitle: titles, on: ctx.on.bind(ctx) as DotHostServices['on'], logger }, vega, config: { ...DEFAULT_DOT_CONFIG, cwd }, log: logger }
  const tasks = new Map<string, Task>()
  const register = vega.registerTask.bind(vega)
  vega.registerTask = async input => {
    const task = await register(input)
    tasks.set(task.id, task)
    return task
  }
  Object.assign(deps.services, { agents: { list: () => [...controller.agents.values()] } })
  deps.ports = { store: async () => ({ meta: { async put() {} }, tasks: {
    get: async (id: string) => tasks.get(id), entries: async () => [...tasks.entries()],
  } }) }
  return { ctx, controller, core, deps, tasks, cwd, workspaces, pinned, renamed, agentScope, announce }
}

test('ensureDotSession：创建、复用和重建均挂到工作区，不更改置顶状态', async () => {
  const h = harness()
  try {
    const first = await ensureDotSession(h.deps)
    assert.ok(first?.created)
    const id = first!.sessionId
    assert.match(id, /^session-/)
    assert.equal(h.core.calls.dotSession, id)
    assert.deepEqual(h.controller.created, [{ sessionId: id, cwd: h.cwd }])
    assert.equal(h.workspaces[0]?.title, DOT_TITLE, '没有工作区就建一个，标题 Vega')
    assert.deepEqual(h.workspaces[0]?.attached, [id])
    assert.equal(h.pinned.length, 0)
    h.pinned.push('session-user-pinned')
    assert.deepEqual(h.renamed, [{ sessionId: id, title: DOT_TITLE }])
    // 开场白：让空会话进入侧栏列表；复用时不重复
    const dotAgent = h.controller.agents.get(id)!
    assert.equal(dotAgent.messages.length, 1)
    assert.equal((dotAgent.messages[0]!.source as { summary: string }).summary, 'Vega 对话已就绪')

    const second = await ensureDotSession(h.deps)
    assert.equal(second?.created, false)
    assert.equal(second?.sessionId, id)
    assert.equal(h.controller.created.length, 1, '复用，不再创建')
    assert.equal(h.controller.agents.get(id)!.messages.length, 1, '复用时不重复开场')
    assert.deepEqual(h.workspaces[0]?.attached, [id], '复用时不重复挂载')
    assert.deepEqual(h.pinned, ['session-user-pinned'])

    // 记录的会话已不可激活：清掉并重建
    h.controller.agents.delete(id)
    const third = await ensureDotSession(h.deps)
    assert.ok(third?.created)
    assert.notEqual(third?.sessionId, id)
    assert.equal(h.controller.created.length, 2)
    assert.deepEqual(h.pinned, ['session-user-pinned'])
  } finally {
    rmSync(h.cwd, { recursive: true, force: true })
  }
})

test('openTask：在指定目录开任务会话、登记到核心、下发带回传说明的指令', async () => {
  const h = harness()
  try {
    await ensureDotSession(h.deps)
    const taskCwd = mkdtempSync(join(tmpdir(), 'vega-task-'))
    try {
      const task = await openTask(h.deps, { title: '整理验收反馈', instruction: '把志远的反馈整理成清单', cwd: taskCwd })
      assert.equal(task.title, '整理验收反馈')
      assert.equal(task.cwd, taskCwd)
      assert.deepEqual(h.pinned, [])
      assert.deepEqual(h.core.calls.tasks, [{ sessionId: task.sessionId, title: '整理验收反馈', instruction: '把志远的反馈整理成清单' }])
      assert.equal(h.renamed.at(-1)?.title, '整理验收反馈')
      const agent = h.controller.agents.get(task.sessionId)!
      const first = agent.messages[0]!
      const text = (first.content[0] as { text: string }).text
      assert.ok(text.startsWith('把志远的反馈整理成清单'))
      assert.match(text, /Vega relays it to the main conversation/)
      assert.equal((first.source as { summary: string }).summary, '来自 Vega 的任务 · 整理验收反馈')
    } finally {
      rmSync(taskCwd, { recursive: true, force: true })
    }
  } finally {
    rmSync(h.cwd, { recursive: true, force: true })
  }
})

test('插件重载：复用已激活的 Vega 对话，无需再次收到 agent/created，也不重复开场', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const { sessionId } = (await ensureDotSession(h.deps))!
  const scope = h.agentScope.get(sessionId)!
  const agent = h.controller.agents.get(sessionId)!
  for (let round = 0; round < 2; round++) {
    const deps = { ...h.deps }
    const dispose = installDotAgent(deps)
    assert.deepEqual(await ensureDotSession(deps), { sessionId, created: false })
    assert.deepEqual(scope.tools.map(tool => tool.name), ['vega_task', 'vega_tasks'])
    assert.deepEqual(scope.sections, [{ name: 'vega-dot-persona', text: DOT_PERSONA, order: 10 }])
    assert.equal(agent.messages.length, 1)
    dispose()
    assert.deepEqual(scope, { sections: [], tools: [] })
  }
})

test('同一 agent 重复通知、重复解析只安装一次；同 ID 新 agent 仍需安装，卸载后不留人设和工具', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const dispose = installDotAgent(h.deps)
  const { sessionId } = (await ensureDotSession(h.deps))!
  const agent = h.controller.agents.get(sessionId)!
  const scope = h.agentScope.get(sessionId)!
  const firstTool = scope.tools[0]
  await Promise.all([h.announce(agent), h.announce(agent), ensureDotSession(h.deps)])
  assert.equal(scope.sections.length, 1)
  assert.equal(scope.tools.length, 2)
  assert.equal(scope.tools[0], firstTool)
  h.controller.agents.delete(sessionId)
  await h.controller.create({ sessionId, cwd: h.cwd })
  const replacement = h.agentScope.get(sessionId)!
  assert.deepEqual(scope, { sections: [], tools: [] })
  assert.equal(replacement.sections.length, 1)
  assert.equal(replacement.tools[0]?.name, 'vega_task')
  dispose()
  assert.deepEqual(replacement, { sections: [], tools: [] })
})

test('卸载期间迟到的 agent/created 不可重新注册', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const { sessionId } = (await ensureDotSession(h.deps))!
  const dispose = installDotAgent(h.deps)
  const pending = h.announce(h.controller.agents.get(sessionId)!)
  dispose()
  await pending
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(h.agentScope.get(sessionId), { sections: [], tools: [] })
})

test('作用域服务用 get 获取，工具注册失败时回滚人设；普通会话不能覆盖诊断', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const { sessionId } = (await ensureDotSession(h.deps))!
  const agent = h.controller.agents.get(sessionId)! as FakeAgent & { ctx: DotAgentContext }
  const scope = h.agentScope.get(sessionId)!
  const services = agent.ctx
  const diagnostics: Array<{ installed: boolean }> = []
  h.deps.ports = { store: async () => ({ meta: { async put(_key, row) { diagnostics.push(JSON.parse(row.value)) } } }) }
  agent.ctx = { get: name => services[name], effect: register => register() }
  const tools = services.tools
  services.tools = { register() { throw new Error('duplicate') } }
  const dispose = installDotAgent(h.deps)
  await ensureDotSession(h.deps)
  assert.equal(scope.sections.length, 0)
  assert.equal(scope.tools.length, 0)
  services.tools = tools
  await ensureDotSession(h.deps)
  assert.equal(scope.sections.length, 1)
  assert.equal(scope.tools[0]?.name, 'vega_task')
  h.deps.vega.dotSession = async () => { throw new Error('storage unavailable') }
  await h.controller.create({ sessionId: 'ordinary', cwd: h.cwd })
  assert.deepEqual(diagnostics.map(record => record.installed), [false, true])
  dispose()
  assert.deepEqual(scope, { sections: [], tools: [] })
})

test('installDotAgent：只给 Vega 对话的 agent 装人设与 vega_task；任务会话 completed/failed 回传，aborted 与无关会话忽略', async () => {
  const h = harness()
  const dispose = installDotAgent(h.deps)
  try {
    const dot = await ensureDotSession(h.deps)
    const dotId = dot!.sessionId
    // 真实时序：激活时触发 agent/created，监听器此时必须已经能认出 Vega 对话
    const scope = h.agentScope.get(dotId)!
    assert.equal(scope.sections.length, 1, 'Vega 对话有 Vega 人设')
    assert.equal((scope.sections[0] as { text: string }).text, DOT_PERSONA)
    assert.equal(scope.tools[0]?.name, 'vega_task')

    // 另一个会话的 agent/created 不装
    const other = h.controller.agents.get(dotId)!
    const task = await openTask(h.deps, { title: 't', instruction: 'i' })
    const taskAgent = h.controller.agents.get(task.sessionId)! as DotAgent
    await h.announce(taskAgent)
    assert.equal(h.agentScope.get(task.sessionId)?.sections.length, 0, '任务会话不装 Vega 人设')
    assert.deepEqual(h.agentScope.get(task.sessionId)?.tools.map(t => t.name), ['vega_progress'])
    assert.ok(other)

    // 任务会话：先来一条助手消息，再 completed → 回传带文本
    h.ctx.emit('session/event', { id: task.sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已整理为 3 条待办。' }] } } })
    h.ctx.emit('session/event', { id: task.sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(h.core.calls.settled, [{ sessionId: task.sessionId, outcome: 'completed', lastText: '已整理为 3 条待办。' }])

    // aborted：不回传
    h.ctx.emit('session/event', { id: task.sessionId }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(h.core.calls.settled.length, 1)

    // error：回传 failed，且没有文本时 lastText 为 undefined
    const task2 = await openTask(h.deps, { title: 't2', instruction: 'i2' })
    h.ctx.emit('session/event', { id: task2.sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'boom' } } } })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(h.core.calls.settled[1]?.outcome, 'failed')
    assert.equal(h.core.calls.settled[1]?.lastText, undefined)
  } finally {
    dispose()
    rmSync(h.cwd, { recursive: true, force: true })
  }
})

test('vega_task 工具：校验参数，省略 cwd 时用 Vega 对话目录', async () => {
  const h = harness()
  const dispose = installDotAgent(h.deps)
  try {
    const dot = await ensureDotSession(h.deps)
    const tool = h.agentScope.get(dot!.sessionId)!.tools[0]!
    await assert.rejects(tool.execute({ title: ' ', instruction: 'x' }, { signal: new AbortController().signal } as never), /must not be empty/)
    await assert.rejects(tool.execute({ title: 'T', instruction: 'I' }, { agent: { id: 'other' } } as never), /from the Vega conversation/)
    const exec = { agent: h.controller.agents.get(dot!.sessionId), signal: new AbortController().signal } as never
    const run = await tool.execute({ title: 'T', instruction: 'I' }, exec) as { sessionId: string; cwd: string }
    assert.equal(run.cwd, h.cwd)
    assert.equal(h.controller.created.at(-1)?.cwd, h.cwd)
  } finally {
    dispose()
    rmSync(h.cwd, { recursive: true, force: true })
  }
})

test('vega_task：本人在 Vega 对话里发言的回合开出的任务带委派标记；被外部消息唤醒或读不到日志的回合不带', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const dispose = installDotAgent(h.deps)
  const { sessionId: dot } = (await ensureDotSession(h.deps))!
  const tool = h.agentScope.get(dot)!.tools.find(tool => tool.name === 'vega_task')!
  const run = (instruction: string) => tool.execute({ title: '验收', instruction }, {
    agent: h.controller.agents.get(dot), signal: new AbortController().signal,
  } as never) as Promise<{ sessionId: string }>
  const session = h.controller.agents.get(dot)!.session as { id: string; seq?: number; readEvents?(from: number): Promise<HostEvent[]> }
  const first = (sessionId: string) => textOf(h.controller.agents.get(sessionId)!.messages[0])

  Object.assign(session, { seq: 2, readEvents: async () => ownerTurn('开个任务，去群里请大家验收', Date.now()) })
  const own = await run('去群里请大家验收')
  assert.ok(first(own.sessionId).startsWith(`${DELEGATION_LINE}\n去群里请大家验收`), 'the instruction opens with the mark of a delegation the owner asked for')

  Object.assign(session, { seq: 2, readEvents: async () => wokenTurn('[VEGA INBOUND ...]', Date.now()) })
  const woken = await run('去群里请大家验收')
  assert.ok(first(woken.sessionId).startsWith('去群里请大家验收'), 'a Vega conversation that an external message woke delegates nothing in the name of the owner')

  Object.assign(session, { seq: 0, readEvents: undefined })
  const blind = await run('去群里请大家验收')
  assert.ok(first(blind.sessionId).startsWith('去群里请大家验收'), 'without a readable log the turn proves nothing')
  dispose()
})

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

function useTool(h: Harness, id: string, name: string) {
  const tool = h.agentScope.get(id)?.tools.find(tool => tool.name === name)
  assert.ok(tool, `没有注册 ${name}`)
  return (args: Record<string, unknown>, caller = id) => tool.execute(args, {
    agent: h.controller.agents.get(caller), signal: new AbortController().signal,
  } as never) as Promise<{ ok: boolean; message?: string; tasks?: Array<{ id: string; state: string }> }>
}

test('委派任务登记后即有进展工具，重载、冷激活及卸载保持隔离，禁止冒用和终态报告', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const off = installDotAgent(h.deps)
  const dot = (await ensureDotSession(h.deps))!
  const { sessionId } = await openTask(h.deps, { title: '验收', instruction: '等反馈' })
  const scope = h.agentScope.get(sessionId)!
  assert.deepEqual(scope.tools.map(tool => tool.name), ['vega_progress'])
  assert.match(JSON.stringify(h.controller.agents.get(sessionId)!.messages), /vega_progress/)
  const calls: unknown[] = []
  h.deps.vega.reportTask = async (...args) => { calls.push(args); return true }
  const report = useTool(h, sessionId, 'vega_progress')
  for (const state of ['waiting', 'decision', 'progress']) assert.equal((await report({ state, text: '进度' })).ok, true)
  assert.equal((await report({ state: 'waiting', text: 'x' }, dot.sessionId)).ok, false)
  assert.equal((await report({ state: 'waiting', text: '  ' })).ok, false)
  assert.deepEqual(calls, ['waiting', 'decision', 'progress'].map(state => [sessionId, state, '进度']))
  off()
  assert.equal(scope.tools.length, 0)
  await h.controller.create({ sessionId: 'ordinary' })
  const dispose = installDotAgent(h.deps)
  await ensureDotSession(h.deps)
  assert.equal(scope.tools.length, 1, '重载时为活动任务补挂，不唤醒冷会话')
  assert.equal(h.agentScope.get('ordinary')!.tools.length, 0)
  h.controller.agents.delete(sessionId)
  await h.controller.create({ sessionId })
  const coldReport = useTool(h, sessionId, 'vega_progress')
  assert.equal(scope.tools.length, 0)
  h.tasks.get(sessionId)!.state = 'completed'
  assert.equal((await coldReport({ state: 'waiting', text: '等待' })).ok, false)
  assert.equal(calls.length, 3)
  dispose()
  assert.equal(h.agentScope.get(sessionId)!.tools.length, 0)
})

test('活跃任务热重载丢失内存摘要时按回合终点有界回读，普通会话不回读', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const off = installDotAgent(h.deps)
  await ensureDotSession(h.deps)
  const { sessionId } = await openTask(h.deps, { title: '恢复', instruction: '只回传本轮' })
  off()
  const dispose = installDotAgent(h.deps)
  await ensureDotSession(h.deps)
  const ranges: number[][] = []
  const readEvents = async (from: number, to: number) => {
    ranges.push([from, to])
    return [
      { type: 'assistant/message', data: { turn: 4, message: { content: [{ type: 'text', text: '旧回复' }] } } },
      { type: 'turn/start', data: { turn: 5 } },
      { type: 'assistant/message', data: { turn: 5, message: { content: [{ type: 'text', text: '本轮结果' }] } } },
    ]
  }
  const end = { type: 'turn/end', seq: 600, data: { turn: 5, reason: { kind: 'completed' } } }
  h.ctx.emit('session/event', { id: sessionId, seq: 640, readEvents }, end)
  h.ctx.emit('session/event', { id: 'ordinary', seq: 640, readEvents }, end)
  await tick()
  assert.deepEqual(ranges, [[88, 600]])
  assert.equal(h.core.calls.settled[0]?.lastText, '本轮结果')
  dispose()
})

test('任务回合按会话串行：旧回合等待出站确认时新回合已到，不能误终结；不阻塞其他任务，不复用过期文本', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const dispose = installDotAgent(h.deps)
  await ensureDotSession(h.deps)
  const { sessionId: a } = await openTask(h.deps, { title: 'a', instruction: 'a' })
  const { sessionId: b } = await openTask(h.deps, { title: 'b', instruction: 'b' })
  const log: string[] = []
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  h.deps.awaitOutbound = async id => { log.push(`wait:${id}`); if (id === a) await waiting }
  h.deps.vega.beginTask = async id => { log.push(`begin:${id}`); return true }
  h.deps.vega.settleTask = async (id, _, text) => { log.push(`end:${id}:${text}`); return true }
  const emit = (id: string, type: string, data = {}) => h.ctx.emit('session/event', { id }, { type, data })
  emit(a, 'turn/start')
  emit(a, 'assistant/message', { message: { content: [{ type: 'text', text: '第一轮' }] } })
  emit(a, 'turn/end', { reason: { kind: 'completed' } })
  await tick()
  emit(a, 'turn/start')
  emit(a, 'assistant/message', { message: { content: [{ type: 'text', text: '中止' }] } })
  emit(a, 'turn/end', { reason: { kind: 'aborted' } })
  emit(a, 'turn/start')
  emit(a, 'turn/end', { reason: { kind: 'error' } })
  emit(b, 'turn/start')
  emit(b, 'turn/end', { reason: { kind: 'completed' } })
  await tick()
  assert.deepEqual(log.filter(s => s.includes(a)), [`begin:${a}`, `wait:${a}`])
  assert.deepEqual(log.filter(s => s.includes(b)), [`begin:${b}`, `wait:${b}`, `end:${b}:undefined`])
  release()
  await tick()
  assert.deepEqual(log.filter(s => s.includes(a)), [`begin:${a}`, `wait:${a}`, `begin:${a}`, `begin:${a}`, `wait:${a}`, `end:${a}:undefined`])
  dispose()
})

test('主对话只列自己的任务，拒绝任意会话、第三方消息、错配引用、改写、终态和重复续办', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const dispose = installDotAgent(h.deps)
  const { sessionId: dot } = (await ensureDotSession(h.deps))!
  const { sessionId } = await openTask(h.deps, { title: '整理', instruction: '不展示任务原指令' })
  const task = h.tasks.get(sessionId)!
  task.state = 'decision'
  h.tasks.set('other', { ...task, id: 'other', dotSessionId: 'another' })
  await h.controller.create({ sessionId: 'other' })
  const run = useTool(h, dot, 'vega_tasks')
  const list = await run({ action: 'list' })
  assert.deepEqual(list.tasks?.map(t => t.id), [sessionId])
  assert.doesNotMatch(JSON.stringify(list), /不展示任务原指令/)
  assert.equal((await run({ action: 'list' }, sessionId)).ok, false)
  const target = h.controller.agents.get(sessionId)!
  target.status = 'idle'
  let source = 'webhook'
  let text = `关于任务 [${sessionId}]，我的回复：按 10% 整理`
  const session = h.controller.agents.get(dot)!.session
  Object.assign(session, { seq: 2, readEvents: async () => [
    { type: 'turn/start', seq: 0 }, { type: 'user/message', seq: 1, data: { source: { kind: source }, content: [{ type: 'text', text }] } },
  ] })
  const args = { action: 'resume', sessionId, instruction: '按 10% 整理' }
  assert.equal((await run(args)).ok, false)
  source = 'user'
  for (const id of ['other', 'unknown', dot]) assert.equal((await run({ ...args, sessionId: id })).ok, false)
  assert.equal((await run({ ...args, instruction: '擅自发送' })).ok, false)
  text = '关于任务 [session-else]，我的回复：按 10% 整理'
  assert.equal((await run(args)).ok, false)
  text = `关于任务 [${sessionId}]，我的回复：按 10% 整理\n不要发送，等我复核`
  for (const instruction of ['按 10% 整理', '按 10% 整理\n不要发送，等我复核', '长'.repeat(1001)]) {
    const refused = await run({ ...args, instruction })
    assert.equal(refused.ok, false, '不能只提取第一行导致遗漏限制')
    assert.match(refused.message!, /single line of at most 1000/)
  }
  text = `关于任务 [${sessionId}]，我的回复：按 10% 整理`
  for (const state of ['running', 'completed', 'failed'] as const) {
    task.state = state
    assert.equal((await run(args)).ok, false)
  }
  assert.equal(target.messages.length, 1)
  task.state = 'waiting'
  h.deps.vega.beginTask = async id => { assert.equal(id, sessionId); task.state = 'running'; return true }
  const results = await Promise.all([run(args), run(args)])
  assert.equal(results.filter(r => r.ok).length, 1)
  assert.equal(target.messages.length, 2)
  const message = target.messages[1]!
  assert.equal(message.source.kind, 'webhook')
  assert.ok(textOf(message).startsWith(`${DELEGATION_LINE}\nContinue the task.`), 'the continuation runs on the reply of the owner, so it carries the mark too')
  assert.match(JSON.stringify(message), /按 10% 整理/)
  assert.match(JSON.stringify(message), /no authorisation of an outward action/)
  assert.doesNotMatch(JSON.stringify(message), /关于任务 \[|不要发送，等我复核/)
  assert.equal(h.controller.agents.get('other')!.messages.length, 0)
  dispose()
})

test('主对话不冒用上一轮授权；多项等待时核对英文引用、归档和重复续办，即使落盘不明也不重发', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const dispose = installDotAgent(h.deps)
  const { sessionId: dot } = (await ensureDotSession(h.deps))!
  const { sessionId } = await openTask(h.deps, { title: 'A', instruction: 'A' })
  const target = h.controller.agents.get(sessionId)!
  target.status = 'idle'
  const run = useTool(h, dot, 'vega_tasks')
  const task = h.tasks.get(sessionId)!
  task.state = 'decision'
  h.tasks.set('B', { ...task, id: 'B' })
  const user = { type: 'user/message', seq: 1, data: { source: { kind: 'user', principal: { kind: 'member' } as { kind: string } | undefined }, content: [{ type: 'text', text: 'Use 10%' }] } }
  const events = [{ type: 'turn/start' }, user, { type: 'turn/end' }, { type: 'turn/start' }]
  Object.assign(h.controller.agents.get(dot)!.session, { seq: 5000, readEvents: async (from: number) => {
    assert.ok(from >= 4488, '只允许读取有界的本轮尾部')
    return events
  } })
  const args = { action: 'resume', sessionId, instruction: 'Use 10%' }
  assert.equal((await run(args)).ok, false)
  events.splice(2)
  assert.equal((await run(args)).ok, false, '无引用时不得在多任务之间猜测')
  user.data.content[0]!.text = `Regarding task [${sessionId}], my reply: Use 10%`
  assert.equal((await run(args)).ok, false, '非 owner 的 user 消息不能授权续办')
  user.data.source.principal = undefined
  const injected = { ...user, seq: 2, data: { source: { kind: 'webhook', principal: undefined }, content: [{ type: 'text', text: '继续' }] } }
  events.push(injected)
  assert.equal((await run(args)).ok, false, '不能跳过后来的外部事件挪用前面的用户输入')
  injected.data.source.kind = 'runtime-context'
  const archived = [sessionId]
  Object.assign(h.deps.services.workspaceRegistry!, { archivedSessionIds: archived })
  assert.equal((await run(args)).ok, false)
  archived.pop()
  assert.equal(target.messages.length, 1)
  h.deps.services.sessions.flush = async () => false
  assert.equal((await run(args)).ok, false)
  assert.equal(target.messages.length, 2)
  target.status = 'idle'
  assert.equal((await run(args)).ok, false)
  assert.equal(target.messages.length, 2)
  dispose()
})

test('resolveDotCwd：空串用默认 ~/.dsh/vega，~/ 展开，其余按绝对路径', () => {
  assert.equal(resolveDotCwd(''), DEFAULT_DOT_CONFIG.cwd)
  assert.equal(resolveDotCwd(undefined), DEFAULT_DOT_CONFIG.cwd)
  assert.equal(resolveDotCwd('~/x/y'), join(homedir(), 'x', 'y'))
  assert.equal(resolveDotCwd('/tmp/vega-x'), '/tmp/vega-x')
})

test('新建主对话和助理自称仅使用 Vega', () => {
  assert.equal(DOT_TITLE, 'Vega')
  assert.ok(DOT_PERSONA.startsWith('You are Vega,'))
})

test('升级只改原主对话的旧默认标题，保留自定义标题和一般工作区且不重复开场', async t => {
  const h = harness()
  t.after(() => rmSync(h.cwd, { recursive: true, force: true }))
  const { sessionId } = (await ensureDotSession(h.deps))!
  const old = 'Vega（织女）'
  let current = old
  let workspaceTitle = old
  let mainDirectory = join(h.cwd, 'other')
  let writes = 0
  // 与 DSH 0.4.0-rc.1 的 Workspace 同形：视图上没有 path，主目录由注册表按 defaultEnvironmentId 给出。
  const workspace = { id: 'ws-default', defaultEnvironmentId: 'env-default', get title() { return workspaceTitle }, sessionIds: [sessionId],
    async attachSession() { assert.fail() }, async setTitle(next: string) { writes++; workspaceTitle = next } }
  h.deps.services.workspaceRegistry!.resolveByPath = async () => workspace
  Object.assign(h.deps.services.workspaceRegistry!, { environments: { mainDirectory: (id: string) => { assert.equal(id, 'env-default'); return mainDirectory } } })
  Object.assign(h.deps.services.sessionTitle!, {
    get: () => ({ title: current }),
    rename: (s: { id: string }, title: string) => { assert.equal(s.id, sessionId); writes++; current = title },
  })
  await ensureDotSession(h.deps)
  assert.equal(current, 'Vega')
  assert.equal(workspaceTitle, old)
  current = '我的专属助理'
  const original = DEFAULT_DOT_CONFIG.cwd
  try {
    DEFAULT_DOT_CONFIG.cwd = h.cwd
    await ensureDotSession(h.deps)
    assert.equal(workspaceTitle, old, '专属工作区的主目录指向其他目录时不改工作区标题')
    mainDirectory = h.cwd
    await ensureDotSession(h.deps)
    assert.equal(workspaceTitle, 'Vega')
    assert.equal(current, '我的专属助理')
    workspaceTitle = '我的工作台'
    await ensureDotSession(h.deps)
    assert.equal(workspaceTitle, '我的工作台')
  } finally { DEFAULT_DOT_CONFIG.cwd = original }
  assert.equal(writes, 2)
  assert.equal(h.controller.created.length, 1)
  assert.equal(h.controller.agents.get(sessionId)!.messages.length, 1)
})
