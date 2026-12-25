import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { allowed, compose, keyOf, normalized, sameSource, sourceKey } from './context.js'
import type { AppConfig, Feed, Host, Incoming, Outcome, Reading, Receipt, Status, Target } from './types.js'
import { AutoReturns, localSource, type CaptureSource } from './auto.js'
import { ReplyWatch } from './reply.js'
import type { Store } from './store.js'
import { Lookups } from './lookup.js'

const codes = new Set(['AUTH','BLOCKED','BUSY','EXPIRED','INVALID','LIMIT','MISMATCH','OFFLINE',
  'PARTIAL','REJECTED','REVOKED','SCOPE','STALE','STORAGE','UNCERTAIN','UNSUPPORTED','UNVERIFIED',
  'KEYCHAIN','NO_DWS','NOT_READY','DUPLICATE'])
export function errorCode(e: unknown): string {
  return e instanceof Error && codes.has(e.message) ? e.message : 'INTERNAL'
}
export function requireThat(value: unknown, code = 'INVALID'): asserts value {
  if (!value) throw new Error(code)
}
interface Draft { token: string; target: Target; prompt: string; selected: string[]; source?:string }
interface Forward { sessionId?: string; sent: number; skipped: number; halted?: string }
// Only raised for the current DingTalk message, before store.begin. A host,
// binding, account or receipt failure must keep its stream-wide meaning.
class UnverifiedMessage extends Error {}
interface Card {
  id: string
  item: Incoming
  expires: number
  reading?: Reading
  readWithHistory?: boolean
  draft?: Draft
  busy: boolean
  submitted: boolean
  classified?: boolean
  skipped?: boolean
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
  checked?: boolean
  historyCount?: number
  reason?: string
}
const ttl = 15 * 60_000
const maxBytes = 8 * 1024 * 1024
const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x))

