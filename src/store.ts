import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MessageKey, Outcome, Receipt, Source, Target } from './types.js'

const RETENTION = 7 * 24 * 60 * 60 * 1000

// Keep errors independent of paths, SQL and upstream data.
class StoreError extends Error {
  constructor(readonly code: string) { super(code) }
}

function fail(code: string): never { throw new StoreError(code) }

function storageError(err: unknown): never {
  if (err instanceof StoreError) throw err
  const code = (err as { errcode?: number })?.errcode
  fail(code === 5 || code === 6 ? 'BUSY' : 'STORAGE')
}

function privateFile(path: string): string {
  if (path === ':memory:') return path
  const file = resolve(path)
  const dir = dirname(file)
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const folder = lstatSync(dir)
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || folder.mode & 0o077) fail('STORAGE')
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.uid !== folder.uid || info.nlink !== 1 ||
        info.mode & 0o077 || !(info.mode & 0o200)) fail('STORAGE')
  } finally {
    closeSync(fd)
  }
  return file
}

// The only searchable values are keyed hashes of typed tuples. Binding the
// ciphertext to its row with AAD prevents copying another source's target.
class Vault {
  readonly #key: Buffer
  readonly #index: Buffer

  constructor(key: Buffer) {
    if (!Buffer.isBuffer(key) || key.length !== 32) fail('STORAGE')
    this.#key = createHmac('sha256', key).update('dingrelay/v1/data').digest()
    this.#index = createHmac('sha256', key).update('dingrelay/v1/index').digest()
  }

  id(kind: string, ...parts: string[]): string {
    if (parts.some(x => typeof x !== 'string' || !x.trim() || x.includes('\0'))) fail('INVALID')
    return createHmac('sha256', this.#index).update(JSON.stringify([kind, ...parts])).digest('hex')
  }

  seal(row: string, value: unknown): Buffer {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv)
    cipher.setAAD(Buffer.from(row))
    const bytes = cipher.update(JSON.stringify(value), 'utf8')
    return Buffer.concat([iv, bytes, cipher.final(), cipher.getAuthTag()])
  }

  open<T>(row: string, blob: unknown): T {
    if (!(blob instanceof Uint8Array) || blob.byteLength < 29) fail('STORAGE')
    const decipher = createDecipheriv('aes-256-gcm', this.#key, blob.subarray(0, 12))
    decipher.setAAD(Buffer.from(row))
    decipher.setAuthTag(blob.subarray(-16))
    const clear = Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()])
    return JSON.parse(clear.toString('utf8')) as T
  }

  destroy(): void {
    this.#key.fill(0)
    this.#index.fill(0)
  }
}

type Stage = 'preview' | 'submitting' | 'uncertain' | 'accepted' | 'rejected' | 'ignored' | 'released'
type SavedReceipt = Omit<Receipt, 'operation'> & { commandId?: string, outcome?: Outcome }
interface Binding { version: string; target: Target }
interface Entry {
  id: string
  stage: Stage
  key: MessageKey
  target?: Target
  bindingVersion?: string
  receipt?: SavedReceipt
}

export interface Pending {
  id: string
  key: MessageKey
  target: Target
  receipt?: SavedReceipt
}

// The caller can pass a full Incoming or an object enriched by an adapter.
// Never serialize it wholesale, even under encryption.
function messageKey({ corpId, userId, conversationId, messageId }: MessageKey): MessageKey {
  return { corpId, userId, conversationId, messageId }
}

function valid(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0')
}

function cleanTarget({ host, workspace, projectId, sessionId }: Target): Target {
  if (![host, workspace, projectId].every(valid) || (sessionId !== undefined && !valid(sessionId))) {
    fail('INVALID')
  }
  return sessionId === undefined ? { host, workspace, projectId } : { host, workspace, projectId, sessionId }
}

function sameTarget(a: Target, b: Target) {
  return a.host === b.host && a.projectId === b.projectId &&
    a.workspace === b.workspace && a.sessionId === b.sessionId
}

