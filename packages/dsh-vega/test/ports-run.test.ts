/**
 * HostPorts.run：经 ctx.subprocess（collect 模式）执行 dws 查询命令。
 * 验证：shell:false、argv[0] 为解析后的绝对路径、PATH 前置假 dws、超时与找不到可执行文件的失败形态。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createHostPorts } from '../src/ports.js'
import { FakeSubprocess, installFakeDws, fakeLogger, fakeSessions } from './helpers.js'

function services(subprocess: FakeSubprocess, logger = fakeLogger()) {
  return { subprocess, sessions: fakeSessions(), logger }
}

test('run 以绝对路径 + 参数数组拉起假 dws，正文不经过 shell', async () => {
  const fake = await installFakeDws()
  try {
    const subprocess = new FakeSubprocess()
    const ports = createHostPorts(services(subprocess), { defaultTimeoutMs: 5_000 })
    const result = await ports.run('dws', ['profile', 'list', '--format', 'json'], { env: fake.env })
    assert.equal(result.code, 0)
    assert.equal(result.stderr, '')
    assert.equal(JSON.parse(result.stdout).success, true)
    // 子进程契约：argv[0] 是 PATH 解析出的绝对路径，stdin 为 { data } 批形态，无 shell 介入。
    const spec = subprocess.handles[0]!.spec
    assert.equal(spec.argv[0], `${fake.binDir}/dws`)
    assert.deepEqual([...spec.argv.slice(1)], ['profile', 'list', '--format', 'json'])
    assert.deepEqual(spec.stdio, { stdin: { data: '' }, stdout: { maxBytes: 4 * 1024 * 1024 }, stderr: { maxBytes: 4 * 1024 * 1024 } })
    assert.equal(spec.cwd, process.cwd())
    assert.deepEqual(await fake.calls(), [['profile', 'list', '--format', 'json']])
  } finally {
    await fake.cleanup()
  }
})

test('run 把 opts.env 透传给子进程（PATH / 场景 / 日志）', async () => {
  const fake = await installFakeDws()
  try {
    const subprocess = new FakeSubprocess()
    const ports = createHostPorts(services(subprocess))
    await ports.run('dws', ['profile', 'list', '--format', 'json'], { env: fake.env })
    assert.equal(subprocess.handles[0]!.spec.env?.FAKE_DWS_SCENARIO, fake.scenarioPath)
    assert.ok((subprocess.handles[0]!.spec.env?.PATH ?? '').startsWith(fake.binDir))
  } finally {
    await fake.cleanup()
  }
})

test('run 超时：返回 code null，stderr 带 vega-host 前缀，并终止子进程', async () => {
  const fake = await installFakeDws({ commandDelayMs: 5_000 })
  try {
    const subprocess = new FakeSubprocess()
    const logger = fakeLogger()
    const ports = createHostPorts(services(subprocess, logger), { graceMs: 200 })
    const started = Date.now()
    const result = await ports.run('dws', ['profile', 'list', '--format', 'json'], { env: fake.env, timeoutMs: 300 })
    assert.ok(Date.now() - started < 4_000, '超时后应尽快返回')
    assert.equal(result.code, null)
    assert.match(result.stderr, /^vega-host: timed out after 300ms$/)
    assert.ok(logger.entries.some((entry) => entry.level === 'warn' && entry.text.includes('command timed out')))
    assert.ok(subprocess.handles[0]!.terminated >= 1, '超时应触发 provider 的终止升级')
  } finally {
    await fake.cleanup()
  }
})

test('run 找不到可执行文件：不抛错，返回 code null 与 spawn failed 说明', async () => {
  const subprocess = new FakeSubprocess()
  const ports = createHostPorts(services(subprocess), { defaultTimeoutMs: 2_000 })
  const result = await ports.run('dws-does-not-exist', ['profile', 'list'], { env: { PATH: '/nonexistent' } })
  assert.equal(result.code, null)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /^vega-host: spawn failed: /)
})

test('run 把非零退出码与 stderr 原样带回', async () => {
  const fake = await installFakeDws()
  try {
    const ports = createHostPorts(services(new FakeSubprocess()))
    const result = await ports.run('dws', ['no-such-command', '--format', 'json'], { env: fake.env })
    assert.equal(result.code, 3)
    assert.match(result.stdout, /unknown_command/)
  } finally {
    await fake.cleanup()
  }
})
