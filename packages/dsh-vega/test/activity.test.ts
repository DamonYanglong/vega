/**
 * The panel RPC of the host (`vega.activity`) through the real typert
 * gateway: who may call it, what each mode projects, and what its bounded
 * actions do. The plugin, the kernel pieces behind the views and the gateway
 * are real; the sessions, the model service and the storage are doubles.
 * All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { defineReport } from '@vega/core'
import type { ConnectorRuntimeContext, EventConnector, SessionBinding, VegaEvent } from '@vega/core'
import type { MulticaClient } from '@vega/connectors/multica'
import type { ConnectionView } from '../src/connection.js'
import type { ConnectorCard } from '../src/connectors.js'
import type { ActivitySnapshot, Task } from '../src/contract.js'
import { DOT_TITLE, DEFAULT_DOT_CONFIG } from '../src/dot.js'
import { createVegaPlugin, DEFAULT_PLUGIN_CONFIG, type HostStatus, type PluginConfig, type VegaPluginDependencies } from '../src/plugin.js'
import { listTargets, sidebarFor, type Target } from '../src/activity.js'
import type { SettingsView } from '../src/settings.js'
import type { WaitRow } from '../src/host.js'
import { bashExec, bashForegroundResult, fakeHost, hermeticMultica, ownerTurn, textOf, FakeStorageDomain, type FakeHost, type FakeHostAgent } from './helpers.js'

const MINUTE = 60_000
const STALE = { ok: false, error: '这条记录已处理或已过期，请刷新。' }
const INVALID = { ok: false, error: '操作参数无效。' }
const NOT_OWNER = { ok: false, error: '仅宿主所有者可查看 Vega 活动。' }

/** The empty lists every reply carries; a mode fills in what it projects. */
interface Shell extends ActivitySnapshot { sessions: Target[] }
type Reply<T extends object = object> = { ok: true; snapshot: Shell & T } | { ok: false; error: string }

function open<T extends object>(reply: Reply<T>): Shell & T {
  if (!reply.ok) assert.fail(reply.error)
  return reply.snapshot
}

async function until<T>(probe: () => T | Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(value)}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

const exec = (agent: FakeHostAgent | undefined): ToolRunContext => ({ agent, signal: new AbortController().signal } as unknown as ToolRunContext)

async function statusOf(host: FakeHost): Promise<HostStatus> {
  const value = await host.tool('vega_status')!.execute({}, exec(host.agents.values().next().value)) as { ok: boolean; message: string; data: HostStatus }
  assert.equal(value.ok, true, value.message)
  return value.data
}

/** A partial config: the sections of the listen scope and of the conversation are completed field by field. */
type PanelConfig = Partial<Omit<PluginConfig, 'dot' | 'listen'>> & { dot?: Partial<PluginConfig['dot']>; listen?: Partial<PluginConfig['listen']> }

interface PanelOptions {
  host?: FakeHost
  config?: PanelConfig
  dependencies?: VegaPluginDependencies
}

/** Applies the real plugin to a fake host with the gateway mounted. The CLI is off, so nothing leaves the host; Multica runs on the hermetic stand-in of `helpers.ts`. */
async function panel(t: TestContext, options: PanelOptions = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'vega-panel-'))
  const now = Date.now()
  const host = options.host ?? fakeHost({ gateway: true, sessions: [
    { id: 'session-owner', title: '结账页折扣计算', cwd: '/work/checkout', events: ownerTurn('帮我把结账页的折扣算好', now - 40 * MINUTE) },
  ] })
  t.after(async () => { await host.dispose(); await rm(cwd, { recursive: true, force: true }) })
  await createVegaPlugin({ ...hermeticMultica(), ...options.dependencies }).apply(host.ctx as unknown as Context, {
    ...DEFAULT_PLUGIN_CONFIG, connectionMode: 'configured', dwsEnabled: false, ...options.config,
    listen: { ...DEFAULT_PLUGIN_CONFIG.listen, ...options.config?.listen },
    dot: { ...DEFAULT_PLUGIN_CONFIG.dot, cwd, ...options.config?.dot },
  })
  const dotId = host.rows<{ value: string }>('meta').find(([key]) => key === 'dot-session')?.[1].value
  return { host, dotId }
}

/** A connector that is always ready and binds the send of the owner's turn to a thread. */
function probeConnector(): EventConnector & { context?: ConnectorRuntimeContext } {
  const probe: EventConnector & { context?: ConnectorRuntimeContext } = {
    id: 'probe', displayName: { en: 'Probe', zh: 'Probe' },
    preflight: async () => defineReport('probe', { status: 'ready', binary: 'probe' }, Date.now()),
    async start(context) { probe.context = context },
    async stop() {},
    async observeOutbound(call) {
      if (call.exitCode !== 0 || call.ownerTurn !== true || !call.command.startsWith('probe send')) return []
      return [{ connector: 'probe', kind: 'outbound_message', key: 'probe:out-1', partition: 'demo', threadId: 'demo-room', peer: '测试同事甲', summary: '请确认联调时间' }]
    },
  }
  return probe
}

