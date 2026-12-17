import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { accessSync, constants } from 'node:fs'
import { DemoFeed, DemoHost, example, forwardExample } from './demo.js'
import { Dws } from './dws.js'
import type { CaptureSource } from './auto.js'
import { Relay, errorCode, requireThat } from './relay.js'
import { hasAutoStart, Store } from './store.js'
import { persistentStore } from './vault.js'
import { ZCode } from './zcode.js'
import type { Feed, Group, Host, Profile } from './types.js'

type Args = Record<string, unknown>
interface Extension {
  extension: { dataPath: string }
  commands: { register(id: string, run: () => Promise<void>): void }
  views: { register(id: string, definition: unknown): void; open(id: string): Promise<void> }
  slots?: { update(id: string, patch: { badge: number | null }): void }
}
function dws() {
  for (const path of ['/opt/homebrew/bin/dws','/usr/local/bin/dws',join(homedir(),'.local/bin/dws')]) {
    try { accessSync(path,constants.X_OK); return new Dws(path) } catch { /* try next */ }
  }
  throw new Error('NO_DWS')
}
function memory() { return new Store(':memory:',randomBytes(32)) }
function str(x: unknown) {
  requireThat(typeof x==='string' && x.length <= 4096)
  return x
}
function strings(value: unknown) {
  requireThat(Array.isArray(value) && value.length <= 100)
  const ids = value.map(str)
  requireThat(new Set(ids).size===ids.length)
  return ids
}

// UI tools are bound to the local app view, never registered as agent tools.
// DWS, the Keychain and the sessions grant are all lazy and independent.
export class Inbox {
  private relay?: Relay
  private demo = false
  private demoHost?: DemoHost
  private accounts: Profile[] = []
  private known = new Map<string, Map<string,Group>>()
  private changing = false
  private latest = 0
  private stopped = false
  private startupFault?:string
  constructor(private live: () => { feed:Feed; host:Host; store:Store; previewOnly:boolean },
              private badge: (count:number)=>void = ()=>{}, private source?:CaptureSource) {}
  private changed() {
    this.latest++
    this.badge(this.relay?.count ?? 0)
  }

  private account(value:unknown) {
    const matches=this.accounts.filter(p => p.profile===str(value))
    requireThat(matches.length===1,'AUTH')
    return matches[0]
  }
  private register(profile: Profile, groups: Group[]) {
    const choices=this.known.get(profile.profile) ?? new Map()
    for (const group of groups) choices.set(group.id,group)
    this.known.set(profile.profile,choices)
    return choices
  }
  private async switchMode(demo:boolean, forward=false, restore=false) {
    requireThat(!this.relay?.writing && !this.relay?.active,'BUSY')
    this.relay?.store.close()
    this.relay=undefined
    this.demo=demo
    this.demoHost=demo ? new DemoHost() : undefined
    this.accounts=[]
    this.known.clear()
    this.changed()
    const args=this.demoHost ? {feed:new DemoFeed(),host:this.demoHost,store:memory(),previewOnly:false} : this.live()
    try {
      const relay=this.relay=new Relay(args.feed,args.host,args.store,()=>this.changed(),Date.now,args.previewOnly,this.source)
      const previous=relay.settings
      if (previous) this.register(previous.profile,previous.groups)
      if (demo) await relay.start(forward ? forwardExample() : example(),forward)
      else if (restore) {
        requireThat(!relay.previewOnly,'KEYCHAIN')
        requireThat(previous && relay.store.autoStart(),'AUTH')
        relay.store.setAutoStart(false)
        this.accounts=await relay.feed.profiles()
        this.account(previous.profile.profile)
        requireThat(!this.stopped,'OFFLINE')
        await this.begin(relay,{...previous,silentReplies:true},true,true,true)
      } else this.accounts=await relay.feed.profiles()
      this.startupFault=undefined
      this.changed()
    } catch (error) {
      const current=this.relay
      this.relay=undefined
      if (current) await current.close()
      else args.store.close()
      this.known.clear()
      this.changed()
      throw error
    }
  }
  private async begin(relay:Relay,config:import('./types.js').AppConfig,forward:boolean,
      autoReturn:boolean,autoStart:boolean) {
    await relay.start(config,forward,false,autoReturn)
    if (autoStart) {
      try {
        requireThat(relay.active && !this.stopped,'OFFLINE')
        relay.store.setAutoStart(true)
      } catch (err) {await relay.pause();throw err}
    }
  }

