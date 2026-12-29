/**
 * The plugin of the host on a fake DSH: what `apply` wires, and what the
 * portable tools do once they are bound. The kernel is real; the sessions,
 * the model service, the storage and the CLI are doubles.
 * All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { defineReport } from '@vega/core'
import type { ConnectorRuntimeContext, EventConnector, ObservedToolExecution, SessionBinding, VegaEvent } from '@vega/core'
import type { Task } from '../src/contract.js'
import { DELEGATION_LINE } from '../src/adapter/ownerTurn.js'
import { DOT_TITLE } from '../src/dot.js'
import { createVegaPlugin, DEFAULT_PLUGIN_CONFIG, type HostStatus, type PluginConfig, type VegaPluginDependencies } from '../src/plugin.js'
import { bashExec, bashForegroundResult, fakeHost, hermeticMultica, ownerTurn, textOf, wokenTurn, type FakeHost, type FakeHostAgent } from './helpers.js'

const NOW = Date.UTC(2026, 11, 23, 1, 0, 0)
const MINUTE = 60_000
const PORTABLE_TOOLS = ['vega_status', 'vega_topics', 'vega_session_read', 'vega_waiting', 'vega_forward', 'vega_handoff']

/** Waits until the probe holds; the last value is in the message of the timeout. */
async function until<T>(probe: () => T | Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(value)}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

interface FixtureOptions {
  config?: Partial<PluginConfig>
  dependencies?: VegaPluginDependencies
  /** The host to apply on; a fresh one when omitted. */
  host?: FakeHost
}

/** Applies the plugin to a fake host. By default the DingTalk CLI is off and Multica runs on the hermetic stand-in of `helpers.ts`. */
async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'vega-plugin-'))
  const host = options.host ?? fakeHost()
  t.after(async () => { await host.dispose(); await rm(cwd, { recursive: true, force: true }) })
  const config: PluginConfig = {
    ...DEFAULT_PLUGIN_CONFIG, connectionMode: 'configured', dwsEnabled: false, ...options.config,
    listen: { ...DEFAULT_PLUGIN_CONFIG.listen, ...options.config?.listen },
    dot: { ...DEFAULT_PLUGIN_CONFIG.dot, cwd, ...options.config?.dot },
  }
  const plugin = createVegaPlugin({ ...hermeticMultica(), ...options.dependencies })
  await plugin.apply(host.ctx as unknown as Context, config)
  return { host, plugin, config, cwd }
}

const exec = (agent: FakeHostAgent | undefined): ToolRunContext => ({ agent, signal: new AbortController().signal } as unknown as ToolRunContext)

/** `vega_status` as a session reads it. */
async function status(host: FakeHost): Promise<HostStatus> {
  const value = await host.tool('vega_status')!.execute({}, exec(host.agents.values().next().value)) as { ok: boolean; message: string; data: HostStatus }
  assert.equal(value.ok, true, value.message)
  return value.data
}

/** A connector that is always ready, tells when it is stopped, and binds the sends of the owner's turn to a thread. */
function probeConnector(stops: string[] = []): EventConnector & { context?: ConnectorRuntimeContext } {
  const probe: EventConnector & { context?: ConnectorRuntimeContext } = {
    id: 'probe', displayName: { en: 'Probe', zh: 'Probe' },
    preflight: async () => defineReport('probe', { status: 'ready', binary: 'probe' }, NOW),
    async start(context) { probe.context = context },
    async stop() { stops.push('probe') },
    async observeOutbound(call) {
      if (call.exitCode !== 0 || call.ownerTurn !== true || !call.command.startsWith('probe send')) return []
      return [{ connector: 'probe', kind: 'outbound_message', key: 'probe:out-1', partition: 'demo', threadId: 'demo-room', peer: '测试同事甲', summary: '请确认联调时间' }]
    },
  }
  return probe
}

