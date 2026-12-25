import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { DwsSource } from '../../src/dingtalk/source.js'
import { EVENT_KEYS } from '../../src/dingtalk/parseEvent.js'
import type { RoutedEvent, SourceContext, VegaConfig } from '../../src/shared/sourceContracts.js'
import { DEFAULT_CONFIG } from '../../src/shared/sourceContracts.js'
import type { RunResult } from '@vega/core'
import { ACCOUNT, CORP, PROFILE, SELF_OPEN, T0, fakePorts, ok } from '../support/helpers.js'

const flush = () => new Promise<void>(resolve => setImmediate(resolve))
const event = (id: string, at = T0 + 30_000, patch: Record<string, unknown> = {}) => ({
  openMessageId: id, openConversationId: 'room', senderOpenDingTalkId: 'peer', content: '演示数据', createTime: at, ...patch,
})
const chat = (singleChat: boolean, ...messages: unknown[]) => ({ singleChat, messages, openConversationId: 'room', title: '演示群' })
const page = (...entries: unknown[]) => ok({ conversationMessagesList: entries, hasMore: false })
function setup(t: TestContext, changes: Partial<VegaConfig['listen']> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fakePorts({ spawn({ args, sink }) {
    if (args.includes(EVENT_KEYS.o2o) && args.includes(EVENT_KEYS.at)) {
      sink.onStderrLine(`[event] subscription event_key=${EVENT_KEYS.at} subscribe_id=a`)
      sink.onStderrLine(`[event] subscription event_key=${EVENT_KEYS.o2o} subscribe_id=b`)
      sink.onStderrLine('[event] ready event_count=2 bus_pid=1')
    } else sink.onStderrLine(`[event] ready event_key=${args[2]} subscribe_id=c bus_pid=1`)
  } })
  const seen: RoutedEvent[] = []
  const calls: string[][] = []
  const ctx: SourceContext<RoutedEvent> = {
    signal: new AbortController().signal,
    async emit(e) { seen.push(e); return 'processed' },
    async checkpoint() { assert.fail() }, status() {},
  }
  const settings = { ...DEFAULT_CONFIG.listen, liveOnly: true, groups: ['room'], recoveryRevision: 'first', ...changes }
  const options: ConstructorParameters<typeof DwsSource>[0] = {
    ports: f.ports, store: f.store, config: { ...DEFAULT_CONFIG, listen: settings, corpId: CORP, accountId: ACCOUNT },
    selfOpenId: () => SELF_OPEN, async onBackfill() { assert.fail() },
  }
  const server = { read: (_args: string[]): Promise<RunResult> | RunResult => page() }
  f.ports.run = async (_cmd, args) => { calls.push(args); return server.read(args) }
  const source = new DwsSource(options)
  const start = async () => { await source.start(ctx); await flush() }
  const tick = async (ms = 30_000) => { f.clock.advance(ms); t.mock.timers.tick(30_000); await flush() }
  t.after(() => source.stop())
  return { ...f, seen, calls, ctx, server, options, settings, source, start, tick }
}

test('连续监听不轮询历史，休眠后按断点查三路，先核对 @ 归属并去重，再恢复心跳', async t => {
  const f = setup(t)
  await f.start()
  await f.tick()
  assert.equal(f.calls.length, 0)
  f.server.read = args => args.includes('--at-me')
    ? page(chat(false, event('mention', T0 + 42_000)))
    : page(chat(false, event('mention', T0 + 42_000), event('group', T0 + 70_000)),
      chat(true, event('early', T0 - 1_000), event('private', T0 + 55_000),
        event('me', T0 + 54_000, { senderOpenDingTalkId: SELF_OPEN }), event('deleted', T0 + 46_000, { recalled: true })))
  await f.tick(600_000)
  assert.deepEqual(f.seen.map(e => [e.messageId, e.rule]), [['private', 'o2o'], ['mention', 'at'], ['group', 'group']])
  assert.equal(f.calls.length, 3)
  assert.ok(f.calls.every(args => args.includes(PROFILE) && args.includes('--start') && args.includes('--end')))
  assert.ok(f.calls.some(args => args[2] === 'search-advanced' && args.includes('--at-me')))
  assert.ok(f.calls.some(args => args[2] === 'search-advanced' && args.includes('--conversation-ids') && args.includes('room')))
  assert.ok(f.calls.some(args => args.includes('single') && args.includes('2026-12-19T10:00:30.000+08:00')))
  await f.tick()
  assert.equal(f.calls.length, 3)
  assert.doesNotMatch(JSON.stringify([await f.store.meta.entries(), f.logs]), /演示数据|room|peer|private/)
})

