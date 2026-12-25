import test from 'node:test'
import assert from 'node:assert/strict'
import {
  conversationInfoArgs, isValidId, messageListArgs, mgetArgs, profileId, profileListArgs,
  sendStatusArgs, userSearchArgs,
} from '../../src/dingtalk/args.js'

const P = 'corp-demo:user-me'

test('ID 校验：拒绝空值、- 开头、空白、逗号、双引号、控制与格式字符、占位词、超长', () => {
  for (const bad of ['', ' ', '-x', 'a b', 'a,b', 'a"b', 'null', 'none', 'undefined', 'a\u200bb', 'a\u0000b', 'x'.repeat(2049), 42, null, undefined]) {
    assert.equal(isValidId(bad), false, JSON.stringify(bad))
  }
  for (const good of ['cid-abc', '00123', 'ou_abc-DEF.ghi', 'ding1234', 'a:b']) assert.equal(isValidId(good), true, good)
})

test('profile 标识：corpId 与 userId 都不能含冒号，且必须是合法 ID', () => {
  assert.equal(profileId('corp-demo', 'user-me'), P)
  assert.equal(profileId('corp:x', 'user'), undefined)
  assert.equal(profileId('corp', '-user'), undefined)
  assert.equal(profileId('corp', ''), undefined)
})

test('生成的 argv 永远是独立参数，主名写法，末尾统一 --profile 与 --format json', () => {
  assert.deepEqual(sendStatusArgs('task-0001', P), ['chat', 'message', 'query-send-status', '--open-task-id', 'task-0001', '--profile', P, '--format', 'json'])
  assert.deepEqual(mgetArgs('mid-0001', P), ['chat', '+messages-mget', '--msg-ids', 'mid-0001', '--no-reactions', '--profile', P, '--format', 'json'])
  assert.deepEqual(conversationInfoArgs({ group: 'cid-group-orchard' }, P), ['chat', 'conversation-info', '--conversation-id', 'cid-group-orchard', '--profile', P, '--format', 'json'])
  assert.deepEqual(conversationInfoArgs({ openDingtalkId: 'ou-alice-0001' }, P), ['chat', 'conversation-info', '--open-dingtalk-id', 'ou-alice-0001', '--profile', P, '--format', 'json'])
  assert.deepEqual(conversationInfoArgs({ user: 'user-alice' }, P), ['chat', 'conversation-info', '--user', 'user-alice', '--profile', P, '--format', 'json'])
  assert.deepEqual(profileListArgs(), ['profile', 'list', '--format', 'json'])
  assert.deepEqual(userSearchArgs('张三', P), ['contact', 'user', 'search', '--query', '张三', '--profile', P, '--format', 'json'])
})

test('message list：按北京时间墙钟传 --time，群用 --conversation-id，单聊用 --open-dingtalk-id', () => {
  const t = Date.UTC(2026, 11, 19, 2, 0, 0)
  assert.deepEqual(messageListArgs({ group: 'cid-group-orchard' }, t, 'newer', 50, P),
    ['chat', 'message', 'list', '--conversation-id', 'cid-group-orchard', '--time', '2026-12-19 10:00:00', '--direction', 'newer', '--limit', '50', '--profile', P, '--format', 'json'])
  assert.deepEqual(messageListArgs({ openDingtalkId: 'ou-alice-0001' }, t, 'older', 11, P).slice(0, 5),
    ['chat', 'message', 'list', '--open-dingtalk-id', 'ou-alice-0001'])
})

test('任何不可信 ID 进入 argv 前都会被拒绝（不会拼出可被 shell 或 CSV 解释的参数）', () => {
  const evil = 'cid --dry-run'
  assert.throws(() => sendStatusArgs(evil, P), /INVALID/)
  assert.throws(() => mgetArgs('a,b', P), /INVALID/)
  assert.throws(() => conversationInfoArgs({ group: '-x' }, P), /INVALID/)
  assert.throws(() => messageListArgs({ openDingtalkId: 'x y' }, Date.now(), 'newer', 10, P), /INVALID/)
  assert.throws(() => userSearchArgs('-rf', P), /INVALID/)
  assert.throws(() => sendStatusArgs('ok', 'corp:x:user'), /INVALID/)
  assert.throws(() => messageListArgs({ group: 'ok' }, Date.now(), 'sideways' as 'newer', 10, P), /INVALID/)
  assert.throws(() => messageListArgs({ group: 'ok' }, Date.now(), 'newer', 0, P), /INVALID/)
})
