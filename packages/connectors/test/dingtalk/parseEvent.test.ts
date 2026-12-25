import test from 'node:test'
import assert from 'node:assert/strict'
import { parseEventLine } from '../../src/dingtalk/parseEvent.js'
import type { EventContext } from '../../src/dingtalk/parseEvent.js'

const T = Date.UTC(2026, 11, 19, 2, 1, 2) // 北京时间 2026-12-19 10:01:02

function ctx(overrides: Partial<EventContext> = {}): EventContext {
  return { corpId: 'corp-demo', rule: 'o2o', ...overrides }
}

function line(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'user_im_message_receive_o2o_all', event_id: 'evt-0001', subscribe_id: 'sub-01', message_id: 'mid-in-0001',
    conversation_id: 'cid-o2o-alice', sender: 'Alice', sender_open_dingtalk_id: 'ou-alice-0001',
    create_time: '2026-12-19 10:01:02', content: '演示改到周五可以吗？', ...overrides,
  })
}

test('合法单聊事件：字段映射、北京时间解析、规则标注为 o2o', () => {
  const out = parseEventLine(line(), ctx())
  assert.ok('event' in out)
  assert.deepEqual(out.event, {
    source: 'dingtalk', eventId: 'evt-0001', messageId: 'mid-in-0001', conversationId: 'cid-o2o-alice',
    chatType: 'o2o', senderId: 'ou-alice-0001', senderName: 'Alice', isSelf: false,
    sentAt: T, text: '演示改到周五可以吗？', rule: 'o2o',
  })
})

test('事件类型必须与进程规划的规则一致；群进程只接受绑定群；subscribe_id 必须匹配', () => {
  assert.deepEqual(parseEventLine(line({ type: 'user_im_message_receive_at' }), ctx()), { skipped: 'type' })
  const subs = new Map([['user_im_message_receive_group', 'sub-g']])
  const group = { type: 'user_im_message_receive_group', subscribe_id: 'sub-g', conversation_id: 'cid-group-orchard' }
  assert.ok('event' in parseEventLine(line(group), ctx({ rule: 'group', groupId: 'cid-group-orchard', subscriptions: subs })))
  assert.deepEqual(parseEventLine(line(group), ctx({ rule: 'group', groupId: 'cid-group-other', subscriptions: subs })), { skipped: 'conversation' })
  assert.deepEqual(parseEventLine(line({ ...group, subscribe_id: 'sub-other' }), ctx({ rule: 'group', groupId: 'cid-group-orchard', subscriptions: subs })), { skipped: 'subscribe' })
  // @我 事件来自任意群，chatType 为 group
  const at = parseEventLine(line({ type: 'user_im_message_receive_at' }), ctx({ rule: 'at' }))
  assert.ok('event' in at && at.event.chatType === 'group' && at.event.rule === 'at')
})

test('@全体成员的 @我 事件无法判断是否 @本人 → 跳过；群普通消息不受影响', () => {
  for (const flag of ['at_all', 'atAll', 'is_at_all']) {
    assert.deepEqual(parseEventLine(line({ type: 'user_im_message_receive_at', [flag]: true }), ctx({ rule: 'at' })), { skipped: 'at-all' })
  }
  assert.ok('event' in parseEventLine(line({ type: 'user_im_message_receive_group', at_all: true, conversation_id: 'cid-group-orchard' }),
    ctx({ rule: 'group', groupId: 'cid-group-orchard' })))
})

test('跨组织事件跳过', () => {
  assert.deepEqual(parseEventLine(line({ corp_id: 'corp-other' }), ctx()), { skipped: 'corp' })
  assert.ok('event' in parseEventLine(line({ corp_id: 'corp-demo' }), ctx()))
})

test('机器人与撤回不打断解析，而是带标记进入 ingest 由其按原因忽略', () => {
  const bot = parseEventLine(line({ isRobot: true }), ctx())
  assert.ok('event' in bot && bot.event.isRobot === true)
  const bot2 = parseEventLine(line({ senderType: 'robot' }), ctx())
  assert.ok('event' in bot2 && bot2.event.isRobot === true)
  for (const flag of ['recalled', 'isRecalled', 'isDeleted', 'revoked']) {
    const r = parseEventLine(line({ [flag]: true }), ctx())
    assert.ok('event' in r && r.event.recalled === true, flag)
  }
})

