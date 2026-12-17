import {test} from 'node:test'
import assert from 'node:assert/strict'
import {chmodSync,mkdtempSync,rmdirSync,rmSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {createConnection,createServer} from 'node:net'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import type {TakeRequest} from '../src/channel.js'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {notifySend, listenForSends, readContext, contextPath, channelPath} from '../src/channel.js'
import type {Outgoing} from '../src/types.js'

test('本机通道只接收有限字段，拒绝失效任务和并行监听',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ipc-'))
  const path=join(dir,'vega.sock')
  const items:Outgoing[]=[]
  const stop=await listenForSends(n=>items.push(n),path)
  t.after(async()=>{await stop();rmSync(dir,{recursive:true,force:true})})
  const event:Outgoing={sessionId:'sess_example',toolId:'call_1',taskId:'task',kind:'user',destination:'peer',startedAt:Date.now()}
  await assert.rejects(listenForSends(()=>{},path),/BUSY/)
  await notifySend({...event,startedAt:1},path)
  await notifySend({...event,sessionId:'invalid'},path)
  await notifySend(event,path)
  assert.deepEqual(items,[event])
})

const token='ab'.repeat(32)
const request={sessionId:'sess_example',toolId:'call_1',token}
const message=JSON.stringify({text:'第一行\n"合成原文" ✅',sender:'示例',quoted:true,kind:'direct',
  requestTime:'2026-01-02T10:00:00+08:00',time:'2026-01-02T10:01:00+08:00'})

function ask(path:string,input:object|string) {
  return new Promise<string>((resolve,reject)=>{
    let response=''
    const s=createConnection(path)
    s.on('error',reject).setEncoding('utf8')
    s.on('connect',()=>s.write((typeof input==='string'?input:JSON.stringify(input))+'\n'))
      .on('data',data=>{response+=data}).once('end',()=>resolve(response))
  })
}

test('取回和发送回执严格分离，拒绝多余字段、非标准令牌和非法请求，异常不泄漏',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'take-'))
  const path=join(dir,'test.sock')
  const items:Outgoing[]=[],requests:TakeRequest[]=[]
  const stop=await listenForSends(n=>items.push(n),path,r=>{
    requests.push(r)
    if (r.toolId==='call_error') throw new Error('示例')
    return message
  })
  t.after(async()=>{await stop();rmSync(dir,{recursive:true,force:true})})
  const input={action:'take',...request}
  assert.equal(await ask(path,input),message)
  for(const patch of [{token:token.toUpperCase()},{token:token.slice(1)},{token:token+'a'},
    {sessionId:'invalid'},{toolId:''},{toolId:'foo\n'},{text:'无关信息'},{action:'other'}])
    assert.equal(await ask(path,{...input,...patch}),'')
  assert.deepEqual(requests,[request])
  assert.equal(await ask(path,{...input,toolId:'call_error'}),'')
  chmodSync(dir,0o750)
  assert.equal(await ask(path,input),'')
  chmodSync(dir,0o700)
  assert.equal(requests.length,2)
  assert.deepEqual(items,[])
})

const take=fileURLToPath(new URL('../src/take.js',import.meta.url))
const reader=fileURLToPath(new URL('../src/context-reader.js',import.meta.url))
function readOnce(home:string,args=[token],env={},entry=take) {
  return new Promise<{status:number|null,output:string,error:string}>((resolve,reject)=>{
    const child=spawn(process.execPath,[entry,...args],{env:{HOME:home,ZCODE_SESSION_ID:request.sessionId,
      VEGA_TOOL_USE_ID:request.toolId,...env},timeout:5000,stdio:['ignore','pipe','pipe']})
    let output='',error=''
    child.stdout.setEncoding('utf8').on('data',s=>{output+=s})
    child.stderr.setEncoding('utf8').on('data',s=>{error+=s})
    child.once('error',reject).once('close',status=>resolve({status,output,error}))
  })
}

