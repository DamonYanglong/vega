/**
 * dws.ts：profile list 解析与账号选择、本人 openDingTalkId 读取。
 * 契约依据 spike-dws.md §3.1 / §1.4。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { detectDwsAccount, fetchSelfOpenDingTalkId, parseProfileList, parseSelfOpenDingTalkId, resolveDwsCommand, selectProfile, DWS_FALLBACKS, type RunFn } from '@vega/connectors/dingtalk'
import { createHostPorts } from '../src/ports.js'
import { FakeSubprocess, installFakeDws, fakeLogger, fakeSessions } from './helpers.js'

const base = {
  profile: 'dingfakecorp:10001',
  corpId: 'dingfakecorp',
  userId: '10001',
  userName: '测试用户甲',
  corpName: '虚构企业甲',
  status: 'active',
  isPrimary: false,
  isCurrent: true,
  isOrgCurrent: true,
}

function profileList(profiles: unknown[]): string {
  return JSON.stringify({ success: true, currentProfile: profiles[0] ? (profiles[0] as { profile: string }).profile : null, profiles })
}

test('parseProfileList：只接受 profile === corpId:userId 且 status ∈ active/expired 的记录', () => {
  const stdout = profileList([
    base,
    { ...base, profile: 'dingfakecorp:10002', userId: '10002', isCurrent: false },
    { ...base, profile: 'dingfakecorp:10003', userId: '10003', status: 'revoked' },
    { ...base, profile: 'mismatch', userId: '10004' },
    'garbage',
    null,
  ])
  assert.deepEqual(parseProfileList(stdout).map((p) => p.profile), ['dingfakecorp:10001', 'dingfakecorp:10002'])
  assert.equal(parseProfileList(stdout)[0]?.isCurrent, true)
  assert.equal(parseProfileList(stdout)[1]?.isCurrent, false)
})

test('parseProfileList：success !== true / 非 JSON / profiles 非数组 时抛错', () => {
  assert.throws(() => parseProfileList('not json'), /did not return JSON/)
  assert.throws(() => parseProfileList(JSON.stringify({ success: false })), /success !== true/)
  assert.throws(() => parseProfileList(JSON.stringify({ success: true, profiles: {} })), /profiles is not an array/)
  assert.deepEqual(parseProfileList(JSON.stringify({ success: true, profiles: null })), [])
})

test('selectProfile：唯一 isCurrent 且 active → 自动选中', () => {
  const profiles = parseProfileList(profileList([base, { ...base, profile: 'dingfakecorp:10002', userId: '10002', isCurrent: false }]))
  assert.equal(selectProfile(profiles).profile, 'dingfakecorp:10001')
})

test('selectProfile：显式指定时精确匹配；不存在抛错；expired 只是要刷新令牌，不视为不可用', () => {
  const profiles = parseProfileList(profileList([{ ...base, status: 'expired' }]))
  assert.throws(() => selectProfile(profiles, 'dingfakecorp:99999'), /is not in the dws profile list/)
  assert.equal(selectProfile(profiles, 'dingfakecorp:10001').status, 'expired', '显式指定的 expired 账号照常选用')
  assert.equal(selectProfile(profiles).profile, 'dingfakecorp:10001', '自动选择也接受 isCurrent 的 expired 账号（access token 只有 2 小时）')
  const active = parseProfileList(profileList([{ ...base, isCurrent: false }, { ...base, profile: 'dingfakecorp:10002', userId: '10002' }]))
  assert.equal(selectProfile(active, 'dingfakecorp:10001').userId, '10001', '非 current 的账号也可显式指定')
})

test('selectProfile：无法唯一确定时给出面向用户的原因', () => {
  assert.throws(() => selectProfile([]), /run dws login first/)
  assert.throws(() => selectProfile(parseProfileList(profileList([{ ...base, isCurrent: false }]))), /No dws account is current/)
  assert.throws(() => selectProfile(parseProfileList(profileList([base, { ...base, profile: 'dingfakecorp:10002', userId: '10002' }]))), /2 dws accounts are current/)
})

test('detectDwsAccount：经假 dws 选出 accountId / corpId，并带 --format json', async () => {
  const fake = await installFakeDws()
  try {
    const subprocess = new FakeSubprocess()
    const ports = createHostPorts({ subprocess, sessions: fakeSessions(), logger: fakeLogger() })
    const run: RunFn = (cmd, args, opts) => ports.run(cmd, args, { ...opts, env: fake.env })
    const account = await detectDwsAccount(run, { dwsCommand: 'dws', timeoutMs: 5_000 })
    assert.deepEqual(account, { profile: 'dingfakecorp:10001', accountId: '10001', corpId: 'dingfakecorp' })
    assert.deepEqual(await fake.calls(), [['profile', 'list', '--format', 'json']])
  } finally {
    await fake.cleanup()
  }
})

test('detectDwsAccount：dws 失败（非零退出）时抛出带 stderr 的错误', async () => {
  const run: RunFn = async () => ({ code: 3, stdout: '', stderr: 'unknown_flag' })
  await assert.rejects(detectDwsAccount(run, { dwsCommand: 'dws' }), /exit 3\): unknown_flag/)
  await assert.rejects(detectDwsAccount(async () => ({ code: null, stdout: '', stderr: '' }), { dwsCommand: 'dws' }), /exit null/)
})

test('parseSelfOpenDingTalkId / fetchSelfOpenDingTalkId：读取 result[0].orgEmployeeModel', async () => {
  assert.deepEqual(parseSelfOpenDingTalkId(JSON.stringify({ success: true, result: [{ isAdmin: false, orgEmployeeModel: { corpId: 'dingfakecorp', userId: '10001', openDingTalkId: 'openid-self-0001' } }] })), { openDingTalkId: 'openid-self-0001', corpId: 'dingfakecorp', userId: '10001' })
  assert.equal(parseSelfOpenDingTalkId(JSON.stringify({ success: true, result: [] })), undefined)
  assert.equal(parseSelfOpenDingTalkId('{}'), undefined)
  const calls: string[][] = []
  const openId = await fetchSelfOpenDingTalkId(async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: JSON.stringify({ success: true, result: [{ orgEmployeeModel: { openDingTalkId: 'openid-self-0001' } }] }), stderr: '' } }, 'dingfakecorp:10001', { dwsCommand: 'dws' })
  assert.equal(openId, 'openid-self-0001')
  assert.deepEqual(calls, [['dws', 'contact', 'user', 'get-self', '--profile', 'dingfakecorp:10001', '--format', 'json']])
  assert.equal(await fetchSelfOpenDingTalkId(async () => ({ code: 1, stdout: '', stderr: 'x' }), 'p', { dwsCommand: 'dws' }), undefined)
})

test('resolveDwsCommand：裸名字在 PATH 上不通时按常见安装位置兜底；显式路径原样使用', async () => {
  const calls: string[] = []
  const run = async (cmd: string) => { calls.push(cmd); return { code: cmd === '/opt/homebrew/bin/dws' ? 0 : 1, stdout: '', stderr: '' } }
  assert.equal(await resolveDwsCommand(run, 'dws', { timeoutMs: 1000 }), '/opt/homebrew/bin/dws')
  assert.deepEqual(calls, ['dws', ...DWS_FALLBACKS.slice(0, 1)], '先按 PATH 探测，再逐个兜底，命中即停')
  calls.length = 0
  assert.equal(await resolveDwsCommand(run, '/custom/dws'), '/custom/dws', '显式路径不探测')
  assert.equal(calls.length, 0, '显式路径不探测')
  calls.length = 0
  const ok = async (cmd: string) => { calls.push(cmd); return { code: 0, stdout: '', stderr: '' } }
  assert.equal(await resolveDwsCommand(ok, 'dws'), 'dws', 'PATH 上可用时保持裸名字')
  assert.deepEqual(calls, ['dws'])
  const none = async () => ({ code: 127, stdout: '', stderr: 'not found' })
  assert.equal(await resolveDwsCommand(none, 'dws'), 'dws', '都不通时返回原配置，让后续报错指向配置')
})
