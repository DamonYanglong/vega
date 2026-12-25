import test from 'node:test'
import assert from 'node:assert/strict'
import { consumeArgs, planListeners } from '../../src/dingtalk/plan.js'
import type { ListenerOptions, ListenerTimers } from '../../src/dingtalk/listener.js'
import { DwsListener } from '../../src/dingtalk/listener.js'
import { CORP, PROFILE, fakePorts } from '../support/helpers.js'
import type { RoutedEvent } from '../../src/shared/sourceContracts.js'

const tick = async (n = 8): Promise<void> => { for (let i = 0; i < n; i++) await new Promise<void>(r => setImmediate(r)) }

function fakeTimers(): { timers: ListenerTimers; sleeps: number[]; alarms: Array<{ ms: number; fn: () => void; cancelled: boolean }> } {
  const sleeps: number[] = []
  const alarms: Array<{ ms: number; fn: () => void; cancelled: boolean }> = []
  return {
    sleeps, alarms,
    timers: {
      sleep: async ms => { sleeps.push(ms) },
      alarm: (ms, fn) => { const a = { ms, fn, cancelled: false }; alarms.push(a); return { cancel() { a.cancelled = true } } },
    },
  }
}

const o2o = (o: Record<string, unknown> = {}) => JSON.stringify({
  type: 'user_im_message_receive_o2o_all', event_id: 'evt', message_id: 'mid-in-0001', conversation_id: 'cid-o2o-alice',
  sender: 'Alice', sender_open_dingtalk_id: 'ou-alice-0001', create_time: '2026-12-19 10:01:02', content: '你好', ...o,
})
/** 基础进程（双事件）的就绪序列：先两条 subscription，再整体 ready。 */
const readyBase = (sink: { onStderrLine(line: string): void }): void => {
  sink.onStderrLine('[event] subscription event_key=user_im_message_receive_at subscribe_id=at')
  sink.onStderrLine('[event] subscription event_key=user_im_message_receive_o2o_all subscribe_id=dm')
  sink.onStderrLine('[event] ready event_count=2 bus_pid=1')
}
const group = (o: Record<string, unknown> = {}) => JSON.stringify({
  type: 'user_im_message_receive_group', event_id: 'evt', message_id: 'mid-in-g', conversation_id: 'cid-group-orchard',
  sender: 'Bob', sender_open_dingtalk_id: 'ou-bob-0002', create_time: '2026-12-19 10:01:02', content: '群里说', ...o,
})

function setup() {
  const ft = fakeTimers()
  const fp = fakePorts()
  const events: RoutedEvent[] = []
  const listener = (plan = planListeners({ o2o: true, atMe: true, groups: [] })[0], options: ListenerOptions = {}) =>
    new DwsListener(fp.ports, plan, PROFILE, { onEvent: e => events.push(e), context: () => ({ corpId: CORP }) },
      { timers: ft.timers, startupTimeoutMs: 1000, ...options })
  return { fp, ft, events, listener }
}

test('进程规划：单聊与 @我 共用一个进程；每个配置群一个进程；群 ID 去重且必须合法', () => {
  assert.deepEqual(planListeners({ o2o: true, atMe: true, groups: [] }), [{ scope: 'o2o+at', rules: ['at', 'o2o'] }])
  assert.deepEqual(planListeners({ o2o: false, atMe: true, groups: [] }), [{ scope: 'o2o+at', rules: ['at'] }])
  assert.deepEqual(planListeners({ o2o: false, atMe: false, groups: [] }), [])
  assert.deepEqual(planListeners({ o2o: true, atMe: false, groups: ['cid-a', 'cid-b', 'cid-a'] }),
    [{ scope: 'o2o+at', rules: ['o2o'] }, { scope: 'group:cid-a', rules: ['group'], group: 'cid-a' }, { scope: 'group:cid-b', rules: ['group'], group: 'cid-b' }])
  assert.throws(() => planListeners({ o2o: true, atMe: true, groups: ['-bad'] }), /INVALID/)
  assert.throws(() => planListeners({ o2o: true, atMe: true, groups: ['a b'] }), /INVALID/)
})

test('consume 参数：事件键、--group、--flatten、--profile、ndjson；多账号 profile 被拒绝', () => {
  const base = planListeners({ o2o: true, atMe: true, groups: ['cid-a'] })
  assert.deepEqual(consumeArgs(base[0], PROFILE), ['event', 'consume', 'user_im_message_receive_at', 'user_im_message_receive_o2o_all', '--flatten', '--profile', PROFILE, '--format', 'ndjson'])
  assert.deepEqual(consumeArgs(base[1], PROFILE), ['event', 'consume', 'user_im_message_receive_group', '--group', 'cid-a', '--flatten', '--profile', PROFILE, '--format', 'ndjson'])
  assert.throws(() => consumeArgs(base[0], 'corp:a,corp:b'), /INVALID/)
  assert.ok(!consumeArgs(base[0], PROFILE).includes('--duration'))
})

