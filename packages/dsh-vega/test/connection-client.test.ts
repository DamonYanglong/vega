/** 只加载构建后的客户端工厂，输入均为虚构的宿主状态。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const bundle = await readFile(new URL(import.meta.url.endsWith('.ts') ? '../dist/client.js' : '../../dist/client.js', import.meta.url), 'utf8')
function inspect(expression: string, helpers: Record<string, unknown> = {}) {
  const code = bundle.slice(bundle.indexOf('const dict ='), bundle.indexOf('function Activity('))
  return runInNewContext(code + '\n;(' + expression + ')', helpers)
}

test('首次入口与活动共用钉钉连接页，示例模式不提供真实设置入口', () => {
  assert.ok(bundle.includes('function DingTalkConnection('))
  assert.ok(bundle.includes('钉钉连接') && bundle.includes('DingTalk connection'))
  assert.ok(bundle.includes("!demo && button(t('dingTitle')"))
  assert.ok(bundle.includes("h(DingTalkConnection, { ctx, t, first: true"))
})

const setup = {
  status: 'setup', revision: 'v1', needsSetup: true, active: false, channels: [],
  accounts: [{ id: 'opaque-key', label: '示例组织 · 测试用户', current: true }],
  o2o: true, atMe: true, groupIds: [] as string[],
}

test('首次探测不预选群白名单，关闭白名单开关清空群列表，空列表或超限群列表不能保存', () => {
  const { dingDraft, dingChange, dingConsent } = inspect('{ dingDraft, dingChange, dingConsent }')
  const draft = dingDraft({ ...setup, groupIds: ['cid-work'] })
  assert.equal(draft.whitelistGroups, false)
  assert.deepEqual(structuredClone(draft.groupIds), [])
  assert.equal(dingConsent(setup, { ...draft, o2o: false, atMe: false }), null)
  assert.equal(dingConsent(setup, { ...draft, account: 'old' }), null)
  const enabled = dingChange(draft, 'whitelistGroups', true)
  assert.equal(dingConsent(setup, enabled), null, '启用白名单但未选群时禁止提交')
  const withGroups = { ...enabled, groupIds: ['cid-work'] }
  assert.equal(dingConsent(setup, { ...withGroups, groupIds: Array.from({ length: 21 }, (_, i) => `cid-${i}`) }), null)
  assert.deepEqual(structuredClone(dingChange(withGroups, 'whitelistGroups', false).groupIds), [])
  assert.deepEqual(structuredClone(dingChange(withGroups, 'account', 'other').groupIds), [])
  const command = dingConsent(setup, { ...withGroups, account: 'opaque-key', invalid: true })
  assert.deepEqual(structuredClone(command), {
    action: 'connect', revision: 'v1', account: 'opaque-key',
    o2o: true, atMe: true, groupIds: ['cid-work'],
  })
})

test('首次进入不打开会话，只有完成设置后的新快照可以导航', async () => {
  const { openVegaChat } = inspect('{ openVegaChat }')
  const opened: string[] = []
  const signal = new AbortController().signal
  const ctx = { layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'vega-chat' }) }, beginNavigation: () => signal },
    uiWorkspace: { openSession: (id: string) => opened.push(id) } }
  const visit = (needsSetup: boolean) => openVegaChat(ctx, 'vega-chat', async () => ({
    ok: true, snapshot: { needsSetup, dotSessionId: 'session-home' },
  }), signal)
  assert.equal(await visit(true), 'setup')
  assert.deepEqual(opened, [])
  await visit(false)
  assert.deepEqual(opened, ['session-home'])
})

test('连接重载、回执丢失或双击时仅提交一次，其余只读，卸载停止刷新', async () => {
  const { dingDriver } = inspect('{ dingDriver }', { AbortController })
  for (const unknown of [true, false]) {
    const calls: Array<{ command?: unknown }> = []
    const timers: Array<() => Promise<void>> = []
    const states: Array<{ data?: typeof setup }> = []
    const driver = dingDriver(async (input: { command?: unknown }) => {
      calls.push(input)
      if ((input.command && unknown) || calls.length === 3) throw Error('sensitive')
      const current = { ...setup, status: calls.length === 1 ? 'setup' : calls.length >= 4 ? 'connected' : 'connecting' }
      return { ok: true, snapshot: { connection: current } }
    }, (value: { data?: typeof setup }) => states.push(value), (cb: () => Promise<void>) => { timers.push(cb); return () => {} })
    await driver.load()
    assert.equal(calls.length, 1)
    assert.ok(!calls[0].command)
    const command = { action: 'skip', revision: 'v1' }
    await Promise.all([driver.load(command), driver.load(command)])
    for (let i = 0; i < 10 && timers.length; i++) await timers.shift()!()
    assert.equal(calls.filter(x => x.command).length, 1)
    assert.equal(states.at(-1)?.data?.status, 'connected')
    assert.ok(!JSON.stringify(states).includes('sensitive'))
    driver.dispose()
    await driver.load(command)
    assert.equal(calls.filter(x => x.command).length, 1)
  }
})

// 最小组件执行环境。逐次调用实际按钮/复选框处理函数，再用同一组局部状态读回渲染结果。
type Control = { type: string; props: Record<string, any>; children: unknown[] }
function renderStatus(patch: Record<string, unknown>, lang = 'zh') {
  const submitted: unknown[] = []
  const state: unknown[] = []
  let controls: Control[] = []
  let cursor = 0
  const { DingStatus, dict } = inspect('{ DingStatus, dict }', {
    React: { Fragment: 'fragment' },
    useState(initial: unknown) {
      const i = cursor++
      if (i >= state.length) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], (value: unknown) => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    h(type: string | ((props: object) => unknown), props: Record<string, unknown>, ...children: unknown[]) {
      if (typeof type === 'function') return type(props)
      const row = { type, props: props ?? {}, children }
      controls.push(row)
      return row
    },
  })
  const draw = () => {
    controls = []
    cursor = 0
    const tree = DingStatus({ data: { ...setup, ...patch }, busy: false, submit: (cmd: unknown) => submitted.push(cmd),
      t: (key: string, params?: Record<string, unknown>) => {
        assert.ok(dict[lang][key], '缺少翻译 ' + key)
        return String(dict[lang][key]).replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? `{${k}}`))
      } })
    return JSON.stringify(tree)
  }
  const click = (label: string) => {
    const target = controls.find(row => row.type === 'button' && row.children.includes(label))
    assert.ok(target && !target.props.disabled, '找不到可用的按钮 ' + label)
    target.props.onClick()
  }
  return {
    draw,
    click,
    submitted,
    inputs: () => controls.filter(row => row.type === 'input').map(row => row.props),
    selects: () => controls.filter(row => row.type === 'select').map(row => row.props),
  }
}

test('中英文连接页按需授权，披露直达唤醒与费用说明，账号令牌不进入 DOM', () => {
  for (const language of ['zh', 'en']) {
    const view = renderStatus({}, language)
    const rendered = view.draw()
    assert.doesNotMatch(rendered, /opaque-key/)
    assert.equal(view.inputs().length, 4, 'the three scope checkboxes and the deny-list field')
    assert.match(rendered, language === 'zh' ? /唤醒会话分析原文.*费用/ : /wake a session and may incur model charges/)
    view.click(language === 'zh' ? '确认并开始监听' : 'Confirm and start listening')
    assert.deepEqual(structuredClone(view.submitted), [{
      action: 'connect', account: 'opaque-key', revision: 'v1',
      o2o: true, atMe: true,
    }])
  }
})

test('按绑定状态提供暂停、恢复、重试、变更范围与二次确认断开，切换账号不默认同意', () => {
  const bound = { selected: 'opaque-key', active: true, status: 'connected', needsSetup: false,
    channels: [{ scope: 'base', state: 'ready' }, { scope: 'configured', state: 'retrying' }] }
  const connected = renderStatus(bound)
  assert.match(connected.draw(), /已就绪.*重连中/)
  connected.click('暂停监听')
  const paused = renderStatus({ ...bound, active: false, status: 'paused' })
  assert.doesNotMatch(paused.draw(), /暂停监听/)
  paused.click('恢复监听')
  paused.click('更改范围')
  assert.match(paused.draw(), /保存并恢复监听/)
  const failed = renderStatus({ ...bound, status: 'failed' })
  failed.draw()
  failed.click('重试监听')
  const changed = renderStatus({ ...bound, accounts: [], active: false, status: 'changed' })
  assert.doesNotMatch(changed.draw(), /确认并开始监听|恢复监听|opaque-key/)
  changed.click('断开连接')
  assert.deepEqual(changed.submitted, [])
  assert.match(changed.draw(), /重新确认账号和范围/)
  changed.click('确认断开')
  assert.deepEqual(structuredClone([connected, paused, failed, changed].flatMap(view => view.submitted)),
    ['pause', 'resume', 'retry', 'disconnect'].map(action => ({ action, revision: 'v1' })))
})

test('未安装、未登录时提示用户并提供只读检测，重试不主动授权或暴露报错原文', () => {
  for (const status of ['login', 'missing']) {
    const view = renderStatus({ status, accounts: [], error: 'sensitive' })
    const shown = view.draw()
    assert.match(shown, status === 'login' ? /dws login/ : /安装.*DWS/)
    assert.doesNotMatch(shown, /确认并开始监听|sensitive/)
    view.click('重新检测')
    assert.deepEqual(view.submitted, [undefined])
  }
})

test('跳过后只有明确收到跳过回执且无需继续设置才进入 Vega，连接状态未知时不自动导航', async () => {
  const { dingDriver } = inspect('{ dingDriver }', { AbortController })
  for (const action of ['skip', 'pause', 'disconnect']) {
    const outputs: Array<{ skipped?: boolean }> = []
    const driver = dingDriver(async ({ command }: { command?: unknown }) => ({
      ok: true, snapshot: { connection: command ? { ...setup, status: 'off', needsSetup: false } : setup },
    }), (state: { skipped?: boolean }) => outputs.push(state))
    await driver.load()
    assert.ok(!outputs.at(-1)?.skipped)
    await driver.load({ action, revision: 'stale' })
    assert.ok(!outputs.at(-1)?.skipped)
    await driver.load({ action, revision: 'v1' })
    assert.equal(!!outputs.at(-1)?.skipped, action === 'skip')
  }
})

test('切换宿主时撤销在途读取，忽略旧账号回执，不设额外定时器', async () => {
  const { dingDriver } = inspect('{ dingDriver }', { AbortController })
  let finish!: (data: unknown) => void
  const outputs: unknown[] = []
  const driver = dingDriver(() => new Promise(resolve => { finish = resolve }), (view: unknown) => outputs.push(view),
    () => assert.fail('已卸载的页面不得再刷新'))
  const pending = driver.load()
  driver.dispose()
  finish({ ok: true, snapshot: { connection: { ...setup, status: 'connecting' } } })
  await pending
  assert.doesNotMatch(JSON.stringify(outputs), /opaque-key|示例组织/)
})

test('宿主保存跳过时先返回 connecting，待只读核验重载后的 off 再进入 Vega', async () => {
  const { dingDriver } = inspect('{ dingDriver }', { AbortController })
  const outputs: Array<{ skipped?: boolean; busy?: boolean }> = []
  let timer!: () => Promise<void>
  const command = { action: 'skip', revision: 'v1' }
  const states = [setup, { ...setup, status: 'connecting', needsSetup: false }, { ...setup, status: 'off', needsSetup: false }]
  const driver = dingDriver(async () => ({ ok: true, snapshot: { connection: states.shift() } }),
    (state: { skipped?: boolean }) => outputs.push(state), (cb: () => Promise<void>) => { timer = cb; return () => {} })
  await driver.load()
  await driver.load(command)
  assert.equal(outputs.at(-1)?.busy, true)
  assert.ok(!outputs.at(-1)?.skipped)
  await timer()
  assert.equal(outputs.at(-1)?.skipped, true)
})

test('显式配置模式显示由宿主管理，应用设置停滞时提供重载说明', () => {
  for (const lang of ['zh', 'en']) {
    const outside = renderStatus({ status: 'configured', needsSetup: false, accounts: [] }, lang)
    assert.match(outside.draw(), lang === 'zh' ? /由宿主配置管理/ : /Managed by host/)
    assert.equal(outside.inputs().length, 0)
    const pending = renderStatus({ status: 'connecting', needsSetup: false, accounts: [] }, lang)
    assert.match(pending.draw(), lang === 'zh' ? /重新加载/ : /reload/)
  }
})

test('侧栏与连接页统一显示 Vega', () => {
  assert.equal(inspect('dict.zh.name'), 'Vega')
})

test('白名单群选择器支持勾选、空选提示、免打扰标记与已连接状态摘要（中英文）', () => {
  const availableGroups = [
    { id: 'cid-work', name: '核心业务协同群', muted: false },
    { id: 'cid-ops', name: '日常发布通知群', muted: false },
    { id: 'cid-alert-1', name: '青鸟告警', muted: true },
    { id: 'cid-alert-2', name: '网关监控报警', muted: true },
  ]
  for (const lang of ['zh', 'en'] as const) {
    const view = renderStatus({ availableGroups }, lang)
    view.draw()
    // 勾选「指定群普通消息（白名单）」但未选群时，提示至少选 1 个并禁止提交
    view.inputs()[2].onChange({ target: { checked: true } })
    const emptyIncludeTree = view.draw()
    assert.match(emptyIncludeTree, lang === 'zh' ? /至少勾选 1 个/ : /Select at least 1 group/)
    assert.match(emptyIncludeTree, lang === 'zh' ? /已选 0 \/ 20 个群/ : /0 \/ 20 selected/)
    // 勾选第一个群（核心业务协同群）：inputs 顺序为 o2o(0), atMe(1), whitelistGroups(2), search(3), firstGroup(4)...
    const checkboxes = view.inputs().filter(p => p.type === 'checkbox')
    checkboxes[3].onChange({ target: { checked: true } })
    const pickedIncludeTree = view.draw()
    assert.match(pickedIncludeTree, lang === 'zh' ? /已选 1 \/ 20 个群/ : /1 \/ 20 selected/)
    assert.match(pickedIncludeTree, lang === 'zh' ? /白名单：所选群里的每条普通消息都会原样进入 Vega/ : /Whitelist: every regular message of the selected groups enters Vega/)
    view.click(lang === 'zh' ? '确认并开始监听' : 'Confirm and start listening')
    assert.deepEqual(structuredClone(view.submitted), [{
      action: 'connect', revision: 'v1', account: 'opaque-key',
      o2o: true, atMe: true, groupIds: ['cid-work'],
    }])

    // 已连接状态下展示清晰的白名单群范围摘要，不暴露账号摘要令牌
    const whitelistedSummary = renderStatus({
      selected: 'opaque-key', active: true, status: 'connected', needsSetup: false,
      groupIds: ['cid-ops'], availableGroups,
      channels: [{ scope: 'base', state: 'ready' }, { scope: 'configured', state: 'ready' }],
    }, lang).draw()
    assert.doesNotMatch(whitelistedSummary, /opaque-key/)
    assert.match(whitelistedSummary, lang === 'zh' ? /指定群普通消息（白名单 1 个群）/ : /Whitelisted group messages \(1 groups\)/)
  }
})

test('黑名单输入随草稿回填，确认时拆分去重后随命令提交；超限或单条过长不能提交，不听单聊时不提交也不校验', () => {
  const { dingDraft, dingChange, dingConsent, parseIgnoreSenders } = inspect('{ dingDraft, dingChange, dingConsent, parseIgnoreSenders }')
  const draft = dingDraft({ ...setup, ignoreSenders: ['课代表泡泡', 'ou-bot-0002'] })
  assert.equal(draft.ignoreText, '课代表泡泡, ou-bot-0002', 'a stored list is shown comma-separated')
  assert.deepEqual(structuredClone(parseIgnoreSenders(' 课代表泡泡，课代表泡泡、Alice;Bob\n ou-x ')), { list: ['课代表泡泡', 'Alice', 'Bob', 'ou-x'], invalid: false }, 'comma, ideographic comma, ideographic full stop, semicolon and newline all separate')
  const listed = dingChange(draft, 'ignoreText', ' 课代表泡泡，课代表泡泡、Alice ')
  assert.deepEqual(structuredClone(dingConsent(setup, listed).ignoreSenders), ['课代表泡泡', 'Alice'], 'trimmed and deduplicated, in the order typed')
  assert.equal(dingConsent(setup, dingChange(draft, 'ignoreText', 'x'.repeat(65))), null, 'an entry longer than 64 characters cannot be saved')
  assert.equal(dingConsent(setup, dingChange(draft, 'ignoreText', Array.from({ length: 51 }, (_, i) => `s${i}`).join(','))), null, 'more than 50 senders cannot be saved')
  const off = dingChange(dingChange(draft, 'o2o', false), 'ignoreText', 'x'.repeat(65))
  const command = dingConsent(setup, off)
  assert.equal(command !== null && 'ignoreSenders' in command, false, 'direct chats off: the list is neither sent nor validated')
  assert.deepEqual(structuredClone(dingConsent({ ...setup, ignoreSenders: ['课代表泡泡'] }, dingChange(draft, 'ignoreText', '')).ignoreSenders), [], 'emptying the field clears a stored list')
  const bundleHasField = bundle.includes("t('dingIgnore')") && bundle.includes('dingIgnoreInvalid')
  assert.equal(bundleHasField, true, 'the scope form renders the field and its validation message')
})
