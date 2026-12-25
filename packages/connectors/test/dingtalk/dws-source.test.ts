import assert from 'node:assert/strict'
import test from 'node:test'
import { DwsSource } from '../../src/dingtalk/source.js'
import { EVENT_KEYS } from '../../src/dingtalk/parseEvent.js'
import type { RoutedEvent, SourceContext, VegaConfig } from '../../src/shared/sourceContracts.js'
import { DEFAULT_CONFIG } from '../../src/shared/sourceContracts.js'
import { ACCOUNT, CORP, PROFILE, T0, artifact, fakePorts, ok } from '../support/helpers.js'

const listen = { o2o: true, atMe: false, groups: [] }
const live = JSON.stringify({ type: EVENT_KEYS.o2o, subscribe_id: 'single', conversation_id: 'demo-room',
  message_id: 'demo-live', sender_open_dingtalk_id: 'demo-peer', create_time: T0, content: '虚构更新' })
const page = () => ok({ messages: [{ messageId: 'demo-past', conversationId: 'demo-room',
  senderOpenDingTalkId: 'demo-peer', createTime: T0, text: '虚构历史' }] })

function setup(settings: VegaConfig['listen'] = listen) {
  const fp = fakePorts({ spawn({ sink, args }) {
    sink.onStderrLine(`[event] ready event_key=${args[2]} subscribe_id=single bus_pid=1`)
  } })
  const abort = new AbortController()
  const messages: string[] = []
  const states: string[] = []
  const ctx: SourceContext<RoutedEvent> = {
    signal: abort.signal,
    async emit(event) { messages.push(`live:${event.messageId}:${event.isSelf}`); return 'processed' },
    async checkpoint() { assert.fail('钉钉使用原有检查点') },
    status(state) { states.push(state) },
  }
  const options: ConstructorParameters<typeof DwsSource>[0] = {
    ports: fp.ports, store: fp.store,
    config: { ...DEFAULT_CONFIG, listen: settings, accountId: ACCOUNT, corpId: CORP, dwsBinary: '/fake/dws' },
    selfOpenId: () => undefined,
    async onBackfill(event) { messages.push(`backfill:${event.messageId}`); return { kind: 'unmatched', candidates: 0 } },
  }
  return { ...fp, ctx, abort, messages, states, options }
}

test('仅实时模式不访问历史，启动首个进程时撤销会立即清理且不再启动下一项', async t => {
  const f = setup({ ...listen, liveOnly: true, groups: ['demo'] })
  await f.store.artifacts.put('dingtalk:demo', artifact({ id: 'demo' }))
  const spawn = f.ports.spawn
  f.ports.spawn = (...args) => {
    const handle = spawn(...args)
    f.abort.abort()
    return handle
  }
  const source = new DwsSource(f.options)
  t.after(() => source.stop())
  await source.start(f.ctx)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(f.runs.length, 0)
  assert.equal(f.spawns.length, 1)
  assert.ok(f.spawns[0].handle.killed)
  assert.deepEqual(source.listeners(), [])
})

test('单聊和 @ 中一条被外部停用，不能显示整个基础进程在线，仍保留另一条订阅', async t => {
  const f = setup({ ...listen, liveOnly: true, atMe: true })
  const spawn = f.ports.spawn
  f.ports.spawn = (cmd, args, opts, sink) => {
    const handle = spawn(cmd, args, opts, { ...sink, onStderrLine() {} })
    sink.onStderrLine(`[event] subscription event_key=${EVENT_KEYS.at} subscribe_id=mention`)
    sink.onStderrLine(`[event] subscription event_key=${EVENT_KEYS.o2o} subscribe_id=single`)
    sink.onStderrLine('[event] ready event_count=2 bus_pid=1')
    sink.onStderrLine(`[event] subscription stopped event_key=${EVENT_KEYS.at} subscribe_id=mention remaining=1`)
    return handle
  }
  const source = new DwsSource(f.options)
  t.after(() => source.stop())
  await source.start(f.ctx)
  assert.equal(f.states.at(-1), 'failed')
  const [status] = source.listeners()
  assert.equal(status.ready, false)
  assert.equal(status.error, 'PARTIAL')
  f.spawns[0].sink.onStdoutLine(live)
  assert.deepEqual(f.messages, ['live:demo-live:false'])
})