/** A connector that binds a tracked object (an issue) rather than a wait. */
const tracker = (): EventConnector => ({
  id: 'tracker', displayName: { en: 'Tracker', zh: 'Tracker' },
  preflight: async () => defineReport('tracker', { status: 'ready', binary: 'tracker' }, Date.now()),
  async start() {},
  async stop() {},
  async observeOutbound(call) {
    return call.exitCode === 0 && call.ownerTurn === true && call.command.startsWith('tracker dispatch')
      ? [{ connector: 'tracker', kind: 'issue', key: 'LAB-9', partition: 'demo', threadId: 'LAB-9', summary: 'LAB-9' }] : []
  },
})

const event = (overrides: Partial<VegaEvent> = {}): VegaEvent => ({
  id: 'probe-in-1', partition: 'demo', attention: 'direct', timestamp: Date.now() - MINUTE,
  actor: { id: 'u-peer', name: '测试同事甲', isSelf: false }, thread: { id: 'demo-room', kind: 'group' },
  summary: '折扣按行分摊的边界情况已确认', body: '折扣按行分摊的边界情况已确认',
  origin: { connector: 'probe', eventType: 'chat.message', coordinates: { messageId: 'probe-in-1' }, toolHint: 'Read-only verification.' },
  ...overrides,
})

test('only the owner may call the panel, and a malformed request is refused before any session is read', async t => {
  const { host } = await panel(t)
  const reads = host.directoryReads
  for (const input of [{ mode: 'probe' }, { mode: 'live' }, { mode: 'home' }, { mode: 'connection' }]) {
    assert.deepEqual(await host.call<Reply>(input, 'guest'), NOT_OWNER, JSON.stringify(input))
  }
  const malformed: unknown[] = [
    {}, null, { mode: 'nope' }, { mode: 'live', command: { action: 'deliver', id: 'bind-1' } }, { mode: 'live', command: { action: 'deliver', id: ' bind-1', sessionId: 'session-owner' } },
    { mode: 'live', command: { action: 'close', id: '', sessionId: 'session-owner' } }, { mode: 'live', extra: 1 },
    { mode: 'connectors', command: { action: 'toggle', id: 'Bad_Id', enabled: true } }, { mode: 'connectors', command: { action: 'restart', id: 'probe' } },
    { mode: 'handoffs', sessionId: 'plain-id' }, { mode: 'handoffs', sessionId: 'session-owner', extra: true },
    { mode: 'insights', sessionId: 'session-owner' }, { mode: 'briefings', sessionId: 'session-owner' },
    { mode: 'briefingSeen', sessionId: 'session-owner' }, { mode: 'briefingSeen', sessionId: 'session-owner', id: '0'.repeat(24), anchorSeq: -1 },
    { mode: 'observation' }, { mode: 'observation', reveal: false },
    { mode: 'demo', command: { action: 'demoDecision', id: 'demo-review' } }, { mode: 'demo', command: { action: 'pause', id: 'x', extra: 1 } },
    { mode: 'demo', command: { action: 'deliver', id: 'demo-review', sessionId: 'demo-report' } }, { mode: 'live', command: { action: 'ignore', id: 'bind-1' } },
    { mode: 'settings', command: { action: 'save', revision: 'r', fastModel: 'has space' } },
  ]
  for (const input of malformed) assert.deepEqual(await host.call<Reply>(input), INVALID, JSON.stringify(input))
  assert.equal(host.directoryReads, reads, 'a malformed request reads no session')
})

test('the start handshake checks the permission only: it reads no session and returns no business data, and the status tool tells that the panel connected', async t => {
  const { host } = await panel(t)
  const before = await statusOf(host)
  assert.deepEqual([before.activityMounted, before.activityRpcSeen, before.chatEntryResolved], [true, undefined, undefined])
  const reads = host.directoryReads
  const probe = open(await host.call<Reply>({ mode: 'probe' }))
  assert.equal(Number.isSafeInteger(probe.now), true)
  assert.deepEqual([probe.sessions, probe.waiting, probe.tasks, probe.dotSessionId, Object.keys(probe).sort()], [[], [], [], undefined, ['now', 'sessions', 'tasks', 'waiting']])
  assert.equal(host.directoryReads, reads)
  const after = await statusOf(host)
  assert.deepEqual([after.activityMounted, after.activityRpcSeen], [true, true])
})