// The adapter retains the original operation in memory while waiting. This
// command ID is for correlation only and must not be used to rebuild it.
function summarize(receipt: Receipt): SavedReceipt {
  const result: SavedReceipt = {
    admission: receipt.admission === 'accepted' || receipt.admission === 'rejected'
      ? receipt.admission : 'unknown',
    delivery: ['start_now', 'queued', 'none'].includes(receipt.delivery) ? receipt.delivery : 'unknown',
  }
  if (valid(receipt.sessionId)) result.sessionId = receipt.sessionId
  if (valid(receipt.projectId)) result.projectId = receipt.projectId
  if (valid(receipt.requestId)) result.requestId = receipt.requestId
  if (valid(receipt.operation?.commandId)) result.commandId = receipt.operation.commandId
  if (typeof receipt.created === 'boolean') result.created = receipt.created
  if (receipt.reason && ['proto.sessionNotFound', 'AUTH', 'STALE', 'OFFLINE', 'UNSUPPORTED', 'REJECTED']
    .includes(receipt.reason)) result.reason = receipt.reason
  return result
}

const schema = `
  CREATE TABLE state (name TEXT PRIMARY KEY, value BLOB NOT NULL) STRICT;
  CREATE TABLE attempts (
    id TEXT PRIMARY KEY,
    message TEXT NOT NULL,
    source TEXT NOT NULL,
    stage TEXT NOT NULL,
    updated INTEGER NOT NULL,
    value BLOB NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX one_message ON attempts(message) WHERE stage != 'released';
  CREATE UNIQUE INDEX one_writer ON attempts(source) WHERE stage IN ('submitting', 'uncertain');
  CREATE INDEX expiration ON attempts(updated);
  PRAGMA user_version = 1;
`

export class Store {
  readonly #db: DatabaseSync
  readonly #vault: Vault
  #closed = false

