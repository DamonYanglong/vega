import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { appendFile, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { jsonlSource } from '../../src/jsonl/source.js'
import type { SourceAck, SourceContext } from '../../src/shared/sourceContracts.js'

const event = (id: string) => ({ id, subject: 'build-42', at: 1797732000000, text: '构建结果' })
const line = (id: string) => JSON.stringify(event(id)) + '\n'

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= end) assert.fail('没有等到预期的 JSONL 状态')
    await delay(5)
  }
}

async function setup(t: TestContext, initial: string | null = '') {
  const dir = await mkdtemp(join(tmpdir(), 'vega-jsonl-'))
  const path = join(dir, 'input.jsonl')
  if (initial !== null) await writeFile(path, initial)
  const controllers: ReturnType<typeof jsonlSource>[] = []
  t.after(async () => {
    await Promise.all(controllers.map(s => s.stop()))
    await rm(dir, { recursive: true, force: true })
  })
  const statuses: string[] = []
  const cursors: string[] = []
  const received: unknown[] = []
  async function start(replay = false, overrides: Partial<SourceContext<unknown>> = {}) {
    const source = jsonlSource({ path, replay, pollMs: 10 })
    controllers.push(source)
    const abort = new AbortController()
    await source.start({
      signal: abort.signal, cursor: cursors.at(-1),
      status(state, error) { statuses.push(error ?? state) },
      async checkpoint(cursor) { cursors.push(cursor) },
      async emit(record, cursor) {
        assert.ok(cursor)
        cursors.push(cursor)
        received.push(record)
        return 'processed'
      },
      ...overrides,
    })
    return { source, abort }
  }
  return { dir, path, start, received, statuses, cursors }
}

test('首次开启重放也跳过已有记录和历史半行，等到分段的 UTF-8 与换行完整再交付', async t => {
  const f = await setup(t, line('old') + '{"id":')
  await f.start(true)
  assert.ok(f.statuses.includes('ready'))
  assert.equal(f.cursors.length, 1)
  const row = Buffer.from(line('new').trimEnd() + '\r\n')
  const split = row.indexOf('构') + 1
  await appendFile(f.path, Buffer.concat([Buffer.from('"old-fragment"}\n'), row.subarray(0, split)]))
  await delay(50)
  assert.deepEqual(f.received, [])
  await appendFile(f.path, row.subarray(split))
  await until(() => f.received.length > 0)
  assert.deepEqual(f.received, [event('new')])
  assert.ok(f.cursors.every(c => c.length <= 2048 && !c.includes('构建') && !c.includes(f.dir)))
})

test('默认重启跳过中断期，显式重放按确认偏移恢复跨重启的半行', async t => {
  const f = await setup(t)
  const first = await f.start()
  await first.source.stop()
  await appendFile(f.path, line('offline'))
  const second = await f.start()
  await appendFile(f.path, line('a') + line('b').slice(0, 5))
  await until(() => f.received.length > 0)
  await second.source.stop()
  await appendFile(f.path, line('b').slice(5) + line('c'))
  await f.start(true)
  await until(() => f.received.length >= 3)
  assert.deepEqual(f.received, ['a', 'b', 'c'].map(event))
})

test('畸形、空行、非对象、非法 UTF-8 和跨块超长行均报告固定错误，按行推进且不吞下一条', async t => {
  const f = await setup(t)
  await f.start()
  await appendFile(f.path, '\n{private-field}\n[]\n')
  await appendFile(f.path, Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125, 10]))
  await appendFile(f.path, line('x'.repeat(260_000)) + line('ok'))
  await until(() => f.received.length > 0)
  assert.deepEqual(f.received, [event('ok')])
  assert.ok(f.statuses.includes('INVALID_EVENT'))
  assert.ok(f.statuses.includes('LINE_TOO_LONG'))
  assert.ok(!f.statuses.join().includes('private-field'))
  assert.equal(new Set(f.cursors).size, 7)
})