test('every event reaches the Vega conversation: the frame of a reply names the session that awaits it, chatter of an unknown sender names nobody, and no model is asked on the way', { timeout: 20_000 }, async t => {
  const probe = probeConnector()
  const now = Date.now()
  const host = fakeHost({ gateway: true, answer: '[{"id":"m1","verdict":"update","task":"t1","evidence":"折扣按行分摊"}]', sessions: [
    { id: 'session-owner', title: '结账页折扣计算', cwd: '/work/checkout', events: [
      ...ownerTurn('帮我把结账页的折扣算好', now - 40 * MINUTE),
      { type: 'assistant/message', seq: 3, time: now - 39 * MINUTE, data: { content: [{ type: 'text', text: '折扣按行分摊，联调时间等 Alice 确认' }] } },
    ] },
  ] })
  const { dotId } = await panel(t, { host, dependencies: { connectors: [probe] } })
  assert.ok(dotId)

  host.ctx.emit('tools/result', { ...bashExec('probe send --to demo', 'session-owner'), agent: host.agents.get('session-owner') }, bashForegroundResult({ exitCode: 0 }))
  await until(() => host.rows<SessionBinding>('bindings').length, length => length === 1, 'the binding of the send')
  assert.equal(await probe.context!.emit(event()), 'processed')

  // A message of another sender about another matter in another room reaches the Vega conversation as well: no model is asked on the way.
  assert.equal(await probe.context!.emit(event({
    id: 'probe-other', thread: { id: 'other-room', kind: 'group' }, actor: { id: 'u-other', name: '测试同事丙', isSelf: false },
    summary: '周五团建报名开始', body: '周五团建报名开始',
    origin: { connector: 'probe', eventType: 'chat.message', coordinates: { messageId: 'probe-other' }, toolHint: 'Read-only verification.' },
  })), 'processed')
  const frames = await until(
    () => host.delivered.filter(item => textOf(item.message).startsWith('[VEGA INBOUND')),
    items => items.length === 2,
    'both inbound deliveries',
  )
  // Nothing reaches a working session without the Vega conversation handing it over; the frame of the reply names the session that awaits it.
  assert.deepEqual(frames.map(item => item.sessionId), [dotId, dotId])
  const [reply, chatter] = frames.map(item => textOf(item.message))
  assert.match(reply, /^\[VEGA INBOUND connector=probe \|[^\n]*\nDelivered to: the Vega main session \(every event reaches the Vega conversation first\)\./)
  assert.match(reply, /--- WORKING SESSIONS THAT MAY OWN THIS[^\n]*\n- 结账页折扣计算 · session session-owner · the session sent a message in this thread and awaits its answer \(probe:out-[^)]+\)/)
  assert.doesNotMatch(chatter, /--- WORKING SESSIONS THAT MAY OWN THIS/)
  assert.equal(host.requests.length, 0, 'no routing model call at all')
  assert.equal(await probe.context!.emit(event()), 'duplicate')

  // Once the plugin stopped, its remote is gone with it: the gateway has no method left to call.
  await host.dispose()
  await assert.rejects(host.call<Reply>({ mode: 'probe' }))
})