const event = (overrides: Partial<VegaEvent> = {}): VegaEvent => ({
  id: 'probe-in-1', partition: 'demo', attention: 'direct', timestamp: NOW,
  actor: { id: 'u-peer', name: '测试同事甲', isSelf: false }, thread: { id: 'demo-room', kind: 'group' },
  summary: '折扣按行分摊的边界情况已确认', body: '折扣按行分摊的边界情况已确认',
  origin: { connector: 'probe', eventType: 'chat.message', coordinates: { messageId: 'probe-in-1' }, toolHint: 'Read-only verification.' },
  ...overrides,
})

test('a fresh install binds no DingTalk account: no CLI runs, nothing listens, and the Vega conversation waits for the connection choice; Multica is on by default and says so when its CLI is missing', async t => {
  // No personal Multica profile on this machine: the channel that is on by default reports the missing CLI and how to install it.
  const { host } = await fixture(t, { config: { connectionMode: 'managed', dwsEnabled: true }, host: fakeHost({ sessions: [{ id: 'session-reader', title: '阅读状态' }] }),
    dependencies: { multicaClient: async () => undefined } })
  assert.deepEqual(host.ctx.registeredTools.map(tool => tool.name), PORTABLE_TOOLS)
  assert.deepEqual(host.spawns, [], 'the account is not probed before the owner binds it')
  assert.deepEqual(host.created, [], 'the Vega conversation opens after the connection choice')
  assert.deepEqual(host.injected, ['typertGateway'])
  assert.equal(host.panelMounted(), true)

  const snapshot = await status(host)
  assert.equal(snapshot.running, true)
  assert.equal(snapshot.error, undefined)
  assert.equal(snapshot.dotSessionId, undefined)
  assert.deepEqual(snapshot.connectors.map(card => [card.id, card.enabled, card.state]), [['dingtalk', false, 'idle'], ['gitlab', false, 'idle'], ['multica', true, 'suspended']])
  const multica = snapshot.connectors.find(card => card.id === 'multica')!
  assert.deepEqual([multica.switchable, multica.report?.status, multica.code], [true, 'missing-binary', 'CONNECTOR_MISSING_BINARY'])
  assert.match(multica.report?.installHint ?? '', /Install the Multica CLI/)
  assert.ok(host.ctx.logger.entries.some(entry => entry.level === 'info' && entry.text.includes('vega started')))
})

