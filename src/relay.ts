import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { allowed, compose, keyOf, kib, normalized, sameSource, sourceKey } from './context.js'
import type { AppConfig, Feed, Host, Incoming, Outcome, Reading, Receipt, Status, Target } from './types.js'
import type { Store } from './store.js'

const codes = new Set(['AUTH','BLOCKED','BUSY','EXPIRED','INVALID','LIMIT','MISMATCH','OFFLINE',
  'PARTIAL','REJECTED','REVOKED','SCOPE','STALE','STORAGE','UNCERTAIN','UNSUPPORTED','UNVERIFIED',
  'KEYCHAIN','NO_DWS','NOT_READY','DUPLICATE'])
export function errorCode(e: unknown): string {
  return e instanceof Error && codes.has(e.message) ? e.message : 'INTERNAL'
}
export function requireThat(value: unknown, code = 'INVALID'): asserts value {
  if (!value) throw new Error(code)
}
interface Draft { token: string; target: Target; prompt: string; selected: string[] }
interface Card {
  id: string
  item: Incoming
  expires: number
  reading?: Reading
  readWithHistory?: boolean
  draft?: Draft
  busy: boolean
  submitted: boolean
  error?: string
}
type Stage = 'accepted' | 'rejected' | 'unknown'
interface Result {
  id: string
  source: string
  sessionId?: string
  admission: Stage
  delivery: Receipt['delivery']
  outcome?: Outcome
  reason?: string
}
const ttl = 15 * 60_000
const maxBytes = 8 * 1024 * 1024
const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x))

/** One account at a time. UI state is memory-only and all approvals are single-use. */
export class Relay {
  private cards = new Map<string, Card>()
  private results: Result[] = []
  private statuses = new Map<string, Status>()
  private writes = new Set<string>()
  private stopFeed?: () => Promise<void>
  private generation = 0
  private config?: AppConfig
  private running = false
  private jobs: Array<() => void> = []
  private reading = 0
  private duplicates = 0
  private issue?: string
  private revision = 0
  private bump() { this.revision++; this.changed() }

  constructor(readonly feed: Feed, private host: Host, readonly store: Store,
              private changed = () => {}, private now = Date.now, readonly previewOnly = false) {
    this.config = store.getConfig<AppConfig>()
  }
  get active() { return this.running }
  get count() { return this.cards.size }
  get writing() { return this.writes.size !== 0 }
  get settings() { return this.config }
  get version() { return this.revision }

