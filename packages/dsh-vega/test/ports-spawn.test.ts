/**
 * HostPorts.spawn：经 ctx.subprocess（pipe 模式）常驻监听 dws 事件。
 * 验证：ready 行来自 stderr、事件行来自 stdout、kill() 先关 stdin 再考虑 SIGTERM，绝不直接 kill -9。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { SpawnSink } from '../src/contract.js'
import { createHostPorts } from '../src/ports.js'
import { FakeSubprocess, installFakeDws, fakeLogger, fakeSessions, type FakeDwsInstall } from './helpers.js'

interface Sink {
  out: string[]
  err: string[]
  exit: { code: number | null; signal: string | null } | undefined
  exited: Promise<void>
}

function sink(): Sink & SpawnSink {
  let resolve!: () => void
  const s: Sink & SpawnSink = {
    out: [],
    err: [],
    exit: undefined,
    exited: new Promise<void>((r) => { resolve = r }),
    onStdoutLine: (line) => { s.out.push(line) },
    onStderrLine: (line) => { s.err.push(line) },
    onExit: (code, signal) => {
      s.exit = { code, signal }
      resolve()
    },
  }
  return s
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('spawn：stderr 收到 ready 行，stdout 收到 ndjson 事件；kill() 走 stdin 关闭的受控退出', async () => {
  const fake = await installFakeDws()
  try {
    const subprocess = new FakeSubprocess()
    const ports = createHostPorts({ subprocess, sessions: fakeSessions(), logger: fakeLogger() }, { streamGraceMs: 3_000 })
    const s = sink()
    const handle = ports.spawn('dws', ['event', 'consume', 'user_im_message_receive_o2o_all', '--flatten', '--format', 'ndjson', '--profile', 'dingfakecorp:10001'], { env: fake.env }, s)
    const ready = await waitFor(() => s.err.find((line) => line.startsWith('[event] ready')))
    assert.match(ready, /^\[event\] ready event_key=user_im_message_receive_o2o_all bus_pid=\d+ subscribe_id=sub-user_im_message_receive_o2o_all$/)
    const event = await waitFor(() => s.out[0])
    assert.equal(JSON.parse(event).message_id, 'msg-in-1')
    const spec = subprocess.handles[0]!.spec
    assert.deepEqual(spec.stdio, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, 'stdin 必须是管道（dws 以 stdin 关闭为停机信号）')
    assert.equal(spec.graceMs, 3_000, '流式进程的 SIGTERM→SIGKILL 宽限期应较长')
    assert.equal(s.exit, undefined, '事件吐完后进程应继续常驻，直到被 kill')
    handle.kill()
    await s.exited
    assert.deepEqual(s.exit, { code: 0, signal: null }, '假 dws 在 stdin 关闭后受控退出（exit 0）')
    assert.ok(s.err.some((line) => /\[event\] exited — received 1 event\(s\) in [\d.]+s \(reason: stdin\)/.test(line)))
    assert.equal(subprocess.handles[0]!.terminated, 0, '进程在宽限期内自行退出，不应发任何信号')
  } finally {
    await fake.cleanup()
  }
})

test('spawn：宽限期内未退出才 SIGTERM（经 provider.terminate），不会直接 SIGKILL', async () => {
  // ignoreStdinEnd：模拟只在收到信号时才退出的进程，用来验证第二阶段的 SIGTERM。
  const fake = await installFakeDws({ exitDelayMs: 200, ignoreStdinEnd: true })
  try {
    const subprocess = new FakeSubprocess()
    const ports = createHostPorts({ subprocess, sessions: fakeSessions(), logger: fakeLogger() }, { streamGraceMs: 300 })
    const s = sink()
    const handle = ports.spawn('dws', ['event', 'consume', 'user_im_message_receive_o2o_all', '--format', 'ndjson'], { env: fake.env }, s)
    await waitFor(() => s.err.find((line) => line.startsWith('[event] ready')))
    handle.kill()
    await s.exited
    assert.equal(subprocess.handles[0]!.terminated, 1, '宽限期后应调用 terminate() 恰好一次（SIGTERM，之后由 provider 按 streamGraceMs 决定是否 SIGKILL）')
    assert.ok(s.err.some((line) => /\(reason: signal\)/.test(line)), '假 dws 应是收到 SIGTERM 后受控退出')
    assert.deepEqual(s.exit, { code: 0, signal: null }, 'SIGTERM 后 dws 受控退出 exit 0，不应被 SIGKILL')
  } finally {
    await fake.cleanup()
  }
})

test('spawn：可执行文件不存在时通过 sink 报告 spawn failed 并以 null 退出', async () => {
  const ports = createHostPorts({ subprocess: new FakeSubprocess(), sessions: fakeSessions(), logger: fakeLogger() })
  const s = sink()
  ports.spawn('dws-does-not-exist', ['event', 'consume'], { env: { PATH: '/nonexistent' } }, s)
  await s.exited
  assert.match(s.err[0] ?? '', /^vega-host: spawn failed: /)
  assert.deepEqual(s.exit, { code: null, signal: null })
})

test('spawn 把 opts.cwd 传给子进程', async () => {
  const fake: FakeDwsInstall = await installFakeDws()
  try {
    const subprocess = new FakeSubprocess()
    const ports = createHostPorts({ subprocess, sessions: fakeSessions(), logger: fakeLogger() })
    const s = sink()
    const handle = ports.spawn('dws', ['event', 'consume', 'user_im_message_receive_o2o_all', '--format', 'ndjson'], { env: fake.env, cwd: fake.dir }, s)
    await waitFor(() => s.err.find((line) => line.startsWith('[event] ready')))
    handle.kill()
    await s.exited
    assert.equal(subprocess.handles[0]!.spec.cwd, fake.dir)
  } finally {
    await fake.cleanup()
  }
})