  async restore() {
    if (this.relay || this.stopped || this.changing) return
    this.changing=true
    try {await this.switchMode(false,false,true)}
    catch (e) {this.startupFault=errorCode(e);this.changed()}
    finally {this.changing=false}
  }
  private state(id?: string) {
    const snapshot=this.relay?.snapshot(id)
    return {mode:this.relay ? this.demo?'demo':'live':'welcome', accounts:this.accounts,
      ...snapshot, revision:this.latest, startupFault:this.startupFault,
      autoStart:!!this.relay?.store.autoStart(),
      ...(this.demoHost && snapshot?.forward ? {demoInputs:structuredClone(this.demoHost.calls)} : {})}
  }
  expire() { this.relay?.expire() }
  async close() {
    this.stopped=true
    await this.relay?.close()
  }

  async handle(a:Args):Promise<Args> {
    try {
      requireThat(!this.stopped,'OFFLINE')
      const action=str(a.action)
      const id=str(a.id ?? '')
      if (action==='state') return this.state(id)
      if (action==='version') return {revision:this.latest}
      if (action==='demo' || action==='demoForward' || action==='connect' || action==='start' || action==='pause' || action==='clear' ||
          action==='watchReply' || action==='stopReply') {
        requireThat(!this.changing,'BUSY')
        this.changing=true
        try {
          if (action==='demo' || action==='demoForward' || action==='connect') {
            await this.switchMode(action!=='connect',action==='demoForward')
          }
          else {
            const relay=this.relay
            requireThat(relay,'NOT_READY')
            if (action==='pause') {
              try {relay.store.setAutoStart(false)} finally {await relay.pause()}
            }
            if (action==='watchReply' || action==='stopReply') {
              requireThat(!this.demo && a.confirm===true && !a.sessionId && !a.origin,'AUTH')
              requireThat(!relay.active && !relay.writing,'BUSY')
              if (action==='watchReply') await relay.watchReply()
              else { relay.store.stopReply(); this.changed() }
            }
            if (action==='clear') {
              requireThat(a.confirm===true && !relay.active && !relay.writing,'BLOCKED')
              relay.store.clear()
              relay.store.close()
              this.relay=undefined
              this.accounts=[]
              this.known.clear()
              this.changed()
            }
            if (action==='start') {
              requireThat(!this.demo && typeof a.direct==='boolean' && typeof a.mentions==='boolean')
              requireThat(a.forward===undefined || typeof a.forward==='boolean')
              requireThat(a.autoReturn===undefined || typeof a.autoReturn==='boolean')
              requireThat(a.autoStart===undefined || typeof a.autoStart==='boolean')
              requireThat(a.temporaryGroups===undefined || typeof a.temporaryGroups==='boolean')
              requireThat(a.readOriginal===undefined || typeof a.readOriginal==='boolean')
              if (a.autoStart || a.temporaryGroups || a.readOriginal) requireThat(a.autoReturn===true,'BLOCKED')
              const forward=a.forward===true
              if (a.autoReturn) requireThat(forward && !a.origin && !a.replyConsent,'BLOCKED')
              if (forward) {
                requireThat(a.consent===true && a.policy===true,'AUTH')
                requireThat(!a.keepHistory && !a.sessionId,'BLOCKED')
              }
              const profile=this.account(a.profile)
              const w=relay.store.reply()
              if (a.direct && w && w.corpId===profile.corpId && w.userId===profile.userId &&
                  w.expires>Date.now() && ['waiting','reserved'].includes(w.stage)) {
                requireThat(forward && a.replyConsent===true,'AUTH')
              }
              const ids=strings(a.groups)
              const choices=this.register(profile,[])
              const groups=ids.map(k=>{ const g=choices.get(k); requireThat(g,'STALE'); return g })
              const prior=relay.settings
              const historyFor=prior?.profile.profile===profile.profile && a.keepHistory===true ?
                prior.historyFor.filter(c=>ids.includes(c)) : []
              await this.begin(relay,{profile, groups, historyFor,
                ...(a.autoReturn ? {continuous:true,silentReplies:true,temporaryGroups:a.temporaryGroups===true,
                  readOriginal:a.readOriginal===true} : {}),
                scope:{directMessages:a.direct,mentions:a.mentions,selectedGroupIds:ids}},forward,a.autoReturn===true,a.autoStart===true)
            }
          }
          return this.state()
        } finally { this.changing=false }
      }
      const relay=this.relay
      requireThat(relay && !this.changing,'NOT_READY')
      requireThat(!relay.forwarding || action==='ignore' || action==='endReturn','BLOCKED')
      switch(action) {
        case 'endReturn': {
          requireThat(!this.demo && a.confirm===true && typeof a.route==='string','AUTH')
          relay.endReturn(a.route)
          break
        }
        case 'search': {
          requireThat(!this.demo && !relay.active,'BUSY')
          const profile=this.account(a.profile)
          const groups=await relay.feed.search(profile,str(a.query))
          requireThat(this.relay===relay && !relay.active,'STALE')
          this.register(profile,groups)
          return {groups}
        }
        case 'recent': await relay.recent(str(a.group)); break
        case 'read': await relay.refresh(id); break
        case 'history':
          requireThat(typeof a.enabled==='boolean')
          await relay.refresh(id,a.enabled)
          break
        case 'ignore': relay.ignore(id); break
        case 'unbind': requireThat(a.confirm===true); relay.unbind(id); break
        case 'reopen': await relay.reopen(id); break
        case 'preview': {
          requireThat(a.policy===true,'AUTH')
          const sid=str(a.sessionId ?? '').trim()
          await relay.preview(id, strings(a.selected),sid || undefined, a.names===true)
          break
        }
        case 'cancel': relay.cancelDraft(id); break
        case 'send':
          requireThat(a.confirm===true)
          await relay.confirm(id,str(a.token))
          break
        case 'resolve': {
          requireThat(a.confirm===true && !relay.writing,'BLOCKED')
          const attempt=relay.store.pending().find(p=>p.id===a.attempt)
          requireThat(attempt && this.accounts.some(p=>p.corpId===attempt.key.corpId &&
            p.userId===attempt.key.userId),'AUTH')
          requireThat(a.decision==='received' || a.decision==='missing' || a.decision==='abandon')
          relay.resolve(attempt.id,a.decision)
          break
        }
        default: throw new Error('INVALID')
      }
      return this.state(id)
    } catch(e) { return {fault:errorCode(e)} }
  }
}

