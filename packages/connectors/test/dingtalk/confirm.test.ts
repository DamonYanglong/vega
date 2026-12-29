import test from 'node:test'
import assert from 'node:assert/strict'
import type { ConfirmDeps, ConfirmInput } from '../../src/dingtalk/confirm.js'
import { confirmOutbound } from '../../src/dingtalk/confirm.js'
import { parseDwsSend, parseScriptedDwsSend } from '../../src/dingtalk/parseCommand.js'
import type { RecordedRun } from '../support/helpers.js'
import { ACCOUNT, CORP, PROFILE, SECRET, SELF_OPEN, fakePorts, ok } from '../support/helpers.js'
import type { Artifact } from '../../src/shared/sourceContracts.js'
import type { RunResult } from '@vega/core'

const T0 = Date.UTC(2026, 11, 19, 2, 0, 0) // 北京时间 2026-12-19 10:00:00，出站消息的 createTime
const DAY = 24 * 3600_000
const TASK = 'task-0001'
const OUT = 'mid-out-0001'
const CID = 'cid-o2o-alice'
const GCID = 'cid-group-orchard'

type Step = (call: RecordedRun) => RunResult
const when = (predicate: (args: string[]) => boolean, result: RunResult): Step => call => (predicate(call.args) ? result : { code: 99, stdout: '', stderr: 'unexpected call: ' + call.args.join(' ') })
const sendStatus = (o: Record<string, unknown> = {}) => ok({ openTaskId: TASK, sendStatus: 'SUCCESS', openMessageId: OUT, openConversationId: CID, retryable: false, ...o })
const detail = (o: Record<string, unknown> = {}) => ok({
  messages: [{ messageId: OUT, openMessageId: OUT, conversationId: CID, openConversationId: CID, createTime: '2026-12-19 10:00:00',
    text: '请帮忙看下演示时间', sender: 'Me', senderOpenDingTalkId: SELF_OPEN, isSelf: true, senderUserId: ACCOUNT, ...o }],
})
const convInfo = (cid: string, singleChat: boolean, o: Record<string, unknown> = {}) => ok({ conversationInfo: { openConversationId: cid, singleChat, title: 'Alice', ...o } })
const profileList = (current: string) => ({ code: 0, stdout: JSON.stringify({ success: true, currentProfile: current, profiles: [{ profile: current, corpId: CORP, userId: ACCOUNT, userName: 'Me', status: 'active', isCurrent: true }] }), stderr: '' })

function deps(steps: Step[], overrides: Partial<ConfirmDeps> = {}): { deps: ConfirmDeps; fp: ReturnType<typeof fakePorts>; sleeps: number[] } {
  const sleeps: number[] = []
  const fp = fakePorts({ runScript: steps })
  return {
    fp, sleeps,
    deps: {
      ports: fp.ports, config: { corpId: CORP, accountId: ACCOUNT, artifactTtlMs: DAY }, observedAt: T0 + 2 * 60_000,
      sleep: async ms => { sleeps.push(ms) }, ...overrides,
    },
  }
}

function input(command: string, stdout = JSON.stringify({ ok: true, outcome: 'pending', data: { success: true, result: { openTaskId: TASK } } }), exitCode: number | null = 0): ConfirmInput {
  const parsed = parseDwsSend(command)
  if (parsed.kind !== 'send' && parsed.kind !== 'reply') throw new Error('fixture command must parse: ' + command)
  return { sessionId: 'sess-demo-a', parsed, stdout, exitCode }
}

const SEND_USER = `dws chat message send --user user-alice --content "请验收" --profile ${PROFILE} --format json`
const SEND_OPEN = `dws chat message send --open-dingtalk-id ou-alice-0001 --content "请验收" --profile ${PROFILE} --format json`
const SEND_GROUP = `dws chat message send --conversation-id ${GCID} --content "请验收" --profile ${PROFILE} --format json`
const REPLY = `dws chat message reply --conversation-id ${CID} --ref-msg-id mid-cited-0001 --ref-sender ou-alice-0001 --content "收到" --profile ${PROFILE} --format json`

test('send --user：send-status → mget 核对本人 → conversation-info 判单聊 → 按姓名检索对端开放 ID → 登记 o2o 凭据并学到本人开放 ID', async () => {
  const { deps: d, fp } = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail()),
    when(a => a[1] === 'conversation-info' && a[2] === '--conversation-id', convInfo(CID, true, { title: ' \u202e ' })),
    when(a => a[1] === 'conversation-info' && a[2] === '--user', convInfo(CID, true)),
    when(a => a[0] === 'contact', ok([{ userId: 'user-alice', openDingTalkId: 'ou-alice-0001', name: 'Alice' }, { userId: 'user-other', openDingTalkId: 'ou-other', name: 'Alice' }])),
  ])
  const out = await confirmOutbound(d, input(SEND_USER))
  const expected: Artifact = { id: OUT, ownerProfile: PROFILE, sessionId: 'sess-demo-a', source: 'dingtalk', chatType: 'o2o', conversationId: CID, peerId: 'ou-alice-0001',
    sentAt: T0, expiresAt: T0 + DAY, state: 'open', replyCount: 0 }
  assert.deepEqual(out, { kind: 'artifact', artifact: { ...expected, peerName: 'Alice', outboundSummary: '请帮忙看下演示时间' }, selfOpenId: SELF_OPEN })
  assert.deepEqual(fp.runs.map(r => r.args.slice(0, 3)), [['chat', 'message', 'query-send-status'], ['chat', '+messages-mget', '--msg-ids'], ['chat', 'conversation-info', '--conversation-id'], ['chat', 'conversation-info', '--user'], ['contact', 'user', 'search']])
  assert.ok(fp.runs.every(r => r.args.includes('--profile') && r.args.includes(PROFILE) && r.args.includes('json')))
})