test('the Vega conversation is created with its persona and task tools, and a task it delegates reports back to it', async t => {
  const { host, cwd } = await fixture(t)
  assert.match(host.created[0]!.id, /^session-[0-9a-f-]{36}$/)
  const dotId = host.created[0]!.id
  const dot = host.agents.get(dotId)!
  assert.deepEqual(host.created, [{ id: dotId, cwd }])
  assert.deepEqual(host.renamed, [{ sessionId: dotId, title: DOT_TITLE }])
  assert.deepEqual(host.workspaces.map(workspace => [workspace.path, workspace.sessionIds]), [[cwd, [dotId]]])
  assert.equal(dot.messages.length, 1, 'the introduction, once')
  assert.equal((dot.messages[0]!.source as { summary: string }).summary, 'Vega 对话已就绪')
  assert.deepEqual([...dot.scope.tools.keys()], ['vega_task', 'vega_tasks'])
  assert.deepEqual(dot.scope.sections.map(section => section.name), ['vega-dot-persona'])
  assert.deepEqual(dot.scope.contexts.map(context => context.name), [])

  const snapshot = await status(host)
  assert.deepEqual(
    { running: snapshot.running, dot: snapshot.dotSessionId, tasks: snapshot.tasks },
    { running: true, dot: dotId, tasks: { running: 0, waiting: 0, decision: 0, completed: 0, failed: 0 } },
  )

  // The conversation delegates: the task session opens, registers, and gets the progress tool.
  // `vega_task` and `vega_tasks` live on the Vega conversation only; the other sessions never see them.
  const taskTool = dot.scope.tools.get('vega_task')!
  assert.equal(host.ctx.registeredTools.some(tool => tool.name === 'vega_task'), false)
  const opened = await taskTool.execute({ title: '核对上线清单', instruction: '只整理草稿，不发布' }, exec(dot)) as { sessionId: string; title: string; cwd: string }
  const task = host.agents.get(opened.sessionId)!
  assert.deepEqual([opened.title, opened.cwd, host.renamed.at(-1)], ['核对上线清单', cwd, { sessionId: opened.sessionId, title: '核对上线清单' }])
  assert.deepEqual([...task.scope.tools.keys()], ['vega_progress'])
  assert.equal(task.scope.tools.has('vega_task'), false)
  await assert.rejects(taskTool.execute({ title: '越权', instruction: 'x' }, exec(task)), /only be delegated from the Vega conversation/)
  const brief = host.delivered.find(item => item.sessionId === opened.sessionId)!.message
  assert.ok(textOf(brief).startsWith('只整理草稿，不发布'), 'the first turn of the task is the instruction')

  // A turn of the task: it reports progress, ends, and the conversation gets the result as data.
  const emit = (type: string, data: unknown) => host.ctx.emit('session/event', task.session, { type, seq: task.session.seq + 1, data })
  emit('turn/start', { turn: 1 })
  assert.equal((await task.scope.tools.get('vega_progress')!.execute({ state: 'progress', text: '已核对准入条件' }, exec(task)) as { ok: boolean }).ok, true)
  emit('assistant/message', { turn: 1, message: { content: [{ type: 'reasoning', text: '思考不计入' }, { type: 'text', text: '清单已生成，未发布。' }] } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  // The conversation hears of the progress first, then of the result; both are data to it.
  assert.match(textOf(dot.messages[1]), /^\[VEGA TASK outcome=progress \|/)
  assert.match(textOf(dot.messages[1]), /"lastText": "已核对准入条件"/)
  const report = (await until(() => dot.messages.at(-1), message => textOf(message).includes('[VEGA TASK outcome=completed'), 'the report of the task'))!
  assert.match(textOf(report), /^\[VEGA TASK outcome=completed \| task=session-[0-9a-f-]{36} \| at=[^\]]+\]\nA task this conversation delegated reports: completed\./)
  assert.match(textOf(report), /"lastText": "清单已生成，未发布。"/)
  assert.equal((report.source as { provider: string }).provider, 'vega', 'the report is a Vega notice, not a user message')
  const row = host.rows<Task>('tasks').find(([key]) => key === opened.sessionId)![1]
  assert.deepEqual([row.state, row.lastText, row.timeline!.map(step => step.kind)], ['completed', '清单已生成，未发布。', ['created', 'running', 'progress', 'completed']])

  // A decision stated in a turn stays after the turn ends.
  const second = await taskTool.execute({ title: '灰度方案', instruction: '给出两个方案' }, exec(dot)) as { sessionId: string }
  const decision = host.agents.get(second.sessionId)!
  host.ctx.emit('session/event', decision.session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  assert.equal((await decision.scope.tools.get('vega_progress')!.execute({ state: 'decision', text: '是否按 10% 灰度整理？只整理草稿，不执行发布。' }, exec(decision)) as { ok: boolean }).ok, true)
  host.ctx.emit('session/event', decision.session, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  await until(async () => (await status(host)).tasks, tasks => tasks.decision === 1, 'the task that waits for a decision')
  assert.match(textOf(dot.messages.at(-1)), /^\[VEGA TASK outcome=decision \|/)
  const listed = await dot.scope.tools.get('vega_tasks')!.execute({ action: 'list' }, exec(dot)) as { ok: boolean; tasks: Array<{ title: string; state: string }> }
  assert.deepEqual(listed.tasks.map(task => [task.title, task.state]), [['灰度方案', 'decision'], ['核对上线清单', 'completed']])
})

test('a task binds what it sends in the turn Vega opened on the instruction of the owner, as if the owner had typed it; a turn a reply woke binds nothing', async t => {
  const probe = probeConnector()
  const seen: ObservedToolExecution[] = []
  const observe = probe.observeOutbound!
  probe.observeOutbound = async (call, env) => { seen.push(call); return observe(call, env) }
  const { host } = await fixture(t, { dependencies: { connectors: [probe] } })
  const dot = host.agents.get(host.created[0]!.id)!
  const taskTool = dot.scope.tools.get('vega_task')!
  const INSTRUCTION = '去群里请大家验收第四部分'
  const notice = { kind: 'webhook', provider: 'vega', form: 'notice', summary: 'notice' }
  const typed = (rpcId: string, text: string) => ({ role: 'user', source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] })
  const user = (time: number, data: unknown) => ({ type: 'user/message', time, data })
  /** What DSH writes when an instruction wakes a session: the turn starts with that message. */
  const wake = (sessionId: string, message = host.agents.get(sessionId)!.messages[0]!) =>
    host.push(sessionId, { type: 'turn/start', time: NOW, data: { turn: 1 } }, { type: 'user/message', time: NOW, data: { role: 'user', source: message.source, content: message.content } })
  const close = (sessionId: string) => host.push(sessionId, { type: 'turn/end', time: NOW + 1, data: { turn: 1, reason: { kind: 'completed' } } })
  const send = (sessionId: string) =>
    host.ctx.emit('tools/result', { ...bashExec('probe send --to demo', sessionId), agent: host.agents.get(sessionId) }, bashForegroundResult({ exitCode: 0 }))
  const observed = async (count: number) => { await until(() => seen.length, length => length === count, 'the observation'); return seen.at(-1)!.ownerTurn }

  // A Vega conversation that an external message woke opens a task as well; the owner asked for nothing, so nothing binds.
  host.push(dot.id, { type: 'turn/start', time: NOW, data: { turn: 1 } }, user(NOW, { ...typed('rpc-1', '[VEGA INBOUND ...]'), source: notice }))
  const unasked = await taskTool.execute({ title: '代开', instruction: INSTRUCTION }, exec(dot)) as { sessionId: string }
  assert.ok(textOf(host.agents.get(unasked.sessionId)!.messages[0]).startsWith(INSTRUCTION), 'no mark without the instruction of the owner')
  wake(unasked.sessionId)
  send(unasked.sessionId)
  assert.equal(await observed(1), false)

  // The owner speaks in the Vega conversation: the task it opens binds what it sends in that turn.
  host.push(dot.id, { type: 'turn/end', time: NOW, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', time: NOW + MINUTE, data: { turn: 2 } }, user(NOW + MINUTE, typed('rpc-2', `开个任务：${INSTRUCTION}`)))
  const own = await taskTool.execute({ title: '验收', instruction: INSTRUCTION }, exec(dot)) as { sessionId: string }
  assert.ok(textOf(host.agents.get(own.sessionId)!.messages[0]).startsWith(`${DELEGATION_LINE}\n${INSTRUCTION}`))
  wake(own.sessionId)
  send(own.sessionId)
  assert.equal(await observed(2), true)
  assert.deepEqual(host.rows<SessionBinding>('bindings').map(([, binding]) => [binding.sessionId, binding.state]), [[own.sessionId, 'open']])

  // A reply wakes the task: what it sends in that turn is not the owner's.
  close(own.sessionId)
  host.push(own.sessionId, { type: 'turn/start', time: NOW + 2 * MINUTE, data: { turn: 2 } }, user(NOW + 2 * MINUTE, { ...typed('rpc-3', '[VEGA INBOUND ...]'), source: notice }))
  send(own.sessionId)
  assert.equal(await observed(3), false)

  // The owner typing in the task session is the owner's turn, as in any session.
  close(own.sessionId)
  host.push(own.sessionId, { type: 'turn/start', time: NOW + 3 * MINUTE, data: { turn: 3 } }, user(NOW + 3 * MINUTE, typed('rpc-4', '再催一次')))
  send(own.sessionId)
  assert.equal(await observed(4), true)
})

test('the tool receipts of the owner turn reach the running connectors, and the bindings they extract are written', async t => {
  const stops: string[] = []
  const observed: ObservedToolExecution[] = []
  const probe = probeConnector(stops)
  const sniff = probe.observeOutbound!
  probe.observeOutbound = async (call, env) => { observed.push(call); return sniff(call, env) }
  const host = fakeHost({ sessions: [
    { id: 'session-owner', title: '结账页折扣计算', cwd: '/work/checkout', events: ownerTurn('帮我把结账页的折扣算好', NOW - 40 * MINUTE) },
    { id: 'session-woken', title: '结算服务重构', events: wokenTurn('[VEGA INBOUND ...]', NOW - MINUTE) },
    { id: 'session-ended', title: '折扣复核', events: [...ownerTurn('帮我把折扣再核一遍', NOW - 40 * MINUTE), { type: 'turn/end', seq: 3, time: NOW - 39 * MINUTE, data: { turn: 1 } }] },
  ] })
  const { host: applied } = await fixture(t, { host, dependencies: { connectors: [probe] } })
  assert.equal(applied, host)
  assert.equal(host.ctx.listeners.get('tools/result')?.size, 1, 'a running connector reads the tool receipts')
  assert.equal(probe.context?.bindings !== undefined, true)

  // The receipt of a session comes from that session's own agent: the owner turn is read from its event log.
  const receipt = (command: string, sessionId: string) => ({ ...bashExec(command, sessionId), agent: host.agents.get(sessionId) }) as ReturnType<typeof bashExec>
  host.ctx.emit('tools/result', receipt('probe send --to demo', 'session-owner'), bashForegroundResult({ exitCode: 0 }))
  host.ctx.emit('tools/result', receipt('probe send --to demo', 'session-woken'), bashForegroundResult({ exitCode: 0 }))
  host.ctx.emit('tools/result', receipt('ls -la', 'session-owner'), bashForegroundResult({}))
  host.ctx.emit('tools/result', receipt('probe send', 'session-owner'), bashForegroundResult({ kind: 'background', jobId: 'job-1' }))
  host.ctx.emit('tools/result', { ...receipt('x', 'session-owner'), name: 'write' }, bashForegroundResult({}))
  host.ctx.emit('tools/result', receipt('probe send', 'session-ended'), bashForegroundResult({}))
  host.ctx.emit('tools/result', bashExec('probe send', 'session-unknown'), bashForegroundResult({}))
  // Four foreground Bash calls and one without a readable log reach the connectors. The owner turn is the turn that runs now:
  // a turn an event woke, a turn that already ended and a session without a log prove nothing. Background results and other tools are not read.
  await until(() => observed.length, length => length === 5, 'the observed receipts')
  assert.deepEqual(observed.map(call => [call.sessionId, call.command, call.exitCode, call.ownerTurn, typeof call.at]).sort(), [
    ['session-ended', 'probe send', 0, false, 'number'], ['session-owner', 'ls -la', 0, true, 'number'], ['session-owner', 'probe send --to demo', 0, true, 'number'],
    ['session-unknown', 'probe send', 0, false, 'number'], ['session-woken', 'probe send --to demo', 0, false, 'number'],
  ].sort())
  // Only the send of the owner's turn binds the session; the connector decides what a receipt means.
  await until(() => host.rows<SessionBinding>('bindings').length, length => length === 1, 'the binding')
  const binding = host.rows<SessionBinding>('bindings')[0]![1]
  assert.deepEqual([binding.sessionId, binding.connector, binding.kind, binding.key, binding.threadId, binding.peer, binding.state], ['session-owner', 'probe', 'outbound_message', 'probe:out-1', 'demo-room', '测试同事甲', 'open'])
})

/** The sessions the `[VEGA INBOUND]` frames went to. */
const inboundOf = (host: FakeHost): string[] => host.delivered.filter(item => textOf(item.message).startsWith('[VEGA INBOUND')).map(item => item.sessionId)

test('an event of a connector reaches the Vega conversation first, which names the session that follows the thread; the hand-over from the Vega turn wakes it and answers its wait', async t => {
  const probe = probeConnector()
  const host = fakeHost({ sessions: [
    { id: 'session-owner', title: '结账页折扣计算', cwd: '/work/checkout', events: [
      ...ownerTurn('帮我把结账页的折扣算好', Date.now() - 40 * MINUTE),
      { type: 'assistant/message', seq: 3, time: Date.now() - 39 * MINUTE, data: { content: [{ type: 'text', text: '折扣按行分摊，联调时间等 Alice 确认' }] } },
    ] },
  ] })
  await fixture(t, { host, dependencies: { connectors: [probe] } })
  host.ctx.emit('tools/result', { ...bashExec('probe send --to demo', 'session-owner'), agent: host.agents.get('session-owner') }, bashForegroundResult({ exitCode: 0 }))
  await until(() => host.rows<SessionBinding>('bindings').length, length => length === 1, 'the binding of the send')
  const dotId = host.created[0]!.id
  const dot = host.agents.get(dotId)!
  const inbound = () => inboundOf(host)
  const frameOf = () => dot.messages.find(message => textOf(message).startsWith('[VEGA INBOUND'))!

  // Every event reaches the Vega conversation first; the frame names the session that sent a message in the thread.
  assert.equal(await probe.context!.emit(event()), 'processed')
  assert.equal(host.requests.length, 0, 'no model is asked on the way')
  assert.deepEqual(inbound(), [dotId])
  assert.match(textOf(frameOf()), /^\[VEGA INBOUND connector=probe \| tool=the source system \| eventType=chat\.message \| sentAt=[^\]]+\]\nDelivered to: the Vega main session \(every event reaches the Vega conversation first\)\./)
  assert.match(textOf(frameOf()), /--- WORKING SESSIONS THAT MAY OWN THIS[^\n]*\n- 结账页折扣计算 · session session-owner · the session sent a message in this thread and awaits its answer \(probe:out-[^)]+\)/)
  assert.match(textOf(frameOf()), /--- ORIGIN \(machine coordinates, JSON\) ---\n\{"connector":"probe","eventType":"chat\.message","coordinates":\{"messageId":"probe-in-1"\},"toolHint":"Read-only verification\.","thread":\{"id":"demo-room","kind":"group"\}\}/)
  assert.equal((frameOf().source as { kind: string; provider: string; form: string }).kind, 'webhook', 'the host wakes the Vega conversation as by an event')
  // The registration routes nothing by itself: the wait is still open and no thread route exists.
  assert.equal(host.rows<SessionBinding>('bindings')[0]![1].state, 'open')
  assert.deepEqual(host.rows('thread_routes'), [])

  // The Vega conversation hands the matter over in the turn the event woke: the session is woken, the thread is routed to it, and the wait is answered.
  const handed = await host.tool('vega_forward')!.execute({ sessionId: 'session-owner', message: 'demo 房间的消息请跟进。' }, exec(dot)) as { ok: boolean; code?: string; message?: string }
  assert.deepEqual([handed.ok, handed.code], [true, undefined], handed.message)
  assert.match(textOf(host.delivered.at(-1)!.message), /^\[VEGA FORWARD from=/)
  assert.equal(host.delivered.at(-1)!.sessionId, 'session-owner')
  const [, binding] = host.rows<SessionBinding>('bindings')[0]!
  assert.deepEqual([binding.state, binding.extra?.answerCount], ['closed', 1])
  assert.deepEqual(host.rows('thread_routes').map(([key, row]) => [key, (row as { sessionId: string }).sessionId]), [['route:probe:demo-room', 'session-owner']])

  // The same event again is a duplicate.
  assert.equal(await probe.context!.emit(event()), 'duplicate')
  assert.deepEqual([host.requests.length, inbound()], [0, [dotId]])
  const card = (await status(host)).connectors.find(row => row.id === 'probe')!
  assert.deepEqual([card.enabled, card.state, typeof card.lastEventAt], [true, 'running', 'number'])
})
test('vega_handoff opens a visible session from the owner turn, and the turn of the source session links to it', async t => {
  const host = fakeHost({ sessions: [
    { id: 'session-owner', title: '结账页折扣计算', cwd: '/work/checkout', events: [
      ...ownerTurn('帮我把结账页的折扣算好', NOW - 40 * MINUTE),
      { type: 'turn/end', seq: 3, time: NOW - 39 * MINUTE, data: { turn: 1 } },
      { type: 'turn/start', seq: 4, time: NOW - MINUTE, data: { turn: 2 } },
      { type: 'user/message', seq: 5, time: NOW - MINUTE, data: { role: 'user', source: { kind: 'user', rpcId: 'rpc-2' }, content: [{ type: 'text', text: '新开一个会话继续跟进联调' }] } },
    ] },
    { id: 'session-woken', title: '结算服务重构', events: wokenTurn('[VEGA INBOUND ...]', NOW - MINUTE) },
  ] })
  await fixture(t, { host })
  const owner = host.agents.get('session-owner')!
  const handoff = host.tool('vega_handoff')!
  const refused = await handoff.execute({ title: 'x', brief: 'y' }, exec(host.agents.get('session-woken'))) as { ok: boolean; code?: string }
  assert.deepEqual([refused.ok, refused.code], [false, 'OWNER_TURN_REQUIRED'])
  const withoutAgent = await handoff.execute({ title: 'x', brief: 'y' }, exec(undefined)) as { ok: boolean; code?: string }
  assert.deepEqual([withoutAgent.ok, withoutAgent.code], [false, 'OWNER_TURN_REQUIRED'])
  assert.equal(host.created.length, 1, 'only the Vega conversation exists so far')

  const done = await handoff.execute({ title: '折扣联调跟进', brief: '继续跟进联调，先确认联调时间', cwd: '/work/checkout' }, exec(owner)) as { ok: boolean; message: string; data: { sessionId: string; title: string; cwd: string; workspaceTitle: string } }
  assert.equal(done.ok, true, done.message)
  const target = done.data.sessionId
  assert.deepEqual([done.data.title, done.data.cwd, host.created.at(-1)], ['折扣联调跟进', '/work/checkout', { id: target, cwd: '/work/checkout' }])
  const opening = host.delivered.find(item => item.sessionId === target)!.message
  assert.match(textOf(opening), /^\[VEGA HANDOFF from=session-owner \|/)
  assert.equal(host.renamed.at(-1)?.title, '折扣联调跟进')

  const links = JSON.parse(host.rows<{ value: string }>('meta').find(([key]) => key === 'handoff-links:v1')![1].value) as Array<Record<string, unknown>>
  assert.deepEqual(links, [{ id: `handoff:${target}`, sourceSessionId: 'session-owner', sourceTurn: 2, targetSessionId: target, title: '折扣联调跟进', cwd: '/work/checkout',
    workspaceTitle: '折扣联调跟进', autoStarted: true, transferredTotal: 0, createdAt: links[0]!.createdAt }])
  assert.equal(Number.isSafeInteger(links[0]!.createdAt), true)
})

test('dispose stops what was built in reverse order: tools and subscriptions first, the connectors, the storage domain last', async t => {
  const host = fakeHost()
  const stops: string[] = []
  const probe = probeConnector()
  probe.stop = async () => { stops.push(`probe:domain-closed=${host.storage.opened[0]?.closed}`) }
  await fixture(t, { host, dependencies: { connectors: [probe] } })
  assert.deepEqual(host.ctx.registeredTools.map(tool => tool.name), PORTABLE_TOOLS)
  assert.equal(host.ctx.listeners.get('tools/result')?.size, 1)
  assert.equal(host.panelMounted(), true)
  assert.equal(host.storage.opened[0]?.closed, false)

  await host.dispose()
  // Stopping is idempotent in the kernel: once before the stream starts, once at the end.
  assert.deepEqual(stops, ['probe:domain-closed=false', 'probe:domain-closed=false'], 'the connectors stop while the storage is still open')
  assert.deepEqual(host.ctx.registeredTools, [])
  assert.equal(host.ctx.listeners.get('tools/result')?.size ?? 0, 0, 'the subscription to the tool receipts is gone')
  assert.equal(host.panelMounted(), false)
  assert.equal(host.storage.opened[0]?.closed, true, 'the storage domain closes after everything else')
})

test('when the account of the CLI cannot be determined, nothing listens and the status names the reason', async t => {
  const { host } = await fixture(t, { config: { dwsEnabled: true, dwsCommand: 'dws-missing-demo' } })
  const snapshot = await status(host)
  assert.equal(snapshot.running, true)
  assert.match(snapshot.error ?? '', /请先 dws login/)
  assert.equal(snapshot.connectors.find(card => card.id === 'dingtalk')?.enabled, false)
  assert.equal(snapshot.connectors.find(card => card.id === 'dingtalk')?.state, 'idle')
  assert.ok(host.ctx.logger.entries.some(entry => entry.level === 'error' && entry.text.includes('无法确定 dws 账号')))
  assert.equal(host.created.length, 1, 'the Vega conversation opens regardless')
})

test('inject names the hard dependencies; credentials is optional', () => {
  const plugin = createVegaPlugin()
  assert.equal(plugin.name, 'dsh-vega')
  assert.deepEqual(plugin.inject, ['tools', 'storageDomain', 'subprocess', 'sessionController', 'sessions'])
})

/** schemastery 的调用签名以输出类型为参数类型；校验时输入可以是任意部分对象。 */
const validate = (input: unknown): PluginConfig => (createVegaPlugin().Config as unknown as (input: unknown) => PluginConfig)(input)

test('Config schema: an empty input gives the defaults, a partial input is completed, and the defaults are what cordis.patch.yml writes', async () => {
  const defaults = validate({})
  assert.deepEqual(defaults, DEFAULT_PLUGIN_CONFIG)
  // Keys of an older configuration pass validation untouched: nothing fails to load, and nothing of them is read.
  const older = validate({ topicRouting: true, followupWindowMs: 1, retentionMs: 1, silentSenders: ['demo'], dot: { relay: 'off', relayUnmatched: 'inject' } })
  const carried = older as typeof older & { topicRouting?: boolean; followupWindowMs?: number }
  assert.deepEqual([carried.topicRouting, carried.followupWindowMs, older.dot.taskRelay, older.listen], [true, 1, 'wake', DEFAULT_PLUGIN_CONFIG.listen])
  assert.equal('observation' in DEFAULT_PLUGIN_CONFIG, false)
  const partial = validate({ listen: { groups: ['cid-demo'] }, dwsCommand: '/opt/bin/dws' })
  assert.deepEqual(partial.listen, { o2o: true, atMe: true, groups: ['cid-demo'], ignoreSenders: [] })
  assert.equal(partial.dwsCommand, '/opt/bin/dws')
  assert.equal(partial.commandTimeoutMs, DEFAULT_PLUGIN_CONFIG.commandTimeoutMs)
  const yml = await readFile(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const expectLine = (key: string, value: string) => assert.ok(yml.includes(`${key}: ${value}`), `cordis.patch.yml should contain ${key}: ${value}`)
  expectLine('fastModel', "''")
  assert.equal(defaults.fastModel, '')
  expectLine('busyDelivery', 'follow-dsh')
  expectLine('gitlabEnabled', 'false')
  // Multica is on by default: the template says so, and the schema defaults to the same value.
  expectLine('multicaEnabled', 'true')
  assert.equal(defaults.multicaEnabled, true)
  // The inbox of Multica follows the connector: the default stays unset, so an explicit false is the only way to turn it off.
  assert.equal('multicaInboxEnabled' in defaults, false)
  assert.doesNotMatch(yml, /^\s*multicaInboxEnabled:/m, 'cordis.patch.yml ships no multicaInboxEnabled default')
  expectLine('artifactTtlMs', String(DEFAULT_PLUGIN_CONFIG.artifactTtlMs))
  expectLine('staleAfterMs', String(DEFAULT_PLUGIN_CONFIG.staleAfterMs))
  expectLine('o2o', String(DEFAULT_PLUGIN_CONFIG.listen.o2o))
  expectLine('atMe', String(DEFAULT_PLUGIN_CONFIG.listen.atMe))
  expectLine('groups', '[]')
  expectLine('dwsCommand', DEFAULT_PLUGIN_CONFIG.dwsCommand)
  expectLine('commandTimeoutMs', String(DEFAULT_PLUGIN_CONFIG.commandTimeoutMs))
  expectLine('maxOutputBytes', String(DEFAULT_PLUGIN_CONFIG.maxOutputBytes))
  assert.ok(yml.includes('id: dsh-vega') && yml.includes("name: 'dsh-vega'"))
})

test('Config schema: a value out of range is rejected', () => {
  assert.throws(() => validate({ artifactTtlMs: 0 }))
  assert.throws(() => validate({ listen: { o2o: 'yes' } }))
  assert.throws(() => validate({ busyDelivery: 'drop' }))
})