let inbox: Inbox | undefined
let timer: NodeJS.Timeout | undefined
export function activate(ctx: Extension) {
  let lastCount=0
  const app=inbox=new Inbox(()=>{
    const feed=dws()
    const host=new ZCode(ctx)
    try {
      return {feed,host,store:persistentStore(ctx.extension.dataPath),previewOnly:false}
    } catch (error) {
      // Never silently replace a locked or damaged database with an empty one.
      if (errorCode(error)!=='KEYCHAIN') throw error
      return {feed,host,store:memory(),previewOnly:true}
    }
  }, count=>{
    if (count===lastCount) return
    // No sender or message content on the navigation surface.
    try { ctx.slots?.update('messages',{badge:count || null}); lastCount=count }
    catch { /* the inbox remains usable on hosts without badge updates */ }
  })
  const ready=ctx.extension.dataPath && hasAutoStart(join(ctx.extension.dataPath,'private','inbox.sqlite'))
    ? app.restore() : undefined
  ctx.views.register('inbox',{
    entry:'inbox.html',
    tools:{inbox:{inputSchema:{type:'object',properties:{action:{type:'string'}},required:['action']},
      run: async (args:Args)=>{await ready;return app.handle(args)}}}
  })
  ctx.commands.register('inbox',()=>ctx.views.open('inbox'))
  timer=setInterval(()=>{ try { app.expire() } catch { void app.close().catch(()=>{}) } },5000)
  timer.unref()
}
export async function deactivate() {
  clearInterval(timer)
  await inbox?.close()
  inbox=undefined
}