test('重启取回旧断点，授权变化或账户切换重新起步，首次不拉历史', async t => {
  const f = setup(t)
  await f.start()
  await f.source.stop()
  f.clock.advance(1_800_000)
  f.server.read = args => args.includes('--at-me') ? page() : page(chat(true, event('private')))
  await f.start()
  assert.deepEqual(f.seen.map(e => e.messageId), ['private'])
  await f.source.stop()
  f.clock.advance(1_800_000)
  f.settings.recoveryRevision = 'resumed'
  await f.start()
  await f.source.stop()
  f.clock.advance(1_800_000)
  f.options.config.accountId = 'user-next'
  await f.start()
  assert.equal(f.calls.length, 4, '仅空的 @ 通道追加一次复核')
  assert.equal(f.calls.filter(row => row.includes('--at-me')).length, 2)
})

test('分页截断、回执失败不推进断点，失败前已处理项与实时同条都不重复', async t => {
  const f = setup(t, { atMe: false, o2o: false })
  await f.start()
  const chunk = [chat(false, event('covered'), event('later', T0 + 37_000))]
  f.server.read = () => ({ code: 0, stderr: '', stdout: JSON.stringify({ success: true, paging: { truncated: true },
    result: { conversationMessagesList: chunk, hasMore: false } }) })
  await f.tick(100_000)
  assert.equal(f.seen.length, 0)
  f.server.read = () => page(...chunk)
  let retry = true
  f.ctx.emit = async e => {
    if (e.messageId === 'later' && retry) { retry = false; return 'failed' }
    f.seen.push(e)
    return 'processed'
  }
  f.spawns[0].sink.onStdoutLine(JSON.stringify({ type: EVENT_KEYS.group, conversation_id: 'room', message_id: 'covered',
    sender_open_dingtalk_id: 'peer', create_time: T0 + 30_000, content: '演示数据' }))
  await flush()
  for (let i = 0; i < 5; i++) await f.tick()
  assert.deepEqual(f.seen.map(e => e.messageId), ['covered', 'later'])
  assert.equal(f.calls.length, 3)
  for (const args of f.calls) assert.ok(args.includes('2026-12-19T10:00:00.000+08:00'))
})

test('只开 @ 时不读其他消息，总线断线到重新连接才补收，期间不轮询', async t => {
  const f = setup(t, { groups: [], o2o: false })
  await f.start()
  f.server.read = () => page(chat(false, event('mention'), event('everyone', T0 + 31_000, { atAll: true })),
    chat(true, event('outside')))
  const sink = f.spawns[0].sink
  sink.onStderrLine('[event] bus bus_pid=1 state=disconnected')
  await f.tick()
  await f.tick()
  assert.equal(f.calls.length, 0)
  sink.onStderrLine('[event] bus bus_pid=1 state=connected')
  await flush()
  assert.deepEqual(f.seen.map(e => e.messageId), ['mention'])
  assert.equal(f.calls.length, 1)
  assert.ok(f.calls[0].includes('--at-me'))
})