test('仅实时模式所有通道临时故障持续重连，退避封顶、遵守冷却、稳定后重置，拒绝授权时停止', async () => {
  const plans = planListeners({ o2o: true, atMe: true, groups: ['demo'], liveOnly: true })
  for (const plan of plans) {
    const { fp, ft, listener } = setup()
    const l = listener(plan)
    l.start()
    for (let i = 0; i < 15; i++) {
      const { sink, args } = fp.spawns[i]
      if (i >= 3) {
        if (plan.rules.length > 1) readyBase(sink)
        else sink.onStderrLine(`[event] ready event_key=${args[2]} subscribe_id=demo`)
      }
      if (i === 12) sink.onStderrLine('{"retry_after_seconds":90}')
      if (i === 13) fp.clock.advance(60_000)
      sink.onExit(1, null)
      await tick()
      assert.equal(fp.spawns.length, i + 2)
    }
    assert.deepEqual(ft.sleeps.slice(-5), [60_000, 60_000, 90_000, 1000, 2000])
    fp.spawns.at(-1)!.sink.onStderrLine('permission denied')
    fp.spawns.at(-1)!.sink.onExit(1, null)
    await tick()
    assert.equal(l.status().phase, 'failed')
    assert.equal(l.status().code, 'AUTH')
    await l.stop()
  }
})

test('实时订阅出现明确的命令或事件不支持错误时停下，等待修复后手动重连', async () => {
  const plan = planListeners({ o2o: true, atMe: false, groups: [], liveOnly: true })[0]
  for (const message of ['unknown flag: --flatten', 'unknown_event_key', 'unsupported event key']) {
    const { fp, listener } = setup()
    const l = listener(plan)
    l.start()
    fp.spawns[0].sink.onStderrLine(message)
    fp.spawns[0].sink.onExit(1, null)
    await tick()
    assert.equal(fp.spawns.length, 1)
    assert.equal(l.status().phase, 'failed')
    assert.equal(l.status().code, 'UNSUPPORTED')
    await l.stop()
  }
})

test('仅实时模式在长退避期间停机，取消闹钟并拒绝迟到回调', async () => {
  const { fp, ft, listener, events } = setup()
  let cancelled = false
  const plan = planListeners({ o2o: true, atMe: true, groups: [], liveOnly: true })[0]
  const sleep = (_ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    signal?.addEventListener('abort', () => { cancelled = true; resolve() })
  })
  const l = listener(plan, { timers: { ...ft.timers, sleep } })
  l.start()
  const { sink } = fp.spawns[0]
  readyBase(sink)
  sink.onExit(1, null)
  await tick()
  assert.equal(l.status().phase, 'retrying')
  await l.stop()
  sink.onStdoutLine(o2o())
  assert.equal(cancelled, true)
  assert.equal(fp.spawns.length, 1)
  assert.equal(events.length, 0)
})

test('停止尚未就绪且未应答退出的进程，不遗留启动闹钟或重试', async () => {
  const { fp, ft, listener } = setup()
  let killed = 0
  fp.ports.spawn = () => ({ kill() { killed++ } })
  const l = listener(undefined, { stopTimeoutMs: 10 })
  l.start()
  const stop = l.stop()
  ft.alarms.find(a => a.ms === 10)!.fn()
  await stop
  assert.ok(ft.alarms.every(a => a.cancelled))
  assert.equal(killed, 1)
})