test('send --open-dingtalk-id：对端开放 ID 直接取命令参数；send --conversation-id 落在真实群 → 群凭据无 peerId', async () => {
  const a = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail()),
    when(a => a[2] === '--conversation-id', convInfo(CID, true)),
  ])
  const outA = await confirmOutbound(a.deps, input(SEND_OPEN))
  assert.ok(outA.kind === 'artifact' && outA.artifact.chatType === 'o2o' && outA.artifact.peerId === 'ou-alice-0001')
  assert.equal(a.fp.runs.length, 3, '单聊已有对端开放 ID，不再查通讯录')

  const b = deps([
    when(a => a[2] === 'query-send-status', sendStatus({ openConversationId: GCID })),
    when(a => a[1] === '+messages-mget', detail({ conversationId: GCID, openConversationId: GCID })),
    when(a => a[2] === '--conversation-id', convInfo(GCID, false, { title: '验收群' })),
  ])
  const outB = await confirmOutbound(b.deps, input(SEND_GROUP))
  assert.deepEqual(outB, { kind: 'artifact', artifact: { id: OUT, sessionId: 'sess-demo-a', source: 'dingtalk', chatType: 'group', conversationId: GCID, groupId: GCID,
    ownerProfile: PROFILE, peerName: '验收群', outboundSummary: '请帮忙看下演示时间',
    sentAt: T0, expiresAt: T0 + DAY, state: 'open', replyCount: 0 }, selfOpenId: SELF_OPEN })
  assert.equal(b.fp.runs.length, 3)
})

test('核实后的标题或正文不是有效字符串时不存展示字段，不回退到命令内容', async () => {
  for (const empty of [undefined, 123, {}, '\u202e  \n后文']) {
    const { deps: d } = deps([() => sendStatus(), () => detail({ text: empty }), () => convInfo(CID, true, { title: empty })])
    const out = await confirmOutbound(d, input(SEND_OPEN))
    assert.ok(out.kind === 'artifact')
    assert.equal('peerName' in out.artifact, false)
    assert.equal('outboundSummary' in out.artifact, false)
  }
})

test('reply：--group 可能是单聊会话；核对被引消息原作者，对端取 ref-sender 并核实其确为单聊', async () => {
  const { deps: d, fp } = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget' && a[3] === OUT, detail({ quotedMessage: { messageId: 'mid-cited-0001', conversationId: CID, senderOpenDingTalkId: 'ou-alice-0001' } })),
    when(a => a[1] === '+messages-mget' && a[3] === 'mid-cited-0001', ok({ messages: [{ messageId: 'mid-cited-0001', conversationId: CID, createTime: '2026-12-19 09:00:00', senderOpenDingTalkId: 'ou-alice-0001', text: '演示改到周五可以吗？' }] })),
    when(a => a[2] === '--conversation-id', convInfo(CID, true)),
    when(a => a[2] === '--open-dingtalk-id', convInfo(CID, true)),
  ])
  const out = await confirmOutbound(d, input(REPLY))
  assert.ok(out.kind === 'artifact' && out.artifact.chatType === 'o2o' && out.artifact.peerId === 'ou-alice-0001')
  assert.deepEqual(fp.runs.map(r => r.args.slice(0, 3)), [['chat', 'message', 'query-send-status'], ['chat', '+messages-mget', '--msg-ids'], ['chat', '+messages-mget', '--msg-ids'], ['chat', 'conversation-info', '--conversation-id'], ['chat', 'conversation-info', '--open-dingtalk-id']])
})

test('send-status：PENDING 按 250ms·n 退避最多 3 次；一直 PENDING → deferred；查询出错 → deferred；明确失败 → ignored', async () => {
  const pendingStep = when(a => a[2] === 'query-send-status', sendStatus({ sendStatus: 'PENDING', retryable: true, openMessageId: undefined }))
  const pending = deps([pendingStep, pendingStep, pendingStep])
  assert.deepEqual(await confirmOutbound(pending.deps, input(SEND_OPEN)), { kind: 'deferred', reason: 'send-status-pending' })
  assert.equal(pending.fp.runs.length, 3)
  assert.deepEqual(pending.sleeps, [250, 500])

  const later = deps([
    when(a => a[2] === 'query-send-status', sendStatus({ sendStatus: 'PENDING', retryable: true, openMessageId: undefined })),
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail()),
    when(a => a[2] === '--conversation-id', convInfo(CID, true)),
  ])
  assert.ok((await confirmOutbound(later.deps, input(SEND_OPEN))).kind === 'artifact')

  const error = deps([when(a => a[2] === 'query-send-status', { code: 1, stdout: '', stderr: 'network' })])
  assert.deepEqual(await confirmOutbound(error.deps, input(SEND_OPEN)), { kind: 'deferred', reason: 'send-status-error' })

  const failed = deps([when(a => a[2] === 'query-send-status', sendStatus({ sendStatus: 'FAILED', retryable: false }))])
  assert.deepEqual(await confirmOutbound(failed.deps, input(SEND_OPEN)), { kind: 'ignored', reason: 'send-not-successful' })
  assert.equal(failed.fp.runs.length, 1)
})