/** One account at a time. Only an explicit start can opt in to forwarding for this run. */
export class Relay {
  private cards = new Map<string, Card>()
  private results: Result[] = []
  private statuses = new Map<string, Status>()
  private writes = new Set<string>()
  private stopFeed?: () => Promise<void>
  private watch?: ReplyWatch
  private auto?: AutoReturns
  private lookups?: Lookups
  private onlyReply = false
  private forward?: Forward
  private forwardFrom = 0
  private draining = false
  private classifying = false
  private idle?: () => void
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
              private changed = () => {}, private now = Date.now, readonly previewOnly = false,
              private source:CaptureSource=localSource) {
    this.config = store.getConfig<AppConfig>()
  }
  get active() { return this.running }
  get forwarding() { return !!this.forward }
  get count() { return this.cards.size }
  get writing() { return this.writes.size !== 0 || !!this.watch?.writing || !!this.auto?.writing }
  get settings() { return this.config }
  get version() { return this.revision }

  async watchReply() {
    const w = this.store.reply()
    requireThat(w && !this.previewOnly, 'BLOCKED')
    const profile = (await this.feed.profiles()).find(p => p.corpId===w.corpId && p.userId===w.userId)
    requireThat(profile, 'AUTH')
    await this.start({profile,scope:{directMessages:true,mentions:false,selectedGroupIds:[]},
      groups:[],historyFor:[]},false,true)
  }

  async start(config: AppConfig, forward=false, onlyReply=false, autoReturn=false) {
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
    const waiting = this.store.reply()
    const w = waiting && waiting.corpId===profile.corpId && waiting.userId===profile.userId &&
      waiting.expires>this.now() && ['waiting','reserved'].includes(waiting.stage) ? waiting : undefined
    requireThat(autoReturn || !(config.temporaryGroups || config.readOriginal || config.continuous || config.silentReplies),'BLOCKED')
    if (config.temporaryGroups) requireThat(this.feed.watchGroups,'UNSUPPORTED')
    if (autoReturn) {
      requireThat(forward && !onlyReply && !w,'BLOCKED')
      requireThat(this.host.origin && this.feed.confirmSent,'UNSUPPORTED')
    }
    if (onlyReply) requireThat(w && !forward && scope.directMessages && !scope.mentions &&
      !scope.selectedGroupIds.length && !config.historyFor.length,'BLOCKED')
    if (forward || onlyReply) {
      requireThat(!this.previewOnly,'KEYCHAIN')
      requireThat(!config.historyFor.length,'BLOCKED')
      if (!autoReturn) requireThat(!this.store.pending().some(p =>
        p.key.corpId===profile.corpId && p.key.userId===profile.userId),'BLOCKED')
      requireThat(await this.host.grant(),'AUTH')
      requireThat(this.generation === gen,'STALE')
    }
    if (w && scope.directMessages && (onlyReply || forward)) {
      requireThat(this.host.origin,'UNSUPPORTED')
      const target = this.host.origin(w.origin)
      await target.ready()
      requireThat(this.generation===gen && w.expires>this.now(),'STALE')
      this.watch = new ReplyWatch(w,profile,this.store,this.feed,target,this.now,
        this.now(),
        m=>{ if (!onlyReply && gen===this.generation) this.ingest(m) },
        issue=>{ if (issue) this.issue=issue; this.bump() }, error=>{
          if (gen!==this.generation) return
          if (error) this.issue=errorCode(error)
          if (onlyReply) void this.pause().catch(()=>{this.issue='OFFLINE';this.bump()})
          else if (error && this.forward && this.issue!=='EXPIRED') this.forward.halted=this.issue
          this.bump()
        })
    }
    this.onlyReply=onlyReply
    this.config = structuredClone(config)
    if (!onlyReply) this.store.setConfig(this.config)
    // DWS may replay events after reconnecting and can report second precision.
    this.forwardFrom = Math.floor(this.now()/1000)*1000
    this.forward = forward ? {
      sessionId:this.store.binding({...profile,conversationId:''},scope)?.sessionId,sent:0,skipped:0
    } : undefined
    if (this.forward && autoReturn && this.store.pending().some(p=>p.target.host!=='zcode:origin' &&
        p.key.corpId===profile.corpId && p.key.userId===profile.userId)) this.forward.halted='UNCERTAIN'
    this.statuses.clear()
    this.results = []
    this.duplicates = 0
    this.issue = undefined
    this.running = true
    this.bump()
    try {
      if (forward && this.feed.context && this.host.authorized) {
        const lookups=new Lookups(this.feed,this.config,key=>this.store.ignored(key),this.now)
        await lookups.open()
        if (gen!==this.generation) {await lookups.close();throw new Error('STALE')}
        this.lookups=lookups
      }
      if (autoReturn) {
        this.auto=new AutoReturns(this.config,this.feed,this.host,this.store,this.now,this.source,
          issue=>{ if (gen===this.generation) { if (issue) this.issue=issue; this.bump() } },this.lookups)
        await this.auto.open()
        requireThat(gen===this.generation,'STALE')
      }
      const stop = await this.feed.listen(profile, scope, event => {
        if (gen !== this.generation) return
        try {
          if (this.watch && allowed(config,event,this.now()) && this.watch.take(event)) return
          if (!onlyReply) this.ingest(event)
        } catch (e) {
          this.issue = errorCode(e)
          if (this.forward) { this.forward.halted=this.issue; void this.auto?.close() }
          this.bump()
        }
      }, status => {
        if (gen !== this.generation) return
        if (status.state === 'skipped') this.issue = status.code
        else this.statuses.set(status.groupId ?? '', status)
        this.bump()
        if ((status.code === 'AUTH' || onlyReply && status.state==='failed') && !status.groupId) {
          this.issue = status.code ?? 'OFFLINE'
          void this.pause().catch(() => { this.issue = 'OFFLINE' })
        }
      },onlyReply ? w!.peerId : undefined)
      if (gen !== this.generation) await stop()
      else { this.stopFeed = stop; this.watch?.tick(); this.auto?.startFeed(); void this.drain() }
    } catch (e) {
      if (gen === this.generation) await this.pause()
      throw e
    }
  }
  async pause() {
    ++this.generation
    this.running = false
    this.forward = undefined
    const watch = this.watch
    const closing = watch?.close()
    const auto=this.auto
    const stopping=auto?.close()
    const revoke=this.lookups?.close()
    this.lookups=undefined
    if (this.onlyReply) this.config = this.store.getConfig<AppConfig>()
    this.onlyReply=false
    const stop = this.stopFeed
    this.stopFeed = undefined
    this.statuses.clear()
    const rows = [...this.cards.values()]
    this.cards.clear()
    this.bump()
    try {
      for (const row of rows) if (!row.submitted) this.store.release(keyOf(row.item))
    } finally {
      try { await Promise.all([stop?.(),closing,stopping,revoke]) }
      finally {
        if (watch===this.watch) this.watch=undefined
        if (auto===this.auto) this.auto=undefined
      }
    }
  }
  async close() {
    try { await this.pause() } finally {
      // Keep the journal open until any write already issued has a receipt.
      if (this.writing) await new Promise<void>(resolve => { this.idle=resolve })
      this.store.close()
    }
  }
  expire(checkReturns=true) {
    if (this.running && checkReturns) this.auto?.tick()
    if (this.running) this.watch?.tick()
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
    requireThat(this.auto?.allows(row.item) ?? allowed(this.config, row.item, this.now()), 'SCOPE')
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
    if (this.forward) return this.next()===row
    return [...this.cards.values()].find(c => sameSource(c.item, row.item)) === row
  }
  private next() {
    for (const row of this.cards.values()) if (!row.skipped) return row
  }
  // Reads may finish out of order. Always wait for the oldest eligible card
  // and a settled receipt before routing another chat into the same session.
  // 先按收件顺序独立分流。默认助手的冷启动、模型运行和未知回执均不能阻塞其他会话。
  private drain() {
    if (this.auto) void this.classify(this.auto)
    void this.drainDefault()
  }
  private async classify(auto:AutoReturns) {
    if (!this.stopFeed || this.classifying || !auto.active) return
    this.classifying=true
    try {
      while (this.auto===auto && auto.active && this.forward) {
        const row=[...this.cards.values()].find(c=>!c.classified)
        if (!row || row.busy) return
        if (row.reading?.verified) {
          let handled:boolean
          try { handled=await auto.handle(row.item,row.reading) }
          catch (error) {
            if (this.auto!==auto || !auto.active || !this.forward) return
            if (errorCode(error)!=='LIMIT') throw error
            // 无法锁定的这一条只能留在本地，不得交给默认助手或占住下一条。
            row.classified=row.skipped=true
            row.error=this.issue='LIMIT'
            this.forward.skipped++
            this.bump()
            continue
          }
          if (this.auto!==auto || !auto.active || !this.forward) return
          if (handled) {
            this.cards.delete(row.id)
            this.bump()
            continue
          }
        }
        row.classified=true
        if (this.forward.halted) {
          row.skipped=true
          this.forward.skipped++
          this.bump()
        } else void this.drainDefault()
      }
    } catch (e) {
      if (this.auto===auto && this.forward) {
        this.forward.halted=this.issue=errorCode(e)
        this.bump()
      }
    } finally {
      this.classifying=false
      if (this.auto!==auto) this.drain()
    }
  }
  private async drainDefault() {
    const run=this.forward
    if (!run || run.halted || !this.stopFeed || this.draining) return
    this.draining=true
    try {
      while (this.forward===run && !run.halted) {
        const row=this.next()
        if (!row || row.busy || this.auto && !row.classified) return
        if (row.error==='AUTH' || row.error==='STORAGE' || row.error==='INTERNAL') throw new Error(row.error)
        if (!row.reading?.verified) {
          row.skipped=true
          run.skipped++
          this.bump()
          continue
        }
        const draft=await this.makeDraft(row.id,[],undefined,true)
        requireThat(this.forward===run && !run.halted,'STALE')
        let result: Result
        try {
          result=await this.deliver(row.id,draft.token)
        } catch (e) {
          if (!(e instanceof UnverifiedMessage) || row.submitted || this.forward!==run) throw e
          // deliver cleared the stale reading. The next pass marks this card
          // as skipped, just as when the first verification failed.
          continue
        }
        if (result.admission==='unknown') throw new Error('UNCERTAIN')
        if (result.admission==='rejected') throw new Error(result.reason==='AUTH'?'AUTH':'REJECTED')
        run.sent++
        run.sessionId=result.sessionId
        if (result.checked===false) throw new Error('MISMATCH')
        this.bump()
      }
    } catch (error) {
      if (this.forward===run) { run.halted ??= errorCode(error); this.bump() }
    } finally {
      this.draining=false
      if (this.forward!==run) void this.drain()
    }
  }
  private bytes() { return [...this.cards.values()].reduce((sum,c) => sum + size(c), 0) }
  private hasRoom(extra:number, adding=false) {
    let bytes=this.bytes()+extra
    const full=()=> (adding && this.cards.size>=100) || bytes>=maxBytes
    if (this.forward && full()) {
      // Prefer live traffic to older, local-only skipped previews.
      for (const card of this.cards.values()) {
        if (!card.skipped) continue
        this.store.release(keyOf(card.item))
        this.cards.delete(card.id)
        bytes-=size(card)
        if (!full()) break
      }
    }
    return !full()
  }
  private async fetch(row: Card, history: boolean) {
    if (this.reading >= 4) await new Promise<void>(resume => this.jobs.push(resume))
    else this.reading++
    try {
      const cfg = this.valid(row)
      const reading = await this.feed.read(cfg.profile, row.item, history,!!this.auto)
      this.valid(row)
      return normalized(row.item, reading, history, m => this.store.ignored(keyOf(m)))
    } finally {
      const release = this.jobs.shift()
      if (release) release()
      else this.reading--
    }
  }
  private ingest(item: Incoming) {
    if (!this.running || !this.config || !(this.auto?.allows(item) ?? allowed(this.config, item, this.now()))) return
    if (this.forward && (item.fromRecent || this.forward.halted && !this.auto?.active || item.time<this.forwardFrom)) return
    this.expire()
    const row: Card = { id: randomUUID(), item, expires: this.now()+ttl, busy:false, submitted:false }
    if (!this.hasRoom(size(row),true)) {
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
      requireThat(this.hasRoom(size(data)), 'LIMIT')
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
    finally { row.busy=false; this.bump(); void this.drain() }
  }
  ignore(id: string) {
    const row = this.cards.get(id)
    requireThat(!this.forward || row?.skipped,'BLOCKED')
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
  async recent(group: string) {
    const cfg = this.config
    const gen = this.generation
    requireThat(this.running && cfg && cfg.scope.selectedGroupIds.includes(group), 'SCOPE')
    requireThat(this.feed.recent && this.statuses.get(group)?.state === 'ready', 'NOT_READY')
    const events = await this.feed.recent(cfg.profile,group)
    requireThat(this.running && gen === this.generation && this.config === cfg, 'STALE')
    for (const item of events.slice(0,3)) {
      if (item.rule === 'group' && item.conversationId === group) this.ingest(item)
    }
  }
  async preview(id: string, selected: string[], sessionId?: string, names = false) {
    requireThat(!this.forward,'BLOCKED')
    return this.makeDraft(id,selected,sessionId,names)
  }
  // 仅限默认助手的只读预检。尚未生成写入尝试，暂停、目标失配或回执未知均不可重试。
  private async preflight<T>(row:Card,read:()=>Promise<T>):Promise<T> {
    const run=this.forward
    try { return await read() }
    catch (e) {
      if (!run || this.forward!==run || run.halted || row.submitted || errorCode(e)!=='OFFLINE') throw e
      this.valid(row)
      return read()
    }
  }
  private async makeDraft(id: string, selected: string[], sessionId?: string, names = false) {
    const row = this.take(id)
    requireThat(!this.previewOnly, 'KEYCHAIN')
    requireThat(this.first(row) && !this.writes.has(sourceKey(row.item)), 'BLOCKED')
    requireThat(row.reading?.verified, 'UNVERIFIED')
    requireThat(!this.store.pending().some(p => sameSource(p.key,row.item)), 'BLOCKED')
    const cfg=this.valid(row)
    const scope=this.forward ? cfg.scope : undefined
    const group=cfg.groups.find(g=>g.id===row.item.conversationId)
    const name=row.item.rule==='direct' ? '单聊' : group ? '群聊 · '+group.name : row.item.rule==='group' ? '临时监听群' : '群内 @我'
    const origin=scope ? name+' #'+this.store.sourceTag(row.item,scope) : undefined
    const prompt = compose(row.reading, selected, names, origin)
    const binding = this.store.binding(row.item,scope)
    requireThat(!binding || !sessionId || binding.sessionId === sessionId, 'STALE')
    row.busy=true
    row.draft=undefined
    this.bump()
    try {
      requireThat(scope && this.host.authorized ? this.host.authorized() : await this.host.grant(), 'AUTH')
      this.valid(row)
      const target = await this.preflight(row,()=>this.host.target(binding?.sessionId ?? sessionId))
      this.valid(row)
      requireThat(target.sessionId === (binding?.sessionId ?? sessionId) &&
        (!binding || isDeepStrictEqual(binding, target)), 'STALE')
      requireThat(compose(row.reading, selected, names, origin) === prompt &&
        isDeepStrictEqual(this.store.binding(row.item,scope), binding), 'STALE')
      requireThat(this.hasRoom(size(prompt)), 'LIMIT')
      row.draft = { target, selected:[...selected], prompt, token: randomUUID(),...(origin?{source:origin}:{}) }
      return row.draft
    } finally { row.busy=false; this.bump() }
  }
  cancelDraft(id: string) {
    this.take(id).draft = undefined
    this.bump()
  }
  async confirm(id: string, token: string) {
    requireThat(!this.forward,'BLOCKED')
    return this.deliver(id,token)
  }
  private async deliver(id: string, token: string) {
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
    let lookup:ReturnType<Lookups['issue']>
    try {
      const {target,selected} = draft
      let {prompt}=draft
      await this.preflight(row,()=>this.host.prepare(target))
      this.valid(row)
      const accounts = await this.feed.profiles()
      requireThat(accounts.some(p => p.profile === cfg.profile.profile &&
        p.userId === row.item.userId && p.corpId === row.item.corpId), 'AUTH')
      const recheck = await this.fetch(row, selected.length > 0).catch(e=>{
        const code=errorCode(e)
        if (this.forward && ['MISMATCH','UNVERIFIED','SCOPE','UNSUPPORTED','REVOKED'].includes(code)) {
          throw new UnverifiedMessage(code)
        }
        throw e
      })
      this.valid(row)
      requireThat(row.draft === draft && row.reading, 'STALE')
      if (!recheck.verified || !isDeepStrictEqual(row.reading.current, recheck.current)) {
        if (this.forward) {
          const mismatch=recheck.verified || recheck.gaps.includes('MISMATCH')
          throw new UnverifiedMessage(mismatch ? 'MISMATCH' : 'UNVERIFIED')
        }
        throw new Error('STALE')
      }
      const chosen = (r: Reading) => r.history.filter(h => selected.includes(h.messageId))
      requireThat(isDeepStrictEqual(chosen(recheck), chosen(row.reading)), 'STALE')
      const run=this.forward
      requireThat(!run?.halted,'BLOCKED')
      if (run && draft.source && !row.reading.quoteConflict && !recheck.quoteConflict) {
        lookup=this.lookups?.issue(row.item,recheck,target,'build',
          ()=>this.forward===run && !run.halted && this.host.authorized?.()===true,true)
        if (lookup?.file) prompt=compose(recheck,[],true,draft.source,basename(lookup.file))
      }
      const attempt = this.store.begin(keyOf(row.item), target, run ? cfg.scope : undefined)
      row.submitted=true
      row.draft=undefined
      let receipt: Receipt
      let cancelled=false
      try {
        receipt = await this.host.send(target,prompt,() => {
          cancelled=!this.running || this.forward!==run || !!run?.halted
          return !cancelled
        })
      }
      catch { receipt = { admission:'unknown', delivery:'unknown' } }
      this.store.settle(attempt, receipt)
      if (receipt.admission==='accepted' && receipt.sessionId && receipt.projectId)
        lookup?.bind({...target,sessionId:receipt.sessionId,projectId:receipt.projectId})
      else lookup?.release()
      // Release a known local cancellation only. A host failure or a lost
      // receipt can never be interpreted as a cancellation.
      if (cancelled && receipt.admission==='rejected' && receipt.reason==='STALE') {
        this.store.reopen(keyOf(row.item))
      }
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
          if (this.host.matchesInput && result.outcome === 'completed') {
            result.historyCount=selected.length
            try { result.checked=await this.host.matchesInput(actual,prompt) } catch { result.checked=false }
          }
        }
        this.store.finish(attempt,result.outcome)
      }
      return result
    } catch (e) {
      if (row.submitted) this.cards.delete(id)
      else { row.error=errorCode(e); row.reading=undefined }
      throw e
    } finally {
      lookup?.release()
      row.draft=undefined
      row.busy=false
      this.writes.delete(source)
      if (!this.writing) { this.idle?.(); this.idle=undefined }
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
  endReturn(id:string) {
    requireThat(!this.writing,'BUSY')
    const profile=this.config?.profile
    requireThat(profile && this.store.returns().some(r=>r.id===id && r.corpId===profile.corpId &&
      r.userId===profile.userId),'AUTH')
    this.store.endReturn(id)
    this.auto?.tick()
    this.bump()
  }
  snapshot(id?: string) {
    this.expire(false)
    const w=this.store.reply()
    const cards=[...this.cards.values()]
    const row = cards.find(c => c.id===id) ?? cards[0]
    return {
      autoReturn:!!this.auto?.active && this.running,
      temporaryGroups:this.auto?.groupIds,
      routes:this.store.returns().filter(r=>r.userId===this.config?.profile.userId &&
        r.corpId===this.config.profile.corpId && !r.stopped).reverse().map(r=>({
          silent:!!(r.silent || this.config?.silentReplies),armed:this.auto?.armed(r.origin.sessionId),
          id:r.id,parent:r.parent,continuous:r.continuous,retrieval:r.retrieval,awaiting:this.auto?.awaiting(r.id),kind:r.kind,contact:r.peerId ?? r.peerUserId ?? r.conversationId,
          sessionId:r.origin.sessionId,expires:r.expires,inScope:this.auto?.inScope(r),
          stage:r.stage==='reserved' && this.auto?.blocked(r.id)?'blocked':r.stage,outcome:r.receipt?.outcome,
          quoted:!!r.candidate?.quoted,quotedOnly:r.kind==='direct' && !r.peerId
        })),
      onlyReply:this.onlyReply, watchingReply:!!this.watch?.watching && this.running,
      reply:w && {stage:w.expires<=this.now() && ['waiting','reserved'].includes(w.stage) ? 'expired' : w.stage,
        expires:w.expires,sessionId:w.origin.sessionId,workspace:w.origin.workspace,
        profile:w.corpId+':'+w.userId,topics:w.topics,peerId:w.peerId,
        delivery:w.receipt?.delivery,outcome:w.receipt?.outcome},
      previewOnly:this.previewOnly, revision:this.version, running:this.running, writing:this.writing,
      config:this.settings, statuses:[...this.statuses.values()].filter(s=>!s.groupId ||
        this.config?.scope.selectedGroupIds.includes(s.groupId) || this.auto?.groupIds.includes(s.groupId)), duplicates:this.duplicates, issue:this.issue,
      forward:this.forward && {...this.forward},
      results: this.results, pending:this.store.pending(),
      queue:cards.map(c => ({id:c.id, sender:c.item.sender, conversationId:c.item.conversationId,
        time:c.item.time, rule:c.item.rule, fromRecent:c.item.fromRecent, busy:c.busy, error:c.error})),
      current: row && {
        id:row.id, message:row.reading?.current ?? {...keyOf(row.item), time:row.item.time,
          sender:row.item.sender, text:row.item.text}, history:row.reading?.history ?? [],
        gaps:row.reading?.gaps ?? [],verified: !!row.reading?.verified, expires:row.expires,
        first:this.first(row), draft:this.forward ? undefined : row.draft, busy:row.busy, error:row.error,
        binding:this.store.binding(row.item,this.forward ? this.config?.scope : undefined),
        historyOn:this.config?.historyFor.includes(row.item.conversationId),
        readWithHistory: !!row.readWithHistory
      }
    }
  }
}
