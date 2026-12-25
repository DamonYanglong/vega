/** 直接测试客户端的导航契约，不启动浏览器，不模拟 UI 或渲染。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { createDemoScene } from '../src/demo.js'

const root = new URL('../../', import.meta.url)
const navigation = await import(new URL('client/navigation.js', root).href)

test('活动按来源显示关注对象，旧钉钉回信仍显示发言人', async () => {
  const shell = await readFile(new URL('client.js', root), 'utf8')
  const flow = await readFile(new URL('client/flow.js', root), 'utf8')
  const widgets = shell.slice(shell.indexOf('const dict ='), shell.indexOf('async function request('))
    .replace('/* VEGA_CLIENT_MODULES */', () => flow)
  const { Waiting, flowItems, dict } = runInNewContext(widgets + '\n;({ Waiting, flowItems, dict })', {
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
})

test('the bilingual dictionaries are symmetric and complete: zh and en hold the same keys, every key the client asks for exists, and no key is left unread', async () => {
  const modules = ['client/navigation.js', 'client/sidebar.js', 'client/flow.js', 'client/handoff.js', 'client/connection.js', 'client/connectors.js', 'client/settings.js']
  const shell = await readFile(new URL('client.js', root), 'utf8')
  const sources = [shell, ...await Promise.all(modules.map(name => readFile(new URL(name, root), 'utf8')))]
  // The client modules are inlined into the panel factory, so the dictionary they build is
  // evaluated here the same way: the base dict of the shell plus every `Object.assign(dict…)` block.
  const base = shell.slice(shell.indexOf('const dict ='), shell.indexOf('const css = `'))
  const stripped = sources.slice(1).map(text => text.replace(/^export (?=(async )?function )/gm, ''))
  const sandbox = runInNewContext(base + '\n' + stripped.join('\n') + `
;(() => {
  const registered = {}
  const ctx = {
    effect(fn) { fn() },
    slots: { inject() {} },
    connection: { generation: { subscribe: () => () => {} }, state: { subscribe: () => () => {} } },
    locale: { register: (ns, dict) => { registered[ns] = dict }, bind: () => () => '' },
  }
  installConversationHandoffs(ctx)
  return { dict, registered }
})()`, {})
  const { dict, registered } = sandbox as { dict: Record<'zh' | 'en', Record<string, string>>; registered: Record<string, Record<'zh' | 'en', Record<string, string>>> }

  const zhKeys = Object.keys(dict.zh).sort()
  assert.deepEqual(Object.keys(dict.en).sort(), zhKeys, 'the zh and en dictionaries hold the same keys')

  /** Keys the client reaches through a prefix plus a variable (`t('ding.' + status)`), with every value the code can pass. */
  const families: Record<string, string[]> = {
    'flow.': ['created', 'running', 'waiting', 'decision', 'completed', 'failed', 'reply', 'sent', 'progress', 'watch', 'event', 'expired', 'paused'],
    'done.': ['pause', 'resume', 'close', 'demoDecision'],
    'connState.': ['idle', 'running', 'starting', 'suspended', 'stopped', 'failed'],
    'connStatus.': ['ready', 'missing-binary', 'unauthenticated', 'misconfigured', 'error'],
    'connHintKind.': ['install', 'login'],
    'setBusy.': ['follow-dsh', 'steer', 'wait-idle', 'queue'],
    'ding.': ['setup', 'off', 'paused', 'connected', 'connecting', 'retrying', 'failed', 'missing', 'login', 'changed', 'disabled', 'configured'],
    'dingHelp.': ['missing', 'login', 'changed', 'configured', 'disabled', 'paused', 'failed', 'retrying', 'connecting', 'connected'],
    'dingScope.': ['base', 'configured'],
    'dingState.': ['ready', 'retrying', 'failed'],
  }
  /** Keys the client asks for through a plain variable whose values the code lists as literals. */
  const variableKeys = ['inboxRetry', 'inboxProblem', 'inboxLive', 'inboxSync', 'gitlabUnauth', 'existing', 'blocked', 'setSaved', 'setOffline',
    'connOffline', 'connUnknown', 'dingSaved', 'dingUncertain', 'pause', 'resume']

  /** Every dictionary key a `t(...)` call passes as a literal (at the start of the argument or in a ternary branch),
   *  every key the scope `choice(...)` helper translates, and every `prefix.` a call builds for a variable suffix.
   *  Operands of comparisons are not keys. */
  const literals = new Set<string>()
  const prefixes = new Set<string>()
  /** The balanced argument text of every call of `name`, also across line breaks and nested calls. */
  function* argumentsOf(text: string, name: string): Generator<string> {
    for (const open of text.matchAll(new RegExp(`\\b${name}\\(`, 'g'))) {
      const from = open.index + name.length + 1
      let depth = 1
      for (let at = from; at < text.length; at++) {
        if (text[at] === '(') depth++
        else if (text[at] === ')') {
          depth--
          if (depth === 0) { yield text.slice(from, at); break }
        }
      }
    }
  }
  /** A literal at the start of the argument or in a ternary branch; `prefix.` values feed a variable suffix instead. */
  const collectKeys = (argument: string) => {
    for (const quote of argument.matchAll(/(?:^|[?:]\s*)(['"`])((?:(?!\1).)*)\1/g)) {
      const value = quote[2]!
      if (value.includes('${')) continue
      if (value.endsWith('.')) prefixes.add(value)
      else literals.add(value)
    }
  }
  for (const text of sources) {
    for (const argument of argumentsOf(text, 't')) collectKeys(argument)
    // The scope choices hand their labels to the `choice` helper: its second and third arguments are dictionary keys.
    for (const argument of argumentsOf(text, 'choice')) {
      const parts: string[] = []
      let depth = 0
      let current = ''
      for (const char of argument) {
        if (char === ',' && depth === 0) { parts.push(current); current = ''; continue }
        if (char === '(') depth++
        if (char === ')') depth--
        current += char
      }
      parts.push(current)
      for (const part of parts.slice(1)) {
        for (const quote of part.matchAll(/(['"])((?:(?!\1).)*)\1/g)) literals.add(quote[2]!)
      }
    }
    for (const template of text.matchAll(/`([A-Za-z][A-Za-z-]*\.)\$\{/g)) prefixes.add(template[1]!)
  }
  for (const key of literals) {
    assert.ok(key in dict.zh, `the client asks for "${key}" and the zh dictionary misses it`)
    assert.ok(key in dict.en, `the client asks for "${key}" and the en dictionary misses it`)
  }
  for (const [prefix, suffixes] of Object.entries(families)) {
    const expected = suffixes.map(suffix => prefix + suffix).sort()
    assert.deepEqual(zhKeys.filter(key => key.startsWith(prefix)), expected, `the ${prefix}* keys of the zh dictionary`)
    assert.deepEqual(Object.keys(dict.en).filter(key => key.startsWith(prefix)).sort(), expected, `the ${prefix}* keys of the en dictionary`)
    assert.ok(prefixes.has(prefix), `the code still asks for the ${prefix}* family`)
  }
  const covered = new Set([...literals, ...variableKeys, ...Object.entries(families).flatMap(([prefix, suffixes]) => suffixes.map(suffix => prefix + suffix))])
  assert.deepEqual(zhKeys.filter(key => !covered.has(key)), [], 'every key of the dictionary is read by the client')

  // The handoff card carries its own small namespace: same rules, checked against what the code registers and reads.
  const handoff = registered['vega-handoff']
  const handoffKeys = Object.keys(handoff.zh).sort()
  assert.deepEqual(Object.keys(handoff.en).sort(), handoffKeys, 'the handoff namespace holds the same keys in both languages')
  const handoffLiterals = new Set([...sources[sources.indexOf(shell) + 1 + modules.indexOf('client/handoff.js')]!.matchAll(/label\(\s*'([^']+)'/g)].map(match => match[1]!))
  assert.deepEqual(handoffKeys.filter(key => !handoffLiterals.has(key)), [], 'every handoff key is read by the card')
  for (const key of handoffLiterals) {
    assert.ok(key in handoff.zh && key in handoff.en, `the handoff card asks for "${key}" and a dictionary misses it`)
  }

  // The manifest translations of the package (locale/*.json) hold the same keys as one another.
  const manifestTexts = await Promise.all(['zh.json', 'zh-CN.json', 'en.json'].map(name => readFile(new URL(`locale/${name}`, root), 'utf8')))
  const manifests = manifestTexts.map(text => JSON.parse(text) as Record<string, unknown>)
  const manifestKeys = manifests.map(manifest => Object.keys(manifest).sort())
  for (const keys of manifestKeys.slice(1)) assert.deepEqual(keys, manifestKeys[0], 'the locale manifests hold the same keys')
  for (const manifest of manifests) {
    const meta = manifest.meta as Record<string, unknown> | undefined
    assert.ok(meta && typeof meta.title === 'string' && typeof meta.description === 'string' && typeof meta.detail === 'string')
  }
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