test('回执：预演、两种错误形态、非零退出、不可解析的输出都不能登记', async () => {
  const dry = JSON.stringify({ ok: true, outcome: 'success', dry_run: true, data: { dry_run: true, executed: false } })
  assert.deepEqual(await confirmOutbound(deps([]).deps, input(SEND_OPEN, dry)), { kind: 'ignored', reason: 'dry-run-receipt' })
  const sendError = JSON.stringify({ ok: false, outcome: 'failure', error: { type: 'validation', subtype: 'require_one_of', exit_code: 3 } })
  assert.deepEqual(await confirmOutbound(deps([]).deps, input(SEND_OPEN, sendError, 3)), { kind: 'ignored', reason: 'send-failed:validation:3' })
  const replyError = JSON.stringify({ error: { category: 'internal', code: 5, message: 'x' } })
  assert.deepEqual(await confirmOutbound(deps([]).deps, input(REPLY, replyError, 5)), { kind: 'ignored', reason: 'send-failed:internal:5' })
  assert.deepEqual(await confirmOutbound(deps([]).deps, input(SEND_OPEN, '{"ok":true}', 1)), { kind: 'ignored', reason: 'send-failed:exit-1' })
  assert.deepEqual(await confirmOutbound(deps([]).deps, input(SEND_OPEN, '{"ok"', 0)), { kind: 'ignored', reason: 'receipt-unreadable' })
  assert.deepEqual(await confirmOutbound(deps([]).deps, input(`${SEND_OPEN} | /usr/bin/head -c 6`, '{"ok":t', 0)), { kind: 'ignored', reason: 'receipt-unreadable' })
  const missingTask = JSON.stringify({ ok: true, outcome: 'success', data: { success: true, result: { friendlyHint: 'ok' } } })
  assert.deepEqual(await confirmOutbound(deps([]).deps, input(SEND_OPEN, missingTask)), { kind: 'ignored', reason: 'receipt-unreadable' })
})

test('账号核对：显式 --profile 与监听账号不符 → 不登记且不调用 dws；未指定时用 dws 当前账号核对；profile list 失败 → deferred', async () => {
  const other = input(`dws chat message send --user user-alice --content "x" --profile corp-other:user-x --format json`)
  assert.deepEqual(await confirmOutbound(deps([]).deps, other), { kind: 'ignored', reason: 'profile-mismatch' })

  const noProfile = input('dws chat message send --user user-alice --content "x" --format json')
  const same = deps([
    when(a => a[0] === 'profile', profileList(PROFILE)),
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail()),
    when(a => a[2] === '--conversation-id', convInfo(CID, true)),
    when(a => a[2] === '--user', convInfo(CID, true)),
    when(a => a[0] === 'contact', ok([{ userId: 'user-alice', openDingTalkId: 'ou-alice-0001' }])),
  ])
  assert.ok((await confirmOutbound(same.deps, noProfile)).kind === 'artifact')
  assert.deepEqual(same.fp.runs[0].args, ['profile', 'list', '--format', 'json'])

  const differs = deps([when(a => a[0] === 'profile', profileList('corp-other:user-x'))])
  assert.deepEqual(await confirmOutbound(differs.deps, noProfile), { kind: 'ignored', reason: 'profile-mismatch' })
  assert.equal(differs.fp.runs.length, 1)

  const broken = deps([when(a => a[0] === 'profile', { code: 1, stdout: '', stderr: 'x' })])
  assert.deepEqual(await confirmOutbound(broken.deps, noProfile), { kind: 'deferred', reason: 'profile-unknown' })
})

test('出站详情核对：会话不一致、非本人、机器人、已撤回 → ignored；详情暂不可读 → deferred；时间离谱 → ignored', async () => {
  const run = (detailResult: RunResult, extra: Partial<ConfirmDeps> = {}) => deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detailResult),
    when(a => a[2] === '--conversation-id', convInfo(CID, true)),
  ], extra)
  assert.deepEqual(await confirmOutbound(run(detail({ conversationId: 'cid-other', openConversationId: 'cid-other' })).deps, input(SEND_OPEN)), { kind: 'ignored', reason: 'detail-mismatch' })
  assert.deepEqual(await confirmOutbound(run(detail({ isSelf: false, senderUserId: 'user-other', senderOpenDingTalkId: 'ou-other-0009' })).deps, input(SEND_OPEN)), { kind: 'ignored', reason: 'sender-mismatch' })
  assert.deepEqual(await confirmOutbound(run(detail({ isRobot: true })).deps, input(SEND_OPEN)), { kind: 'ignored', reason: 'detail-mismatch' })
  assert.deepEqual(await confirmOutbound(run(detail({ isRecalled: true })).deps, input(SEND_OPEN)), { kind: 'ignored', reason: 'detail-mismatch' })
  assert.deepEqual(await confirmOutbound(run(ok({ messages: [] })).deps, input(SEND_OPEN)), { kind: 'deferred', reason: 'detail-unverified' })
  assert.deepEqual(await confirmOutbound(run(ok({ success: false, messages: [{}] })).deps, input(SEND_OPEN)), { kind: 'deferred', reason: 'detail-unverified' })
  assert.deepEqual(await confirmOutbound(run(detail({ createTime: '2026-12-17 10:00:00' })).deps, input(SEND_OPEN)), { kind: 'ignored', reason: 'send-time-mismatch' })
  assert.deepEqual(await confirmOutbound(run(detail({ createTime: '2026-12-19 10:10:00' })).deps, input(SEND_OPEN)), { kind: 'ignored', reason: 'send-time-mismatch' })
})

