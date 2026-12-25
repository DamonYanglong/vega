/**
 * The isolated drill and the one switch it adds to the CLI double.
 *
 * The drill itself needs the packaged DSH host and runs outside the unit
 * suite (`node packages/dsh-vega/scripts/isolated-drill.mjs`). What the suite
 * holds down is everything the drill relies on: the gate of the CLI double
 * (the reply waits until the drill releases it) and the isolation of the
 * script (a fresh home, never the profile of the user).
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { installFakeDws } from './helpers.js'

const DRILL = new URL('../../scripts/isolated-drill.mjs', import.meta.url)
const KEYS = ['user_im_message_receive_at', 'user_im_message_receive_o2o_all']

/** Waits until the probe returns a value; rejects at the deadline. */
async function until<T>(probe: () => T, done: (value: T) => boolean, what: string, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(value)}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Starts one listener of the CLI double; `out` and `err` read what it wrote so far. */
function listen(t: TestContext, binDir: string, env: Record<string, string>): { child: ChildProcess; out: () => string; err: () => string } {
  const child = spawn(join(binDir, 'dws'), ['event', 'consume', ...KEYS, '--flatten', '--format', 'ndjson'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const text = { out: '', err: '' }
  child.stdout.on('data', (chunk) => { text.out += String(chunk) })
  child.stderr.on('data', (chunk) => { text.err += String(chunk) })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>(resolve => { child.once('close', () => resolve()) })
      child.stdin.end()
      child.kill('SIGTERM')
      await Promise.race([closed, new Promise<void>(resolve => setTimeout(resolve, 2_000))])
    }
  })
  return { child, out: () => text.out, err: () => text.err }
}

test('the CLI double holds its first event back while the gate file is missing, and emits it once the file exists', { timeout: 20_000 }, async t => {
  const gateDir = await mkdtemp(join(tmpdir(), 'vega-fake-dws-gate-'))
  const gate = join(gateDir, 'reply-now')
  t.after(() => rm(gateDir, { recursive: true, force: true }))
  const fake = await installFakeDws({
    emitWhen: gate,
    events: [{ type: 'user_im_message_receive_at', message_id: 'msg-gated-1', conversation_id: 'cid-1', require_key: KEYS[0]! }],
  })
  t.after(() => fake.cleanup())
  const listener = listen(t, fake.binDir, fake.env)

  // The listener is up, the delay of the scenario has passed, and nothing came out.
  await until(listener.err, text => text.includes('[event] ready'), 'the listener')
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.equal(listener.out(), '', 'the event waits for the gate')

  await writeFile(gate, '')
  const line = await until(listener.out, text => text.includes('\n'), 'the gated event').then(text => text.split('\n')[0]!)
  assert.equal(JSON.parse(line).message_id, 'msg-gated-1')
})

test('without a gate the first event of the CLI double is not held back', { timeout: 20_000 }, async t => {
  const fake = await installFakeDws({
    events: [{ type: 'user_im_message_receive_at', message_id: 'msg-open-1', conversation_id: 'cid-1', require_key: KEYS[0]! }],
  })
  t.after(() => fake.cleanup())
  const listener = listen(t, fake.binDir, fake.env)

  const line = await until(listener.out, text => text.includes('\n'), 'the first event').then(text => text.split('\n')[0]!)
  assert.equal(JSON.parse(line).message_id, 'msg-open-1')
})

test('the drill runs in a fresh home of the temporary directory and never names the home of the user', async () => {
  const source = await readFile(DRILL, 'utf8')
  assert.match(source, /mkdtempSync\(join\(realpathSync\(tmpdir\(\)\), 'dsh-vega-iso-drill-'\)\)/)
  // The home of the host is that directory, for the web profile and for the plugin install alike.
  assert.equal(source.match(/DSH_HOME: ISO/g)?.length, 2)
  assert.doesNotMatch(source, /homedir\(|~\/\.dsh/)
  // The doubles of the drill are the fixtures of this package, not a model or a CLI of the machine.
  assert.match(source, /test\/fixtures\/fake-dws\/dws/)
  assert.match(source, /test\/fixtures\/fake-model\/server\.mjs/)
})
