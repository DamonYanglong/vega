import { randomBytes, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from './store.js'

type Security = (args: string[], input?: string) => {
  status: number | null
  stdout?: string
  error?: Error
}

export function persistentStore(dataPath: string): Store {
  if (process.platform !== 'darwin') throw new Error('KEYCHAIN')
  return openWithKeychain(dataPath, (args, input) =>
    spawnSync('/usr/bin/security', args, { encoding: 'utf8', input, timeout: 15_000, maxBuffer: 8192 }))
}

// No password in process arguments, logs or environment variables. Do not
// overwrite an existing item on lookup errors (including a locked keychain).
export function openWithKeychain(dataPath: string, security: Security): Store {
  const path = join(dataPath, 'private', 'inbox.sqlite')
  const service = 'org.dingrelay.inbox.v1'
  const account = createHash('sha256').update(dataPath).digest('hex')
  const lookup = () => security(['find-generic-password','-s',service,'-a',account,'-w'])
  let item = lookup()
  if (item.status === 44 && !item.error && !existsSync(path)) {
    const hex = randomBytes(32).toString('hex')
    security(['-i'], 'add-generic-password -s '+service+' -a '+account+' -w '+hex+'\n')
    item = lookup()
  }
  const value = item.stdout?.trim()
  if (item.status !== 0 || item.error || !value || !/^[a-f0-9]{64}$/.test(value)) throw new Error('KEYCHAIN')
  const key = Buffer.from(value,'hex')
  try { return new Store(path,key) } finally { key.fill(0) }
}