test('本人开放 ID：已学到且与详情一致 → 通过；已学到但详情是别人 → ignored；无任何标记时从出站详情学习', async () => {
  const steps = () => [
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail({ isSelf: undefined, senderUserId: undefined })),
    when(a => a[2] === '--conversation-id', convInfo(CID, true)),
  ]
  const learned = await confirmOutbound(deps(steps(), { selfOpenId: SELF_OPEN }).deps, input(SEND_OPEN))
  assert.ok(learned.kind === 'artifact' && learned.selfOpenId === SELF_OPEN && learned.artifact.id === OUT)
  const stranger = await confirmOutbound(deps(steps(), { selfOpenId: 'ou-someone-else' }).deps, input(SEND_OPEN))
  assert.deepEqual(stranger, { kind: 'ignored', reason: 'sender-mismatch' })
  const first = await confirmOutbound(deps(steps()).deps, input(SEND_OPEN))
  assert.ok(first.kind === 'artifact' && first.selfOpenId === SELF_OPEN, '首次无任何标记：账号已核对，出站作者即本人，学习其开放 ID')
})

test('会话类型：按会话 id 发到了单聊且不是 reply → 按单聊登记、对端名取会话标题、不猜开放 ID；对 --user 发到了群 → ignored；conversation-info 读不到 singleChat → deferred', async () => {
  const single = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail()),
    when(a => a[2] === '--conversation-id', convInfo(CID, true)),
  ])
  const toSingle = await confirmOutbound(single.deps, input(SEND_GROUP.replace(GCID, CID)))
  assert.equal(toSingle.kind, 'artifact')
  if (toSingle.kind === 'artifact') {
    assert.equal(toSingle.artifact.chatType, 'o2o')
    assert.equal(toSingle.artifact.conversationId, CID)
    assert.equal(toSingle.artifact.peerName, 'Alice')
    assert.equal(toSingle.artifact.peerId, undefined)
  }

  const userInGroup = deps([
    when(a => a[2] === 'query-send-status', sendStatus({ openConversationId: GCID })),
    when(a => a[1] === '+messages-mget', detail({ conversationId: GCID, openConversationId: GCID })),
    when(a => a[2] === '--conversation-id', convInfo(GCID, false)),
  ])
  assert.deepEqual(await confirmOutbound(userInGroup.deps, input(SEND_USER)), { kind: 'ignored', reason: 'conversation-type-mismatch' })

  const unknown = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail()),
    when(a => a[2] === '--conversation-id', ok({ conversationInfo: { openConversationId: 'cid-other' } })),
  ])
  assert.deepEqual(await confirmOutbound(unknown.deps, input(SEND_OPEN)), { kind: 'deferred', reason: 'conversation-unknown' })
})

test('reply 的被引消息核对：原作者不是 ref-sender 或查不到 → ignored', async () => {
  const wrongAuthor = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget' && a[3] === OUT, detail({ quotedMessage: { messageId: 'mid-cited-0001', conversationId: CID, senderOpenDingTalkId: 'ou-alice-0001' } })),
    when(a => a[1] === '+messages-mget' && a[3] === 'mid-cited-0001', ok({ messages: [{ messageId: 'mid-cited-0001', conversationId: CID, senderOpenDingTalkId: 'ou-carol-0003', createTime: '2026-12-19 09:00:00' }] })),
  ])
  assert.deepEqual(await confirmOutbound(wrongAuthor.deps, input(REPLY)), { kind: 'ignored', reason: 'ref-unverified' })
  const missing = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget' && a[3] === OUT, detail({ quotedMessage: { messageId: 'mid-cited-0001', conversationId: CID, senderOpenDingTalkId: 'ou-alice-0001' } })),
    when(a => a[1] === '+messages-mget' && a[3] === 'mid-cited-0001', ok({ messages: [] })),
  ])
  assert.deepEqual(await confirmOutbound(missing.deps, input(REPLY)), { kind: 'ignored', reason: 'ref-unverified' })
  const noQuote = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail()),
  ])
  assert.deepEqual(await confirmOutbound(noQuote.deps, input(REPLY)), { kind: 'ignored', reason: 'ref-unverified' })
})

test('出站消息已超过凭据有效期 → ignored；dws 执行抛异常 → deferred；exitCode 为 null（被信号终止）但有成功回执也可登记', async () => {
  const old = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail({ createTime: '2026-12-17 09:59:00' })),
  ], { observedAt: T0 + 3 * DAY, maxSendAgeMs: 6 * DAY })
  assert.deepEqual(await confirmOutbound(old.deps, input(SEND_OPEN)), { kind: 'ignored', reason: 'artifact-expired' })

  const boom = fakePorts()
  boom.ports.run = async () => { throw new Error('spawn failed') }
  const out = await confirmOutbound({ ports: boom.ports, config: { corpId: CORP, accountId: ACCOUNT, artifactTtlMs: DAY }, observedAt: T0 }, input(SEND_OPEN))
  assert.deepEqual(out, { kind: 'deferred', reason: 'dws-error' })

  const signalled = deps([
    when(a => a[2] === 'query-send-status', sendStatus()),
    when(a => a[1] === '+messages-mget', detail()),
    when(a => a[2] === '--conversation-id', convInfo(CID, true)),
  ])
  assert.ok((await confirmOutbound(signalled.deps, input(SEND_OPEN, undefined, null))).kind === 'artifact')
})