test('单次读取 CLI 只向私有通道提交三个标识，保留完整原文，拒绝异常响应且不重试',async t=>{
  const home=mkdtempSync(join(tmpdir(),'take-cli-'))
  const hash=createHash('sha256').update(JSON.stringify([process.getuid?.(),home])).digest('hex').slice(0,24)
  const path=join('/tmp','vega-'+hash,'send.sock')
  const requests:TakeRequest[]=[]
  let reply:string|undefined=message
  const stop=await listenForSends(()=>{},path,r=>{
    requests.push(r)
    return r.sessionId===request.sessionId ? reply : undefined
  })
  t.after(async()=>{await stop();rmdirSync(join(path,'..'));rmSync(home,{recursive:true,force:true})})
  assert.deepEqual(await readOnce(home),{status:0,output:message,error:''})
  assert.deepEqual(requests,[request])
  const denied={status:1,output:'',error:''}
  assert.deepEqual(await readOnce(home,[token,'extra']),denied)
  assert.deepEqual(await readOnce(home,[token.toUpperCase()]),denied)
  assert.deepEqual(await readOnce(home,[token],{VEGA_TOOL_USE_ID:''}),denied)
  chmodSync(path,0o660)
  assert.deepEqual(await readOnce(home),denied)
  chmodSync(path,0o600)
  assert.deepEqual(requests,[request])
  assert.deepEqual(await readOnce(home,[token],{ZCODE_SESSION_ID:'sess_other'}),denied)
  const cases=[undefined,'private','{}',message+'\n',message+message,
    JSON.stringify({...JSON.parse(message),token}),JSON.stringify({...JSON.parse(message),text:'字'.repeat(180000)})]
  for (reply of cases) assert.deepEqual(await readOnce(home),denied)
  assert.equal(requests.length,cases.length+2)
  reply=JSON.stringify({...JSON.parse(message),text:'正文✅\n'.repeat(30000)})
  assert.deepEqual(await readOnce(home),{status:0,output:reply,error:''})
})

const earlier={sender:'示例',time:'2026-01-02T09:57:00+08:00',text:'合成前文\n“引用”',quoted:true}
const history=JSON.stringify({context:[earlier],partial:false})
const empty=JSON.stringify({context:[],partial:true})

test('查询前文与取原话、发送回执互斥，鉴权前严格检查请求与私有权限',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'context-'))
  const path=join(dir,'test.sock')
  const items:Outgoing[]=[],reads:TakeRequest[]=[],takes:TakeRequest[]=[]
  let reply:string|undefined=history
  const stop=await listenForSends(n=>items.push(n),path,r=>{takes.push(r);return message},undefined,async r=>{
    reads.push(r)
    if (r.toolId==='call_error') throw new Error('合成异常')
    return reply
  })
  t.after(async()=>{await stop();rmSync(dir,{recursive:true,force:true})})
  const input={action:'context',...request}
  assert.equal(await ask(path,input),history)
  assert.equal(await ask(path,'{"action":"take",'+JSON.stringify(input).slice(1)),'')
  assert.equal(await ask(path,'{"token":"other",'+JSON.stringify(input).slice(1)),'')
  for (const patch of [{sessionId:'bad'},{toolId:' '},{toolId:'bad\n'},{token:token.toUpperCase()},
    {token:token.slice(1)},{token:token+'0'},{conversationId:'other'},{action:'unknown'}])
    assert.equal(await ask(path,{...input,...patch}),'')
  chmodSync(path,0o620)
  assert.equal(await ask(path,input),'')
  chmodSync(path,0o600)
  chmodSync(dir,0o750)
  assert.equal(await ask(path,input),'')
  chmodSync(dir,0o700)
  assert.deepEqual(reads,[request])
  assert.deepEqual(takes,[])
  assert.deepEqual(items,[])
  assert.equal(await ask(path,{...input,action:'take'}),message)
  assert.deepEqual(takes,[request])
  assert.deepEqual(reads,[request])
  assert.equal(await ask(path,{...input,toolId:'call_error'}),'')
  reply=JSON.stringify({context:[{...earlier,text:'方向\u202e与换行\u2028'}],partial:true})
  const escaped=await ask(path,input)
  assert.doesNotMatch(escaped,/[\u202e\u2028]/)
  assert.deepEqual(JSON.parse(escaped),JSON.parse(reply))
  for (reply of [undefined,message,history+'\n',history+history,JSON.stringify({context:[],partial:0}),
      JSON.stringify({context:[],partial:false,token}),JSON.stringify({context:Array(11).fill(earlier),partial:true}),
      ...[{quoted:0},{sender:1},{text:null},{time:0},{id:'other'},{text:'字'.repeat(5500)}]
        .map(patch=>JSON.stringify({context:[{...earlier,...patch}],partial:false}))])
    assert.equal(await ask(path,input),'')
})

