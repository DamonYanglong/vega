import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DemoFeed, forwardExample } from '../src/demo.js'
import { Lookups } from '../src/lookup.js'
import type { Feed, Incoming, Reading } from '../src/types.js'

const now=Date.parse('2026-01-02T11:00:00+08:00')
const current:Incoming={corpId:'sample',userId:'reader',conversationId:'sample-chat',messageId:'msg',
  rule:'direct',time:now,sender:'小云',text:'明天给你。',peerId:'visitor'}
const prior={...current,messageId:'card',time:now-9000,text:'蓝色样卡什么时候能给我？',sender:'小林'}
function setup(t:TestContext,item=current) {
  const workspace=mkdtempSync(join(tmpdir(),'vega-lookup-'))
  const pin={workspace,projectId:'example',sessionId:'sess_example'}
  let time=now,live=true,mode:'build'|'yolo'='build',count=0,actual=pin
  const config=forwardExample()
  config.scope.mentions=true
  const feed:Feed=new DemoFeed()
  const read:Reading={current:item,gaps:[],history:[],verified:true}
  const result:Reading={...read,history:[prior]}
  feed.context=async(p,m)=>{count++;assert.equal(p.profile,config.profile.profile);assert.equal(m.messageId,item.messageId);return result}
  const access=new Lookups(feed,config,key=>key.messageId==='ignored',()=>time,
    req=>req.toolId==='verified'?{pin:actual,mode}:undefined)
  t.after(async()=>{await access.close();rmSync(workspace,{recursive:true,force:true})})
  const issue=(assistant=false)=>access.issue(item,read,pin,'build',()=>live,assistant)
  const req=(token:string)=>({token,toolId:'verified',sessionId:pin.sessionId})
  const request=()=>req(issue()!.command!.split(' ').at(-1)!)
  return {access,workspace,pin,feed,config,issue,read,req,request,result,count:()=>count,
    expire(){time+=900000},cancel(){live=false},switchMode(){mode='yolo'},drift(){actual={...pin,workspace:'elsewhere'}}}
}

test('无需前文时不查询，默认助手文件无原话，暂停立即作废并清理',async t=>{
  const f=setup(t)
  const issued=f.issue(true)!
  const request=f.req(issued.file!.match(/[a-f0-9]{64}/)![0])
  assert(!readFileSync(issued.file!,'utf8').includes(current.text))
  assert.equal(f.count(),0)
  await f.access.close()
  assert(!existsSync(issued.file!))
  assert.equal(await f.access.read(request),undefined)
  assert.equal(f.count(),0)
})
test('仅同一工具和目标可以使用，两个并发请求只有一次查到原句，无其他来源和标识',async t=>{
  const f=setup(t,{...current,quoteId:'card'})
  f.result.history=[{...prior,messageId:'ignored'}, {...prior,conversationId:'other',text:'无关'}, {...prior,time:now-7200000}]
  const r=f.request()
  assert.equal(await f.access.read({...r,sessionId:'sess_other'}),undefined)
  assert.equal(await f.access.read({...r,toolId:'forged'}),undefined)
  const [first,replay]=await Promise.all([f.access.read(r),f.access.read(r)])
  assert.equal(replay,undefined)
  const parsed=JSON.parse(first!)
  assert.deepEqual(parsed.context,[{time:'2026-01-02T09:00:00.000+08:00',text:prior.text,sender:prior.sender,quoted:true}])
  assert.equal(f.count(),1)
  assert.equal(await f.access.read(r),undefined)
})
test('没有明确引用时限制同聊天的数量、时间、大小，排除忽略项',async t=>{
  const f=setup(t)
  f.result.history=[{...prior,time:now+5000},{...prior,time:now-1800001},{...prior,messageId:'ignored'},
    ...Array.from({length:12},(_,i)=>({...prior,messageId:'sample-'+i,text:'示例'.repeat(300)}))]
  const result=JSON.parse((await f.access.read(f.request()))!)
  assert.equal(result.context.length,9)
  assert(result.context.every((x:{quoted:boolean})=>!x.quoted))
  assert.equal(result.partial,true)
})
test('过期、撤权、模式变更、路径漂移、账号变化均不能查询，取回期间失效也不能释放前文',async t=>{
  for (const op of ['expire','cancel','switchMode','drift','account'] as const) {
    const f=setup(t)
    const r=f.request()
    if(op==='account') f.feed.profiles=async()=>[]
    else f[op]()
    assert.equal(await f.access.read(r),undefined,op)
    assert.equal(f.count(),0)
  }
  const f=setup(t)
  f.feed.context=async()=>{f.cancel();return f.result}
  assert.equal(await f.access.read(f.request()),undefined)
})
test('拒绝重验不符、陈旧引用、错账号和群内未引用的额外读取',async t=>{
  for (const patch of [{text:'修改'}, {messageId:'wrong'}, {sender:'同名'}, {quoteId:'other'}, {time:now-1}]) {
    const f=setup(t)
    f.result.current={...current,...patch}
    assert.equal(await f.access.read(f.request()),undefined)
  }
  for (const patch of [{rule:'mention' as const},{rule:'group' as const},{corpId:'other'},{fromRecent:true}]) {
    const f=setup(t,{...current,...patch})
    assert.equal(f.issue(),undefined)
  }
  const mentioned=setup(t,{...current,rule:'mention',quoteId:'card'})
  assert(mentioned.issue())
  const f=setup(t)
  f.read.quoteConflict=true
  assert.equal(f.issue(),undefined)
})
test('失败即消费，返回未知时不会重试查询',async t=>{
  const f=setup(t)
  const r=f.request()
  let calls=0
  f.feed.context=async()=>{calls++;throw Error('OFFLINE')}
  assert.equal(await f.access.read(r),undefined)
  assert.equal(await f.access.read(r),undefined)
  assert.equal(calls,1)
})