test('mget 的 senderId 只能与已核实的本人标识交叉确认，不能依昵称、善意标记或冲突字段登记', async () => {
  const receipt = (extra = {}) => ({ code: 0, stderr: '', stdout: JSON.stringify({
    complete: true, messages: [{ messageId: OUT, conversationId: CID, createTime: T0, text: '演示', sender: '我',
      senderId: SELF_OPEN, ...extra }],
  }) })
  const run = (extra = {}, selfOpenId?: string) => deps([
    () => sendStatus(), () => receipt(extra), () => convInfo(CID, true),
  ], { selfOpenId }).deps
  const sent = await confirmOutbound(run({}, SELF_OPEN), input(SEND_OPEN))
  assert.ok(sent.kind === 'artifact' && sent.selfOpenId === SELF_OPEN)
  assert.notEqual((await confirmOutbound(run(), input(SEND_OPEN))).kind, 'artifact')
  for (const extra of [
    { senderId: 'other', isSelf: true }, { senderId: 'other', senderOpenDingTalkId: SELF_OPEN },
    { senderId: 'other', senderOpenDingTalkId: 'other', isSelf: true },
    { senderId: undefined, senderOpenDingTalkId: 'other', senderUserId: ACCOUNT },
  ]) assert.notEqual((await confirmOutbound(run(extra, SELF_OPEN), input(SEND_OPEN))).kind, 'artifact')
})

test('reply 的 mget 仅返回 senderId 时，必须两次回读同一会话，且原作者和指明的对端一致', async () => {
  const run = (senderId: string) => deps([
    () => sendStatus(),
    () => ok({ messages: [{ messageId: OUT, conversationId: CID, senderId: SELF_OPEN, createTime: T0,
      quotedMessage: { conversationId: CID, messageId: 'mid-cited-0001', sender: '同名', text: '时间定了吗？' } }] }),
    () => ok({ messages: [{ messageId: 'mid-cited-0001', conversationId: CID, senderId, sender: '同名' }] }),
    () => convInfo(CID, true), () => convInfo(CID, true),
  ], { selfOpenId: SELF_OPEN }).deps
  const a = await confirmOutbound(run('ou-alice-0001'), input(REPLY))
  assert.ok(a.kind === 'artifact' && a.artifact.peerId === 'ou-alice-0001')
  assert.notEqual((await confirmOutbound(run('other'), input(REPLY))).kind, 'artifact')
})

test('复合脚本发送（OUT=$(dws chat message send ... "$(cat /tmp/msg.txt)") + grep 过滤输出）：安全解包并按目标会话回读当次本人出站消息登记凭据', async () => {
  const script = [
    'OUT=$(dws chat message send --user user-alice --content "$(cat /tmp/ding-1000001/msg.txt)" --format json 2>&1)',
    'echo "$OUT" | grep -E \'"(success|outcome)"\' | head -8',
    'TASK=$(echo "$OUT" | grep -o \'"openTaskId": *"[^"]*"\' | head -1)',
    'dws chat message query-send-status --open-task-id "$TASK" --format json 2>&1 | grep -E \'"(sendStatus|errorMsg)"\'',
  ].join('\n')
  const parsed = parseScriptedDwsSend(script)
  assert.deepEqual(parsed, { kind: 'send', target: { type: 'user', value: 'user-alice' } })

  // 目标参数含命令替换、预演或多次 send 调用一律拒绝
  assert.equal(parseScriptedDwsSend('OUT=$(dws chat message send --user "$(whoami)" --content "x")'), undefined)
  assert.equal(parseScriptedDwsSend('OUT=$(dws chat message send --user user-alice --content "x" --dry-run)'), undefined)
  assert.equal(parseScriptedDwsSend('dws chat message send --user u1 --text a\ndws chat message send --user u2 --text b'), undefined)

  // stdout 被脚本过滤得只剩 sendStatus: SUCCESS，无 openTaskId / openMessageId → 按目标会话回读近 90 秒本人消息并 mget 核验
  const filteredStdout = '  "outcome": "pending",\n  "sendStatus": "SUCCESS"\n'
  const scripted = deps([
    when(a => a[0] === 'profile' && a[1] === 'list', profileList(PROFILE)),
    when(a => a[1] === 'conversation-info' && a[2] === '--user', convInfo(CID, true)),
    when(a => a[1] === 'message' && a[2] === 'list', detail()),
    when(a => a[1] === '+messages-mget' && a[3] === OUT, detail()),
    when(a => a[1] === 'conversation-info' && a[2] === '--conversation-id', convInfo(CID, true)),
    when(a => a[1] === 'conversation-info' && a[2] === '--user', convInfo(CID, true)),
    when(a => a[0] === 'contact' && a[1] === 'user', { code: 0, stderr: '', stdout: JSON.stringify({ result: [{ userId: 'user-alice', openDingTalkId: 'ou-alice-0001' }] }) }),
  ], { observedAt: T0 + 30_000, selfOpenId: SELF_OPEN })

  const confirmed = await confirmOutbound(scripted.deps, {
    sessionId: 'sess-scripted',
    parsed: parsed!,
    stdout: filteredStdout,
    exitCode: 0,
    scripted: true,
  })
  assert.equal(confirmed.kind, 'artifact')
  if (confirmed.kind === 'artifact') {
    assert.equal(confirmed.artifact.id, OUT)
    assert.equal(confirmed.artifact.peerId, 'ou-alice-0001')
    assert.equal(confirmed.artifact.peerName, 'Alice')
  }
})