test('前文 CLI 仅使用环境身份，允许慢查询与转义增长，异常或不完整响应不输出',async t=>{
  const home=mkdtempSync(join(tmpdir(),'context-cli-'))
  const hash=createHash('sha256').update(JSON.stringify([process.getuid?.(),home])).digest('hex').slice(0,24)
  const path=join('/tmp','vega-'+hash,'context.sock')
  const requests:TakeRequest[]=[]
  const escaped=JSON.stringify({context:[{...earlier,text:'\u0001'.repeat(16*1024)}],partial:false})
  let stop=await listenForSends(()=>{},path,undefined,undefined,async r=>{
    requests.push(r)
    if (requests.length===1) {
      await new Promise(resolve=>setTimeout(resolve,2100))
      return escaped
    }
    return empty
  })
  t.after(async()=>{await stop();rmdirSync(join(path,'..'));rmSync(home,{recursive:true,force:true})})
  const run=(args=[token],env={})=>readOnce(home,args,env,reader)
  const denied={status:1,output:'',error:''}
  assert.deepEqual(await run(),{status:0,output:escaped,error:''})
  assert.deepEqual(await run(),{status:0,output:empty,error:''})
  assert.deepEqual(await run([token,'other']),denied)
  assert.deepEqual(await run([token.toUpperCase()]),denied)
  assert.deepEqual(await run([token],{VEGA_TOOL_USE_ID:''}),denied)
  assert.deepEqual(await run([token],{ZCODE_SESSION_ID:''}),denied)
  chmodSync(path,0o660)
  assert.deepEqual(await run(),denied)
  chmodSync(path,0o600)
  assert.deepEqual(requests,[request,request])
  await stop()
  let raw:Buffer
  const fake=createServer(socket=>socket.once('data',()=>socket.end(raw)))
  await new Promise<void>(resolve=>fake.listen(path,resolve))
  stop=()=>new Promise<void>(resolve=>fake.close(()=>resolve()))
  chmodSync(path,0o600)
  for (raw of [Buffer.from(history.slice(0,-1)),Buffer.from(message),Buffer.from(history+'\n'),
    Buffer.from(JSON.stringify({...JSON.parse(history),token})),Buffer.concat([Buffer.from(history),Buffer.of(0xff)]),
    Buffer.from(history+' '.repeat(140*1024))]) assert.deepEqual(await run(),denied)
})

test('前文查询使用独立通道，不允许调用者覆盖 action 或目标',async t=>{
  assert.equal(contextPath(),join(channelPath(),'..','context.sock'))
  const dir=mkdtempSync(join(tmpdir(),'context-path-'))
  const path=join(dir,'context.sock')
  const reads:TakeRequest[]=[],takes:TakeRequest[]=[]
  const stop=await listenForSends(()=>{},path,r=>{takes.push(r);return message},undefined,async r=>{
    reads.push(r)
    return empty
  })
  t.after(async()=>{await stop();rmSync(dir,{recursive:true,force:true})})
  assert.equal(await readContext(request,path),empty)
  for (const input of [{...request,action:'take'},{...request,peerId:'other'}])
    assert.equal(await readContext(input,path),undefined)
  chmodSync(dir,0o750)
  assert.equal(await readContext(request,path),undefined)
  chmodSync(dir,0o700)
  assert.deepEqual(reads,[request])
  assert.deepEqual(takes,[])
})
