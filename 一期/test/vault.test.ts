import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openWithKeychain } from '../src/vault.js'

function temp(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'dingrelay-vault-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('a new database generates one secret via stdin, reopens, and never replaces a missing key', t => {
  const path = temp(t)
  let saved = '', writes = 0
  function run(args: string[], input?: string) {
    assert(!args.join(' ').includes(path))
    if (input) {
      writes++
      assert.deepEqual(args, ['-i'])
      assert.match(input, /^add-generic-password -s org\.dingrelay\.inbox\.v1 -a [a-f0-9]{64} -w [a-f0-9]{64}\n$/)
      saved = input.trim().split(' ').at(-1)!
      return { status: 0 }
    }
    assert.equal(args[0], 'find-generic-password')
    if (saved) assert(!args.join(' ').includes(saved))
    return saved ? { status: 0, stdout: saved+'\n' } : { status: 44 }
  }
  const original = openWithKeychain(path, run)
  original.setConfig({ historyFor: ["fictional"] })
  original.close()
  const reopened = openWithKeychain(path, run)
  assert.deepEqual(reopened.getConfig(), { historyFor: ["fictional"] })
  reopened.close()
  const key = saved
  saved = ''
  assert.throws(() => openWithKeychain(path, run), /KEYCHAIN/)
  assert.equal(writes, 1)
  saved = key
  openWithKeychain(path, run).close()
})

test('a locked keychain, failed lookup or malformed secret prevents storage', t => {
  const path = temp(t)
  for (const result of [
    { status: 1 }, { status: 0, stdout: 'x' }, { status: null, error: new Error('private detail') },
    { status: 44, error: new Error('private detail') }
  ]) {
    let attempts = 0
    assert.throws(() => openWithKeychain(path, () => { attempts++; return result }), /^Error: KEYCHAIN$/)
    assert.equal(attempts, 1)
  }
})