test('复合脚本多行群发（含换行单引号 --content + 后置 python3 解析 + query-send-status）：准确解析群目标并用纯文本 openTaskId 核实登记群凭据', async () => {
  const groupCid = 'ciddLMfX3J1Em3tiaclKK8kAg=='
  const script = [
    `OUT=$(dws chat message send --conversation-id '${groupCid}' \\`,
    "  --at-open-dingtalk-ids 'ou-alice-0001' \\",
    "  --content '<@ou-alice-0001> 志远，功能已在 dev 环境验证通过，请看一下效果：",
    '',
    '- 标题已改为最新文案',
    '- 点击查看详情跳转到目标页面',
    '',
    "看完请告诉我是否符合预期，确认后我们安排上线。' \\",
    "  --title '运营群验证通知' \\",
    '  --format json 2>&1)',
    'echo "$OUT" | python3 -c \'import json,sys; print(json.load(sys.stdin))\'',
    'TASK=$(echo "$OUT" | python3 -c \'import json,sys; print((json.load(sys.stdin).get("data") or {}).get("result",{}).get("openTaskId",""))\' 2>/dev/null)',
    'if [ -n "$TASK" ]; then sleep 3; dws chat message query-send-status --open-task-id "$TASK" --format json 2>&1 | python3 -c \'import json,sys; print(sys.stdin.read())\'; fi',
  ].join('\n')

  const parsed = parseScriptedDwsSend(script)
  assert.deepEqual(parsed, { kind: 'send', target: { type: 'group', value: groupCid } })

  // 解释器内部间接包裹 dws chat message send 仍必须拒绝
  assert.equal(
    parseScriptedDwsSend(`python3 -c "import subprocess; subprocess.run(['dws','chat','message','send','--conversation-id','${groupCid}','--text','hi'])"`),
    undefined
  )

  // 脚本 stdout 经 python 打印为纯文本键值 openTaskId: ... / openMessageId: ...，仍能按 openTaskId 走权威 send-status + mget + conversation-info 登记群凭据
  const plainStdout = [
    'success: True | outcome: None',
    `openTaskId: ${TASK}`,
    `next: dws chat message query-send-status --open-task-id ${TASK}`,
    `sendStatus: SUCCESS | errorMsg: None | openMessageId: ${OUT}`,
  ].join('\n')
  const scripted = deps([
    when(a => a[0] === 'profile' && a[1] === 'list', profileList(PROFILE)),
    when(a => a[1] === 'message' && a[2] === 'query-send-status', sendStatus({ openConversationId: groupCid })),
    when(a => a[1] === '+messages-mget' && a[3] === OUT, detail({
      conversationId: groupCid,
      openConversationId: groupCid,
      text: '志远，功能已在 dev 环境验证通过，请看一下效果',
    })),
    when(a => a[1] === 'conversation-info' && a[2] === '--conversation-id', convInfo(groupCid, false, { title: '测试群机器人' })),
  ], { observedAt: T0 + 10_000, selfOpenId: SELF_OPEN })

  const confirmed = await confirmOutbound(scripted.deps, {
    sessionId: 'sess-group-script',
    parsed: parsed!,
    stdout: plainStdout,
    exitCode: 0,
    scripted: true,
  })
  assert.equal(confirmed.kind, 'artifact')
  if (confirmed.kind === 'artifact') {
    assert.equal(confirmed.artifact.chatType, 'group')
    assert.equal(confirmed.artifact.conversationId, groupCid)
    assert.equal(confirmed.artifact.id, OUT)
    assert.equal(confirmed.artifact.peerName, '测试群机器人')
  }
})

