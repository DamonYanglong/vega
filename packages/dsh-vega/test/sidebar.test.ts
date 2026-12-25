/** 固定使用虚构的会话、工作区、账号和目录。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const root = new URL('../../', import.meta.url)
const client = await readFile(new URL('dist/client.js', root), 'utf8')
const sidebar = await import(new URL('client/sidebar.js', root).href)
const dot = 'session-home'
const extra = 'session-acceptance'
const task = 'session-assigned'
const normal = 'session-normal'
const home = { dotSessionId: dot, sidebar: { workspaceId: 'private', taskIds: [task], extraIds: [extra] } }
const space = { workspaceId: 'private', path: '/demo/.dsh/vega', sessionIds: [dot, extra] }
const business = { workspaceId: 'source', path: '/demo/code/vega', sessionIds: [task, normal] }
const workspaces = { items: [space, business], phase: 'ready', state: 'idle', archivedSessionIds: [] }
const ids = [dot, extra, task, normal]
const sessions = { ids, phase: 'ready', byId: Object.fromEntries(ids.map(id => [id, { id, blank: false, title: 'Vega' }])) }

test('真实客户端工厂挂载左上入口和工作区展示规则，不接管宿主会话树', () => {
  assert.match(client, /function sidebarPlan\(/)
  assert.ok(client.includes("id: 'vega-workspace-visibility'") && client.includes("name: 'sidebar.panellist'"))
  assert.doesNotMatch(client, /name: 'sidebar\.workspaces'|\.archiveSession\(|\.removeSession\(|\.innerHTML/)
})

test('仅隐藏常驻、登记任务、显式收纳会话和专属组，同名代码仓库与普通会话保留', () => {
  const plan = sidebar.sidebarPlan(home, workspaces, sessions)
  assert.deepEqual(plan.hidden, [dot, task, extra])
  assert.equal(plan.group, 'private')
  assert.deepEqual(plan.extras, [extra])
  const css = sidebar.sidebarCss(plan)
  assert.match(css, /data-sidebar-list-area/)
  assert.match(css, /workspace:private/)
  assert.match(css, /session:session-home/)
  assert.doesNotMatch(css, /session-normal|workspace:source|Vega|\.dsh|search|panellist/)
})

test('混入普通会话、空白新会话或嵌套子项目时绝不隐藏整组，移出专属组的手工会话恢复', () => {
  const plan = (items: unknown[]) => sidebar.sidebarPlan(home, { ...workspaces, items }, sessions)
  for (const sessionId of [normal, 'session-draft']) {
    const result = plan([{ ...space, sessionIds: [...space.sessionIds, sessionId] }])
    assert.equal(result.group, undefined)
    assert.ok(!result.hidden.includes(sessionId))
  }
  assert.equal(plan([space, { ...business, path: space.path + '/client' }]).group, undefined)
  assert.equal(plan([space, { ...business, path: space.path + '-copy' }]).group, 'private')
  const moved = plan([{ ...space, sessionIds: [dot] }, { ...business, sessionIds: [extra, normal] }])
  assert.ok(!moved.hidden.includes(extra))
  assert.deepEqual(moved.extras, [])
  assert.equal(plan([business]).group, undefined)
})

test('原生占位不留下空组，进入草稿及发出首条消息时恢复分组，离开空白时再次隐藏', () => {
  const id = 'session-placeholder'
  const blank = { id, blank: true, running: false, cwd: space.path, retainedBy: {}, formatStatus: 'current' }
  const catalog = { ...sessions, ids: [...ids, id], byId: { ...sessions.byId, [id]: blank } }
  const spaces = { ...workspaces, items: [{ ...space, sessionIds: [...space.sessionIds, id] }, business] }
  const plan = (change: object) => sidebar.sidebarPlan(home, spaces, {
    ...catalog, byId: { ...catalog.byId, [id]: { ...blank, ...change } },
  })
  assert.equal(plan({}).group, 'private')
  assert.ok(!plan({}).hidden.includes(id))
  assert.match(sidebar.sidebarCss(plan({})), /:not\(:has\([^)]*session:session-placeholder/)
  assert.equal(plan({ retainedBy: { mainView: 1 } }).group, undefined)
  assert.equal(plan({ retainedBy: { draft: 1 } }).group, undefined)
  assert.equal(plan({ retainedBy: {} }).group, 'private')
  assert.equal(plan({ blank: false }).group, undefined)
  assert.doesNotMatch(sidebar.sidebarCss(plan({ blank: false })), /workspace:private|session:session-placeholder/)
  for (const change of [{ retainedBy: undefined }, { running: true }, { cwd: business.path }, { id: dot },
    { formatStatus: 'migration-required' }, { origin: 'side' }, { parentId: dot }]) {
    assert.equal(plan(change).group, undefined)
  }
  const child = { id: 'session-child', origin: 'subagent', parentId: id, retainedBy: { mainView: 1 } }
  assert.equal(sidebar.sidebarPlan(home, spaces, { ...catalog, byId: { ...catalog.byId, [child.id]: child } }).group, undefined)
  assert.equal(sidebar.sidebarPlan(home, spaces, { ...catalog, ids }).group, undefined)
  assert.equal(sidebar.sidebarPlan(home, { ...spaces, archivedSessionIds: [id] }, catalog).group, undefined)
  assert.equal(sidebar.sidebarPlan(home, { ...spaces, pinnedSessionIds: [id] }, catalog).group, undefined)
})

test('身份未核实、归档、尚在加载、列表异常或旧版本主机时退回宿主原样', () => {
  for (const args of [[null, workspaces, sessions], [{ dotSessionId: dot }, workspaces, sessions],
    [home, { ...workspaces, archivedSessionIds: [dot] }, sessions], [home, { ...workspaces, state: 'error' }, sessions],
    [home, workspaces, { ...sessions, phase: 'pending' }], [home, workspaces, { ...sessions, ids: [task] }]]) {
    assert.equal(sidebar.sidebarCss(sidebar.sidebarPlan(...args)), '')
  }
})

test('不折叠无法由活动打开的会话，畸形标识不得拼接为全局选择器', () => {
  for (const fields of [{ blank: true }, { origin: 'subagent' }, { origin: 'side' }, { formatStatus: 'migration-required' }]) {
    const plan = sidebar.sidebarPlan(home, workspaces, { ...sessions, byId: { ...sessions.byId, [extra]: { id: extra, ...fields } } })
    assert.equal(plan.group, undefined)
    assert.ok(!plan.hidden.includes(extra))
  }
  const evil = 'session-bad"]{display:none}body{'
  const bad = { ...home, sidebar: { taskIds: [evil, normal, normal], extraIds: [evil], workspaceId: evil } }
  const plan = sidebar.sidebarPlan(bad, workspaces, { ...sessions, ids: [...ids, evil], byId: { ...sessions.byId, [evil]: { id: evil } } })
  assert.deepEqual(plan.hidden, [dot, normal])
  assert.doesNotMatch(sidebar.sidebarCss(plan), /bad|body/)
})

test('活动为收纳会话留单独入口，不伪造任务、重复已有等待或混进体验示例', () => {
  const snapshot = { dotSessionId: dot, tasks: [{ id: task }], waiting: [{ sessionId: normal }], sessions: ids.map(id => ({ id })) }
  const links = (demo: boolean, owner = dot) => sidebar.activityLinks({ demo, snapshot, sessionId: owner }, [extra, task, normal, dot, 'session-stale'])
  assert.deepEqual(links(false), [extra])
  assert.deepEqual(links(true), [])
  assert.deepEqual(links(false, normal), [])
})
test('打包入口使用只读首页，断开、切换账号、移动会话和卸载时不残留隐藏规则', async t => {
  const listeners = new Set<() => void>()
  const cleanup: (() => void)[] = []
  function store<T>(value: T) {
    const subscribers = new Set<() => void>()
    return {
      getSnapshot: () => value,
      set(next: T) { value = next; for (const f of subscribers) f() },
      subscribe(f: () => void) {
        // 同一监听可以同时出现在多个数据源上。
        const marker = () => f()
        subscribers.add(marker); listeners.add(marker)
        return () => { subscribers.delete(marker); listeners.delete(marker) }
      },
    }
  }
  const generation = store({ id: 1 })
  const state = store('connected')
  const catalog = store(sessions)
  const spaces = store(workspaces)
  const requests: string[] = []
  let allowed = true
  const connection = { generation, state, rpc: { async call(_p: string, _s: string, { args }: any) {
    requests.push(args.input.mode)
    return { ok: true, value: allowed ? { ok: true, snapshot: home } : { ok: false } }
  } } }
  const slots = new Map<string, Function>()
  const effects = (f: () => () => void) => cleanup.push(f())
  const ctx = {
    get: (name: string) => name === 'connection' ? connection : name === 'workspaces' ? { list: spaces } : undefined,
    connection, sessions: { list: catalog }, effect: effects,
    locale: { register: () => () => {}, bind: () => (k: string) => k },
    slots: { inject: (_n: string, f: Function) => f(), register: (o: any, component: Function) => {
      slots.set(o.id || o.key, component)
    } },
  }
  let read!: () => string
  const react = {
    createElement: (tag: string, _props: unknown, content: string) => [tag, content],
    useSyncExternalStore: (subscribe: Function, snapshot: () => string) => {
      read = snapshot
      cleanup.push(subscribe(() => {}))
      return snapshot()
    },
  }
  const loader = { load: (mod: any) => mod.factory(() => react).apply(ctx) }
  const dispose = () => { while (cleanup.length) cleanup.pop()!() }
  t.after(dispose)
  runInNewContext(client, { window: { __ModuleLoader__: loader }, AbortController, setTimeout, clearTimeout })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  const result = slots.get('vega-workspace-visibility')!()
  assert.equal(result[0], 'style')
  assert.match(result[1], /workspace:private/)
  const blankId = 'session-draft'
  const update = (mainView: number, blank: boolean) => {
    const row = { id: blankId, title: '', cwd: space.path, retainedBy: { mainView }, blank, running: false }
    catalog.set({ ...sessions, ids: [...ids, blankId], byId: { ...sessions.byId, [blankId]: row } })
  }
  spaces.set({ ...workspaces, items: [{ ...space, sessionIds: [...space.sessionIds, blankId] }, business] })
  assert.doesNotMatch(read(), /workspace:private/)
  update(0, true)
  assert.match(read(), /workspace:private/)
  update(1, true)
  assert.doesNotMatch(read(), /workspace:private/)
  update(0, true)
  assert.match(read(), /workspace:private/)
  update(0, false)
  assert.doesNotMatch(read(), /workspace:private/)
  spaces.set({ ...workspaces, items: [business] })
  assert.doesNotMatch(read(), /workspace:private|session:session-acceptance/)
  state.set('disconnected')
  assert.equal(read(), '')
  allowed = false
  state.set('connected')
  await flush()
  assert.equal(read(), '')
  allowed = true
  generation.set({ id: 2 })
  await flush()
  assert.match(read(), /session:session-home/)
  catalog.set({ ...sessions, ids: [...ids, 'session-another'] })
  assert.deepEqual(requests, ['home', 'home', 'home'])
  dispose()
  assert.equal(listeners.size, 0)
})