  async start(config: AppConfig) {
    requireThat(!this.running && !this.writing, 'BUSY')
    const { profile, scope } = config
    requireThat(profile.profile === profile.corpId + ':' + profile.userId && profile.corpId && profile.userId)
    requireThat(scope.directMessages || scope.mentions || scope.selectedGroupIds.length, 'SCOPE')
    requireThat(scope.selectedGroupIds.every(id => config.groups.some(g => g.id === id)))
    const gen = ++this.generation
    const accounts = await this.feed.profiles()
    requireThat(accounts.some(p => p.profile === profile.profile && p.corpId === profile.corpId &&
      p.userId === profile.userId), 'AUTH')
    requireThat(this.generation === gen, 'STALE')
    this.config = structuredClone(config)
    this.store.setConfig(this.config)
    this.statuses.clear()
    this.results = []
    this.duplicates = 0
    this.issue = undefined
    this.running = true
    this.bump()
    try {
      const stop = await this.feed.listen(profile, scope, event => {
        if (gen !== this.generation) return
        try { this.ingest(event) } catch (e) { this.issue = errorCode(e); this.bump() }
      }, status => {
        if (gen !== this.generation) return
        if (status.state === 'skipped') this.issue = status.code
        else this.statuses.set(status.groupId ?? '', status)
        this.bump()
        if (status.code === 'AUTH' && !status.groupId) {
          this.issue = 'AUTH'
          void this.pause().catch(() => { this.issue = 'OFFLINE' })
        }
      })
      if (gen !== this.generation) await stop()
      else this.stopFeed = stop
    } catch (e) {
      if (gen === this.generation) await this.pause()
      throw e
    }
  }
  async pause() {
    ++this.generation
    this.running = false
    const stop = this.stopFeed
    this.stopFeed = undefined
    this.statuses.clear()
    const rows = [...this.cards.values()]
    this.cards.clear()
    this.bump()
    try {
      for (const row of rows) if (!row.submitted) this.store.release(keyOf(row.item))
    } finally { await stop?.() }
  }
  expire() {
    for (const row of this.cards.values()) {
      if ((!row.submitted || row.error === 'REJECTED') && this.now() >= row.expires) {
        this.store.release(keyOf(row.item))
        this.cards.delete(row.id)
        this.issue = 'EXPIRED'
        this.bump()
      }
    }
  }
  private valid(row: Card) {
    requireThat(this.cards.get(row.id) === row && this.running && this.config, 'STALE')
    requireThat(this.now() < row.expires, 'EXPIRED')
    requireThat(allowed(this.config, row.item, this.now()), 'SCOPE')
    return this.config
  }
  private take(id: string) {
    const row = this.cards.get(id)
    requireThat(row, 'STALE')
    this.valid(row)
    requireThat(!row.busy && !row.submitted, 'BUSY')
    return row
  }
  private first(row: Card) {
    return [...this.cards.values()].find(c => sameSource(c.item, row.item)) === row
  }
  private bytes() { return [...this.cards.values()].reduce((sum,c) => sum + size(c), 0) }
  private async fetch(row: Card, history: boolean) {
    if (this.reading >= 4) await new Promise<void>(resume => this.jobs.push(resume))
    else this.reading++
    try {
      const cfg = this.valid(row)
      const reading = await this.feed.read(cfg.profile, row.item, history)
      this.valid(row)
      return normalized(row.item, reading, history, m => this.store.ignored(keyOf(m)))
    } finally {
      const release = this.jobs.shift()
      if (release) release()
      else this.reading--
    }
  }
  private ingest(item: Incoming) {
    if (!this.running || !this.config || !allowed(this.config, item, this.now())) return
    this.expire()
    const row: Card = { id: randomUUID(), item, expires: this.now()+ttl, busy:false, submitted:false }
    if (this.cards.size >= 100 || this.bytes()+size(row)>maxBytes) {
      this.issue='LIMIT'; this.bump(); return
    }
    if (!this.store.claim(keyOf(item))) { this.duplicates++; this.bump(); return }
    this.cards.set(row.id, row)
    void this.refresh(row.id).catch(() => {})
  }
  async refresh(id: string, history?: boolean) {
    const row = this.take(id)
    const cfg = this.valid(row)
    const cid = row.item.conversationId
    if (history !== undefined) {
      requireThat(!this.writes.has(sourceKey(row.item)), 'BLOCKED')
      for (const c of this.cards.values()) if (sameSource(c.item,row.item) && c.busy) throw new Error('BUSY')
      const update = new Set(cfg.historyFor)
      if (history) update.add(cid)
      else update.delete(cid)
      const next = {...cfg, historyFor:[...update]}
      this.store.setConfig(next)
      this.config = next
      for (const c of this.cards.values()) if (sameSource(c.item,row.item) && !c.submitted) {
        c.draft = undefined
        if (!history && c.reading) {
          c.reading.history = []
          c.readWithHistory = false
        }
      }
    }
    row.busy = true
    row.error = undefined
    row.draft = undefined
    row.reading = undefined
    row.readWithHistory = false
    this.bump()
    try {
      const withHistory = this.config!.historyFor.includes(cid)
      const data = await this.fetch(row, withHistory)
      const now = this.valid(row)
      if (withHistory && !now.historyFor.includes(cid)) data.history = []
      requireThat(this.bytes()+size(data)<maxBytes, 'LIMIT')
      row.reading = data
      row.readWithHistory = withHistory && now.historyFor.includes(cid)
    } catch (e) {
      row.error = errorCode(e)
      if (row.error === 'SCOPE' && this.cards.get(id) === row) {
        this.store.ignore(keyOf(row.item))
        this.cards.delete(id)
      }
      throw e
    }
    finally { row.busy=false; this.bump() }
  }
  ignore(id: string) {
    const row = this.cards.get(id)
    requireThat(row && !row.busy && (!row.submitted || row.error === 'REJECTED'), 'STALE')
    this.valid(row)
    requireThat(!this.writes.has(sourceKey(row.item)), 'BLOCKED')
    this.store.ignore(keyOf(row.item))
    this.cards.delete(id)
    for (const other of this.cards.values()) {
      if (other.reading && sameSource(other.item,row.item)) {
        other.reading.history = other.reading.history.filter(m => m.messageId !== row.item.messageId)
        other.draft = undefined
      }
    }
    this.bump()
  }
  unbind(id: string) {
    const row = this.take(id)
    requireThat(!this.writes.has(sourceKey(row.item)), 'BLOCKED')
    requireThat(![...this.cards.values()].some(c => sameSource(c.item,row.item) && c.busy), 'BUSY')
    this.store.unbind(row.item)
    for (const c of this.cards.values()) if (sameSource(c.item,row.item)) c.draft=undefined
    this.bump()
  }
  async preview(id: string, selected: string[], sessionId?: string) {
    const row = this.take(id)
    requireThat(!this.previewOnly, 'KEYCHAIN')
    requireThat(this.first(row) && !this.writes.has(sourceKey(row.item)), 'BLOCKED')
    requireThat(row.reading?.verified, 'UNVERIFIED')
    requireThat(!this.store.pending().some(p => sameSource(p.key,row.item)), 'BLOCKED')
    const prompt = compose(row.reading, selected)
    const binding = this.store.binding(row.item)
    requireThat(!binding || !sessionId || binding.sessionId === sessionId, 'STALE')
    row.busy=true
    row.draft=undefined
    this.bump()
    try {
      requireThat(await this.host.grant(), 'AUTH')
      this.valid(row)
      const target = await this.host.target(binding?.sessionId ?? sessionId)
      this.valid(row)
      requireThat(target.sessionId === (binding?.sessionId ?? sessionId) &&
        (!binding || isDeepStrictEqual(binding, target)), 'STALE')
      requireThat(compose(row.reading, selected) === prompt && isDeepStrictEqual(this.store.binding(row.item), binding), 'STALE')
      requireThat(this.bytes()+size(prompt)<maxBytes, 'LIMIT')
      row.draft = { target, selected:[...selected], prompt, token: randomUUID() }
      return row.draft
    } finally { row.busy=false; this.bump() }
  }
  cancelDraft(id: string) {
    this.take(id).draft = undefined
    this.bump()
  }
  async confirm(id: string, token: string) {
    const row = this.take(id)
    const draft = row.draft
    requireThat(draft && draft.token === token, 'STALE')
    const source = sourceKey(row.item)
    requireThat(this.first(row) && !this.writes.has(source), 'BLOCKED')
    requireThat(this.writes.size < 2, 'BUSY')
    const cfg = this.valid(row)
    this.writes.add(source)
    row.busy=true
    this.bump()
    try {
      const {target,selected,prompt} = draft
      await this.host.prepare(target)
      this.valid(row)
      const accounts = await this.feed.profiles()
      requireThat(accounts.some(p => p.profile === cfg.profile.profile &&
        p.userId === row.item.userId && p.corpId === row.item.corpId), 'AUTH')
      const recheck = await this.fetch(row, selected.length > 0)
      this.valid(row)
      requireThat(row.draft === draft && row.reading && recheck.verified &&
        isDeepStrictEqual(row.reading.current, recheck.current), 'STALE')
      const chosen = (r: Reading) => r.history.filter(h => selected.includes(h.messageId))
      requireThat(isDeepStrictEqual(chosen(recheck), chosen(row.reading)), 'STALE')
      const attempt = this.store.begin(keyOf(row.item), target)
      row.submitted=true
      row.draft=undefined
      let receipt: Receipt
      try { receipt = await this.host.send(target,prompt) }
      catch { receipt = { admission:'unknown', delivery:'unknown' } }
      this.store.settle(attempt, receipt)
      const result: Result = { id:attempt, source:row.item.conversationId, sessionId:receipt.sessionId,
        admission: receipt.admission, delivery:receipt.delivery,
        reason:receipt.reason === 'proto.sessionNotFound' ? receipt.reason : undefined }
      if (receipt.reason && codes.has(receipt.reason)) result.reason=receipt.reason
      this.results.unshift(result)
      this.results.length = Math.min(30,this.results.length)
      if (receipt.admission === 'rejected') {
        row.error='REJECTED'
      } else this.cards.delete(id)
      this.bump()
      if (receipt.admission === 'accepted') {
        result.outcome='unknown'
        if (receipt.operation) {
          const actual = {...target,sessionId:receipt.sessionId,projectId:receipt.projectId ?? target.projectId}
          try { result.outcome = await this.host.wait(actual,receipt.operation) } catch { /* never retry */ }
        }
        this.store.finish(attempt,result.outcome)
      }
      return result
    } catch (e) {
      if (row.submitted) this.cards.delete(id)
      else { row.error=errorCode(e); row.reading=undefined }
      throw e
    } finally {
      row.draft=undefined
      row.busy=false
      this.writes.delete(source)
      this.bump()
    }
  }
  async reopen(id: string) {
    const row = this.cards.get(id)
    requireThat(row?.submitted && row.error === 'REJECTED' && !row.busy,'STALE')
    this.valid(row)
    const key = keyOf(row.item)
    this.store.reopen(key)
    requireThat(this.store.claim(key),'STALE')
    row.submitted=false
    await this.refresh(id)
  }
  resolve(id: string, decision:'received'|'missing'|'abandon') {
    this.store.resolve(id,decision)
    this.bump()
  }
  snapshot(id?: string) {
    this.expire()
    const cards=[...this.cards.values()]
    const row = cards.find(c => c.id===id) ?? cards[0]
    return {
      previewOnly:this.previewOnly, revision:this.version, running:this.running, writing:this.writing,
      config:this.settings, statuses:[...this.statuses.values()], duplicates:this.duplicates, issue:this.issue,
      results: this.results, pending:this.store.pending(),
      queue:cards.map(c => ({id:c.id, sender:c.item.sender, conversationId:c.item.conversationId,
        time:c.item.time, rule:c.item.rule, busy:c.busy, error:c.error})),
      current: row && {
        id:row.id, message:row.reading?.current ?? {...keyOf(row.item), time:row.item.time,
          sender:row.item.sender, text:row.item.text}, history:row.reading?.history ?? [],
        gaps:row.reading?.gaps ?? [],verified: !!row.reading?.verified, expires:row.expires,
        first:this.first(row), draft:row.draft, busy:row.busy, error:row.error,
        binding:this.store.binding(row.item), historyOn:this.config?.historyFor.includes(row.item.conversationId),
        readWithHistory: !!row.readWithHistory
      }
    }
  }
}