test('复合脚本前置 cat heredoc 准备消息文件后调用 dws chat message send 可登记单聊凭据；dws 行自身带 << 或未闭合 heredoc 仍拒绝', async () => {
  const heredocScript = [
    'D=/tmp/ding-1000001; mkdir -p $D',
    "cat > $D/msg-doc-permission.txt <<'EOF'",
    '志远，需要你帮忙开一个文档权限：',
    '',
    '用例生成服务的账号（周宁，工号 2046，KA 与效果广告 QA）需要读取产品文档《联盟agent单人消息通知》，用于生成测试用例。这份文档的所有者是你，麻烦给周宁开一下“可查看”权限，开好跟我说一声，谢谢！',
    'EOF',
    'OUT=$(dws chat message send --user 226713 --content "$(cat $D/msg-doc-permission.txt)" --format json 2>&1)',
    'echo "$OUT" | python3 -c \'import json,sys; d=json.load(sys.stdin); print("success:", d.get("success")); r=(d.get("data") or {}).get("result",{}); print("task:", r.get("openTaskId"))\'',
    'TASK=$(echo "$OUT" | python3 -c \'import json,sys; print((json.load(sys.stdin).get("data") or {}).get("result",{}).get("openTaskId",""))\' 2>/dev/null)',
    'if [ -n "$TASK" ]; then sleep 3; dws chat message query-send-status --open-task-id "$TASK" --format json 2>&1 | python3 -c \'import json,sys; d=json.load(sys.stdin); r=(d.get("data") or {}).get("result",{}); print("sendStatus:", r.get("sendStatus"), "| msgId:", r.get("openMessageId"))\'; fi',
  ].join('\n')

  const parsed = parseScriptedDwsSend(heredocScript)
  assert.deepEqual(parsed, { kind: 'send', target: { type: 'user', value: '226713' } })

  // dws 命令自身携带 heredoc / here-string 或前置 heredoc 未闭合时必须拒绝
  assert.equal(parseScriptedDwsSend('dws chat message send --user 226713 --content hi <<EOF\nbody\nEOF'), undefined)
  assert.equal(parseScriptedDwsSend('dws chat message send --user 226713 --content hi <<< "body"'), undefined)
  assert.equal(parseScriptedDwsSend("cat > /tmp/msg.txt <<'EOF'\nunclosed\ndws chat message send --user 226713 --content \"$(cat /tmp/msg.txt)\""), undefined)

  // 自定义打印标签（task: / msgId:）下仍能通过权威会话最近本人消息 + mget 登记单聊凭据，供后续引用“开了”直接命中
  const customStdout = [
    'success: True',
    `task: ${TASK}`,
    `sendStatus: SUCCESS | msgId: ${OUT}`,
  ].join('\n')
  const peerOpen = 'open-peer-hjz'
  const scripted = deps([
    when(a => a[0] === 'profile' && a[1] === 'list', profileList(PROFILE)),
    when(a => a[1] === 'conversation-info' && a[2] === '--user', convInfo(CID, true, { title: '陈志远' })),
    when(a => a[1] === 'message' && a[2] === 'list', detail({
      text: '志远，需要你帮忙开一个文档权限：用例生成服务的账号（周宁，工号 2046）需要读取产品文档《联盟agent单人消息通知》',
    })),
    when(a => a[1] === '+messages-mget' && a[3] === OUT, detail({
      text: '志远，需要你帮忙开一个文档权限：用例生成服务的账号（周宁，工号 2046）需要读取产品文档《联盟agent单人消息通知》',
    })),
    when(a => a[1] === 'conversation-info' && a[2] === '--conversation-id', convInfo(CID, true, { title: '陈志远' })),
    when(a => a[1] === 'conversation-info' && a[2] === '--user', convInfo(CID, true, { title: '陈志远' })),
    when(a => a[0] === 'contact' && a[1] === 'user', {
      code: 0,
      stderr: '',
      stdout: JSON.stringify({ result: [{ userId: '226713', openDingTalkId: peerOpen, name: '陈志远' }] }),
    }),
  ], { observedAt: T0 + 10_000, selfOpenId: SELF_OPEN })

  const confirmed = await confirmOutbound(scripted.deps, {
    sessionId: 'session-orion-02',
    parsed: parsed!,
    stdout: customStdout,
    exitCode: 0,
    scripted: true,
  })
  assert.equal(confirmed.kind, 'artifact')
  if (confirmed.kind === 'artifact') {
    assert.equal(confirmed.artifact.chatType, 'o2o')
    assert.equal(confirmed.artifact.id, OUT)
    assert.equal(confirmed.artifact.peerId, peerOpen)
  }
})

