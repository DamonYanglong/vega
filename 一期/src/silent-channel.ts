import {randomBytes} from 'node:crypto'
import {lstatSync} from 'node:fs'
import {createConnection,type Socket} from 'node:net'
import {dirname} from 'node:path'
import {channelPath} from './channel.js'
import {contextCommand} from './origin-index.js'

export interface SilentRequest {sessionId:string;toolId:string}
export interface SilentBridge {
  plan(req:SilentRequest):Promise<boolean>
  attach(req:SilentRequest,peer:WaitPeer):boolean
}
export interface WaitPeer {
  readonly open:boolean
  deliver(json:string):Promise<boolean>
  cancel():void
  onClose(fn:()=>void):void
}

const planTimeout=8000
const waitTimeout=24*3600_000
const ackTimeout=5000
const limit=512*1024

function valid(r:SilentRequest) {
  return !!r && Object.keys(r).length===2 && typeof r.sessionId==='string' && r.sessionId.length<=2048 &&
    /^sess_[\w.-]+$/.test(r.sessionId) && typeof r.toolId==='string' && r.toolId.length>0 &&
    r.toolId.length<=2048 && !/[\s\p{Cc}\p{Cf}",\uFFFD]/u.test(r.toolId)
}

function privateSocket(path:string) {
  try {
    const dir=lstatSync(dirname(path))
    const socket=lstatSync(path)
    return dir.isDirectory() && socket.isSocket() && dir.uid===process.getuid?.() &&
      socket.uid===dir.uid && !((dir.mode|socket.mode)&0o077)
  } catch {return false}
}

function validReply(raw:string) {
  if (typeof raw!=='string' || Buffer.byteLength(raw)>limit || /[\r\n]/.test(raw)) return false
  try {
    const data=JSON.parse(raw)
    if (data.contextCommand!==undefined && (typeof data.contextCommand!=='string' ||
        data.contextCommand!==contextCommand(data.contextCommand.slice(-64)))) return false
    return Object.keys(data).length===(data.contextCommand?8:7) && typeof data.text==='string' && typeof data.sender==='string' &&
      typeof data.quoted==='boolean' && (data.kind==='direct' || data.kind==='group') &&
      typeof data.time==='string' && typeof data.requestTime==='string' && typeof data.continueWaiting==='boolean'
  } catch {return false}
}

/** PostToolUse 最多等八秒，仅询问是否需要启动等待工具，不读任何原话。 */
export async function askPlan(req:SilentRequest):Promise<boolean> {
  const path=channelPath()
  if (!valid(req) || !privateSocket(path)) return false
  return new Promise(resolve=>{
    const s=createConnection(path)
    let result=''
    const timer=setTimeout(cancel,planTimeout)
    function finish(ok:boolean) {clearTimeout(timer);s.destroy();resolve(ok)}
    function cancel(){finish(false)}
    s.once('error',cancel).once('close',cancel).setEncoding('utf8')
    s.once('connect',()=>s.write(JSON.stringify({action:'plan',...req})+'\n'))
    s.on('data',chunk=>{result+=chunk;if(result.length>2) cancel()})
    s.once('end',()=>finish(result==='ok' && privateSocket(path)))
  })
}

/** 每次注册只允许一次交接。先半关闭发送端，让工具确认完整数据，随后只接收本次随机回执。 */
function waitingPeer(s:Socket,path:string):WaitPeer {
  let closed=false
  let done:((ok:boolean)=>void)|undefined
  let expected='',received=''
  const callbacks=new Set<()=>void>()
  const deadline=setTimeout(cancel,waitTimeout)
  let ack:NodeJS.Timeout|undefined
  function finish(ok:boolean) {
    if (closed) return
    closed=true
    clearTimeout(deadline)
    clearTimeout(ack)
    s.destroy()
    done?.(ok)
    for (const fn of callbacks) {try {fn()} catch { /* 已释放连接 */ }}
    callbacks.clear()
  }
  function cancel(){finish(false)}
  s.once('error',cancel).once('close',cancel)
  s.on('data',chunk=>{
    received+=chunk
    if (!expected || !expected.startsWith(received)) cancel()
  })
  s.once('end',()=>finish(!!expected && received===expected))
  return {
    get open(){return !closed && !done && !s.destroyed},
    cancel,
    onClose(fn){if (closed) fn();else callbacks.add(fn)},
    async deliver(raw) {
      if (closed || done || s.destroyed) return false
      if (!validReply(raw) || !privateSocket(path)) {cancel();return false}
      return new Promise<boolean>(resolve=>{
        done=resolve
        // attach 返回 true 并写出注册确认前，禁止提前发送原文。
        queueMicrotask(()=>{
          if (closed || s.destroyed) return cancel()
          const challenge=randomBytes(16).toString('hex')
          expected='ack '+challenge+'\n'
          ack=setTimeout(cancel,ackTimeout)
          s.end(challenge+'\n'+raw)
        })
      })
    }
  }
}

/** 限额按本次监听独立计算，长等待与常规发送回执分开计时。 */
export function silentServer(bridge:SilentBridge,path:string) {
  const peers=new Set<WaitPeer>()
  return (s:Socket,data:SilentRequest & {action:string})=>{
    const {action,...req}=data
    if (!valid(req) || !privateSocket(path)) return s.destroy()
    s.setTimeout(0)
    if (action==='plan') {
      const timeout=setTimeout(()=>s.destroy(),planTimeout)
      s.once('close',()=>clearTimeout(timeout))
      s.once('data',()=>s.destroy()).resume()
      void bridge.plan(req).then(ok=>{
        if (!s.destroyed) s.end(ok===true && privateSocket(path)?'ok':'')
      }).catch(()=>s.destroy())
      return
    }
    if (action!=='wait' || peers.size>=8) return s.destroy()
    const peer=waitingPeer(s,path)
    peers.add(peer)
    peer.onClose(()=>peers.delete(peer))
    try {
      if (bridge.attach(req,peer)!==true || s.destroyed) return peer.cancel()
      s.write('ready\n')
      s.resume()
    } catch {peer.cancel()}
  }
}

/** 只等待一次。输出回调成功后才确认，取消、截断或写入失败都不重试。 */
export async function waitForReply(req:SilentRequest):Promise<boolean> {
  const path=channelPath()
  if (!valid(req) || !privateSocket(path)) return false
  return new Promise(resolve=>{
    const s=createConnection({path,allowHalfOpen:true})
    const chunks:Buffer[]=[]
    let received=0,registered=false
    let print:NodeJS.Timeout|undefined
    const register=setTimeout(cancel,2000)
    const deadline=setTimeout(cancel,waitTimeout)
    function cancel() {
      clearTimeout(register)
      clearTimeout(deadline)
      clearTimeout(print)
      s.destroy()
      resolve(false)
    }
    s.once('error',cancel).once('close',cancel)
    s.once('connect',()=>s.write(JSON.stringify({action:'wait',...req})+'\n'))
    s.on('data',(chunk:Buffer)=>{
      received+=chunk.length
      if (received>limit+39) return cancel()
      chunks.push(chunk)
      if (!registered && received>=6) {
        if (Buffer.concat(chunks,6).toString()!=='ready\n') return cancel()
        registered=true
        clearTimeout(register)
      }
    })
    s.once('end',()=>{
      try {
        if (!registered || !privateSocket(path)) return cancel()
        const packet=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))
        const challenge=packet.slice(6,38),raw=packet.slice(39)
        if (!/^[a-f0-9]{32}$/.test(challenge) || packet[38]!=='\n' || !validReply(raw)) return cancel()
        process.stdout.once('error',cancel)
        // 管道另一端仍存活但停止读取时，不能让等待工具在正文输出阶段继续挂起。
        print=setTimeout(cancel,ackTimeout-500)
        process.stdout.write(raw,err=>{
          clearTimeout(print)
          if (err || s.destroyed) return cancel()
          s.end('ack '+challenge+'\n',()=>resolve(true))
        })
      } catch {cancel()}
    })
  })
}
