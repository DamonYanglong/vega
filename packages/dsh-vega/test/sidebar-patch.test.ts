/**
 * The script that writes the bundle config layer: the defaults, the choices
 * of a local build that survive a rebuild, and the refusal to pack anything
 * else. It runs in a temporary copy; nothing touches a real profile.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

const anchor = '          taskRelay: wake'
const field = '          activitySessionIds: '
const line = field + '["session-demo-1", "session-demo_2"]'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'vega-sidebar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const subdir of ['scripts', 'dist']) mkdirSync(join(dir, subdir))
  for (const file of ['scripts/bundle-patch.mjs', 'cordis.patch.yml']) {
    copyFileSync(new URL('../../' + file, import.meta.url), join(dir, file))
  }
  const target = join(dir, 'dist/cordis.patch.yml')
  const base = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
  const read = () => readFileSync(target, 'utf8')
  const write = (value: string) => writeFileSync(target, value)
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/bundle-patch.mjs', ...args], {
    cwd: dir, env: { PATH: dir, HOME: dir }, encoding: 'utf8',
  }).status
  return { dir, base, read, write, run }
}

test('manual sessions stay in the local build; only the defaults may be packed', t => {
  const { base, read, write, run } = fixture(t)
  assert.equal(run(), 0)
  assert.equal(read(), base)
  write(base.replace(anchor, line + '\n' + anchor))
  assert.equal(run(), 0)
  assert.match(read(), /activitySessionIds: \["session-demo-1", ?"session-demo_2"\]/)
  assert.equal(run('--verify-defaults'), 1)
  assert.equal(run('--defaults'), 0)
  assert.equal(read(), base)
  assert.equal(run('--verify-defaults'), 0)
})

test('a misplaced, repeated or trailing field, or an invalid session, is refused and leaves the file as it was', t => {
  const { base, read, write, run } = fixture(t)
  for (const bad of [line + ' # tail', line + '\n          extra: true', line + '\n' + line,
    field + '["other"]', field + '["session-evil\\nkey: value"]', field + '[1]', field + '[invalid]',
    field + JSON.stringify(Array.from({ length: 129 }, (_, i) => 'session-' + i))]) {
    const current = base.replace(anchor, bad + '\n' + anchor)
    write(current)
    assert.equal(run(), 1)
    assert.equal(read(), current)
  }
})

test('trial authorization is no longer an install mode; keys of an older build are dropped without being echoed', t => {
  const { base, read, write, run } = fixture(t)
  for (const gone of ['--observe-current-24h', '--enable-current-analysis', '--disable-analysis']) assert.equal(run(gone), 1)
  // What a linked build of the previous version may hold: a window, an analysis switch and a routing toggle that no longer exist.
  const older = base
    .replace('        fastModel:', '        topicRouting: true\n        fastModel:')
    .replace('        listen:', "        observation:\n          until: 4102444800000\n          profileDigest: 'abc'\n          analyzeGroups: true\n        listen:")
    .replace(anchor, "          relay: off\n          relayUnmatched: wake\n" + anchor)
  write(older)
  assert.equal(run(), 0)
  assert.equal(read(), base, 'only the defaults come out: the retired keys are not carried over')
  assert.equal(run('--verify-defaults'), 0)
})

test('the local Multica choice and the activity sessions survive a rebuild and never reach a packed build', t => {
  const { base, read, write, run } = fixture(t)
  // Multica is on by default: the local choice that differs from the template is off, and it is kept as it is.
  const local = base.replace('multicaEnabled: true', 'multicaEnabled: false')
  assert.notEqual(local, base, 'the template itself says true')
  for (const config of [local, local.replace(anchor, line + '\n' + anchor)]) {
    write(config)
    assert.equal(run(), 0)
    assert.equal(read(), config)
    assert.equal(run('--verify-defaults'), 1)
    assert.equal(run('--defaults'), 0)
    assert.equal(read(), base)
  }
  // A local build that kept the default choice verifies as the defaults.
  write(base)
  assert.equal(run('--verify-defaults'), 0)
  // The defaults ship no `multicaInboxEnabled` any more: a key of an older local build is dropped without being echoed.
  const older = local.replace('        jsonlSources: []', '        multicaInboxEnabled: false\n        jsonlSources: []')
  write(older)
  assert.equal(run(), 0)
  assert.equal(read(), local)
})
