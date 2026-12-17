import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {chmodSync,mkdtempSync,rmSync,rmdirSync} from 'node:fs'
import {createConnection} from 'node:net'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {listenForSends,notifySend} from '../src/channel.js'
import type {SilentBridge,SilentRequest,WaitPeer} from '../src/silent-channel.js'

const req={sessionId:'sess_sample',toolId:'tool_sample'}
const payload={kind:'direct',text:'原文\n出现「✅」与换行',quoted:false,sender:'小云',
  requestTime:'2026-01-01T01:02:03+08:00',time:'2026-01-01T01:02:10+08:00',continueWaiting:true}
const msg=JSON.stringify(payload)
const wait=fileURLToPath(new URL('../src/wait.js',import.meta.url))
const moduleUrl=new URL('../src/silent-channel.js',import.meta.url).href
const denied={status:1,out:'',err:''}

async function lab(t:TestContext) {
  const home=mkdtempSync(join(tmpdir(),'silent-test-'))
  const name=createHash('sha256').update(JSON.stringify([process.getuid?.(),home])).digest('hex').slice(0,24)
  const path=join('/tmp','vega-'+name,'send.sock')
  const plans:SilentRequest[]=[], notices:string[]=[]
  const bridge:SilentBridge={
    async plan(r){plans.push(r);return r.sessionId===req.sessionId},
    attach(){return false}
  }
  const stop=await listenForSends(n=>notices.push(n.taskId),path,undefined,bridge)
  let stopped=false
  async function close(){if (!stopped){stopped=true;await stop()}}
  t.after(async()=>{await close();rmdirSync(dirname(path));rmSync(home,{recursive:true,force:true})})
  function run(args:string[],env={},mode:'read'|'closed'|'blocked'='read') {
    return new Promise<{status:number|null;out:string;err:string}>((resolve,reject)=>{
      const child=spawn(process.execPath,args,{timeout:12000,stdio:['ignore','pipe','pipe'],
        env:{HOME:home,ZCODE_SESSION_ID:req.sessionId,VEGA_TOOL_USE_ID:req.toolId,...env}})
      let out='',err=''
      if (mode==='read') child.stdout.setEncoding('utf8').on('data',s=>out+=s)
      else if (mode==='closed') child.stdout.destroy()
      child.stderr.setEncoding('utf8').on('data',s=>err+=s)
      child.once('error',reject).once('close',status=>resolve({status,out,err}))
    })
  }
  async function ask(data:unknown=req) {
    return run(['--input-type=module','-e',
      'import {askPlan} from '+JSON.stringify(moduleUrl)+'; process.exitCode=await askPlan('+JSON.stringify(data)+')?0:1'])
  }
  async function start(toolId=req.toolId,mode:'read'|'closed'|'blocked'='read') {
    let attach!:(peer:WaitPeer)=>void
    const ready=new Promise<WaitPeer>(resolve=>attach=resolve)
    bridge.attach=(r,peer)=>{
      if (r.sessionId!==req.sessionId || r.toolId!==toolId || !peer.open) return false
      attach(peer)
      return true
    }
    const done=run([wait],{VEGA_TOOL_USE_ID:toolId},mode)
    const peer=await Promise.race([ready,done.then(()=>{throw Error('未能注册等待工具')})])
    return {peer,done}
  }
  return {ask,bridge,plans,notices,path,run,start,close}
}

test('静默计划只收会话和调用标识，私有权限不符、无计划或异常时静默退出',async t=>{
  const f=await lab(t)
  assert.deepEqual(await f.ask(),{status:0,out:'',err:''})
  assert.deepEqual(await f.ask({...req,sessionId:'sess_other'}),denied)
  for(const patch of [{sessionId:'bad'},{toolId:''},{toolId:'a\nb'},{other:true}])
    assert.deepEqual(await f.ask({...req,...patch}),denied)
  assert.equal(f.plans.length,2)
  f.bridge.plan=async()=>{throw Error('禁止输出的错误')}
  assert.deepEqual(await f.ask(),denied)
  chmodSync(f.path,0o660)
  assert.deepEqual(await f.ask(),denied)
  assert.deepEqual(await f.run([wait]),denied)
  chmodSync(f.path,0o600)
  assert.deepEqual(await f.run([wait,'extra']),denied)
  assert.deepEqual(await f.run([wait],{VEGA_TOOL_USE_ID:''}),denied)
  assert.deepEqual(await f.run([wait]),denied)
})