test('换代、截断后快速写大均报告缺口并回到尾部，不从旧字节或文件头误读', async t => {
  const f = await setup(t, line('initial'))
  await f.start(true)
  await writeFile(f.path, line('rewritten-larger') + line('skip'))
  await until(() => f.cursors.length >= 2 && f.statuses.includes('FILE_GAP'))
  await appendFile(f.path, line('a'))
  await until(() => f.received.length > 0)
  await rename(f.path, join(f.dir, 'previous'))
  await until(() => f.statuses.includes('FILE_UNAVAILABLE'))
  await writeFile(f.path, line('replaced'))
  await until(() => f.cursors.length >= 4)
  await appendFile(f.path, line('b'))
  await until(() => f.received.length >= 2)
  assert.deepEqual(f.received, [event('a'), event('b')])
})

test('不存在或为软链接的路径不会读目标，恢复为普通文件后可独立收取新事件', async t => {
  const f = await setup(t, null)
  await f.start()
  assert.ok(f.statuses.includes('FILE_UNAVAILABLE'))
  const target = join(f.dir, 'untrusted')
  await writeFile(target, '')
  await symlink(target, f.path)
  await delay(50)
  await appendFile(target, line('outside'))
  await delay(50)
  assert.equal(f.cursors.length, 0)
  await rm(f.path)
  await writeFile(f.path, line('skipped'))
  await until(() => f.cursors.length > 0)
  await appendFile(f.path, line('first'))
  await until(() => f.received.length > 0)
  assert.deepEqual(f.received, [event('first')])
  assert.ok(!f.statuses.join().includes(f.dir))
})

test('emit 异常时保留位置；明确记录的失败、未知回执和无效事件可继续，stopped 立即终止', async t => {
  const f = await setup(t)
  const acks: SourceAck[] = ['failed', 'uncertain', 'invalid', 'duplicate', 'ignored', 'stopped']
  const attempts: unknown[] = []
  const cursors: string[] = []
  await f.start(true, {
    async emit(record, cursor) {
      attempts.push(record)
      cursors.push(cursor!)
      if (attempts.length === 1) throw new Error('private-storage-detail')
      return acks.shift()!
    },
  })
  await appendFile(f.path, ['1', '2', '3', '4', '5', '6', '7'].map(line).join(''))
  await until(() => attempts.length >= 7)
  await delay(40)
  assert.deepEqual(attempts, ['1', '1', '2', '3', '4', '5', '6'].map(event))
  assert.equal(cursors[0], cursors[1])
  assert.equal(f.cursors.length, 1)
  assert.ok(!f.statuses.join().includes('private-storage-detail'))
})

test('取消会等待在途交付结束并阻断后续行，多次停止和预先取消均无副作用', async t => {
  const f = await setup(t)
  const calls: unknown[] = []
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const { source, abort } = await f.start(false, {
    async emit(record) { calls.push(record); await gate; return 'processed' },
  })
  await appendFile(f.path, line('a') + line('b'))
  await until(() => calls.length > 0)
  abort.abort()
  let stopped = false
  const closing = source.stop().then(() => { stopped = true })
  try { await delay(25); assert.equal(stopped, false) } finally { finish() }
  await closing
  await source.stop()
  await f.start(false, { signal: AbortSignal.abort() })
  await appendFile(f.path, line('c'))
  await delay(40)
  assert.deepEqual(calls, [event('a')])
  assert.equal(f.cursors.length, 1)
})

test('初始化和坏行检查点写入失败后重试同一位置，不跳过故障期间追加的事件', async t => {
  const f = await setup(t, line('skip'))
  const checkpoints: string[] = []
  await f.start(true, {
    async checkpoint(cursor) {
      checkpoints.push(cursor)
      if (checkpoints.length === 1) await appendFile(f.path, 'bad\n' + line('next'))
      if (checkpoints.length === 1 || checkpoints.length === 3) throw new Error('not-for-status')
    },
  })
  await until(() => f.received.length > 0)
  assert.deepEqual(f.received, [event('next')])
  assert.equal(checkpoints.length, 4)
  assert.equal(checkpoints[0], checkpoints[1])
  assert.equal(checkpoints[2], checkpoints[3])
  assert.ok(f.statuses.includes('CHECKPOINT_FAILED'))
  assert.ok(!f.statuses.join().includes('not-for-status'))
})

