import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Outgoing } from './types.js'
import type { SilentBridge } from './silent-channel.js'

export interface TakeRequest { sessionId:string; toolId:string; token:string }
const limit=512*1024
const contextLimit=128*1024
const contextTimeout=25_000
const ok=(s:unknown):s is string=>typeof s==='string' && !!s && s.length<=2048 && !/[\s\p{Cc}\p{Cf}",]/u.test(s)

function validTake(request:TakeRequest) {
  if (!request || Object.keys(request).length!==3) return false
  const {sessionId,toolId,token}=request
  return ok(sessionId) && /^sess_[\w.-]+$/.test(sessionId) && ok(toolId) && !toolId.includes('\uFFFD') &&
    typeof token==='string' && /^[a-f0-9]{64}$/.test(token)
}

function validReply(raw:unknown):raw is string {
  if (typeof raw!=='string' || Buffer.byteLength(raw)>limit || /[\r\n]/.test(raw)) return false
  try {
    const data=JSON.parse(raw)
    return Object.keys(data).length===6 && typeof data.text==='string' && typeof data.sender==='string' &&
      typeof data.quoted==='boolean' && (data.kind==='direct' || data.kind==='group') &&
      typeof data.time==='string' && typeof data.requestTime==='string'
  } catch { return false }
}

// 正文按解码后的 UTF-8 字节数计量。控制字符转为 JSON 转义时最多膨胀六倍。
function contextResult(raw:unknown):string|undefined {
  if (typeof raw!=='string' || Buffer.byteLength(raw)>contextLimit || /[\r\n]/.test(raw)) return
  try {
    const data=JSON.parse(raw)
    if (Object.keys(data).length!==2 || typeof data.partial!=='boolean' ||
        !Array.isArray(data.context) || data.context.length>10) return
    let bytes=0
    for (const row of data.context) {
      if (Object.keys(row).length!==4 || typeof row.sender!=='string' || typeof row.time!=='string' ||
          typeof row.text!=='string' || typeof row.quoted!=='boolean') return
      bytes+=Buffer.byteLength(row.text)
      if (bytes>16*1024) return
    }
    // 与默认助手输入一致，转义双向控制符和换行符，保留原始字段值。
    const safe=JSON.stringify(data).replace(/[\u0085\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
      c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
    return Buffer.byteLength(safe)<=contextLimit ? safe : undefined
  } catch { return }
}

// macOS 限制 Unix socket 的路径长度，按用户与本地配置隔离。
export function channelPath() {
  const id=createHash('sha256').update(JSON.stringify([process.getuid?.(),homedir()])).digest('hex').slice(0,24)
  return join('/tmp','vega-'+id,'send.sock')
}

export function contextPath() {
  return join(dirname(channelPath()),'context.sock')
}

function owned(path:string, folder=false) {
  const info=lstatSync(path,{throwIfNoEntry:false})
  return info && (folder ? info.isDirectory() : info.isSocket()) &&
    info.uid===process.getuid?.() && !(info.mode&0o077)
}

function notice(x:Outgoing) {
  const {sessionId,toolId,taskId,kind,destination,profile,startedAt}=x
  if (![sessionId,toolId,taskId,kind,destination].every(ok) || !/^sess_[\w.-]+$/.test(sessionId) ||
      !['user','open','group'].includes(kind) || profile!==undefined && !ok(profile) ||
      !Number.isSafeInteger(startedAt) || startedAt>Date.now()+5000 || startedAt<Date.now()-300000) return
  if (x.reply!==undefined && (x.reply!==true || kind!=='group' || !ok(x.refMessageId) || !ok(x.refSender))) return
  const quote=x.reply ? {reply:true,refMessageId:x.refMessageId,refSender:x.refSender} : {}
  return {sessionId,toolId,taskId,kind,destination,startedAt,...profile?{profile}:{},...quote}
}

/** 只传递结构化回执，收件端自行核验真实的 ZCode 工具调用、钉钉账号与发送状态。 */
export async function notifySend(item:Outgoing,path=channelPath()):Promise<void> {
  if (!owned(dirname(path),true) || !owned(path)) return
  await new Promise<void>(resolve=>{
    const socket=createConnection(path)
    const finish=()=>{socket.destroy();resolve()}
    socket.setTimeout(800,finish)
    socket.once('error',finish).once('close',finish).once('connect',()=>{
      socket.write(JSON.stringify(item)+'\n')
    }).once('data',finish)
  })
}

async function clearStale(path:string) {
  const existing=lstatSync(path,{throwIfNoEntry:false})
  if (!existing) return
  if (!owned(path)) throw new Error('BLOCKED')
  const dead=await new Promise<boolean>(resolve=>{
    const s=createConnection(path)
    const stop=(result:boolean)=>{s.destroy();resolve(result)}
    s.once('error',e=>stop((e as NodeJS.ErrnoException).code==='ECONNREFUSED'))
      .once('connect',()=>stop(false)).setTimeout(500,()=>stop(false))
  })
  if (!dead || existing.ino!==lstatSync(path,{throwIfNoEntry:false})?.ino) throw new Error('BUSY')
  unlinkSync(path)
}

/** 只尝试一次。等到私有通道结束且整份 JSON 有效后才允许输出。 */
async function readOnce(action:'take'|'context',request:TakeRequest,path:string):Promise<string|undefined> {
  if (!validTake(request) || !owned(dirname(path),true) || !owned(path)) return
  const {sessionId,toolId,token}=request
  const maximum=action==='context'?contextLimit:limit
  return new Promise(resolve=>{
    const socket=createConnection(path)
    const chunks:Buffer[]=[]
    let bytes=0
    const finish=(value?:string)=>{clearTimeout(timer);socket.destroy();resolve(value)}
    const cancel=()=>finish()
    const timer=setTimeout(cancel,action==='context'?contextTimeout:2000)
    socket.once('error',cancel).once('close',cancel)
    socket.once('connect',()=>socket.write(JSON.stringify({action,sessionId,toolId,token})+'\n'))
    socket.on('data',(data:Buffer)=>{
      bytes+=data.length
      if (bytes>maximum) cancel()
      else chunks.push(data)
    })
    socket.once('end',()=>{
      try {
        if (!owned(dirname(path),true) || !owned(path)) return cancel()
        const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))
        finish(action==='context'?contextResult(raw):validReply(raw)?raw:undefined)
      } catch { cancel() }
    })
  })
}

export function takeReply(request:TakeRequest) {
  return readOnce('take',request,channelPath())
}

export function readContext(request:TakeRequest,path=contextPath()):Promise<string|undefined> {
  return readOnce('context',request,path)
}

export async function listenForSends(accept:(notice:Outgoing)=>void,path=channelPath(),
    take?:(request:TakeRequest)=>string|undefined,silent?:SilentBridge,
    context?:(request:TakeRequest)=>Promise<string|undefined>) {
  const dir=dirname(path)
  mkdirSync(dir,{mode:0o700,recursive:true})
  if (!owned(dir,true)) throw new Error('BLOCKED')
  await clearStale(path)
  const handle=silent && (await import('./silent-channel.js')).silentServer(silent,path)
  const sockets=new Set<Socket>()
  const server=createServer(socket=>{
    sockets.add(socket)
    socket.once('close',()=>sockets.delete(socket))
    let input=''
    socket.setTimeout(1500,()=>socket.destroy())
    socket.on('error',()=>{}).setEncoding('utf8')
    async function receive(chunk:string) {
      input+=chunk
      if (input.length>16384) { socket.destroy();return }
      if (!input.includes('\n')) return
      socket.pause()
      socket.removeListener('data',receive)
      let response=''
      try {
        const data=JSON.parse(input)
        if (handle && (data.action==='plan' || data.action==='wait')) {
          handle(socket,data)
          return
        }
        if (data.action==='take' || data.action==='context') {
          const {action,...request}=data
          // 私有读取协议只接受客户端的单行编码，避免重复键混淆操作或身份。
          if (validTake(request) && input===JSON.stringify(data)+'\n' && owned(dir,true) && owned(path)) {
            if (action==='context') {
              socket.setTimeout(contextTimeout)
              socket.once('data',()=>socket.destroy()).resume()
              const result=await context?.(request)
              if (!socket.destroyed && owned(dir,true) && owned(path)) response=contextResult(result) ?? ''
            } else {
              const result=take?.(request)
              if (validReply(result)) response=result
            }
          }
        } else if (data.action===undefined) {
          const item=notice(data)
          if (item) accept(item)
          response='ok'
        }
      } catch { /* 不记录任何外部输入 */ }
      if (!socket.destroyed) socket.end(response)
    }
    socket.on('data',receive)
  })
  server.maxConnections=silent?24:16
  await new Promise<void>((resolve,reject)=>{
    server.once('error',()=>reject(new Error('BUSY')))
    server.listen(path,resolve)
  })
  chmodSync(path,0o600)
  return ()=>new Promise<void>(resolve=>{
    server.close(()=>resolve())
    for (const socket of sockets) socket.destroy()
  })
}
