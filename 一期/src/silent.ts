import type { Origin, Reading } from './types.js'
import type { Store } from './store.js'
import type { SilentBridge, SilentRequest, WaitPeer } from './silent-channel.js'

type Route=ReturnType<Store['returns']>[number]
type Probe={
  identifyWait?(request:SilentRequest,since:number):Origin|undefined
  backgroundCompleted?(pin:Origin,toolId:string):boolean
  mode?(pin:Origin):'build'|'yolo'|undefined
}
type Worker={pin:Origin;request:SilentRequest;peer:WaitPeer}
const same=(a:Origin|undefined,b:Origin)=>a?.sessionId===b.sessionId &&
  a.workspace===b.workspace && a.projectId===b.projectId

/** 一次只等一个原生后台任务。等待本身不占用写锁，断线不会改投可见消息。 */
export class SilentWaits implements SilentBridge {
  private workers=new Map<string,Worker>()
  private asked=new Map<string,number>()
  private used=new Set<string>()
  private closed=false
  private since:number
  private proofs=new Map<string,{tool:string;until:number;next:number}>()
  constructor(private store:Store,private probe:Probe,private now:()=>number,
      private eligible:(route:Route)=>boolean,private permits:(pin:Origin)=>boolean,
      private confirm:(req:SilentRequest)=>Promise<void>,private wake:()=>void) {this.since=now()}

  private live(r:Route) {
    return !r.stopped && r.expires>this.now() && this.eligible(r) &&
      (r.stage==='reserved' || !r.parent && (r.continuous || r.stage==='waiting'))
  }
  private target(sid:string) {
    if (this.closed) return
    const rows=this.store.returns().filter(r=>r.origin.sessionId===sid && this.live(r))
    const pin=rows[0]?.origin
    if (pin && rows.every(r=>same(pin,r.origin)) && this.permits(pin)) return pin
  }
  async plan(req:SilentRequest) {
    if (this.closed || this.armed(req.sessionId)) return false
    const deadline=this.now()+7500
    await this.confirm(req)
    if (this.now()>=deadline) return false
    const sid=req.sessionId
    if (this.closed || this.armed(sid) || this.now()<(this.asked.get(sid)??0) || !this.target(sid)) return false
    // 同一轮可能包含多次工具调用。仅在需要挂起或恢复时给出一次隐藏指引。
    this.asked.set(sid,this.now()+120_000)
    return true
  }
  attach(request:SilentRequest,peer:WaitPeer) {
    const session=request.sessionId
    const key=JSON.stringify([session,request.toolId])
    if (this.closed || !peer.open || this.armed(session) || this.used.has(key) || this.workers.size>=8) return false
    const pin=this.target(session)
    if (!pin || !same(this.probe.identifyWait?.(request,this.since),pin)) return false
    this.used.add(key)
    const worker={request,peer,pin}
    this.workers.set(session,worker)
    this.asked.delete(session)
    peer.onClose(()=>{
      if (this.workers.get(session)!==worker) return
      this.workers.delete(session)
      if (!this.closed) this.wake()
    })
    this.wake()
    return true
  }
  armed(sid:string) {
    return this.workers.get(sid)?.peer.open===true
  }
  prune(routes:Route[]) {
    for(const [sid,worker] of this.workers) {
      if (!routes.some(r=>same(r.origin,worker.pin) && this.live(r))) {
        this.workers.delete(sid)
        worker.peer.cancel()
      }
    }
    for (const [sid,until] of this.asked) if (this.now()>=until) this.asked.delete(sid)
  }
  // 仅复用现有到期检查。最多复核两分钟，结果不明保留已交接状态，不再次触发。
  verify(routes:Route[]) {
    if (this.closed || !this.proofs.size || !this.probe.backgroundCompleted) return false
    const now=this.now()
    for (const [id,p] of this.proofs) {
      if (now>=p.until) {this.proofs.delete(id);continue}
      if (now<p.next) continue
      const r=routes.find(v=>v.candidate?.id===id)
      if (!r || r.stage!=='accepted' || r.retrieval!=='background' || !this.eligible(r)) {
        this.proofs.delete(id)
        continue
      }
      // 队首可能始终缺少证据。每次最多查询一条，未决项回到队尾。
      this.proofs.delete(id)
      p.next=now+5000
      this.proofs.set(id,p)
      try {
        if (!this.probe.backgroundCompleted(r.origin,p.tool)) return false
        this.store.finish(id,'completed')
        this.proofs.delete(id)
        return true
      } catch {return false}
    }
    return false
  }
  close() {
    this.proofs.clear()
    this.closed=true
    for(const worker of this.workers.values())worker.peer.cancel()
    this.workers.clear()
  }
  async deliver(r:Route,reading:Reading,contextCommand?:string) {
    const sid=r.origin.sessionId
    const w=this.workers.get(sid)
    if (!w || this.closed || !w.peer.open || !r.candidate || !this.live(r)) return false
    if (!same(w.pin,r.origin) || !same(this.probe.identifyWait?.(w.request,this.since),r.origin) || !this.permits(r.origin)) {
      this.workers.delete(sid)
      w.peer.cancel()
      throw new Error('STALE')
    }
    const time=(n:number)=>new Date(n+8*3600_000).toISOString().replace('Z','+08:00')
    const m=reading.current
    const continueWaiting=!!r.continuous || this.store.returns().some(other=>
      other.id!==r.id && same(other.origin,r.origin) && this.live(other))
    const data=JSON.stringify({kind:r.kind,requestTime:time(r.sentAt),time:time(m.time),
      sender:m.sender,quoted:!!m.quoteId,text:m.text,continueWaiting,contextCommand})
    const id=r.candidate.id
    // 写入一次性凭据后才能放行原话。ACK 只证明已写到后台任务输出，不能推断模型完成。
    this.store.submitReply(id,false,true)
    this.workers.delete(sid)
    let acknowledged=false
    try {acknowledged=await w.peer.deliver(data)} catch { /* 写入结果不明，保留待核对 */ }
    this.store.settle(id,acknowledged?{admission:'accepted',delivery:'queued',sessionId:sid,projectId:r.origin.projectId}:
      {admission:'unknown',delivery:'unknown'})
    if (acknowledged && !this.closed && this.probe.backgroundCompleted)
      this.proofs.set(id,{tool:w.request.toolId,next:this.now()+4000,until:Math.min(this.now()+120_000,r.expires)})
    return true
  }
}