  constructor(path: string, key: Buffer, private readonly clock: () => number = Date.now) {
    this.#vault = new Vault(key)
    let db: DatabaseSync | undefined
    try {
      db = this.#db = new DatabaseSync(privateFile(path))
      // SQLite maintains the process lock across transaction boundaries and
      // frees it automatically on a crash. No PID files or stale-lock removal.
      db.exec(`PRAGMA trusted_schema = OFF;
               PRAGMA temp_store = MEMORY;
               PRAGMA secure_delete = ON;
               PRAGMA synchronous = FULL;
               PRAGMA locking_mode = EXCLUSIVE;`)
      this.#tx(() => {
        const version = this.#db.prepare('PRAGMA user_version').get()?.user_version
        if (version === 0 && !this.#db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          this.#db.exec(schema)
          this.#put('key-check', 'dingrelay-v1')
        } else if (version !== 1 || this.#get('key-check') !== 'dingrelay-v1') {
          fail('STORAGE')
        }
        // A preview never crossed the host write boundary. A submission might
        // already have reached the host, even if no reply was recorded.
        this.#db.exec("DELETE FROM attempts WHERE stage = 'preview'")
        for (const row of this.#db.prepare("SELECT * FROM attempts WHERE stage = 'submitting'").all()) {
          this.#save(this.#decode(row), 'uncertain')
        }
        this.#prune()
      })
    } catch (err) {
      db?.close()
      this.#vault.destroy()
      storageError(err)
    }
  }

  #tx<T>(fn: () => T): T {
    if (this.#closed) fail('STORAGE')
    let started = false
    try {
      this.#db.exec('BEGIN EXCLUSIVE')
      started = true
      const value = fn()
      this.#db.exec('COMMIT')
      return value
    } catch (err) {
      if (started) {
        try { this.#db.exec('ROLLBACK') }
        catch { this.close(); fail('STORAGE') }
      }
      storageError(err)
    }
  }

  #put(name: string, value: unknown): void {
    this.#db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?)').run(name, this.#vault.seal(name, value))
  }

  #get<T>(name: string): T | undefined {
    const row = this.#db.prepare('SELECT value FROM state WHERE name = ?').get(name)
    return row && this.#vault.open<T>(name, row.value)
  }

  #source(key: Source): string {
    return this.#vault.id('source', key.corpId, key.userId, key.conversationId)
  }

  #message(key: MessageKey): string {
    return this.#vault.id('message', this.#source(key), key.messageId)
  }

  #decode(row: Record<string, unknown>): Entry {
    const context = JSON.stringify([row.id, row.message, row.source, row.stage, row.updated])
    const value = this.#vault.open<Omit<Entry, 'id' | 'stage'>>(context, row.value)
    return { id: row.id as string, stage: row.stage as Stage, ...value }
  }

  #current(key: MessageKey): Entry | undefined {
    const row = this.#db.prepare("SELECT * FROM attempts WHERE message = ? AND stage != 'released'")
      .get(this.#message(key))
    return row && this.#decode(row)
  }

  #attempt(id: string): Entry & { target: Target } {
    const row = this.#db.prepare('SELECT * FROM attempts WHERE id = ?').get(id)
    if (!row) fail('STALE')
    const entry = this.#decode(row)
    if (!entry.target) fail('STALE')
    return { ...entry, target: entry.target }
  }

  #save(entry: Entry, stage: Stage): void {
    const { id, key, target, bindingVersion, receipt } = entry
    const header = [id, this.#message(key), this.#source(key), stage, this.clock()]
    const blob = this.#vault.seal(JSON.stringify(header), { key, target, bindingVersion, receipt })
    this.#db.prepare(`INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET stage=excluded.stage, updated=excluded.updated, value=excluded.value`)
      .run(...header, blob)
  }

  #prune(): void {
    this.#db.prepare(`DELETE FROM attempts WHERE updated <= ?
      AND stage IN ('released', 'rejected', 'accepted', 'ignored')`).run(this.clock() - RETENTION)
  }

  #idle(source: string): void {
    if (this.#db.prepare("SELECT 1 FROM attempts WHERE source = ? AND stage IN ('submitting', 'uncertain')")
      .get(source)) fail('BLOCKED')
  }

  #owner(target: Target): string {
    if (!target.sessionId) fail('INVALID')
    return this.#vault.id('owner', target.host, target.sessionId)
  }

  // Keep a keyed ownership record even after unbinding. The host still has
  // the conversation history. A different chat must never inherit it.
  #bind(source: string, target: Target): string {
    const ownerKey = this.#owner(target)
    const owner = this.#get<string>(ownerKey)
    if (owner && owner !== source) fail('BLOCKED')
    const current = this.#get<Binding>(source)
    if (current) {
      if (!sameTarget(current.target, target)) fail('STALE')
      return current.version
    }
    const version = randomUUID()
    this.#put(ownerKey, source)
    this.#put(source, { target, version })
    return version
  }

  getConfig<T>(): T | undefined {
    return this.#tx(() => this.#get<T>('config'))
  }

  setConfig<T>(config: T): void {
    // Only configuration fields are allowed into the persistent snapshot.
    const keys = ['profile', 'corpId', 'userId', 'name', 'scope', 'directMessages',
      'mentions', 'selectedGroupIds', 'groups', 'id', 'historyFor']
    this.#tx(() => this.#put('config', JSON.parse(JSON.stringify(config, keys))))
  }

  claim(key: MessageKey): boolean {
    return this.#tx(() => {
      this.#prune()
      if (this.#current(key)) return false
      this.#save({ id: randomUUID(), stage: 'preview', key: messageKey(key) }, 'preview')
      return true
    })
  }

  ignored(key: MessageKey): boolean {
    return this.#tx(() => this.#current(key)?.stage === 'ignored')
  }

  ignore(key: MessageKey): void {
    this.#tx(() => {
      const entry = this.#current(key)
      if (entry?.stage !== 'preview' && entry?.stage !== 'rejected') fail('STALE')
      this.#save(entry, 'ignored')
    })
  }

  release(key: MessageKey): void {
    this.#tx(() => {
      this.#db.prepare("DELETE FROM attempts WHERE message = ? AND stage = 'preview'").run(this.#message(key))
    })
  }

  reopen(key: MessageKey): void {
    this.#tx(() => {
      const entry = this.#current(key)
      if (entry?.stage !== 'rejected') fail('STALE')
      this.#save(entry, 'released')
    })
  }

  binding(source: Source): Target | undefined {
    return this.#tx(() => this.#get<Binding>(this.#source(source))?.target)
  }

  unbind(source: Source): void {
    this.#tx(() => {
      const src = this.#source(source)
      this.#idle(src)
      this.#db.prepare('DELETE FROM state WHERE name = ?').run(src)
    })
  }

  begin(key: MessageKey, target: Target): string {
    return this.#tx(() => {
      const src = this.#source(key)
      this.#idle(src)
      const entry = this.#current(key)
      if (entry?.stage !== 'preview') fail('STALE')
      entry.target = cleanTarget(target)
      if (entry.target.sessionId) entry.bindingVersion = this.#bind(src, entry.target)
      else if (this.#get(src)) fail('STALE')
      this.#save(entry, 'submitting')
      return entry.id
    })
  }

  // Admission and execution are deliberately separate transactions. Never
  // downgrade an acknowledged input to a retry just because waiting failed.
  settle(id: string, receipt: Receipt): void {
    const inconsistent = this.#tx(() => {
      const entry = this.#attempt(id)
      if (entry.stage !== 'submitting' && entry.stage !== 'uncertain') fail('STALE')
      const target = entry.target
      const saved = summarize(receipt)
      const accepted = saved.admission === 'accepted'
      const rejected = saved.admission === 'rejected'
      let conflict = (accepted && saved.delivery === 'none') ||
        (rejected && (saved.delivery === 'start_now' || saved.delivery === 'queued'))

      if (target.sessionId) {
        // A local rejection before dispatch need not have a host session ID.
        if (saved.created || (accepted && !saved.sessionId) ||
            (saved.sessionId && saved.sessionId !== target.sessionId) ||
            (saved.projectId && saved.projectId !== target.projectId)) conflict = true
      } else if (saved.created && saved.sessionId) {
        // A new project may only have a stable ID after createSession returns.
        const actual = { ...target, projectId: saved.projectId ?? target.projectId, sessionId: saved.sessionId }
        try {
          entry.bindingVersion = this.#bind(this.#source(entry.key), actual)
        } catch (error) {
          if (!(error instanceof StoreError) || !['BLOCKED', 'STALE'].includes(error.code)) throw error
          conflict = true
        }
      } else if (accepted || saved.created || saved.sessionId || entry.bindingVersion) {
        conflict = true
      }
      if (conflict) saved.admission = 'unknown'
      entry.receipt = saved
      this.#save(entry, saved.admission === 'unknown' ? 'uncertain' : saved.admission)
      return conflict
    })
    // The freeze itself must be durable before the caller sees the error.
    if (inconsistent) fail('UNCERTAIN')
  }

  finish(id: string, outcome: Outcome): void {
    this.#tx(() => {
      const entry = this.#attempt(id)
      if (entry.stage !== 'accepted' || entry.receipt?.admission !== 'accepted' ||
          (entry.receipt.outcome && entry.receipt.outcome !== 'unknown') ||
          this.#get<Binding>(this.#source(entry.key))?.version !== entry.bindingVersion) fail('STALE')
      if (!['completed', 'failed', 'unknown'].includes(outcome)) fail('INVALID')
      entry.receipt.outcome = outcome
      this.#save(entry, 'accepted')
    })
  }

  receipt(key: MessageKey): SavedReceipt | undefined {
    return this.#tx(() => this.#current(key)?.receipt)
  }

  pending(): Pending[] {
    return this.#tx(() => {
      const rows = this.#db.prepare("SELECT * FROM attempts WHERE stage = 'uncertain' ORDER BY rowid").all()
      return rows.map(row => {
        const { id, key, target, receipt } = this.#decode(row)
        if (!target) fail('STORAGE')
        return { id, key, target: this.#get<Binding>(this.#source(key))?.target ?? target, receipt }
      })
    })
  }

  resolve(id: string, decision: 'received' | 'missing' | 'abandon', verifiedTarget?: Target): void {
    this.#tx(() => {
      const entry = this.#attempt(id)
      if (entry.stage !== 'uncertain') fail('STALE')
      if (decision === 'abandon') {
        this.#save(entry, 'ignored')
        return
      }
      if (decision !== 'received' && decision !== 'missing') fail('INVALID')
      const src = this.#source(entry.key)
      const binding = this.#get<Binding>(src)
      const target = verifiedTarget ? cleanTarget(verifiedTarget) : binding?.target
      if (!target?.sessionId) fail('BLOCKED')
      if (entry.target.host !== target.host || entry.target.workspace !== target.workspace ||
          (entry.target.sessionId && !sameTarget(entry.target, target))) fail('STALE')
      entry.bindingVersion = this.#bind(src, target)
      if (decision === 'received') {
        entry.receipt = { delivery: 'unknown', admission: 'accepted', sessionId: target.sessionId,
          projectId: target.projectId, outcome: 'unknown' }
        this.#save(entry, 'accepted')
      } else {
        // A new claim and a fresh preview are required even after reconciliation.
        this.#save(entry, 'released')
      }
    })
  }

  clear(): void {
    this.#tx(() => {
      if (this.#db.prepare("SELECT 1 FROM attempts WHERE stage IN ('submitting', 'uncertain')").get()) fail('BLOCKED')
      this.#db.exec("DELETE FROM attempts; DELETE FROM state WHERE name != 'key-check'")
    })
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#vault.destroy()
    try { this.#db.close() } catch (err) { storageError(err) }
  }
}