test('本人：学到本人开放 ID 后过滤；未学到时不过滤（DWS 自己发的消息通常不会作为事件回来）', () => {
  const learned = parseEventLine(line(), ctx({ selfOpenId: 'ou-alice-0001' }))
  assert.ok('event' in learned && learned.event.isSelf === true)
  const other = parseEventLine(line(), ctx({ selfOpenId: 'ou-self-9999' }))
  assert.ok('event' in other && other.event.isSelf === false)
  const unknown = parseEventLine(line(), ctx())
  assert.ok('event' in unknown && unknown.event.isSelf === false)
})

test('标识校验：缺发言人开放 ID、ID 含空白、驼峰字段与下划线字段冲突、非法 JSON 一律跳过', () => {
  assert.deepEqual(parseEventLine(line({ sender_open_dingtalk_id: undefined }), ctx()), { skipped: 'ids' })
  assert.deepEqual(parseEventLine(line({ message_id: 'a b' }), ctx()), { skipped: 'ids' })
  assert.deepEqual(parseEventLine(line({ conversationId: 'cid-other' }), ctx()), { skipped: 'ids' })
  assert.deepEqual(parseEventLine(line({ messageId: 'mid-other' }), ctx()), { skipped: 'ids' })
  assert.deepEqual(parseEventLine('not json', ctx()), { skipped: 'invalid-json' })
  assert.deepEqual(parseEventLine('[1,2]', ctx()), { skipped: 'invalid-json' })
  assert.deepEqual(parseEventLine('null', ctx()), { skipped: 'invalid-json' })
  assert.deepEqual(parseEventLine('', ctx()), { skipped: 'invalid-json' })
})

test('时间：create_time 无法识别时跳过；缺失时回退到 event_time / timestamp 毫秒值', () => {
  assert.deepEqual(parseEventLine(line({ create_time: '昨天' }), ctx()), { skipped: 'time' })
  const viaEventTime = parseEventLine(line({ create_time: undefined, event_time: T }), ctx())
  assert.ok('event' in viaEventTime && viaEventTime.event.sentAt === T)
  const viaTimestamp = parseEventLine(line({ create_time: undefined, event_time: undefined, timestamp: T }), ctx())
  assert.ok('event' in viaTimestamp && viaTimestamp.event.sentAt === T)
  assert.deepEqual(parseEventLine(line({ create_time: undefined, event_time: undefined, timestamp: undefined }), ctx()), { skipped: 'time' })
})

const QT = Date.UTC(2026, 11, 19, 1, 30, 0) // 北京时间 2026-12-19 09:30:00

test('引用：同会话有效引用带出；跨会话、已撤回、缺 ID、reply 类型无引用都判冲突并跳过', () => {
  const quote = { message_id: 'mid-out-0001', conversation_id: 'cid-o2o-alice', sender: 'Me', sender_open_dingtalk_id: 'ou-self-0001',
    create_time: '2026-12-19 09:30:00', content: '请帮忙看下演示时间' }
  const ok = parseEventLine(line({ quoted_message: quote, messageType: 'reply' }), ctx())
  assert.ok('event' in ok)
  assert.deepEqual(ok.event.quote, { messageId: 'mid-out-0001', conversationId: 'cid-o2o-alice', senderId: 'ou-self-0001', text: '请帮忙看下演示时间', sentAt: QT })
  assert.deepEqual(parseEventLine(line({ quoted_message: { ...quote, conversation_id: 'cid-other' } }), ctx()), { skipped: 'quote-conflict' })
  assert.deepEqual(parseEventLine(line({ quoted_message: { ...quote, isRecalled: true } }), ctx()), { skipped: 'quote-conflict' })
  assert.deepEqual(parseEventLine(line({ quoted_message: { ...quote, message_id: 'mid-in-0001' } }), ctx()), { skipped: 'quote-conflict' })
  assert.deepEqual(parseEventLine(line({ messageType: 'reply' }), ctx()), { skipped: 'quote-conflict' })
  // 引用正文是媒体描述（含下载定位信息）时不带出正文
  const media = parseEventLine(line({ quoted_message: { ...quote, content: '[图片消息](mediaId=@abc)' } }), ctx())
  assert.ok('event' in media && media.event.quote && media.event.quote.text === undefined)
})

test('合并转发的子消息不展开；解析器对任意输入不抛异常', () => {
  const fwd = parseEventLine(line({ forward_messages: [{ message_id: 'f1', content: 'x', conversation_id: 'cid-o2o-alice' }] }), ctx())
  assert.ok('event' in fwd && fwd.event.text === '演示改到周五可以吗？')
  for (const nasty of ['{"type":', '{"type":1}', '{"quoted_message":5}', '{"content":{"a":1}}', '{"sender_open_dingtalk_id":123}', '\u0000', '{}']) {
    assert.doesNotThrow(() => parseEventLine(nasty, ctx()))
  }
})