test('home resolves the Vega conversation for the owner: the tasks of the conversation as navigation and nothing else', { timeout: 20_000 }, async t => {
  const { host, dotId } = await panel(t)
  const home = () => host.call<Reply<{ dotSessionId: string; decisionCount: number; needsSetup?: boolean; sidebar: { taskIds: string[]; extraIds: string[]; workspaceId?: string } }>>({ mode: 'home' })
  const first = open(await home())
  assert.deepEqual([first.dotSessionId, first.decisionCount, first.sidebar, first.sessions, first.waiting, first.tasks, first.needsSetup],
    [dotId, 0, { taskIds: [], extraIds: [] }, [], [], [], undefined])
  assert.equal((await statusOf(host)).chatEntryResolved, true, 'the status tool tells that the chat entry already resolved the conversation')

  // Every task of the conversation is navigable, also past a hundred of them; a task that waits for a decision is counted.
  const dot = host.agents.get(dotId!)!
  const opened: FakeHostAgent[] = []
  for (let index = 0; index < 130; index++) {
    const task = await dot.scope.tools.get('vega_task')!.execute({ title: `核对清单 ${index}`, instruction: '只整理草稿，不发布' }, exec(dot)) as { sessionId: string }
    opened.push(host.agents.get(task.sessionId)!)
  }
  host.ctx.emit('session/event', opened[0]!.session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  await opened[0]!.scope.tools.get('vega_progress')!.execute({ state: 'decision', text: '是否按 10% 灰度整理？' }, exec(opened[0]))
  host.ctx.emit('session/event', opened[0]!.session, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  const second = open(await home())
  assert.deepEqual([second.sidebar.taskIds.length, new Set(second.sidebar.taskIds).size, second.sidebar.taskIds.includes(dotId!), second.decisionCount, second.sidebar.extraIds], [130, 130, false, 1, []])
  assert.equal(JSON.stringify(second).includes('只整理草稿'), false, 'the home view carries no instruction')

  // The practice cannot stand in for the conversation, and an archived conversation is not opened.
  assert.deepEqual(await host.call<Reply>({ mode: 'demo', command: { action: 'demoDecision', id: 'demo-launch' } }), { ok: false, error: '示例已失效，请退出后重新体验。' })
  host.archived.push(dotId!)
  assert.deepEqual(await home(), { ok: false, error: '暂时无法打开 Vega 对话，请检查是否已归档或仍在启动。' })
})

test('a fresh managed install sends the owner to the connection choice first; a disabled conversation opens nothing', async t => {
  const fresh = await panel(t, { config: { connectionMode: 'managed', dwsEnabled: true } })
  const home = open(await fresh.host.call<Reply<{ needsSetup?: boolean; dotSessionId?: string }>>({ mode: 'home' }))
  assert.deepEqual([home.needsSetup, home.dotSessionId, home.sessions], [true, undefined, []])
  assert.deepEqual(fresh.host.spawns, [])
  assert.equal(fresh.dotId, undefined)

  const off = await panel(t, { config: { dot: { enabled: false } } })
  assert.deepEqual(await off.host.call<Reply>({ mode: 'home' }), { ok: false, error: 'Vega 对话已停用。' })
  assert.equal(off.dotId, undefined)
})

test('the sidebar navigation lists the tasks of the conversation and the sessions the default workspace registered explicitly', async () => {
  const dot = 'session-dot'
  const task = (id: string, owner: string): Task => ({ id, dotSessionId: owner, title: id, instruction: '', createdAt: 0, state: 'running' })
  const rows = [task('session-task-1', dot), task('session-task-2', dot), task('session-other', 'session-other'), { ...task('bad id!', dot) }, task(dot, dot)]
  const registry = {
    archivedSessionIds: ['session-task-2', 'session-archived'],
    resolveByPath: async () => ({ id: 'ws-1', sessionIds: [dot, 'session-extra', 'session-task-1', 'session-archived', 'session-task-2', 'session-duplicate'] }),
  }
  const source = {
    cwd: DEFAULT_DOT_CONFIG.cwd,
    activitySessionIds: ['session-extra', 'session-extra', 'session-duplicate', 'session-task-1', 'session-task-2', 'session-archived', 'not a session', 'session-absent'],
    tasks: async () => rows,
  }
  // Tasks: not archived, not the conversation itself, a well-formed id. Extra sessions: members the workspace lists explicitly, neither archived nor a task, once, at most 128.
  assert.deepEqual(await sidebarFor(source, registry as never, dot), {
    taskIds: ['session-task-1'], workspaceId: 'ws-1', extraIds: ['session-extra', 'session-duplicate'],
  })
  assert.deepEqual(await sidebarFor(source, { archivedSessionIds: [], resolveByPath: async () => undefined } as never, dot), { taskIds: ['session-task-1', 'session-task-2'], extraIds: [] })
  const many = Array.from({ length: 140 }, (_, index) => `session-extra-${index}`)
  const wide = await sidebarFor({ ...source, activitySessionIds: many }, { archivedSessionIds: [], resolveByPath: async () => ({ id: 'ws-1', sessionIds: [dot, ...many] }) } as never, dot)
  assert.deepEqual([wide?.extraIds.length, wide?.extraIds.at(-1)], [128, 'session-extra-127'])
  // The conversation opens whatever the lookup does: a task list that fails or hangs gives no navigation at all; a workspace that
  // cannot be read only drops the extra sessions.
  assert.equal(await sidebarFor({ ...source, tasks: async () => { throw new Error('storage down') } }, registry as never, dot), undefined)
  assert.equal(await sidebarFor({ ...source, tasks: () => new Promise<Task[]>(() => {}) }, registry as never, dot), undefined)
  assert.deepEqual(await sidebarFor(source, { archivedSessionIds: [], resolveByPath: async () => { throw new Error('no workspace') } } as never, dot), { taskIds: ['session-task-1', 'session-task-2'], extraIds: [] })
  assert.deepEqual(await sidebarFor(source, { archivedSessionIds: [], resolveByPath: async () => ({ id: 'ws-1', sessionIds: 'not-a-list' }) } as never, dot), { taskIds: ['session-task-1', 'session-task-2'], extraIds: [] })
})

test('the live drawer lists the visible sessions with their open waits and tasks; pause, resume and close act on one wait, and nothing is delivered or ignored by hand', { timeout: 20_000 }, async t => {
  const now = Date.now()
  const host = fakeHost({ gateway: true, sessions: [
    { id: 'session-owner', title: '结账页折扣计算', cwd: '/work/checkout', events: ownerTurn('帮我把结账页的折扣算好', now - 40 * MINUTE) },
    { id: 'session-blank', title: '空白会话', blank: true },
    { id: 'session-sub', title: '子代理', origin: 'subagent' },
    { id: 'session-side', title: '旁路', origin: 'side' },
    { id: 'session-old', title: '待迁移', formatStatus: 'migration-required' },
    { id: 'session-archived', title: '已归档' },
    { id: 'session-plain' },
  ] })
  host.archived.push('session-archived')
  const { dotId } = await panel(t, { host, dependencies: { connectors: [probeConnector(), tracker()] } })
  type Live = Reply<{ sessions: Target[]; waiting: WaitRow[]; tasks: Task[] }>
  const live = (command?: { action: 'pause' | 'resume' | 'close'; id: string }) => host.call<Live>({ mode: 'live', ...(command ? { command } : {}) })
  const reads = host.directoryReads
  const empty = open(await live())
  // The directory without blank, archived, subagent, side and migration-required rows; a session without a title is shown by its id.
  assert.deepEqual(empty.sessions, [{ id: 'session-owner', title: '结账页折扣计算' }, { id: 'session-plain', title: 'session-plain' }, { id: dotId, title: DOT_TITLE }])
  assert.deepEqual([empty.waiting, empty.tasks, empty.dotSessionId], [[], [], dotId])
  assert.equal(host.directoryReads, reads + 1, 'the live view is the only one that lists the directory')

  // Two waits: a message the session sent (bound by its connector) and an answer it expects. A tracked object is not a wait.
  const owner = host.agents.get('session-owner')!
  const receipt = (command: string) => host.ctx.emit('tools/result', { ...bashExec(command, 'session-owner'), agent: owner }, bashForegroundResult({ exitCode: 0 }))
  receipt('probe send --to demo')
  receipt('tracker dispatch LAB-9')
  const expected = await host.tool('vega_waiting')!.execute({ action: 'expect', peer: '测试同事乙', question: '联调时间定在哪天？', connector: 'probe' }, exec(owner)) as { ok: boolean; message: string }
  assert.equal(expected.ok, true, expected.message)
  await until(() => host.rows<SessionBinding>('bindings').length, length => length === 3, 'the three bindings')
  const listed = open(await live())
  assert.deepEqual(listed.waiting.map(row => [row.sessionId, row.source, row.peer, row.topic, row.paused, row.replyCount]).sort(),
    [['session-owner', 'probe', '测试同事乙', '联调时间定在哪天？', false, 0], ['session-owner', 'probe', '测试同事甲', '请确认联调时间', false, 0]].sort())
  assert.equal(listed.waiting.some(row => row.topic === 'LAB-9'), false)

  // The drawer and the tool of the session change the same wait.
  const sent = host.rows<SessionBinding>('bindings').find(([, row]) => row.kind === 'outbound_message')![1]
  const expectation = host.rows<SessionBinding>('bindings').find(([, row]) => row.kind === 'expectation')![1]
  const paused = open(await live({ action: 'pause', id: sent.id }))
  assert.equal(paused.waiting.find(row => row.id === sent.id)!.paused, true)
  const tool = async (action: 'list' | 'pause' | 'resume') =>
    await host.tool('vega_waiting')!.execute({ action, ...(action === 'list' ? {} : { id: expectation.id }) }, exec(owner)) as { ok: boolean; data: { wait?: { state: string }; waits?: Array<{ id: string; state: string }> } }
  const stateOf = (value: Awaited<ReturnType<typeof tool>>) => value.data.wait?.state ?? value.data.waits?.[0]?.state
  assert.equal(stateOf(await tool('pause')), 'paused')
  assert.equal(open(await live()).waiting.find(row => row.id === expectation.id)!.paused, true, 'a wait paused with the tool is paused in the drawer')
  assert.equal(stateOf(await tool('resume')), 'open')
  // The tool lists the expectations of the session; the message it sent is bound by its connector and the drawer shows it.
  assert.deepEqual((await tool('list')).data.waits!.map(row => row.id), [expectation.id])
  const resumed = open(await live({ action: 'resume', id: sent.id }))
  assert.equal(resumed.waiting.find(row => row.id === sent.id)!.paused, false)
  const closed = open(await live({ action: 'close', id: sent.id }))
  assert.equal(closed.waiting.some(row => row.id === sent.id), false)
  assert.equal(host.rows<SessionBinding>('bindings').find(([key]) => key === `bind:${sent.id}`)![1].state, 'closed')
  assert.deepEqual(await live({ action: 'close', id: sent.id }), STALE)
  assert.deepEqual(await live({ action: 'pause', id: 'bind-unknown' }), STALE)
  assert.deepEqual(await host.call<Live>({ mode: 'live', command: { action: 'pause', id: sent.id } }, 'guest'), NOT_OWNER)

  // A task the conversation delegated is listed with its state; its instruction is not in the drawer.
  const dot = host.agents.get(dotId!)!
  const opened = await dot.scope.tools.get('vega_task')!.execute({ title: '核对上线清单', instruction: '只整理草稿，不发布' }, exec(dot)) as { sessionId: string }
  const withTask = open(await live())
  assert.deepEqual(withTask.tasks.map(task => [task.id, task.title, task.state, task.timeline!.map(step => step.kind)]), [[opened.sessionId, '核对上线清单', 'running', ['created']]])
  // The instruction a task was opened with never enters the drawer.
  assert.deepEqual(Object.keys(withTask.tasks[0]!).sort(), ['createdAt', 'id', 'state', 'timeline', 'title', 'updatedAt'])
  assert.equal(JSON.stringify(withTask).includes('只整理草稿'), false)
})

test('the practice scene is fictional and separate: reset restores the sample, a simulated answer completes one task once, and the live view refuses the practice command', async t => {
  const { host, dotId } = await panel(t)
  assert.ok(dotId)
  const reads = host.directoryReads
  assert.deepEqual(await host.call<Reply>({ mode: 'demo' }), { ok: false, error: '示例已失效，请退出后重新体验。' })
  type Drawer = Reply<{ tasks: Task[]; waiting: WaitRow[] }>
  const sample = open(await host.call<Drawer>({ mode: 'reset' }))
  assert.deepEqual(sample.sessions.map(session => [session.id, session.title]), [['demo-review', '跟进移动端验收'], ['demo-launch', '核对上线清单'], ['demo-report', '整理本周进展']])
  assert.deepEqual(sample.tasks.map(task => [task.title, task.state]), [['核对上线清单', 'decision'], ['跟进移动端验收', 'waiting'], ['整理本周进展', 'completed']])
  const shape = (rows: WaitRow[]) => rows.map(row => [row.sessionId, row.peer, row.topic, row.paused, row.replyCount]).sort()
  assert.deepEqual(shape(sample.waiting), [
    ['demo-launch', '测试同事甲', '灰度发布窗口', false, 0], ['demo-review', '测试同事甲', '移动端验收结论', false, 1],
  ].sort())
  assert.ok(sample.waiting.every(row => /^bind-[0-9a-f-]{36}$/.test(row.id)), 'a wait is shown by the id the kernel gave its row')
  const idOf = (rows: WaitRow[], sessionId: string) => rows.find(row => row.sessionId === sessionId)!.id

  const paused = open(await host.call<Drawer>({ mode: 'demo', command: { action: 'pause', id: idOf(sample.waiting, 'demo-review') } }))
  assert.equal(paused.waiting.find(row => row.sessionId === 'demo-review')!.paused, true)
  // The simulated answer completes the task that waits for the decision and closes the message it sent.
  const decided = open(await host.call<Drawer>({ mode: 'demo', command: { action: 'demoDecision', id: 'demo-launch' } }))
  assert.deepEqual(decided.tasks.map(task => [task.title, task.state]), [['核对上线清单', 'completed'], ['跟进移动端验收', 'waiting'], ['整理本周进展', 'completed']])
  assert.equal(decided.tasks[0]!.lastText, '已整理 10% 灰度清单：核对准入条件、观察错误率、确认回滚负责人。未执行发布。')
  assert.deepEqual(shape(decided.waiting), [['demo-review', '测试同事甲', '移动端验收结论', true, 1]])
  assert.deepEqual(await host.call<Reply>({ mode: 'demo', command: { action: 'demoDecision', id: 'demo-launch' } }), STALE)
  assert.deepEqual(await host.call<Reply>({ mode: 'live', command: { action: 'demoDecision', id: 'demo-launch' } }), INVALID)
  assert.deepEqual(open(await host.call<Drawer>({ mode: 'reset' })).tasks.map(task => task.state), ['decision', 'waiting', 'completed'], 'reset restores the sample')

  // The live view shows nothing of the practice, and the practice reads no real session and writes no real row.
  const live = open(await host.call<Reply<{ waiting: unknown[]; tasks: unknown[] }>>({ mode: 'live' }))
  assert.deepEqual([live.waiting, live.tasks, live.sessions.map(session => session.id)], [[], [], ['session-owner', dotId]])
  assert.equal(host.directoryReads, reads + 1)
  assert.deepEqual(host.rows('tasks'), [])
  assert.deepEqual(host.rows('bindings'), [])
})

test('the handoff card of a session lists what its turns handed over, and marks a target that was archived', async t => {
  const now = Date.now()
  const host = fakeHost({ gateway: true, sessions: [{ id: 'session-owner', title: '结账页折扣计算', cwd: '/work/checkout', events: [
    ...ownerTurn('帮我把结账页的折扣算好', now - 40 * MINUTE),
    { type: 'turn/end', seq: 3, time: now - 39 * MINUTE, data: { turn: 1 } },
    { type: 'turn/start', seq: 4, time: now - MINUTE, data: { turn: 2 } },
    { type: 'user/message', seq: 5, time: now - MINUTE, data: { role: 'user', source: { kind: 'user', rpcId: 'rpc-2' }, content: [{ type: 'text', text: '新开一个会话继续跟进联调' }] } },
  ] }] })
  await panel(t, { host })
  type Links = Reply<{ handoffs: Array<Record<string, unknown>> }>
  const handoffs = () => host.call<Links>({ mode: 'handoffs', sessionId: 'session-owner' })
  assert.deepEqual(open(await handoffs()).handoffs, [])
  const done = await host.tool('vega_handoff')!.execute({ title: '折扣联调跟进', brief: '继续跟进联调', cwd: '/work/checkout' }, exec(host.agents.get('session-owner'))) as { ok: boolean; message: string; data: { sessionId: string } }
  assert.equal(done.ok, true, done.message)
  const target = done.data.sessionId
  const listed = open(await handoffs())
  assert.deepEqual(listed.handoffs.map(row => [row.id, row.sourceSessionId, row.sourceTurn, row.targetSessionId, row.title, row.cwd, row.autoStarted, row.archived]),
    [[`handoff:${target}`, 'session-owner', 2, target, '折扣联调跟进', '/work/checkout', true, undefined]])
  assert.equal(Number.isSafeInteger(listed.handoffs[0]!.createdAt), true)
  assert.deepEqual(listed.sessions, [], 'the card names its target; it lists no directory')
  host.archived.push(target)
  assert.equal(open(await handoffs()).handoffs[0]!.archived, true)
})

test('the settings and the connection are read and changed through the panel; a stale revision and an unknown model are refused', async t => {
  const { host } = await panel(t)
  type SettingsSave = { action: 'save'; revision: string; fastModel: string; busyDelivery?: 'follow-dsh' | 'steer' | 'wait-idle' | 'queue' }
  const settings = (command?: SettingsSave) =>
    host.call<Reply<{ settings: SettingsView }>>({ mode: 'settings', ...(command ? { command } : {}) })
  const initial = open(await settings()).settings
  assert.deepEqual(['gitlabEnabled' in initial, initial.revision, initial.fastModel, initial.busyDelivery, initial.availableModels.map(model => model.value), initial.primaryModel],
    [false, 'first', '', 'follow-dsh', ['fake:primary'], 'Fake provider / primary'])
  const saved = open(await settings({ action: 'save', revision: 'first', fastModel: 'fake:primary', busyDelivery: 'steer' })).settings
  assert.deepEqual([saved.fastModel, saved.busyDelivery, saved.revision.length], ['fake:primary', 'steer', 36])
  assert.deepEqual(await settings({ action: 'save', revision: 'first', fastModel: 'fake:primary' }), STALE)
  assert.deepEqual(await settings({ action: 'save', revision: saved.revision, fastModel: 'no-such-model' }), INVALID)
  assert.deepEqual(await host.call<Reply>({ mode: 'settings', command: { action: 'save', revision: saved.revision, fastModel: 'fake:primary', gitlabEnabled: true } }), INVALID,
    'the save command carries no connector switch any more')
  assert.deepEqual(await host.call<Reply>({ mode: 'settings' }, 'guest'), NOT_OWNER)
  assert.deepEqual(host.rows<{ value: string }>('meta').filter(([key]) => key === 'vega-settings:v1').map(([, row]) => JSON.parse(row.value).busyDelivery), ['steer'])

  const connection = open(await host.call<Reply<{ connection: ConnectionView }>>({ mode: 'connection' }))
  assert.equal(connection.connection.status, 'disabled', 'the CLI is off in the configuration: the page says so and offers no account')
  assert.deepEqual([connection.sessions, connection.waiting], [[], []])
})

test('the card is the one switch of a connector: Multica is on by default and reads the local profile once at start, a saved setting moves nothing, the card switches it off and on', async t => {
  const read: string[] = []
  const workspaceId = '11111111-2222-4333-8444-555555555555'
  const client: MulticaClient = {
    workspaceId, partition: `multica:${workspaceId}`, current: async () => true, me: async () => 'member-1',
    issue: async () => undefined, runs: async () => [], comments: async () => [], subscribe: async () => {},
  } as unknown as MulticaClient
  const { host } = await panel(t, { dependencies: {
    gitlabClient: async () => { read.push('glab'); throw new Error('MUST_NOT_BE_CALLED') },
    multicaClient: async () => { read.push('multica'); return client },
  } })
  type Toggle = { action: 'toggle'; id: string; enabled: boolean }
  const cards = async (command?: Toggle) =>
    open(await host.call<Reply<{ connectors: ConnectorCard[] }>>({ mode: 'connectors', ...(command ? { command } : {}) })).connectors.map(card => [card.id, card.enabled, card.switchable])
  const before = [['dingtalk', false, false], ['gitlab', false, true], ['multica', true, true]]
  assert.deepEqual([read, await cards()], [['multica'], before], 'Multica is on by default and has read the profile once; the DingTalk account is bound in the connection panel')
  // Saving settings never switches a connector: the form has no connector switch any more, and the cards do not move.
  const current = open(await host.call<Reply<{ settings: SettingsView }>>({ mode: 'settings' })).settings
  const saved = open(await host.call<Reply<{ settings: SettingsView }>>({ mode: 'settings', command: { action: 'save', revision: current.revision, fastModel: '', busyDelivery: 'steer' } }))
  assert.equal(saved.settings.busyDelivery, 'steer')
  assert.deepEqual([read, await cards()], [['multica'], before])
  assert.equal((await host.call<Reply>({ mode: 'connectors', command: { action: 'toggle', id: 'dingtalk', enabled: true } })).ok, false)
  const off = await cards({ action: 'toggle', id: 'multica', enabled: false })
  assert.deepEqual([read, off.find(([id]) => id === 'multica')], [['multica'], ['multica', false, true]])
  const on = await cards({ action: 'toggle', id: 'multica', enabled: true })
  assert.deepEqual([read, on.find(([id]) => id === 'multica')], [['multica', 'multica'], ['multica', true, true]])
})

test('a GitLab flag an older build saved still seeds the connector after a restart, and no path writes one any more', async t => {
  const storage = new FakeStorageDomain()
  const warm = fakeHost({ storage, gateway: true, sessions: [{ id: 'session-reader', title: '阅读状态' }] })
  await panel(t, { host: warm })
  await warm.dispose()
  const meta = storage.opened[0]!.table('meta')
  await meta.put('vega-settings:v1', { value: JSON.stringify({ revision: 'r-1', fastModel: '', busyDelivery: 'follow-dsh', gitlabEnabled: true }) })
  const read: string[] = []
  const again = fakeHost({ storage, gateway: true, sessions: [{ id: 'session-reader-2', title: '阅读状态' }] })
  const { host } = await panel(t, {
    host: again,
    dependencies: { gitlabClient: async () => { read.push('glab'); throw new Error('MUST_NOT_BE_CALLED') } },
  })
  const cards = open(await host.call<Reply<{ connectors: ConnectorCard[] }>>({ mode: 'connectors' })).connectors
  assert.deepEqual(cards.filter(card => card.id === 'gitlab').map(card => [card.id, card.enabled]), [['gitlab', true]],
    'the flag an older build saved is still the initial state of the GitLab card')
  assert.deepEqual(read, ['glab'], 'the enabled channel builds its client before the owner used its card')
})

test('the targets of a delivery are the visible directory of the host: listing wakes no session', async () => {
  const now = Date.now()
  const host = fakeHost({ sessions: [
    { id: 'session-a', title: ' 结账页 ' }, { id: 'session-b', title: '  ' }, { id: 'session-c', blank: true }, { id: 'session-d', origin: 'subagent' },
    { id: 'session-e', formatStatus: 'migration-required' }, { id: 'session-f' }, { id: 'session-g', origin: 'user' },
  ] })
  host.archived.push('session-f')
  assert.deepEqual(await listTargets(host.ctx as unknown as Context, new AbortController().signal), [
    { id: 'session-a', title: '结账页' }, { id: 'session-b', title: 'session-b' }, { id: 'session-g', title: 'session-g' },
  ])
  assert.deepEqual([host.directoryReads, host.created, host.delivered.length], [1, [], 0])
})