test('多事件就绪：ready 前到达的事件暂存，ready 后按序回放；之后的事件即时分发；subscribe_id 不匹配的跳过', async () => {
  const { fp, ft, events, listener } = setup()
  const l = listener()
  l.start()
  await tick()
  assert.deepEqual(fp.spawns.map(s => s.cmd), ['dws'])
  assert.deepEqual(fp.spawns[0].args, consumeArgs(planListeners({ o2o: true, atMe: true, groups: [] })[0], PROFILE))
  const sink = fp.spawns[0].sink
  sink.onStdoutLine(o2o({ message_id: 'm1' }))
  sink.onStdoutLine(o2o({ message_id: 'm2' }))
  sink.onStdoutLine(o2o({ message_id: 'm3' }))
  assert.equal(events.length, 0)
  assert.equal(l.status().phase, 'starting')
  assert.equal(l.status().ready, false)
  sink.onStderrLine('[event] subscription event_key=user_im_message_receive_at subscribe_id=at')
  sink.onStderrLine('[event] subscription event_key=user_im_message_receive_o2o_all subscribe_id=dm')
  sink.onStderrLine('[event] ready event_count=2 bus_pid=1')
  assert.deepEqual(events.map(e => e.messageId), ['m1', 'm2', 'm3'])
  assert.ok(events.every(e => e.rule === 'o2o'))
  assert.deepEqual(l.status(), { source: 'dingtalk', scope: 'o2o+at', ready: true, restarts: 0, phase: 'ready' })
  assert.equal(ft.alarms[0].cancelled, true, '就绪后取消启动超时')
  sink.onStdoutLine(o2o({ message_id: 'm4', subscribe_id: 'dm' }))
  sink.onStdoutLine(o2o({ message_id: 'm5', subscribe_id: 'other' }))
  sink.onStdoutLine(o2o({ message_id: 'm6', type: 'user_im_message_receive_group' }))
  sink.onStdoutLine('{not json')
  assert.deepEqual(events.map(e => e.messageId), ['m1', 'm2', 'm3', 'm4'])
  await l.stop()
  assert.equal(fp.spawns[0].handle.killed, true)
  assert.equal(l.status().phase, 'stopped')
  assert.equal(l.status().ready, false)
})

test('单事件群进程：只接受绑定群的会话与匹配的订阅；context 里的本人开放 ID 用于标记 isSelf', async () => {
  const { fp, events } = setup()
  const plan = planListeners({ o2o: false, atMe: false, groups: ['cid-group-orchard'] })[0]
  const l2 = new DwsListener(fp.ports, plan, PROFILE, { onEvent: e => events.push(e), context: () => ({ corpId: CORP, selfOpenId: 'ou-bob-0002' }) },
    { timers: fakeTimers().timers, startupTimeoutMs: 1000 })
  l2.start()
  await tick()
  const sink = fp.spawns[0].sink
  sink.onStderrLine('[event] ready event_key=user_im_message_receive_group bus_pid=1 subscribe_id=sub-g')
  sink.onStdoutLine(group({ message_id: 'g1' }))
  sink.onStdoutLine(group({ message_id: 'g2', conversation_id: 'cid-other' }))
  sink.onStdoutLine(group({ message_id: 'g3', subscribe_id: 'nope' }))
  sink.onStdoutLine(o2o({ message_id: 'g4' }))
  assert.deepEqual(events.map(e => e.messageId), ['g1'])
  assert.equal(events[0].rule, 'group')
  assert.equal(events[0].chatType, 'group')
  assert.equal(events[0].isSelf, true)
  await l2.stop()
})

test('就绪后退出：退避重启，延迟按 1s·2^n 增长，最多 5 次后判失败；显式 retryable=false 不重启', async () => {
  const { fp, ft, listener } = setup()
  const l = listener()
  l.start()
  await tick()
  for (let run = 0; run < 5; run++) {
    const sink = fp.spawns[run].sink
    readyBase(sink)
    sink.onExit(0, null)
    await tick()
  }
  // 5 次就绪后退出：前 4 次重启，第 5 次停止
  assert.equal(fp.spawns.length, 5)
  assert.equal(l.status().restarts, 4)
  assert.deepEqual(ft.sleeps, [1000, 2000, 4000, 8000])
  assert.equal(l.status().phase, 'failed')
  assert.equal(l.status().ready, false)

  const second = setup()
  const l2 = second.listener()
  l2.start()
  await tick()
  readyBase(second.fp.spawns[0].sink)
  second.fp.spawns[0].sink.onStderrLine('{"retryable":false,"reason":"terminal_hold"}')
  second.fp.spawns[0].sink.onExit(1, null)
  await tick()
  assert.equal(second.fp.spawns.length, 1)
  assert.equal(l2.status().phase, 'failed')
})