test('等待工具只交接一次，完整原话写入标准输出后才确认，不泄露其他字段',async t=>{
  const f=await lab(t)
  for(const value of [msg,JSON.stringify({...payload,text:'正文✅\n'.repeat(30000),continueWaiting:false})]) {
    const {peer,done}=await f.start()
    const result=peer.deliver(value)
    assert.equal(await peer.deliver(msg),false)
    assert.equal(await result,true)
    assert.deepEqual(await done,{status:0,out:value,err:''})
    assert.equal(peer.open,false)
  }
  for(const value of ['{}',msg+'\n',msg+msg,JSON.stringify({...payload,extra:'不可传递'}),
      JSON.stringify({...payload,continueWaiting:'true'}),JSON.stringify({...payload,text:'字'.repeat(180000)})]) {
    const {peer,done}=await f.start()
    assert.equal(await peer.deliver(value),false)
    assert.deepEqual(await done,denied)
  }
})

test('注册后权限发生变化或等待被取消时不交接，关闭回调仅一次',async t=>{
  const f=await lab(t)
  const {peer,done}=await f.start()
  let closes=0
  peer.onClose(()=>closes++)
  peer.cancel()
  peer.cancel()
  assert.equal(await peer.deliver(msg),false)
  assert.deepEqual(await done,denied)
  assert.equal(closes,1)
  const second=await f.start()
  chmodSync(dirname(f.path),0o750)
  assert.equal(await second.peer.deliver(msg),false)
  assert.deepEqual(await second.done,denied)
})

test('断线和伪造应答不算成功，失败后原连接不可再次交接',{timeout:10000},async t=>{
  const f=await lab(t)
  for(const ack of ['','ok\n']) {
    const outcome=new Promise<boolean>(resolve=>{
      f.bridge.attach=(_r,p)=>{
        setImmediate(()=>{void p.deliver(msg).then(resolve)})
        return true
      }
    })
    const c=createConnection({path:f.path,allowHalfOpen:true})
    c.on('error',()=>{}).on('connect',()=>c.write(JSON.stringify({action:'wait',...req})+'\n'))
    c.resume()
    c.on('end',()=>c.end(ack))
    assert.equal(await outcome,false)
    c.destroy()
  }
})

test('后台等待上限保留原发送及计划通道，停止时全部释放',async t=>{
  const f=await lab(t)
  const jobs=[]
  for(let i=0;i<8;i++) jobs.push(await f.start('tool_'+i))
  let overflow=false
  f.bridge.attach=()=>{overflow=true;return false}
  assert.deepEqual(await f.run([wait]),denied)
  assert.equal(overflow,false)
  await notifySend({...req,destination:'peer',kind:'open',startedAt:Date.now(),taskId:'task'},f.path)
  assert.deepEqual(f.notices,['task'])
  assert.equal((await f.ask()).status,0)
  await f.close()
  for(const {peer,done} of jobs) {
    assert.deepEqual(await done,denied)
    assert.equal(peer.open,false)
  }
})

test('标准输出中断或阻塞时不确认也不永久占用等待进程',async t=>{
  const f=await lab(t)
  for(const mode of ['closed','blocked'] as const) {
    const {peer,done}=await f.start('output_'+mode,mode)
    assert.equal(await peer.deliver(JSON.stringify({...payload,text:'X'.repeat(500000)})),false)
    assert.deepEqual(await done,denied)
  }
})

test('计划最多等八秒，其他无关计划不会被阻塞',async t=>{
  const f=await lab(t)
  f.bridge.plan=r=>r.toolId==='never' ? new Promise(()=>{}) : Promise.resolve(true)
  const stalled=f.ask({...req,toolId:'never'})
  assert.equal((await f.ask()).status,0)
  assert.deepEqual(await stalled,denied)
})