test('补收与实时交叉，引用详情经核对后保留，晚到的相同实时消息只接一次', async t => {
  const f = setup(t, { atMe: false })
  await f.start()
  const reply = event('reply', T0 + 10_000, { messageType: 'reply' })
  f.server.read = args => args.includes('+messages-mget') ? ok({ messages: [{ ...reply, quotedMessage: {
    messageId: 'sent', openConversationId: 'room', senderOpenDingTalkId: SELF_OPEN, content: '最初问题' } }] }) : page(chat(true, reply))
  await f.tick(60_000)
  assert.equal(f.seen[0]?.quote?.messageId, 'sent')
  f.spawns[0].sink.onStdoutLine(JSON.stringify({ type: EVENT_KEYS.o2o, conversation_id: 'room', message_id: 'reply',
    sender_open_dingtalk_id: 'peer', create_time: T0 + 10_000, content: '演示数据' }))
  await flush()
  assert.equal(f.seen.length, 1)
})

test('停止前在途查询返回不再投递，重启仍可按旧断点补收', async t => {
  const f = setup(t, { atMe: false })
  await f.start()
  let resolve!: (value: RunResult) => void
  const delayed = new Promise<RunResult>(r => { resolve = r })
  f.server.read = () => delayed
  await f.tick(70_000)
  const stopping = f.source.stop()
  resolve(page(chat(true, event('during'))))
  await stopping
  assert.equal(f.seen.length, 0)
  await f.start()
  assert.deepEqual(f.seen.map(e => e.messageId), ['during'])
})

test('心跳秒内发生中断不漏新消息，重启重叠秒不再分析已接收项，未注册单聊场景不依赖群权限', async t => {
  const f = setup(t, { atMe: false, groups: [] })
  await f.start()
  await f.tick(30_681)
  f.spawns[0].sink.onStdoutLine(JSON.stringify({ type: EVENT_KEYS.o2o, conversation_id: 'room', message_id: 'live',
    sender_open_dingtalk_id: 'peer', create_time: T0 + 30_000, content: '演示数据' }))
  await f.source.stop()
  f.clock.advance(60_000)
  f.server.read = () => page(chat(true, event('live'), event('interrupted')))
  await f.start()
  assert.deepEqual(f.seen.map(e => e.messageId), ['live', 'interrupted'])
  assert.equal(f.calls.length, 1)
  assert.ok(f.calls[0].includes('single'))
})

test('超量缺口向内缩窗，失败页之前保持断点，限定在配置过期窗口内', async t => {
  const f = setup(t, { groups: [], atMe: false })
  f.options.config.staleAfterMs = 900_000
  await f.start()
  f.server.read = args => {
    const from = Date.parse(args[args.indexOf('--start') + 1])
    const to = Date.parse(args[args.indexOf('--end') + 1])
    return to - from > 600_000 ? ok({ conversationMessagesList: [], hasMore: true }) :
      page(chat(true, event('outside', T0), event('first', T0 + 3_000_000), event('second', T0 + 3_500_000)))
  }
  await f.tick(3_600_000)
  await f.tick()
  assert.equal(f.calls[0][f.calls[0].indexOf('--start') + 1], '2026-12-19T10:45:00.000+08:00')
  assert.deepEqual(f.seen.map(e => e.messageId), ['first', 'second'])
})

test('收不到本人 ID 禁止读历史，恢复后保留上次断点，引用冲突、错误发件人和越权会话不放行', async t => {
  const f = setup(t, { groups: [], atMe: false })
  let self: string | undefined
  f.options.selfOpenId = () => self
  await f.start()
  await f.tick(120_000)
  assert.equal(f.calls.length, 0)
  self = SELF_OPEN
  const reply = event('reply', T0 + 35_000, { messageType: 'reply' })
  const quote = { messageId: 'earlier', conversationId: 'other', senderOpenDingTalkId: SELF_OPEN }
  f.server.read = args => args.includes('+messages-mget')
    ? ok({ messages: [{ ...reply, senderOpenDingTalkId: 'untrusted', quotedMessage: { ...quote, conversationId: 'room' } }] })
    : page(chat(true, event('conflict', T0 + 34_000, { quotedMessage: quote }), reply,
        event('other', T0 + 40_000, { openConversationId: 'other' }), event('own', T0 + 31_000, { senderOpenDingTalkId: SELF_OPEN }),
        event('different-corp', T0 + 32_000, { corpId: 'other' }), event('verified')), chat(false, event('group')))
  await f.tick()
  assert.deepEqual(f.seen.map(e => e.messageId), ['verified'])
  assert.ok(f.calls[0].includes('2026-12-19T10:00:00.000+08:00'))
})