test('复合脚本把正文放进变量 heredoc（MSG=$(cat <<\'EOF\' … EOF) 再 --text "$MSG"）：tag 带不带引号都视为字面正文，按目标会话回读当次本人消息登记；目标用变量、正文变量未经 heredoc 赋值、两次 send、预演仍拒绝', async () => {
  const script = [
    "MSG=$(cat <<'EOF'",
    '重新审了一遍 d77769a2f，这次在本地跑了协议相关的单测，finance 17 个 + management 7 个全部通过。',
    '',
    '【已落实】',
    '- 站内信删干净了，代码里没有残留',
    'EOF',
    ')',
    `dws chat message send --conversation-id ${CID} --text "$MSG" --format json 2>&1`,
    `dws chat message list --conversation-id ${CID} --limit 5 --format json 2>&1 | head -3`,
  ].join('\n')
  // 严格解析器保持保守；脚本解析器解出目标会话，正文不进入结果
  assert.equal(parseDwsSend(script).kind, 'unparsed')
  assert.deepEqual(parseScriptedDwsSend(script), { kind: 'send', target: { type: 'group', value: CID } })
  assert.deepEqual(parseScriptedDwsSend(script.replace("<<'EOF'", '<<EOF')), { kind: 'send', target: { type: 'group', value: CID } })
  // 目标来自变量、正文变量没有 heredoc 赋值、两次 send、预演：一律拒绝
  assert.equal(parseScriptedDwsSend(script.replace(`--conversation-id ${CID}`, '--conversation-id "$CID"')), undefined)
  assert.equal(parseScriptedDwsSend(script.replace('"$MSG"', '"$BODY"')), undefined)
  assert.equal(parseScriptedDwsSend(script + `\ndws chat message send --conversation-id ${CID} --text "$MSG" --format json`), undefined)
  assert.equal(parseScriptedDwsSend(script.replace('--format json 2>&1', '--format json --dry-run')), undefined)
  // heredoc 与 dws 写在同一行仍拒绝
  assert.equal(parseScriptedDwsSend(`dws chat message send --conversation-id ${CID} --text "$(cat <<'EOF'\nx\nEOF\n)" --format json`), undefined)

  // stdout 被后续命令覆盖、无 openTaskId：按目标会话回读近 90 秒本人消息并 mget 核验
  const text = '重新审了一遍 d77769a2f，这次在本地跑了协议相关的单测，finance 17 个 + management 7 个全部通过。'
  const scripted = deps([
    when(a => a[0] === 'profile' && a[1] === 'list', profileList(PROFILE)),
    when(a => a[1] === 'conversation-info' && a[2] === '--conversation-id', convInfo(CID, true)),
    when(a => a[1] === 'message' && a[2] === 'list', detail({ text })),
    when(a => a[1] === '+messages-mget', detail({ text })),
    when(a => a[1] === 'conversation-info' && a[2] === '--conversation-id', convInfo(CID, true)),
  ], { observedAt: T0 + 30_000, selfOpenId: SELF_OPEN })
  const confirmed = await confirmOutbound(scripted.deps, {
    sessionId: 'sess-heredoc-var',
    parsed: parseScriptedDwsSend(script)!,
    stdout: 'send ok\nmessages today: 3\n',
    exitCode: 0,
    scripted: true,
  })
  assert.equal(confirmed.kind, 'artifact')
  if (confirmed.kind === 'artifact') {
    assert.equal(confirmed.artifact.id, OUT)
    assert.equal(confirmed.artifact.conversationId, CID)
    // The conversation named by its id is a one-to-one chat: registered as such, the peer named by the conversation title.
    assert.equal(confirmed.artifact.chatType, 'o2o')
    assert.equal(confirmed.artifact.peerName, 'Alice')
    assert.equal(confirmed.artifact.peerId, undefined)
  }
})

test('解释器包裹的发送（python3 heredoc 里 subprocess 列表参数调 dws chat message send）：不解析参数，只认唯一 send 动词旁的字面 --conversation-id，按回读登记；预演、两次 send、会话 id 不是字面量、只有 list 没有 send 仍拒绝', async () => {
  const script = [
    "python3 - <<'PYEOF'",
    'import subprocess',
    'msg = """重新审了一遍 d77769a2f',
    '',
    '【已落实】"""',
    `r = subprocess.run(["dws","chat","message","send","--conversation-id","${CID}","--text",msg,"--format","json"],capture_output=True,text=True)`,
    'print("send exit=",r.returncode)',
    'PYEOF',
  ].join('\n')
  assert.equal(parseDwsSend(script).kind, 'unparsed')
  assert.deepEqual(parseScriptedDwsSend(script), { kind: 'send', target: { type: 'group', value: CID } })
  // os.system 的 shell 字符串形态同样只取字面会话 id
  assert.deepEqual(parseScriptedDwsSend(`python3 - <<'PYEOF'\nimport os\nos.system("dws chat message send --conversation-id '${CID}' --text 'x' --format json")\nPYEOF`), { kind: 'send', target: { type: 'group', value: CID } })
  assert.equal(parseScriptedDwsSend(script.replace('"--format"', '"--dry-run","--format"')), undefined)
  assert.equal(parseScriptedDwsSend(script.replace('print("send exit=",r.returncode)', `print("send exit=",r.returncode)\nsubprocess.run(["dws","chat","message","send","--conversation-id","${CID}","--text","x"])`)), undefined)
  assert.equal(parseScriptedDwsSend(script.replace(`"--conversation-id","${CID}",`, '')), undefined)
  assert.equal(parseScriptedDwsSend(script.replace(`"--conversation-id","${CID}",`, '"--conversation-id",CID,')), undefined)
  assert.equal(parseScriptedDwsSend(`python3 - <<'PYEOF'\nimport subprocess\nsubprocess.run(["dws","chat","message","list","--conversation-id","${CID}"])\nPYEOF`), undefined)

  // stdout 只有脚本自己的打印，没有回执：同样按目标会话回读
  const text = '重新审了一遍 d77769a2f\n\n【已落实】'
  const scripted = deps([
    when(a => a[0] === 'profile' && a[1] === 'list', profileList(PROFILE)),
    when(a => a[1] === 'conversation-info' && a[2] === '--conversation-id', convInfo(CID, true)),
    when(a => a[1] === 'message' && a[2] === 'list', detail({ text })),
    when(a => a[1] === '+messages-mget', detail({ text })),
    when(a => a[1] === 'conversation-info' && a[2] === '--conversation-id', convInfo(CID, true)),
  ], { observedAt: T0 + 30_000, selfOpenId: SELF_OPEN })
  const confirmed = await confirmOutbound(scripted.deps, {
    sessionId: 'sess-wrapped-send',
    parsed: parseScriptedDwsSend(script)!,
    stdout: 'send exit= 0\nmessages today: 3\n',
    exitCode: 0,
    scripted: true,
  })
  assert.equal(confirmed.kind, 'artifact')
  if (confirmed.kind === 'artifact') {
    assert.equal(confirmed.artifact.id, OUT)
    assert.equal(confirmed.artifact.conversationId, CID)
  }
})