test('无效游标及空文件截断后从新边界继续，配置路径必须是绝对路径', async t => {
  const f = await setup(t, line('preexisting'))
  const invalid = jsonlSource({ path: 'relative-name' })
  await invalid.start({
    signal: new AbortController().signal,
    async checkpoint() { assert.fail() }, async emit() { assert.fail() },
    status(state, error) { assert.equal(state, 'failed'); assert.equal(error, 'INVALID_PATH') },
  })
  await invalid.stop()
  await f.start(true, { cursor: 'invalid-cursor' })
  assert.ok(f.statuses.includes('FILE_GAP'))
  await writeFile(f.path, '')
  await until(() => f.cursors.length === 2)
  await appendFile(f.path, line('ok'))
  await until(() => f.received.length > 0)
  assert.deepEqual(f.received, [event('ok')])
})

test('多批次积压逐行按序交付，越过单块字节上限后可从最后一条准确恢复', async t => {
  const f = await setup(t)
  const { source } = await f.start(true)
  const ids = Array.from({ length: 1800 }, (_, i) => 'queued-' + i)
  await appendFile(f.path, ids.map(line).join(''))
  await until(() => f.received.length >= ids.length)
  await source.stop()
  assert.deepEqual(f.received, ids.map(event))
  await appendFile(f.path, line('last'))
  await f.start(true)
  await until(() => f.received.length > ids.length)
  assert.deepEqual(f.received.slice(ids.length), [event('last')])
  assert.equal(new Set(f.cursors).size, ids.length + 2)
})

test('原文件掉线后重连，默认不追补中断期，显式重放恢复相同文件的未确认内容', async t => {
  for (const replay of [false, true]) {
    const f = await setup(t)
    await f.start(replay)
    const detached = join(f.dir, 'away')
    await rename(f.path, detached)
    await until(() => f.statuses.includes('FILE_UNAVAILABLE'))
    await appendFile(detached, line('offline'))
    await rename(detached, f.path)
    await until(() => f.statuses.at(-1) !== 'FILE_UNAVAILABLE')
    await appendFile(f.path, line('active'))
    await until(() => f.received.some(item => (item as { id: string }).id === 'active'))
    assert.deepEqual(f.received, (replay ? ['offline', 'active'] : ['active']).map(event))
    if (!replay) assert.ok(f.statuses.includes('FILE_GAP'))
  }
})

test('截断后半行尾部相同但对象已改变，不能把新结果拼给旧对象', async t => {
  const f = await setup(t)
  let retried = false
  const seen: unknown[] = []
  await f.start(true, {
    async emit(row) {
      if ((row as { id: string }).id === 'marker') {
        if (!retried) { retried = true; throw new Error('TEMPORARY') }
      } else seen.push(row)
      return 'processed'
    },
  })
  // 标记行重试后重新报告就绪，确保本轮已读完同一块内的半行。
  const text = 'x'.repeat(128)
  const first = { ...event('result'), subject: 'job-a', text }
  const next = { ...first, subject: 'job-b', text: text + '通过' }
  await appendFile(f.path, line('marker') + JSON.stringify(first).slice(0, -2))
  await until(() => f.statuses.includes('EMIT_FAILED') && f.statuses.at(-1) === 'ready')
  writeFileSync(f.path, line('marker') + JSON.stringify(next) + '\n')
  await until(() => seen.length > 0 || f.statuses.includes('FILE_GAP'))
  assert.deepEqual(seen, [])
  assert.ok(f.statuses.includes('FILE_GAP'))
  await appendFile(f.path, line('ok'))
  await until(() => seen.length > 0)
  assert.deepEqual(seen, [event('ok')])
})