test('搜索开放标识与详情 senderId 一致才接受引用；昵称不能当作本人，系统通知与实时同范围', async t => {
  const f = setup(t, { groups: [], atMe: false })
  await f.start()
  const mid = (messageId: string, patch = {}) => ({
    messageId, conversationId: 'room', senderId: 'peer', sender: '演示对端', text: '能', createTime: T0 + 30_000,
    messageType: 'reply', quotedMessage: {
      messageId: 'sent', conversationId: 'room', sender: '本人', createTime: T0, messageType: 'text', text: '今天能验收吗？',
    }, ...patch,
  })
  f.server.read = args => args.includes('+messages-mget') ? {
    code: 0, stderr: '', stdout: JSON.stringify({ complete: true, messages: [
      mid('reply'), mid('wrong', { senderId: 'stranger' }), mid('conflict', { senderId: 'other', senderOpenDingTalkId: 'peer' }),
    ] }),
  } : page(chat(true, ...['reply', 'wrong', 'conflict'].map(id => event(id, T0 + 30_000, { messageType: 'reply' })),
      event('system', T0 + 40_000, { sendType: 'robot', messageType: 'interactiveCard' }),
      event('blocked', T0 + 41_000, { isRobot: true })))
  await f.tick(60_000)
  assert.deepEqual(f.seen.map(e => e.messageId), ['reply', 'system'])
  assert.equal(f.seen[0].quote?.text, '今天能验收吗？')
  assert.equal(f.seen[0].quote?.senderId, undefined)
  assert.equal(f.seen[0].senderId, 'peer')
})

test('手动暂停再恢复且连续重启，停用期的历史和延迟回调都不能穿越授权起点', async t => {
  const f = setup(t, { groups: [], atMe: false })
  await f.start()
  await f.source.stop()
  f.clock.advance(60_000)
  f.settings.recoveryRevision = 'resumed'
  await f.start()
  assert.equal(f.calls.length, 0)
  await f.source.stop()
  f.clock.advance(60_000)
  f.server.read = () => page(chat(true, event('paused'), event('allowed', T0 + 70_000)))
  await f.start()
  f.spawns.at(-1)!.sink.onStdoutLine(JSON.stringify({ type: EVENT_KEYS.o2o, conversation_id: 'room', message_id: 'paused',
    sender_open_dingtalk_id: 'peer', create_time: T0 + 30_000, content: '暂停期间' }))
  await flush()
  assert.deepEqual(f.seen.map(e => e.messageId), ['allowed'])
  assert.equal(f.calls.length, 1)
  assert.ok(f.calls[0].includes('2026-12-19T10:01:00.000+08:00'))
})

test('同一断点第一次搜索成功但空页，复核仍严格按同账号同范围，收到被遗漏回复', async t => {
  const f = setup(t, { atMe: false, groups: [] })
  await f.start()
  f.server.read = () => f.calls.length === 1 ? page() : page(chat(true, event('late-index')))
  await f.tick(90_000)
  assert.deepEqual(f.seen.map(e => e.messageId), ['late-index'])
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls[0], f.calls[1])
  await f.tick()
  assert.equal(f.calls.length, 2)
})

test('复核空页时失败要保留断点，再次为空也不得持续轮询', async t => {
  const f = setup(t, { o2o: false, groups: [] })
  await f.start()
  f.server.read = () => f.calls.length === 2 ? { code: 1, stdout: '', stderr: '' } : page()
  await f.tick(90_000)
  await f.tick()
  await f.tick()
  assert.equal(f.calls.length, 4)
  assert.ok(f.calls.every(args => args.includes('--at-me') && args.includes('2026-12-19T10:00:00.000+08:00')))
})