test('就绪前失败：retryable=true 再试 2 次；未知再试 1 次；false 立即停止；遵守 retry_after_seconds', async () => {
  const trueRun = setup()
  const a = trueRun.listener(); a.start(); await tick()
  for (let i = 0; i < 3; i++) {
    trueRun.fp.spawns[i].sink.onStderrLine('[event] error subscribe failed {"retryable":true}')
    trueRun.fp.spawns[i].sink.onExit(1, null)
    await tick()
  }
  assert.equal(trueRun.fp.spawns.length, 3)
  assert.equal(a.status().restarts, 2)
  assert.equal(a.status().phase, 'failed')

  const unknownRun = setup()
  const b = unknownRun.listener(); b.start(); await tick()
  unknownRun.fp.spawns[0].sink.onExit(1, null); await tick()
  assert.equal(unknownRun.fp.spawns.length, 2)
  unknownRun.fp.spawns[1].sink.onExit(1, null); await tick()
  assert.equal(unknownRun.fp.spawns.length, 2)
  assert.equal(b.status().phase, 'failed')

  const falseRun = setup()
  const c = falseRun.listener(); c.start(); await tick()
  falseRun.fp.spawns[0].sink.onStderrLine('login.required {"retryable":false}')
  falseRun.fp.spawns[0].sink.onExit(1, null); await tick()
  assert.equal(falseRun.fp.spawns.length, 1)
  assert.equal(c.status().phase, 'failed')
  assert.equal(c.status().code, 'AUTH')

  const waitRun = setup()
  const d = waitRun.listener(); d.start(); await tick()
  waitRun.fp.spawns[0].sink.onStderrLine('{"retryable":true,"retry_after_seconds":30}')
  waitRun.fp.spawns[0].sink.onExit(1, null); await tick()
  assert.equal(waitRun.fp.spawns.length, 2)
  assert.ok(waitRun.ft.sleeps[0] >= 30_000, `实际延迟 ${waitRun.ft.sleeps[0]}`)
})

test('启动超时：就绪前超过时限即结束进程并按未就绪预算处理；ready 行与期望不符判不支持且不重试', async () => {
  const slow = setup()
  const a = slow.listener(); a.start(); await tick()
  assert.equal(slow.ft.alarms[0].ms, 1000)
  slow.ft.alarms[0].fn()
  await tick()
  assert.equal(slow.fp.spawns[0].handle.killed, true)
  assert.equal(slow.fp.spawns.length, 2, '未知的未就绪失败允许再试一次')
  await a.stop()

  const mismatch = setup()
  const b = mismatch.listener(); b.start(); await tick()
  mismatch.fp.spawns[0].sink.onStderrLine('[event] ready event_count=1 bus_pid=1')
  await tick()
  assert.equal(mismatch.fp.spawns.length, 1)
  assert.equal(b.status().phase, 'failed')
  assert.equal(b.status().code, 'UNSUPPORTED')
  assert.equal(mismatch.fp.spawns[0].handle.killed, true)
})

test('启动失败（找不到可执行文件）直接判失败且不重试；stop 幂等；未启动的监听器 stop 无副作用', async () => {
  const { fp, listener } = setup()
  fp.ports.spawn = () => { throw new Error('ENOENT') }
  const l = listener()
  l.start()
  await tick()
  assert.equal(l.status().phase, 'failed')
  assert.equal(l.status().code, 'UNSUPPORTED')
  await l.stop()
  await l.stop()
  assert.equal(l.status().phase, 'failed', '已失败的监听器 stop 后保留失败状态')
  const idle = setup().listener()
  await idle.stop()
  assert.equal(idle.status().phase, 'stopped')
})

test('单条订阅被外部停止：还有其他订阅时进入部分就绪；最后一个被停止时结束且不重启', async () => {
  const { fp, events, listener } = setup()
  const l = listener()
  l.start()
  await tick()
  const sink = fp.spawns[0].sink
  sink.onStderrLine('[event] subscription event_key=user_im_message_receive_at subscribe_id=at')
  sink.onStderrLine('[event] subscription event_key=user_im_message_receive_o2o_all subscribe_id=dm')
  sink.onStderrLine('[event] ready event_count=2 bus_pid=1')
  sink.onStderrLine('[event] subscription stopped event_key=user_im_message_receive_at subscribe_id=at remaining=1')
  assert.equal(l.status().phase, 'partial')
  assert.equal(l.status().ready, true)
  sink.onStdoutLine(o2o({ message_id: 'm1', subscribe_id: 'dm' }))
  assert.deepEqual(events.map(e => e.messageId), ['m1'])
  sink.onStderrLine('[event] subscription stopped event_key=user_im_message_receive_o2o_all subscribe_id=dm remaining=0')
  await tick()
  assert.equal(l.status().phase, 'failed', '订阅全部被外部停止：不是用户要求的停止，按失败上报且不重启')
  assert.equal(fp.spawns.length, 1)
})

test('超长行与暂存上限：超长行丢弃不影响后续；暂存超过 100 条后新事件丢弃', async () => {
  const { fp, events, listener } = setup()
  const l = listener()
  l.start()
  await tick()
  const sink = fp.spawns[0].sink
  sink.onStdoutLine(o2o({ content: 'x'.repeat(1024 * 1024 + 10) }))
  for (let i = 0; i < 105; i++) sink.onStdoutLine(o2o({ message_id: `bulk-${i}` }))
  readyBase(sink)
  assert.equal(events.length, 100)
  assert.equal(events[0].messageId, 'bulk-0')
  sink.onStdoutLine(o2o({ message_id: 'after' }))
  assert.equal(events.length, 101)
})
