import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Incoming, MessageKey, Origin, Outcome, Receipt, Rule, Scope, Sent, Source, Target, TextMessage } from './types.js'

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

export interface ReplySpec extends Source {
  peerId: string
  outboundId: string
  sentAt: number
  expires: number
  topics: string[]
  origin: Origin
}
interface Candidate {
  key: MessageKey
  id: string
  digest: string
  quoted?: string
}
export interface Mapping extends Sent {
  retrieval?: 'issued'|'read'|'background'
  silent?: boolean
  continuous?: boolean
  temporary?: boolean
  parent?: string
  lastReply?: {time:number;peerId:string}
  id: string
  origin: Origin
  expires: number
  candidate?: Candidate & {peerId: string;rule: Rule;order?:number}
  stopped?: boolean
}
interface Waiting extends ReplySpec { candidate?: Candidate; stopped?: boolean }
type Stage = 'reserved' | 'preview' | 'submitting' | 'uncertain' | 'accepted' | 'rejected' | 'ignored' | 'released'
type SavedReceipt = Omit<Receipt, 'operation'> & { commandId?: string, outcome?: Outcome }
interface Binding { version: string; target: Target }
interface Entry {
  id: string
  stage: Stage
  key: MessageKey
  route: string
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

// 启动时只读检查标志。没有明确开启过的旧版本不触发钥匙串、DWS 或会话授权。
const startup='auto-return-start-v1'
export function hasAutoStart(file:string):boolean {
  try {
    const dir=lstatSync(dirname(file))
    const info=lstatSync(file)
    if (!info.isFile() || !dir.isDirectory() || info.uid!==process.getuid?.() ||
        dir.uid!==info.uid || info.nlink!==1 || (dir.mode|info.mode)&0o077) return false
    const db=new DatabaseSync(file,{readOnly:true})
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
      return !!db.prepare('SELECT 1 FROM state WHERE name=?').get(startup)
    } finally {db.close()}
  } catch {return false}
}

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

  // Only session ownership and the write lock are shared in direct mode.
  // Message identity always uses the real chat, including across mode changes.
  #route(source: Source, scope?: Scope): string {
    if (scope === undefined) return this.#source(source)
    if (typeof scope?.directMessages !== 'boolean' || typeof scope.mentions !== 'boolean' ||
        !Array.isArray(scope.selectedGroupIds)) fail('INVALID')
    const groups = [...new Set(scope.selectedGroupIds)].sort()
    return this.#vault.id('direct', source.corpId, source.userId,
      String(scope.directMessages), String(scope.mentions), ...groups)
  }

  #message(key: MessageKey): string {
    return this.#vault.id('message', this.#source(key), key.messageId)
  }

  #decode(row: Record<string, unknown>): Entry {
    const context = JSON.stringify([row.id, row.message, row.source, row.stage, row.updated])
    // The existing authenticated source column also carries the direct route
    // after begin(). Recovery never depends on the current listening scope.
    const value = this.#vault.open<Omit<Entry, 'id' | 'stage' | 'route'>>(context, row.value)
    return { id: row.id as string, stage: row.stage as Stage, route: row.source as string, ...value }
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
    const header = [id, this.#message(key), entry.route, stage, this.clock()]
    const blob = this.#vault.seal(JSON.stringify(header), { key, target, bindingVersion, receipt })
    this.#db.prepare(`INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET source=excluded.source, stage=excluded.stage,
        updated=excluded.updated, value=excluded.value`)
      .run(...header, blob)
  }

  #prune(): void {
    this.#pruneRoutes()
    const wait = this.#get<Waiting>('reply')
    if (wait && wait.expires <= this.clock() - RETENTION) {
      const entry = wait.candidate && this.#current(wait.candidate.key)
      if (entry?.stage === 'reserved') this.#save(entry,'ignored')
      if (entry?.stage!=='uncertain' && entry?.stage!=='submitting')
        this.#db.prepare("DELETE FROM state WHERE name='reply'").run()
    }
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
  #bind(source: string, target: Target, existingOnly = false): string {
    const ownerKey = this.#owner(target)
    const owner = this.#get<string>(ownerKey)
    if (owner && owner !== source) fail('BLOCKED')
    const current = this.#get<Binding>(source)
    if (current) {
      if (!sameTarget(current.target, target)) fail('STALE')
      return current.version
    }
    if (existingOnly) fail('BLOCKED')
    const version = randomUUID()
    this.#put(ownerKey, source)
    this.#put(source, { target, version })
    return version
  }

  // 发送记录与普通会话绑定分开保存，按消息而非联系人分配。最多保留一天。
  #routes(): Mapping[] { return this.#get<Mapping[]>('sent-routes') ?? [] }

  #pruneRoutes() {
    const all=this.#routes()
    const keep=all.filter(r=>{
      if (r.expires>this.clock()) return true
      const entry=r.candidate && this.#current(r.candidate.key)
      if (entry?.stage==='uncertain' || entry?.stage==='submitting') return true
      if (entry?.stage==='reserved') this.#save(entry,'ignored')
      return false
    })
    if (all.length!==keep.length) this.#put('sent-routes',keep)
    return keep
  }

  recordSend(sent: Sent, origin: Origin, options: Pick<Mapping,'continuous'|'temporary'|'silent'>={}): void {
    this.#tx(()=>{
      const {corpId,userId,conversationId,outboundId,peerId,peerUserId,selfId,sentAt,kind}=sent
      const {workspace,projectId,sessionId}=origin
      if (![corpId,userId,conversationId,outboundId,selfId,workspace,projectId,sessionId].every(valid) ||
          !['direct','group'].includes(kind) || kind==='direct' && !valid(peerId) && !valid(peerUserId) ||
          !Number.isSafeInteger(sentAt) || sentAt>this.clock()+5000 || sentAt+86400_000<=this.clock()) fail('INVALID')
      const list=this.#pruneRoutes()
      const id=this.#vault.id('sent',this.#source(sent),outboundId)
      const old=list.find(m=>m.id===id)
      if (old) {
        if (old.origin.sessionId!==sessionId || old.origin.projectId!==projectId || old.origin.workspace!==workspace ||
            old.selfId!==selfId || old.kind!==kind || old.peerId!==peerId || old.peerUserId!==peerUserId) fail('MISMATCH')
        return
      }
      if (list.length>=512) fail('LIMIT')
      list.push({id,corpId,userId,conversationId,outboundId,peerId,peerUserId,selfId,sentAt,kind,
        silent:options.silent===true,continuous:options.continuous===true,temporary:kind==='group' && options.temporary===true,
        origin:{workspace,projectId,sessionId},expires:sentAt+86400_000})
      this.#put('sent-routes',list)
    })
  }

  returns() {
    return this.#tx(()=>this.#pruneRoutes().map(r=>{
      const entry=r.candidate && this.#current(r.candidate.key)
      const stage=r.stopped ? 'stopped' : !r.candidate ? 'waiting' :
        entry?.id===r.candidate.id ? entry.stage : 'unknown'
      return {...r,stage,receipt:entry?.receipt}
    }))
  }

  #match(m:Incoming) {
    if (!m.peerId || m.fromRecent || !['direct','group','mention'].includes(m.rule)) return
    // 每次出站只有一个匹配入口。后续回复各自保留投递凭据，旧版单条等待不自动升级。
    const options=this.#routes().filter(r=>!r.stopped && !r.parent && r.expires>this.clock() &&
      (!r.candidate || r.continuous && (!!m.quoteId || r.lastReply &&
        m.time>=r.lastReply.time && m.time-r.lastReply.time<=30*60_000)) &&
      r.corpId===m.corpId && r.userId===m.userId && r.conversationId===m.conversationId &&
      r.selfId!==m.peerId && r.outboundId!==m.messageId && m.time>=r.sentAt && m.time<r.expires &&
      r.kind===(m.rule==='direct' ? 'direct' : 'group') &&
      (m.quoteId===undefined || m.quoteId===r.outboundId))
    // 先按聊天判断歧义，不能因某次通讯录缺少开放 ID，把另一个原会话当成唯一目标。
    if (new Set(options.map(r=>r.origin.sessionId)).size!==1) return
    const verified=options.filter(r=>r.kind==='group'
      ? !!m.quoteId || !r.lastReply || r.lastReply.peerId===m.peerId
      : r.peerId ? m.peerId===r.peerId : !!m.quoteId)
    if (verified.length) return verified.reduce((a,b)=>a.sentAt>b.sentAt?a:b)
  }

  route(m:Incoming) { return this.#tx(()=>this.#match(m)) }

  reserveReturn(expected:Mapping,m:Incoming) {
    return this.#tx(()=>{
      const list=this.#routes()
      const r=list.find(v=>v.id===expected.id)
      const entry=this.#current(m)
      if (!m.peerId || !r || this.#match(m)?.id!==r.id || entry?.stage!=='preview') fail('STALE')
      entry.route=this.#vault.id('reply-origin',r.origin.sessionId)
      entry.target={host:'zcode:origin',...r.origin}
      this.#save(entry,'reserved')
      if (r.continuous && (!r.lastReply || r.lastReply.time<=m.time))
        r.lastReply={time:m.time,peerId:m.peerId}
      const slot=r.candidate ? {...r,retrieval:undefined,parent:r.id,id:entry.id} : r
      if (slot!==r) {
        if (list.length>=512) fail('LIMIT')
        list.push(slot)
      }
      const order=Number(this.#db.prepare('SELECT rowid FROM attempts WHERE id=?').get(entry.id)?.rowid)
      slot.candidate={id:entry.id,key:messageKey(m),order,digest:this.replyDigest(m),quoted:m.quoteId,
        peerId:m.peerId,rule:m.rule}
      this.#put('sent-routes',list)
      return slot.id
    })
  }

  // 只记读取进度，不持久化原话、读取凭据或临时命令。
  markRetrieval(id:string,stage:'issued'|'read') {
    this.#tx(()=>{
      const list=this.#routes()
      const r=list.find(m=>m.candidate?.id===id)
      if (!r || r.stopped || r.expires<=this.clock()) fail('STALE')
      const entry=this.#attempt(id)
      if (stage==='issued' ? entry.stage!=='reserved' :
          r.retrieval!=='issued' || !['submitting','accepted','uncertain'].includes(entry.stage)) fail('STALE')
      r.retrieval=stage
      this.#put('sent-routes',list)
    })
  }

  endReturn(id:string) {
    this.#tx(()=>{
      const list=this.#routes()
      const r=list.find(v=>v.id===id)
      if (!r || r.stopped) fail('STALE')
      const root=r.parent ?? r.id
      for (const slot of list) {
        if (slot.id!==root && slot.parent!==root) continue
        if (slot.candidate) {
          const entry=this.#attempt(slot.candidate.id)
          if (entry.stage==='submitting') fail('BUSY')
          if (entry.stage==='reserved') this.#save(entry,'ignored')
        }
        slot.stopped=true
      }
      this.#put('sent-routes',list)
    })
  }

  #waitingFor(id:string) {
    const single=this.#get<Waiting>('reply')
    return single?.candidate?.id===id ? single : this.#routes().find(r=>r.candidate?.id===id)
  }

  // 只允许一个显式、限时的等待事项。独立于单聊绑定和总收件会话。
  armReply(spec: ReplySpec): void {
    this.#tx(() => {
      const previous = this.#get<Waiting>('reply')
      if (previous && !previous.stopped) {
        const stage = previous.candidate && this.#current(previous.candidate.key)?.stage
        if (previous.outboundId===spec.outboundId || (!stage && previous.expires>this.clock()) ||
            stage && !['accepted','rejected','ignored'].includes(stage)) fail('BLOCKED')
      }
      const { corpId, userId, conversationId, peerId, outboundId, sentAt, expires, topics, origin } = spec
      const { workspace, projectId, sessionId } = origin
      if (![corpId,userId,conversationId,peerId,outboundId,workspace,projectId,sessionId].every(valid) ||
          !workspace.startsWith('/') || !/^sess_[a-zA-Z0-9._-]+$/.test(sessionId) ||
          !Number.isSafeInteger(sentAt) || sentAt > this.clock() || !Number.isSafeInteger(expires) ||
          expires <= this.clock() || expires - sentAt > 48 * 3600_000 ||
          !Array.isArray(topics) || topics.length < 1 || topics.length > 8 ||
          !topics.every(s => valid(s) && s.replace(/\s+/gu,'').length >= 3 && s.length <= 48)) fail('INVALID')
      this.#put('reply', { corpId, userId, conversationId, peerId, outboundId, sentAt, expires,
        topics, origin: { workspace, projectId, sessionId } })
    })
  }

  reply() {
    return this.#tx(() => {
      const w = this.#get<Waiting>('reply')
      if (!w) return
      const entry = w.candidate && this.#current(w.candidate.key)
      const stage = w.stopped ? 'stopped' : w.candidate ?
        entry?.id === w.candidate.id ? entry.stage : 'unknown' : 'waiting'
      return { ...w, stage, receipt: entry?.receipt }
    })
  }

  // 只保存入站键和带密钥的摘要。繁忙时不持久化正文或展示名。
  replyDigest(m: TextMessage): string {
    return this.#vault.id('reply-check', JSON.stringify([messageKey(m),m.time,m.sender,m.text,m.quoteId,...m.mediaDigest?[m.mediaDigest]:[]]))
  }

  reserveReply(spec: ReplySpec, m: TextMessage): void {
    this.#tx(() => {
      const w = this.#get<Waiting>('reply')
      const entry = this.#current(m)
      if (!w || w.stopped || w.candidate || this.clock() >= w.expires || w.sentAt >= m.time ||
          m.time >= w.expires || w.outboundId !== spec.outboundId || w.peerId !== spec.peerId ||
          this.#source(w) !== this.#source(m) || entry?.stage !== 'preview') fail('STALE')
      entry.route = this.#vault.id('reply-origin', w.origin.sessionId)
      entry.target = { host: 'zcode:origin', ...w.origin }
      this.#idle(entry.route)
      this.#save(entry, 'reserved')
      w.candidate = { key: messageKey(m), id: entry.id, digest: this.replyDigest(m), quoted:m.quoteId }
      this.#put('reply', w)
    })
  }

  submitReply(id: string, busy = false, background = false): void {
    this.#tx(() => {
      const w = this.#waitingFor(id)
      const entry = this.#attempt(id)
      if (!w || w.candidate?.id !== id || w.stopped ||
          entry.stage !== (busy ? 'submitting' : 'reserved')) fail('STALE')
      if (!busy && this.clock() >= w.expires) fail('EXPIRED')
      if (!busy) this.#idle(entry.route)
      if (background) {
        const list=this.#routes()
        const slot=list.find(r=>r.candidate?.id===id)
        if (!slot || busy) fail('STALE')
        slot.silent=true
        slot.retrieval='background'
        this.#put('sent-routes',list)
      }
      this.#save(entry, busy ? 'reserved' : 'submitting')
    })
  }

  stopReply(): void {
    this.#tx(() => {
      const w = this.#get<Waiting>('reply')
      if (!w) fail('STALE')
      if (w.candidate) {
        const entry = this.#attempt(w.candidate.id)
        if (entry.stage !== 'reserved') fail('BLOCKED')
        this.#save(entry,'ignored')
      }
      this.#put('reply', {...w, stopped:true})
    })
  }

  getConfig<T>(): T | undefined {
    return this.#tx(() => this.#get<T>('config'))
  }

  setConfig<T>(config: T): void {
    // Only configuration fields are allowed into the persistent snapshot.
    const keys = ['profile', 'corpId', 'userId', 'name', 'scope', 'directMessages',
      'mentions', 'selectedGroupIds', 'groups', 'id', 'historyFor',
      'continuous','temporaryGroups','readOriginal','silentReplies']
    this.#tx(() => {
      this.#db.prepare('DELETE FROM state WHERE name=?').run(startup)
      this.#put('config', JSON.parse(JSON.stringify(config, keys)))
    })
  }

  // 绑定完整的已确认配置。只在成功开启自动回投后写入，改动账号、范围或模式必须重新确认。
  setAutoStart(enabled:boolean) {
    this.#tx(()=>{
      if (!enabled) {this.#db.prepare('DELETE FROM state WHERE name=?').run(startup);return}
      const config=this.#get('config')
      if (!config) fail('STALE')
      this.#put(startup,this.#vault.id(startup,JSON.stringify(config)))
    })
  }
  autoStart() {
    return this.#tx(()=>{
      const value=this.#get<string>(startup)
      const config=this.#get('config')
      return !!value && !!config && value===this.#vault.id(startup,JSON.stringify(config))
    })
  }

  claim(key: MessageKey): boolean {
    return this.#tx(() => {
      this.#prune()
      if (this.#current(key)) return false
      this.#save({ id: randomUUID(), stage: 'preview', key: messageKey(key), route: this.#source(key) }, 'preview')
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

  // Display only. Routing and deduplication always use the full keyed digest.
  sourceTag(source: Source, scope: Scope): string {
    if (this.#closed) fail('STORAGE')
    if (scope === undefined) fail('INVALID')
    return this.#vault.id('source-tag', this.#route(source, scope), this.#source(source)).slice(0, 8)
  }

  binding(source: Source, scope?: Scope): Target | undefined {
    return this.#tx(() => this.#get<Binding>(this.#route(source, scope))?.target)
  }

  unbind(source: Source, scope?: Scope): void {
    this.#tx(() => {
      const src = this.#route(source, scope)
      this.#idle(src)
      this.#db.prepare('DELETE FROM state WHERE name = ?').run(src)
    })
  }

  begin(key: MessageKey, target: Target, scope?: Scope): string {
    return this.#tx(() => {
      const src = this.#route(key, scope)
      this.#idle(src)
      const entry = this.#current(key)
      if (entry?.stage !== 'preview') fail('STALE')
      entry.route = src
      entry.target = cleanTarget(target)
      if (entry.target.sessionId) {
        // A direct route must start with a new session, even after unbinding.
        entry.bindingVersion = this.#bind(src, entry.target, scope !== undefined)
      } else if (this.#get(src)) fail('STALE')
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
          entry.bindingVersion = this.#bind(entry.route, actual)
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
          this.#get<Binding>(entry.route)?.version !== entry.bindingVersion) fail('STALE')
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
        const { id, key, route, target, receipt } = this.#decode(row)
        if (!target) fail('STORAGE')
        return { id, key, target: this.#get<Binding>(route)?.target ?? target, receipt }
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
      const src = entry.route
      const binding = this.#get<Binding>(src)
      const target = verifiedTarget ? cleanTarget(verifiedTarget) : binding?.target
      if (entry.target.host==='zcode:origin') {
        const w=this.#waitingFor(id)
        if (decision==='missing' || w?.candidate?.id!==id ||
            !sameTarget(entry.target,{host:'zcode:origin',...w.origin})) fail('BLOCKED')
        entry.receipt = {delivery:'unknown',admission:'accepted',sessionId:entry.target.sessionId,
          projectId:entry.target.projectId,outcome:'unknown'}
        this.#save(entry,'accepted')
        return
      }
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
