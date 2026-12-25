/** 直接测试客户端的导航契约，不启动浏览器，不模拟 UI 或渲染。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { createDemoScene } from '../src/demo.js'

const root = new URL('../../', import.meta.url)
const navigation = await import(new URL('client/navigation.js', root).href)

test('活动按来源显示关注对象和待分流事件，旧钉钉回信仍显示发言人', async () => {
  const shell = await readFile(new URL('client.js', root), 'utf8')
  const flow = await readFile(new URL('client/flow.js', root), 'utf8')
  const widgets = shell.slice(shell.indexOf('const dict ='), shell.indexOf('async function request('))
    .replace('/* VEGA_CLIENT_MODULES */', () => flow)
  const { Waiting, Inbox, flowItems, dict } = runInNewContext(widgets + '\n;({ Waiting, Inbox, flowItems, dict })', {
    useState: (initial: unknown) => [initial], h: (_type: unknown, _props: unknown, ...children: unknown[]) => children,
  })
  const item = { id: 'sample', source: 'build', peer: 'object-42', topic: 'result', sessionId: 'work',
    sentAt: 1, expiresAt: 5, replyCount: 0 }
  const ui = {
    t: (key: string, args: Record<string, unknown> = {}) => dict.zh[key].replace(/\{(\w+)\}/g, (_: string, k: string) => args[k]),
    clock: String, names: new Map(), jump: () => null, snapshot: { now: 2, waiting: [item], tasks: [] },
  }
  const wait = JSON.stringify(Waiting({ item, ui }))
  assert.match(wait, /build/)
  assert.match(wait, /object-42/)
  assert.doesNotMatch(wait, /发出于|条回复/)
  const context = flowItems(ui)[0].context
  assert.match(context, /build/)
  assert.match(context, /object-42/)
  assert.doesNotMatch(context, /回复/)
  const expired = { ...ui, snapshot: { ...ui.snapshot, now: 5 } }
  const timeout = JSON.stringify(Waiting({ item, ui: expired }))
  assert.match(timeout, /已超时/)
  assert.doesNotMatch(timeout, /暂停|恢复/)
  assert.equal(flowItems(expired)[0].state, 'expired')
  const inbox = { sender: '同名对象', kind: 'ambiguous', sentAt: 1 }
  assert.match(JSON.stringify(Inbox({ item: { ...inbox, source: 'pipeline' }, ui })), /pipeline/)
  assert.match(JSON.stringify(Inbox({ item: inbox, ui })), /同名对象/)
})

test('直连页面可在流式代次未就绪时握手，断线和重连必须撤下旧预览', () => {
  let state: string | undefined
  let generation: { id: number } | undefined
  const connection = { state: { getSnapshot: () => state }, generation: { getSnapshot: () => generation } }
  assert.equal(navigation.connectionKey(connection), 'direct')
  state = 'connected'
  assert.equal(navigation.connectionKey(connection), 'direct')
  generation = { id: 12 }
  assert.equal(navigation.connectionKey(connection), 12)
  for (state of ['disconnected', 'connecting']) assert.equal(navigation.connectionKey(connection), undefined)
  state = 'connected'
  generation = { id: 13 }
  assert.equal(navigation.connectionKey(connection), 13)
})

test('侧栏入口只调用原生 openSession，读取主会话失败时不打开其他会话', async () => {
  const opened: string[] = []
  const signal = new AbortController().signal
  const ctx = {
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'vega-chat' }) }, beginNavigation: () => signal },
    uiWorkspace: { openSession: (id: string) => opened.push(id) },
  }
  const visit = (result: unknown) => navigation.openVegaChat(ctx, 'vega-chat', async () => result, signal)
  assert.equal(await visit({ ok: false, error: '无法访问' }), '无法访问')
  await visit({ ok: true, snapshot: { sessions: [{ id: 'wrong' }] } })
  await visit({ ok: true, snapshot: { dotSessionId: 'session-vega' } })
  assert.deepEqual(opened, ['session-vega'])
})

test('导航失效、组件卸载或已切换面板时，迟到的入口响应不得抢占当前会话', async () => {
  for (const scenario of ['navigation', 'unmount', 'panel']) {
    const navigationController = new AbortController()
    const component = new AbortController()
    let activePanelId = 'vega-chat'
    const ctx = {
      layout: { panelInfo: { getSnapshot: () => ({ activePanelId }) }, beginNavigation: () => navigationController.signal },
      uiWorkspace: { openSession: () => assert.fail('不得导航') },
    }
    await navigation.openVegaChat(ctx, 'vega-chat', async () => {
      if (scenario === 'navigation') navigationController.abort()
      if (scenario === 'unmount') component.abort()
      if (scenario === 'panel') activePanelId = 'plugins'
      return { ok: true, snapshot: { dotSessionId: 'session-vega' } }
    }, component.signal)
  }
})

test('回复任务只在主会话准备草稿，不覆盖已有草稿或附件，不在提交时插入', () => {
  const binding = { ctx: {} }
  let phase = 'plain'
  let count = 0
  const ctx = {
    sessions: { binding: (id: string) => id === 'session-vega' ? binding : undefined },
    conversation: { input: {
      for: () => ({ state: { getSnapshot: () => ({ phase }) }, canInsertReferences: () => true }),
      requestDraftInitialization: (target: unknown, options: unknown) => {
        assert.equal(target, binding)
        assert.deepEqual(options, { prompt: '关于任务 [session-a]，我的回复：', whenDraftExists: 'keep' })
        count++
        return 'preserved'
      },
    } },
  }
  const reply = (state: string) => navigation.prepareReply(ctx, 'session-vega', { state, id: 'session-a' }, '关于任务 [session-a]，我的回复：')
  assert.equal(reply('decision'), 'preserved')
  assert.equal(reply('completed'), 'blocked')
  phase = 'submitting'
  assert.equal(reply('waiting'), 'blocked')
  assert.equal(count, 1)
})

test('实际安装入口包含任务流、主会话导航、连接设置与交接卡片，且不含已移除的旁听汇总组件', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  const bundle = await readFile(new URL(manifest.exports['./client'], root), 'utf8')
  assert.ok(bundle.includes('function Flow(') && bundle.includes('function openVegaChat('))
  assert.ok(bundle.includes('conversation.session.header.utilities'))
  assert.ok(bundle.includes('sidebar.panellist'))
  assert.ok(bundle.includes('function DingTalkConnection(') && bundle.includes('function VegaSettingsPage('))
  assert.ok(bundle.includes('function VegaConnectorsCards(') && bundle.includes('function installConversationHandoffs('))
  assert.ok(bundle.includes('conversation.chat.turnTail'))
  assert.ok(!bundle.includes('/* VEGA_CLIENT_MODULES */'))
  assert.equal(/InsightPage|ObservationPage|vega-briefings|installConversationBriefings|conversation\.(input|composer)\.dock/.test(bundle), false)
  assert.doesNotMatch(bundle, /require\(['"]@deepseek-ai\/|dangerouslySetInnerHTML/)
  const scene = createDemoScene()
  const items = (await scene.activity()).tasks
  assert.deepEqual(items.map(row => row.state).sort(), ['completed', 'decision', 'waiting'])
})
