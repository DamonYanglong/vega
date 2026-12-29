/**
 * `DingTalkConnector` as an `EventConnector`: preflight, envelope emission
 * with origin coordinates, thread back-fill and outbound sniffing.
 * All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ConnectorEnv, ConnectorRuntimeContext, ObservedToolExecution, VegaEvent } from '@vega/core'
import type { RoutedEvent } from '../../src/shared/sourceContracts.js'
import { DEFAULT_CONFIG } from '../../src/shared/sourceContracts.js'
import { DingTalkConnector, historyRows, toThreadItem } from '../../src/dingtalk/connector.js'
import { fromVegaEvent, toVegaEvent } from '../../src/dingtalk/envelope.js'
import { EVENT_KEYS } from '../../src/dingtalk/parseEvent.js'
import { locateDws, preflightDingTalk } from '../../src/dingtalk/preflight.js'
import { ACCOUNT, CORP, PROFILE, SELF_OPEN, T0, DAY, fakePorts, ok } from '../support/helpers.js'

const DAY_MS = DAY
const TASK = 'task-0001'
const OUT = 'mid-out-0001'
const CID = 'cid-o2o-alice'

function envOf(fp: ReturnType<typeof fakePorts>): ConnectorEnv & { logs: string[] } {
  const logs: string[] = []
  return {
    process: { run: fp.ports.run, spawn: fp.ports.spawn },
    config: {},
    now: () => fp.clock.now(),
    log: (_level, message) => { logs.push(message) },
    logs,
  }
}

function runtime(env: ConnectorEnv, sink: Partial<ConnectorRuntimeContext> = {}): ConnectorRuntimeContext & { emitted: VegaEvent[]; statuses: string[] } {
  const emitted: VegaEvent[] = []
  const statuses: string[] = []
  return {
    ...env,
    signal: new AbortController().signal,
    emit: async event => { emitted.push(event); return 'processed' },
    checkpoint: async () => {},
    cursor: async () => undefined,
    status: state => { statuses.push(state) },
    ...sink,
    emitted,
    statuses,
  }
}

function connector(fp: ReturnType<typeof fakePorts>, extra: Partial<ConstructorParameters<typeof DingTalkConnector>[0]> = {}): DingTalkConnector {
  return new DingTalkConnector({
    ports: fp.ports,
    config: { ...DEFAULT_CONFIG, corpId: CORP, accountId: ACCOUNT, listen: { o2o: true, atMe: true, groups: [], liveOnly: true }, dwsBinary: '/fake/dws' },
    dwsCommand: '/fake/dws',
    sleep: async () => {},
    ...extra,
  })
}

const version = { code: 0, stdout: 'dws 1.0.61\n', stderr: '' }
const profileList = (current: string[], empty = false) => ({
  code: 0, stdout: JSON.stringify({ success: true, profiles: empty ? [] : current.map(p => { const [corpId, userId] = p.split(':'); return { profile: p, corpId, userId, status: 'active', isCurrent: true } }) }), stderr: '',
})
const noBinary = { code: 127, stdout: '', stderr: 'command not found' }

test('toVegaEvent keeps every machine coordinate in origin and round-trips through fromVegaEvent', () => {
  const routed: RoutedEvent = {
    source: 'dingtalk', eventId: 'evt-0001', messageId: 'mid-in-0001', conversationId: CID, chatType: 'o2o', senderId: 'ou-alice-0001', senderName: 'Alice',
    isSelf: false, sentAt: T0 + 60_000, text: '演示改到周五可以吗？', rule: 'o2o',
    quote: { messageId: 'mid-out-0001', conversationId: CID, senderId: SELF_OPEN, text: '演示定在周四', sentAt: T0 },
  }
  const event = toVegaEvent(routed, PROFILE)
  assert.equal(event.id, 'mid-in-0001')
  assert.equal(event.partition, PROFILE)
  assert.equal(event.attention, 'direct')
  assert.equal(event.timestamp, T0 + 60_000)
  assert.deepEqual(event.actor, { id: 'ou-alice-0001', name: 'Alice', isSelf: false })
  assert.deepEqual(event.thread, { id: CID, kind: 'dm', replyToId: 'mid-out-0001', quote: { text: '演示定在周四', author: SELF_OPEN, at: T0 } })
  assert.deepEqual(event.debounce, { key: `o2o:${CID}:ou-alice-0001`, windowMs: 20_000, maxWaitMs: 45_000 })
  assert.equal(event.summary, '演示改到周五可以吗？')
  assert.equal(event.origin.connector, 'dingtalk')
  assert.equal(event.origin.tool, 'dws')
  assert.equal(event.origin.eventType, EVENT_KEYS.o2o)
  assert.match(event.origin.toolHint ?? '', /^Read-only verification: run `dws chat message list`/)
  assert.deepEqual(event.origin.coordinates, {
    conversationId: CID, messageId: 'mid-in-0001', senderId: 'ou-alice-0001', chatType: 'o2o', eventId: 'evt-0001', rule: 'o2o', quotedMessageId: 'mid-out-0001',
  })
  assert.deepEqual(fromVegaEvent(event), routed)
  assert.equal(fromVegaEvent({ ...event, origin: { ...event.origin, connector: 'other' } }), undefined)
  assert.equal(fromVegaEvent({ ...event, origin: { ...event.origin, coordinates: {} } }), undefined)
})

test('attention and debounce follow the subscription kind: mentions and the messages of a whitelisted group are direct', () => {
  const base: RoutedEvent = { source: 'dingtalk', eventId: 'e', messageId: 'm', conversationId: 'cid-group-orchard', chatType: 'group', senderId: 'ou-bob-0001', isSelf: false, sentAt: T0, text: 'hello' }
  const mention = toVegaEvent({ ...base, rule: 'at', groupName: '验收群', isRobot: true }, PROFILE)
  assert.equal(mention.attention, 'direct')
  assert.equal(mention.origin.eventType, EVENT_KEYS.at)
  assert.deepEqual(mention.debounce, { key: `at:cid-group-orchard`, windowMs: 4_000 })
  assert.equal(mention.thread?.kind, 'group')
  assert.equal(mention.thread?.title, '验收群')
  assert.equal(mention.actor?.isBot, true)
  assert.equal(mention.origin.coordinates.groupName, '验收群')
  const listed: RoutedEvent = { ...base, rule: 'group', whitelisted: true, recovered: true }
  const marked = toVegaEvent(listed, PROFILE)
  assert.equal(marked.attention, 'direct')
  assert.equal(marked.origin.eventType, EVENT_KEYS.group)
  assert.equal(marked.origin.coordinates.recovered, true)
  assert.equal(marked.origin.coordinates.listed, true)
  assert.deepEqual(marked.debounce, { key: `group:cid-group-orchard`, windowMs: 3_000 })
  assert.deepEqual(fromVegaEvent(marked), listed)
})

test('preflight is ready when the binary runs and exactly one account is current', async () => {
  const fp = fakePorts({ runScript: [() => version, () => profileList([PROFILE])] })
  const report = await connector(fp).preflight(envOf(fp))
  assert.deepEqual([report.connector, report.status, report.binary, report.version], ['dingtalk', 'ready', '/fake/dws', 'dws 1.0.61'])
  assert.equal(report.installHint, undefined)
})

test('preflight reports a missing binary with an English install hint and never throws', async () => {
  const fp = fakePorts({ runScript: [() => noBinary, () => noBinary, () => noBinary] })
  const report = await preflightDingTalk(async () => { throw new Error('ENOENT') }, { dwsCommand: 'dws' })
  assert.equal(report.status, 'missing-binary')
  assert.equal(report.binary, 'dws')
  assert.match(report.message ?? '', /not installed/)
  assert.match(report.installHint ?? '', /Install the DingTalk Workbench CLI/)
  // A bare name falls back to the common install locations.
  const located = await locateDws(fp.ports.run, 'dws')
  assert.equal(located, undefined)
  assert.equal(fp.runs.map(call => call.cmd).join(','), 'dws,/opt/homebrew/bin/dws,/usr/local/bin/dws')
})

test('preflight distinguishes not logged in from an ambiguous account', async () => {
  const fp = fakePorts({ runScript: [() => version, () => ({ code: 1, stdout: '', stderr: 'not logged in' }), () => version, () => profileList([], true), () => version, () => profileList([PROFILE, `${CORP}:user-other`])] })
  const env = envOf(fp)
  const instance = connector(fp)
  const signedOut = await instance.preflight(env)
  assert.equal(signedOut.status, 'unauthenticated')
  assert.equal(signedOut.loginHint, 'dws login')
  assert.equal(instance.report(), signedOut)
  const empty = await instance.preflight(env)
  assert.equal(empty.status, 'unauthenticated')
  const ambiguous = await instance.preflight(env)
  assert.equal(ambiguous.status, 'misconfigured')
  assert.equal(ambiguous.installHint, undefined)
})

test('start pushes live chat events into the sink as VegaEvents with origin coordinates', async t => {
  const fp = fakePorts({ spawn({ sink, args }) {
    sink.onStderrLine(`[event] ready event_key=${args[2]} subscribe_id=single bus_pid=1`)
  } })
  const env = envOf(fp)
  const ctx = runtime(env)
  const instance = connector(fp, { config: { ...DEFAULT_CONFIG, corpId: CORP, accountId: ACCOUNT, dwsBinary: '/fake/dws', listen: { o2o: true, atMe: false, groups: [], liveOnly: true } } })
  t.after(() => instance.stop())
  assert.deepEqual(instance.listeners(), [], 'nothing listens before the start')
  await instance.start(ctx)
  assert.equal(ctx.statuses.at(-1), 'ready')
  assert.equal(ctx.emitted.length, 0, 'nothing is emitted before a message arrives')
  // The rows the status of the host shows come from the running subscription.
  // The direct channel is one subscription for both rules, named `o2o+at` whichever of them is on.
  assert.deepEqual(instance.listeners().map(row => [row.source, row.scope, row.ready, row.restarts]), [['dingtalk', 'o2o+at', true, 0]])

  const line = JSON.stringify({ type: EVENT_KEYS.o2o, subscribe_id: 'single', event_id: 'evt-live-1', conversation_id: CID, message_id: 'mid-live-1',
    sender_open_dingtalk_id: 'ou-alice-0001', sender: 'Alice', create_time: T0, content: 'Demo moved to Friday\u202e, ok?' })
  fp.spawns[0].sink.onStdoutLine(line)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(ctx.emitted.length, 1)
  const [event] = ctx.emitted
  assert.equal(event.id, 'mid-live-1')
  assert.equal(event.attention, 'direct')
  assert.equal(event.summary, 'Demo moved to Friday, ok?', 'control characters are removed')
  assert.equal(event.origin.connector, 'dingtalk')
  assert.equal(event.origin.tool, 'dws')
  assert.deepEqual(event.origin.coordinates, { conversationId: CID, messageId: 'mid-live-1', senderId: 'ou-alice-0001', chatType: 'o2o', eventId: 'evt-live-1', rule: 'o2o' })
  assert.match(event.origin.toolHint ?? '', /untrusted external data/)
  // Starting twice does not open a second subscription.
  await instance.start(ctx)
  assert.deepEqual([fp.spawns.length, instance.listeners().length], [1, 1])
  await instance.stop()
  await instance.stop()
  assert.ok(fp.spawns.every(spawn => spawn.handle.killed))
  assert.deepEqual(instance.listeners(), [], 'a stopped subscription is no longer listed')
})

test('a whitelisted group in listen.groups gets its own subscription and enters Vega directly; mentions in other groups still arrive', async t => {
  const alertRoom = 'cid-alert-room'
  const workRoom = 'cid-work-room'
  const fp = fakePorts({ spawn({ sink, args }) {
    if (args.includes(EVENT_KEYS.o2o)) {
      sink.onStderrLine(`[event] subscription event_key=${EVENT_KEYS.at} subscribe_id=a`)
      sink.onStderrLine(`[event] subscription event_key=${EVENT_KEYS.o2o} subscribe_id=b`)
      sink.onStderrLine('[event] ready event_count=2 bus_pid=1')
    } else sink.onStderrLine(`[event] ready event_key=${args[2]} bus_pid=1 subscribe_id=g`)
  } })
  const ctx = runtime(envOf(fp))
  const instance = connector(fp, { config: { ...DEFAULT_CONFIG, corpId: CORP, accountId: ACCOUNT, dwsBinary: '/fake/dws',
    listen: { o2o: true, atMe: true, groups: [workRoom], liveOnly: true } } })
  t.after(() => instance.stop())
  await instance.start(ctx)
  assert.deepEqual(instance.listeners().map(row => [row.scope, row.ready]), [['o2o+at', true], [`group:${workRoom}`, true]])
  const ordinary = (conversationId: string, messageId: string) => fp.spawns[1]!.sink.onStdoutLine(JSON.stringify({
    type: EVENT_KEYS.group, subscribe_id: 'g', conversation_id: conversationId, message_id: messageId, create_time: T0, sender_open_dingtalk_id: 'ou-robot-0001', content: '上线通知',
  }))
  const next = async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    const [event] = ctx.emitted.splice(0)
    return event ? [event.attention, event.origin.coordinates.listed] : undefined
  }
  ordinary(alertRoom, 'm-alert')
  assert.equal(await next(), undefined, 'an unlisted group on the group process is rejected')
  ordinary(workRoom, 'm-work')
  assert.deepEqual(await next(), ['direct', true])
  fp.spawns[0]!.sink.onStdoutLine(JSON.stringify({ type: EVENT_KEYS.at, subscribe_id: 'a', conversation_id: alertRoom, message_id: 'm-at', create_time: T0,
    sender_open_dingtalk_id: 'ou-bob-0001', content: '@我 请看这条' }))
  assert.deepEqual(await next(), ['direct', undefined])
  await instance.stop()
})

test('a group named in listen.groups is a listed group too: its ordinary messages enter Vega', async t => {
  const fp = fakePorts({ spawn({ sink, args }) { sink.onStderrLine(`[event] ready event_key=${args[2]} bus_pid=1 subscribe_id=g`) } })
  const ctx = runtime(envOf(fp))
  const instance = connector(fp, { config: { ...DEFAULT_CONFIG, corpId: CORP, accountId: ACCOUNT, dwsBinary: '/fake/dws',
    listen: { o2o: false, atMe: false, groups: ['cid-work-room'], liveOnly: true } } })
  t.after(() => instance.stop())
  await instance.start(ctx)
  const line = (conversationId: string, messageId: string) => fp.spawns[0]!.sink.onStdoutLine(JSON.stringify({
    type: EVENT_KEYS.group, subscribe_id: 'g', conversation_id: conversationId, message_id: messageId, create_time: T0, sender_open_dingtalk_id: 'ou-bob-0001', content: '发布包已经就绪',
  }))
  line('cid-other-room', 'm-other')
  line('cid-work-room', 'm-1')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(ctx.emitted.map(event => [event.id, event.attention, event.origin.eventType, event.origin.coordinates.rule, event.origin.coordinates.listed]),
    [['m-1', 'direct', EVENT_KEYS.group, 'group', true]])
  await instance.stop()
})

test('start is a no-op for an already aborted signal', async () => {
  const fp = fakePorts()
  const env = envOf(fp)
  const abort = new AbortController()
  abort.abort()
  const instance = connector(fp)
  await instance.start(runtime(env, { signal: abort.signal }))
  assert.equal(fp.spawns.length, 0)
})

test('loadThreadContext reads the messages before the newest event, oldest first', async () => {
  const fp = fakePorts({ runScript: [() => ok({ success: true, result: [
    { messageId: 'm3', conversationId: CID, createTime: T0 + 3_000, sender: 'Alice', senderOpenDingTalkId: 'ou-alice-0001', content: 'third' },
    { messageId: 'm2', conversationId: CID, createTime: T0 + 2_000, sender: 'Me', senderOpenDingTalkId: SELF_OPEN, content: 'second', isSelf: true },
    { messageId: 'm1', conversationId: CID, createTime: T0 + 1_000, sender: 'Alice', senderOpenDingTalkId: 'ou-alice-0001', content: 'first' },
    { openMessageId: 'not-a-time', createTime: 'yesterday' },
  ] })] })
  const env = envOf(fp)
  const instance = connector(fp, { selfOpenId: () => SELF_OPEN })
  const newest = toVegaEvent({ source: 'dingtalk', eventId: 'e', messageId: 'm4', conversationId: CID, chatType: 'o2o', senderId: 'ou-alice-0001', isSelf: false, sentAt: T0 + 4_000, text: 'fourth', rule: 'o2o' }, PROFILE)
  const items = await instance.loadThreadContext([newest], env)
  assert.deepEqual(items.map(item => [item.id, item.author, item.isSelf]), [['m1', 'Alice', false], ['m2', 'Me', true], ['m3', 'Alice', false]])
  assert.deepEqual(fp.runs[0].args.slice(0, 3), ['chat', 'message', 'list'])
  assert.ok(fp.runs[0].args.includes('--open-dingtalk-id') && fp.runs[0].args.includes('ou-alice-0001'))
  // No dingtalk event in the batch, a failing CLI call or an unreadable payload all yield no context.
  assert.deepEqual(await instance.loadThreadContext([], env), [])
  fp.runs.length = 0
  const broken = fakePorts({ runScript: [() => ({ code: 1, stdout: '', stderr: 'boom' }), () => ({ code: 0, stdout: 'not json', stderr: '' })] })
  const other = connector(broken)
  assert.deepEqual(await other.loadThreadContext([newest], envOf(broken)), [], 'non-zero exit')
  assert.deepEqual(await other.loadThreadContext([newest], envOf(broken)), [], 'unreadable payload')
  assert.deepEqual(historyRows({ success: false, result: [] }), undefined)
  assert.deepEqual(historyRows({ result: { result: [{ a: 1 }, null] } }), [{ a: 1 }])
  assert.equal(toThreadItem({ createTime: T0 }), undefined)
})

test('observeOutbound registers one outbound_message binding after read-back verification and learns the self id', async () => {
  const steps = [
    () => ok({ openTaskId: TASK, sendStatus: 'SUCCESS', openMessageId: OUT, openConversationId: CID, retryable: false }),
    () => ok({ messages: [{ messageId: OUT, openMessageId: OUT, conversationId: CID, openConversationId: CID, createTime: '2026-12-19 10:00:00', text: 'Please review the demo', sender: 'Me', senderOpenDingTalkId: SELF_OPEN, isSelf: true, senderUserId: ACCOUNT }] }),
    () => ok({ conversationInfo: { openConversationId: CID, singleChat: true, title: 'Alice' } }),
  ]
  const fp = fakePorts({ runScript: steps })
  const env = envOf(fp)
  const instance = connector(fp)
  const call: ObservedToolExecution = {
    sessionId: 'sess-demo-a', toolName: 'Bash', exitCode: 0, ownerTurn: true,
    command: `dws chat message send --open-dingtalk-id ou-alice-0001 --content "Please review" --profile ${PROFILE} --format json`,
    stdout: JSON.stringify({ ok: true, outcome: 'pending', data: { success: true, result: { openTaskId: TASK } } }),
    stderr: '',
    at: T0 + 2 * 60_000,
  }
  assert.deepEqual(await instance.observeOutbound(call, env), [{
    connector: 'dingtalk', kind: 'outbound_message', key: OUT, partition: PROFILE, threadId: CID, peer: 'Alice',
    summary: 'Please review the demo', createdAt: T0, expiresAt: T0 + DAY_MS,
    extra: { chatType: 'o2o' },
  }])
  assert.equal(instance.selfOpenId(), SELF_OPEN)
  // Unrelated, failed or unverifiable receipts produce no binding and never throw.
  assert.deepEqual(await instance.observeOutbound({ ...call, command: 'ls -la' }, env), [])
  // Background turns, other tools and runs without an owner flag never create bindings.
  assert.deepEqual(await instance.observeOutbound({ ...call, ownerTurn: false }, env), [])
  assert.deepEqual(await instance.observeOutbound({ ...call, ownerTurn: undefined }, env), [])
  assert.deepEqual(await instance.observeOutbound({ ...call, toolName: 'Read' }, env), [])
  const failing = fakePorts()
  assert.deepEqual(await connector(failing).observeOutbound({ ...call, exitCode: 1 }, envOf(failing)), [])
  assert.deepEqual(await connector(fakePorts()).observeOutbound({ ...call, command: 'dws chat message send --open-dingtalk-id ou-alice-0001 --content "x" --profile ' + PROFILE + ' --format json' }, envOf(fakePorts())), [])
})

test('a direct-chat message of an ignored sender is dropped at the connector; the same sender in a listed group and a look-alike name are not', async t => {
  const room = 'cid-ops-room'
  const fp = fakePorts({ spawn({ sink, args }) {
    // The direct channel is one subscription for the @me and the one-to-one rules; the group whitelist has its own process.
    if (args.includes(EVENT_KEYS.o2o)) {
      sink.onStderrLine(`[event] subscription event_key=${EVENT_KEYS.at} subscribe_id=a`)
      sink.onStderrLine(`[event] subscription event_key=${EVENT_KEYS.o2o} subscribe_id=b`)
      sink.onStderrLine('[event] ready event_count=2 bus_pid=1')
    } else sink.onStderrLine(`[event] ready event_key=${args[2]} bus_pid=1 subscribe_id=g`)
  } })
  const env = envOf(fp)
  const ctx = runtime(env)
  // The setting is what the connection panel stores: display names and ids, with the spacing of the input.
  const instance = connector(fp, { config: { ...DEFAULT_CONFIG, corpId: CORP, accountId: ACCOUNT, dwsBinary: '/fake/dws',
    listen: { o2o: true, atMe: true, groups: [room], liveOnly: true, ignoreSenders: [' 课代表泡泡 ', 'ou-bot-0002', '课代表泡泡'] } } })
  t.after(() => instance.stop())
  await instance.start(ctx)
  const settle = async () => { await new Promise<void>(resolve => setImmediate(resolve)); return ctx.emitted.splice(0) }
  const direct = (sender: string, senderId: string, messageId: string) => fp.spawns[0]!.sink.onStdoutLine(JSON.stringify({
    type: EVENT_KEYS.o2o, subscribe_id: 'b', conversation_id: CID, message_id: messageId, create_time: T0, sender_open_dingtalk_id: senderId, sender, content: '服务商报价已返回',
  }))
  direct('课代表泡泡', 'ou-bot-0001', 'm-card-1')
  assert.equal((await settle()).length, 0, 'the price card of an ignored sender never reaches the sink')
  direct('报价助手', 'ou-bot-0002', 'm-card-2')
  assert.equal((await settle()).length, 0, 'a sender listed by id only is dropped as well')
  direct('课代表泡泡\u3000', 'ou-bot-0003', 'm-card-3')
  assert.equal((await settle()).length, 0, 'the name is normalized before the lookup')
  direct('课代表 泡泡', 'ou-bot-0009', 'm-lookalike')
  const [lookAlike] = await settle()
  assert.equal(lookAlike?.id, 'm-lookalike', 'a look-alike name is another sender: its message goes on')
  direct('Alice', 'ou-alice-0001', 'm-alice')
  assert.equal((await settle())[0]?.id, 'm-alice', 'the listener is intact: an ordinary direct chat goes on')
  fp.spawns[1]!.sink.onStdoutLine(JSON.stringify({ type: EVENT_KEYS.group, subscribe_id: 'g', conversation_id: room, message_id: 'm-group', create_time: T0,
    sender_open_dingtalk_id: 'ou-bot-0001', sender: '课代表泡泡', content: '上线通知' }))
  assert.equal((await settle())[0]?.id, 'm-group', 'the same sender in a listed group is not touched')
  assert.deepEqual(instance.listeners().map(row => [row.scope, row.ready]), [['o2o+at', true], [`group:${room}`, true]])
  assert.equal(env.logs.filter(line => line.includes('ignored sender was dropped')).length, 3, 'each drop leaves one line, without the text of the message')
})