test('DWS 先补收、再监听，重复启动不重复订阅，停机后旧回调失效', async t => {
  const f = setup()
  await f.store.artifacts.put('dingtalk:demo', artifact({ id: 'demo' }))
  const source = new DwsSource(f.options)
  t.after(() => source.stop())
  f.ports.run = async (binary, args) => {
    f.messages.push(binary, args[2])
    return page()
  }
  await Promise.all([source.start(f.ctx), source.start(f.ctx)])
  assert.equal(f.spawns.length, 1)
  const first = f.spawns[0]
  assert.equal(first.cmd, '/fake/dws')
  assert.ok(first.args.includes(PROFILE))
  assert.ok(first.args.includes('--flatten'))
  assert.deepEqual(source.listeners().map(l => [l.source, l.scope, l.ready]), [['dingtalk', 'o2o+at', true]])
  assert.equal(f.states.at(-1), 'ready')
  f.options.selfOpenId = () => 'demo-peer'
  first.sink.onStdoutLine(live)
  await Promise.all([source.stop(), source.stop()])
  assert.deepEqual(f.messages, ['/fake/dws', 'list', 'backfill:demo-past', 'live:demo-live:true'])
  assert.ok(first.handle.killed)
  assert.deepEqual(source.listeners(), [])
  await f.store.artifacts.delete('dingtalk:demo')
  await source.start(f.ctx)
  assert.equal(f.spawns.length, 2)
  first.sink.onStdoutLine(live)
  assert.equal(f.messages.length, 4)
  f.abort.abort()
  await source.stop()
  assert.ok(f.spawns[1].handle.killed)
  await source.start(f.ctx)
  assert.equal(f.spawns.length, 2)
})

test('补收尚未返回时停止，不能推进检查点、访问第二个对端或再开监听', { timeout: 2000 }, async () => {
  const f = setup()
  await f.store.artifacts.put('dingtalk:demo', artifact({ id: 'demo' }))
  await f.store.artifacts.put('dingtalk:other', artifact({ id: 'other', peerId: 'other' }))
  let respond!: () => void
  let announce!: () => void
  const requested = new Promise<void>(r => { announce = r })
  const request = new Promise<void>(r => { respond = r })
  let calls = 0
  f.ports.run = async () => { calls++; announce(); await request; return page() }
  const source = new DwsSource(f.options)
  const start = source.start(f.ctx)
  await requested
  const stop = source.stop()
  respond()
  await Promise.all([start, stop])
  assert.equal(calls, 1)
  assert.equal(await f.store.checkpoints.size(), 0)
  assert.deepEqual(f.messages, [])
  assert.equal(f.spawns.length, 0)
})

test('一页补收中途取消，停止读取该页余下消息，不提交页末游标', async () => {
  const f = setup()
  await f.store.artifacts.put('dingtalk:demo', artifact({ id: 'demo' }))
  const message = { conversationId: 'demo-room', senderOpenDingTalkId: 'demo-peer', text: '虚构历史' }
  f.ports.run = async () => ok({ messages: [
    { ...message, messageId: 'first', createTime: T0 - 1 }, { ...message, messageId: 'last', createTime: T0 },
  ] })
  f.options.onBackfill = async event => {
    f.messages.push(event.messageId)
    f.abort.abort()
    return { kind: 'unmatched', candidates: 0 }
  }
  const source = new DwsSource(f.options)
  await source.start(f.ctx)
  await source.stop()
  assert.deepEqual(f.messages, ['first'])
  assert.equal(await f.store.checkpoints.size(), 0)
  assert.equal(f.spawns.length, 0)
})

test('停止等待已接收的实时投递完成，停止期间不再接收', async () => {
  const f = setup()
  let release!: () => void
  const done = new Promise<void>(r => { release = r })
  f.ctx.emit = async () => { f.messages.push('enter'); await done; f.messages.push('exit'); return 'processed' }
  const source = new DwsSource(f.options)
  await source.start(f.ctx)
  f.spawns[0].sink.onStdoutLine(live)
  const stop = source.stop().then(() => f.messages.push('stopped'))
  await new Promise<void>(r => setImmediate(r))
  f.spawns[0].sink.onStdoutLine(live)
  assert.deepEqual(f.messages, ['enter'])
  release()
  await stop
  assert.deepEqual(f.messages, ['enter', 'exit', 'stopped'])
})

test('DWS 配置错误不启动，临时补收失败不阻塞监听，认证失败可查', async t => {
  const f = setup({ ...listen, groups: ['-invalid'] })
  const source = new DwsSource(f.options)
  t.after(() => source.stop())
  await assert.rejects(source.start(f.ctx), /INVALID/)
  assert.equal(f.spawns.length, 0)
  f.options.config.listen = listen
  f.store.artifacts.entries = async () => { throw new Error('data') }
  f.ports.spawn = (_cmd, _args, _opts, sink) => {
    sink.onStderrLine('unauthorized')
    sink.onExit(1, null)
    return { kill() {} }
  }
  await source.start(f.ctx)
  assert.equal(source.listeners()[0].ready, false)
  assert.equal(f.states.at(-1), 'failed')
  assert.doesNotMatch(JSON.stringify(f.logs), /data/)
})
