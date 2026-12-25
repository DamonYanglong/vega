import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { contextPath, listenForSends, type TakeRequest } from './channel.js'
import { allowed, beijingTime, keyOf, kib, sameSource } from './context.js'
import { contextCommand, contextSession } from './origin-index.js'
import type { AppConfig, Feed, Incoming, MessageKey, Origin, Reading, Target } from './types.js'

type Mode='build'|'yolo'
type Ticket={item:Incoming;pin?:Origin;mode:Mode;file?:string;until:number;used:boolean;release():void;valid:()=>boolean}
const same=(a:Origin|undefined,b:Origin)=>a?.sessionId===b.sessionId && a.projectId===b.projectId && a.workspace===b.workspace

/** 查询权只保存在当前监听进程，模型只能选择是否使用，不能指定账号、聊天、时间或消息。 */
export class Lookups {
  private pending=new Map<string,Ticket>()
  private stop?:()=>Promise<void>
  constructor(private feed:Feed, private config:AppConfig,private ignored:(key:MessageKey)=>boolean,
              private now:()=>number,private identify=contextSession) {}
  async open(){
    this.stop=await listenForSends(()=>{},contextPath(),undefined,undefined,req=>this.read(req))
  }
  async close(){
    for (const ticket of this.pending.values()) ticket.release()
    await this.stop?.()
  }

  issue(item:Incoming,read:Reading,target:Target|Origin,mode:Mode,valid:()=>boolean,assistant=false) {
    const m=read.current
    const fixed=this.config.scope.selectedGroupIds.includes(item.conversationId)
    const temporary=this.config.temporaryGroups && item.rule==='group' && !!m.quoteId &&
      item.userId===this.config.profile.userId && item.corpId===this.config.profile.corpId
    const recent=item.rule==='direct' || item.rule==='group' && fixed
    if (!this.feed.context || this.pending.size>=64 || !item.peerId || !read.verified || read.quoteConflict ||
        !sameSource(item,m) || item.messageId!==m.messageId || m.time!==item.time || m.sender!==item.sender ||
        item.quoteId && item.quoteId!==m.quoteId || item.fromRecent ||
        !allowed(this.config,item,this.now()) && !temporary || !recent && !m.quoteId ||
        mode==='yolo' && !this.config.readOriginal) return
    const token=randomBytes(32).toString('hex')
    let file:string|undefined
    if (assistant) {
      if (mode!=='build' || !isAbsolute(target.workspace) || /[\r\n]/.test(target.workspace)) return
      // 首次创建专用会话时工作区可能还不存在。说明文件绝不含原话，查询结果仅通过钩子交接。
      try {
        mkdirSync(target.workspace,{recursive:true,mode:0o700})
        const dir=lstatSync(target.workspace)
        if (!dir.isDirectory() || dir.uid!==process.getuid?.()) return
        file=join(target.workspace,'.vega-context-'+token+'.txt')
        writeFileSync(file,'仅使用本次工具附带的已核实前文。若没有收到前文，请说明缺少的信息，不再查询。\n',
          {mode:0o600,flag:'wx'})
      } catch {return}
    } else if (!target.sessionId) return
    const release=()=>{
      if (!this.pending.delete(token)) return
      clearTimeout(timer)
      if (file) try {
        if (lstatSync(target.workspace).isDirectory()) unlinkSync(file)
      } catch { /* 无正文，票据已失效 */ }
    }
    const lifetime=15*60_000
    const timer=setTimeout(release,lifetime)
    timer.unref()
    const ticket:Ticket={item:{...item,...m,peerId:item.peerId,rule:item.rule},mode,file,used:false,
      until:this.now()+lifetime,valid,release}
    const bind=(pin:Origin)=>{
      if (pin.workspace!==target.workspace || ticket.pin && !same(ticket.pin,pin)) { release();return }
      ticket.pin={...pin}
    }
    if (target.sessionId) bind({...target,sessionId:target.sessionId})
    this.pending.set(token,ticket)
    return {file,command:file?undefined:contextCommand(token),release,bind}
  }

  async read(req:TakeRequest) {
    const t=this.pending.get(req.token)
    if (!t || t.used || !t.pin || t.pin.sessionId!==req.sessionId) return
    const pin=t.pin
    const valid=()=>{
      if (this.pending.get(req.token)!==t || this.now()>=t.until || !t.valid()) return false
      const actual=this.identify(req,t.file)
      return actual?.mode===t.mode && same(actual.pin,pin)
    }
    if (!valid()) return
    // 首次通过身份核验就消费，包含网络出错、撤回和并发重放。
    t.used=true
    try {
      const p=this.config.profile
      if ((await this.feed.profiles()).filter(x=>x.profile===p.profile && x.corpId===p.corpId && x.userId===p.userId).length!==1 || !valid()) return
      const m=t.item
      const r=await this.feed.context!(p,m)
      const a=r.current
      if (!valid() || !r.verified || r.quoteConflict || !sameSource(a,m) || a.messageId!==m.messageId ||
          a.sender!==m.sender || a.time!==m.time || a.text!==m.text || a.quoteId!==m.quoteId ||
          a.mediaDigest!==m.mediaDigest || this.ignored(keyOf(m))) return
      const seen=new Set([m.messageId])
      const context=[]
      let bytes=0
      for (const h of r.history) {
        if (!sameSource(h,m) || !h.messageId || seen.has(h.messageId) || !h.sender || !h.text?.trim() ||
            !Number.isSafeInteger(h.time) || h.time<=0 || h.time>=m.time ||
            (m.quoteId ? h.messageId!==m.quoteId : m.time-h.time>1800_000) || this.ignored(keyOf(h))) continue
        const size=Buffer.byteLength(h.text)
        if (context.length>=10 || bytes+size>16*kib) break
        bytes+=size
        seen.add(h.messageId)
        context.push({sender:h.sender,time:beijingTime(h.time),text:h.text,quoted:h.messageId===m.quoteId})
      }
      return JSON.stringify({context,partial:!context.length || !!r.gaps.length || context.length!==r.history.length})
    } catch {return}
    finally {t.release()}
  }
}
