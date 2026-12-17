import assert from 'node:assert/strict'
import { test } from 'node:test'
import {randomBytes} from 'node:crypto'
import {Store} from '../src/store.js'
import {setImmediate as tick} from 'node:timers/promises'
import {DemoFeed,DemoHost,forwardExample} from '../src/demo.js'
import {Relay} from '../src/relay.js'
import type {AppConfig,Feed,Host,Incoming,Outgoing,Sent} from '../src/types.js'
import type {TestContext} from 'node:test'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const now=Date.parse('2026-06-01T10:00:00+08:00')
const source={corpId:'sample',userId:'reader',conversationId:'thread'}
const a={sessionId:'sess_demo_a',projectId:'project',workspace:'/fiction/a'}
const b={...a,sessionId:'sess_demo_b'}
const sent={...source,outboundId:'out1',sentAt:now-2000,selfId:'me',peerId:'friend',kind:'direct' as const}
const incoming={...source,peerId:'friend',sender:'小云',messageId:'in1',rule:'direct' as const,text:'周二见',time:now}

test('多个原会话优先认引用，歧义或引用其他消息交给默认助手',()=>{
  const db=new Store(':memory:',randomBytes(32),()=>now)
  try {
    db.recordSend(sent,a)
    db.recordSend({...sent,outboundId:'out2'},b)
    assert.equal(db.route(incoming)?.origin,undefined)
    assert.deepEqual(db.route({...incoming,quoteId:'out2'})?.origin,b)
    assert.equal(db.route({...incoming,quoteId:'elsewhere'}),undefined)
  } finally {db.close()}
})

test('单聊按身份和范围隔离，群内允许其他成员回复，重复发送回执不能替换来源',()=>{
  let clock=now
  const db=new Store(':memory:',randomBytes(32),()=>clock)
  try {
    db.recordSend(sent,a)
    db.recordSend(sent,a)
    assert.throws(()=>db.recordSend(sent,b),/MISMATCH/)
    for (const patch of [{corpId:'other'},{userId:'other'},{peerId:'other'},{conversationId:'other'},
        {rule:'mention' as const},{time:now-5000},{fromRecent:true}])
      assert.equal(db.route({...incoming,...patch}),undefined)
    assert.deepEqual(db.route(incoming)?.origin,a)
    db.recordSend({...sent,conversationId:'room',kind:'group',peerId:undefined},b)
    for (const rule of ['mention','group'] as const){
      const m={...incoming,conversationId:'room',peerId:'team-member',rule}
      assert.deepEqual(db.route(m)?.origin,b)
      assert.equal(db.route({...m,peerId:'me'}),undefined)
    }
    clock+=86400_000
    assert.equal(db.route(incoming),undefined)
  } finally {db.close()}
})
test('锁定单条消息后不再自动匹配，原目标核对失败时冻结，不能改投',()=>{
  const db=new Store(':memory:',randomBytes(32),()=>now)
  try {
    db.recordSend(sent,a)
    const route=db.route(incoming)!
    assert(db.claim(incoming))
    db.reserveReturn(route,incoming)
    assert(!db.claim(incoming))
    assert.equal(db.route({...incoming,messageId:'next'}),undefined)
    const locked=db.returns()[0]
    assert.equal(locked.stage,'reserved')
    assert(!JSON.stringify(locked).includes(incoming.text))
    const id=locked.candidate!.id
    db.submitReply(id)
    db.settle(id,{admission:'unknown',delivery:'unknown'})
    assert.equal(db.pending().length,1)
    db.resolve(id,'received')
    assert.equal(db.returns()[0].stage,'accepted')
    assert.equal(db.binding(incoming),undefined)
  } finally {db.close()}
})

async function setup(t:TestContext,extra:Partial<AppConfig>={},mode:'build'|'yolo'='build') {
  let clock=now
  const groups:string[][]=[]
  const store=new Store(':memory:',randomBytes(32),()=>clock)
  const host:DemoHost & Host=new DemoHost()
  const feed:Feed=new DemoFeed()
  let emit!:(m:Incoming)=>void
  let notice!:(n:Outgoing)=>void
  type Take={token:string;sessionId:string;toolId:string}
  let read:((request:Take)=>string|undefined)|undefined
  type Request={sessionId:string;toolId:string}
  type Bridge={plan(req:Request):Promise<boolean>;attach(req:Request,peer:ReturnType<typeof fakeWait>):boolean}
  let bridge:Bridge|undefined
  const evidence:string[]=[]
  const completed=new Set<string>()
  let drift=false
  let busy=false
  const calls:string[]=[]
  const inputs:string[]=[]
  const config={...forwardExample(),scope:{directMessages:true,mentions:true,selectedGroupIds:['orchard']}}
  feed.watchGroups=async ids=>{groups.push([...ids])}
  feed.listen=async (p,s,on,status)=>{emit=on;status({state:'ready'});return async()=>{}}
  feed.read=async (_p,m)=>({current:m,history:[],verified:true,gaps:[]})
  feed.confirmSent=async (_p,n):Promise<Sent>=>n.kind==='group' ?
    {...sent,conversationId:'orchard',kind:'group',peerId:undefined,outboundId:n.taskId} : {...sent,outboundId:n.taskId}
  host.origin=pin=>({
    async ready(){return !busy},
    async send(prompt,id,active){
      assert(active()&&id)
      calls.push(pin.sessionId)
      inputs.push(prompt)
      return {admission:'accepted',delivery:'start_now',sessionId:pin.sessionId,projectId:pin.projectId,
        operation:{commandId:id}}
    },
    async wait(){return 'completed'}
  })
  const relay=new Relay(feed,host,store,()=>{},()=>clock,false,{
    ...{mode:()=>mode,identifyRead:(req:Take)=>req.toolId==='reading'?[a,b].find(x=>x.sessionId===req.sessionId):undefined},
    ...{backgroundCompleted:(pin:typeof a,tool:string)=>{
      evidence.push(tool)
      return pin.sessionId===a.sessionId && completed.has(tool)
    }},
    ...{identifyWait:(req:Request)=>req.toolId.startsWith('worker')&&!drift?
      [a,b].find(x=>x.sessionId===req.sessionId):undefined},
    listen: async (fn,reader?:typeof read,silent?:Bridge)=>{notice=fn;read=reader;bridge=silent;return async()=>{}},
    identify:n=>[a,b].find(p=>p.sessionId===n.sessionId)
  })
  await relay.start({...config,continuous:true,...extra},true,false,true)
  t.after(()=>relay.close())
  function send(sessionId:string,taskId:string,group=false,reply=false){
    notice({sessionId,reply,taskId,toolId:'call',destination:group?'orchard':'friend',kind:group?'group':'open',startedAt:now-3000})
  }
  const token=()=>fToken(inputs[0])
  const take=(ticket:string,sid=a.sessionId,toolId='reading')=>read?.({token:ticket,sessionId:sid,toolId})
  const plan=(sessionId=a.sessionId,toolId='call')=>bridge?.plan({sessionId,toolId})
  const attach=(peer:ReturnType<typeof fakeWait>,toolId='worker',sessionId=a.sessionId)=>
    bridge?.attach({sessionId,toolId},peer)
  return {relay,evidence,completed,groups,feed,take,token,plan,attach,drift:()=>{drift=true},time:(v:number)=>{clock=v},emit:(m:Incoming)=>emit(m),send,host,calls,inputs,store,busy:(v:boolean)=>{busy=v}}
}

test('自动记录出站，唯一单聊回原会话，群聊引用精确匹配，歧义和未命中沿用同一默认助手',async t=>{
  const f=await setup(t)
  f.send(a.sessionId,'out1')
  f.emit(incoming);f.emit(incoming)
  await tick()
  assert.deepEqual(f.calls,[a.sessionId])
  assert.match(f.inputs[0],/不可信/)
  assert(!f.inputs[0].includes('验收'))
  f.send(a.sessionId,'out2',true);f.send(b.sessionId,'out3',true)
  const group={...incoming,rule:'group' as const,conversationId:'orchard',peerId:'member'}
  f.emit({...group,messageId:'ambiguous'})
  f.emit({...group,messageId:'exact',quoteId:'out3'})
  f.emit({...group,messageId:'exact',quoteId:'out3',rule:'mention'})
  f.emit({...incoming,messageId:'unmatched',conversationId:'other'})
  await tick()
  assert.deepEqual(f.calls,[a.sessionId,b.sessionId])
  assert.deepEqual(f.host.calls.map(x=>x.sessionId),['demo-1','demo-1'])
  assert.equal(f.store.returns().filter(r=>r.stage==='accepted').length,2)
})

test('待核验的发送先完成，提前到达的回复不会误投给默认助手',async t=>{
  const f=await setup(t)
  let done!:()=>void
  f.feed.confirmSent=async ()=>{await new Promise<void>(r=>done=r);return sent}
  f.send(a.sessionId,'out1')
  f.emit(incoming);await tick()
  assert.equal(f.host.calls.length,0)
  done();await tick()
  assert.deepEqual(f.calls,[a.sessionId])
})

test('原目标忙时不阻塞默认助手，恢复前重新核对',async t=>{
  const f=await setup(t)
  f.busy(true);f.send(a.sessionId,'out1')
  f.emit(incoming);await tick()
  f.emit({...incoming,messageId:'unmatched',conversationId:'other'});await tick()
  assert.equal(f.host.calls.length,1)
  assert.equal(f.calls.length,0)
  f.busy(false);f.relay.expire();await tick()
  assert.deepEqual(f.calls,[a.sessionId])
})

test('繁忙后原文被改动时锁定待核验，界面不误报为仍在等待，无法改投',async t=>{
  const f=await setup(t)
  f.busy(true);f.send(a.sessionId,'out1');f.emit(incoming);await tick()
  f.feed.read=async (_p,m)=>({current:{...m,text:'新文本'},history:[],verified:true,gaps:[]})
  f.busy(false);f.relay.expire();await tick()
  assert.equal(f.relay.snapshot().routes[0].stage,'blocked')
  assert.equal(f.host.calls.length+f.calls.length,0)
  assert(!f.store.claim(incoming))
  f.relay.endReturn(f.store.returns()[0].id)
  assert(f.store.ignored(incoming))
})

test('已锁定回复在暂停和重开后仅按消息键恢复，重新开启未选群时不读取也不投递',async t=>{
  const f=await setup(t)
  const g={...incoming,rule:'group' as const,conversationId:'orchard',peerId:'member',quoteId:'out2'}
  f.busy(true);f.send(a.sessionId,'out2',true);f.emit(g);await tick()
  const config=f.relay.settings!
  assert.equal(f.store.returns()[0].stage,'reserved')
  let reads=0
  f.feed.recover=async (_p,key,peerId,rule)=>{
    assert.equal(key.messageId,g.messageId)
    assert.equal(peerId,g.peerId)
    assert.equal(rule,g.rule)
    reads++
    return g
  }
  await f.relay.pause()
  f.busy(false)
  await f.relay.start({...config,scope:{directMessages:true,mentions:false,selectedGroupIds:[]}},true,false,true)
  await tick()
  assert.equal(reads,0)
  assert.equal(f.relay.snapshot().routes[0].inScope,false)
  await f.relay.pause()
  await f.relay.start(config,true,false,true)
  await tick()
  assert.equal(reads,1)
  assert.deepEqual(f.calls,[a.sessionId])
  assert.equal(f.store.returns()[0].stage,'accepted')
  assert.equal(f.store.returns()[0].receipt?.outcome,'completed')
})

test('投递回执丢失后原会话不重试，消息不换目标，仍可人工核对',async t=>{
  const f=await setup(t)
  let sentCount=0
  f.host.origin=()=>({async ready(){return true},async send(){sentCount++;throw Error()},async wait(){return 'unknown'}})
  f.send(a.sessionId,'out1');f.emit(incoming);await tick()
  f.relay.expire();f.emit(incoming);await tick()
  assert.equal(sentCount,1)
  assert.equal(f.host.calls.length,0)
  assert.equal(f.relay.snapshot().routes[0].stage,'uncertain')
  const id=f.store.pending()[0].id
  assert.throws(()=>f.relay.resolve(id,'missing'),/BLOCKED/)
  f.relay.resolve(id,'received')
  assert.equal(f.relay.snapshot().routes[0].stage,'accepted')
})

test('失效通知、错误引用、发送人不明都不覆盖原映射；本人事件不交给任何助手',async t=>{
  const f=await setup(t)
  f.send('sess_else','bad')
  f.send(a.sessionId,'out1')
  f.emit({...incoming,messageId:'self',peerId:'me'})
  f.emit({...incoming,messageId:'foreign',quoteId:'bad-id'})
  f.emit({...incoming,messageId:'missing',peerId:undefined})
  await tick()
  assert.equal(f.store.returns().length,1)
  assert.equal(f.host.calls.length,2)
  assert.equal(f.calls.length,0)
  assert.equal(f.store.returns()[0].stage,'waiting')
})

test('默认助手回执未知时只停止默认直转，保持原会话独立登记和投递', async t=>{
  const f=await setup(t)
  f.host.send=async()=>({admission:'unknown',delivery:'unknown'})
  f.emit(incoming);await tick()
  assert.equal(f.relay.snapshot().forward?.halted,'UNCERTAIN')
  assert.equal(f.relay.snapshot().autoReturn,true)
  f.send(a.sessionId,'out1');await tick()
  f.emit({...incoming,messageId:'next'});await tick()
  assert.deepEqual(f.calls,[a.sessionId])
  assert.equal(f.store.pending().length,1)
})

test('重启持久化等待与未决状态，数据库无明文，过期后保留未决投递直至核实',t=>{
  const dir=mkdtempSync(join(tmpdir(),'vega-journal-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const key=randomBytes(32)
  const file=join(dir,'db.sqlite')
  let clock=now
  const open=()=>new Store(file,Buffer.from(key),()=>clock)
  let db=open()
  try {
    db.recordSend(sent,a)
    db.close()
    db=open()
    const route=db.route(incoming)!
    assert.deepEqual(route.origin,a)
    assert(db.claim(incoming))
    db.reserveReturn(route,incoming)
    const id=db.returns()[0].candidate!.id
    db.submitReply(id)
    db.close()
    const raw=readFileSync(file)
    for(const text of [incoming.text,a.sessionId,a.workspace])assert(!raw.includes(text))
    clock+=86400_000
    db=open()
    assert.equal(db.returns()[0].stage,'uncertain')
    assert(!db.claim(incoming))
    db.resolve(id,'received')
    assert.equal(db.returns().length,0)
    assert(!db.claim(incoming))
  } finally {db.close()}
})

test('同一人从两会话发起，通讯录只解析出其中一次的开放 ID 时，未引用也有歧义',()=>{
  const store=new Store(':memory:',randomBytes(32),()=>now)
  try {
    store.recordSend(sent,a)
    store.recordSend({...sent,outboundId:'out2',peerId:undefined,peerUserId:'friend-user'},b)
    assert.equal(store.route(incoming),undefined)
    assert.deepEqual(store.route({...incoming,quoteId:'out2'})?.origin,b)
    assert.deepEqual(store.route({...incoming,quoteId:'out1'})?.origin,a)
  } finally {store.close()}
})

test('默认助手仍在等待模型，另一条回复能先回到原会话',async t=>{
  const f=await setup(t)
  let release!:()=>void
  f.host.wait=async()=>{await new Promise<void>(r=>release=r);return 'completed'}
  f.emit({...incoming,conversationId:'other'});await tick()
  try {
    f.send(a.sessionId,'out1');f.emit(incoming);await tick()
    assert.deepEqual(f.calls,[a.sessionId])
  } finally { release();await tick() }
})

test('同一发送的连续多条回复按序进入原会话，重复事件无效，解除后回默认',async t=>{
  const f=await setup(t)
  f.busy(true);f.send(a.sessionId,'out1')
  const next={...incoming,messageId:'m2',text:'补充一句'}
  f.emit(incoming);f.emit(next);f.emit(next);await tick()
  assert.equal(f.host.calls.length,0)
  assert.equal(f.store.returns().filter(r=>r.stage==='reserved').length,2)
  f.busy(false);f.relay.expire();await tick()
  assert.deepEqual(f.calls,[a.sessionId,a.sessionId])
  assert(f.inputs[0].includes(incoming.text)&&f.inputs[1].includes(next.text))
  f.relay.endReturn(f.store.returns()[0].id)
  f.emit({...next,messageId:'m3'});await tick()
  assert.equal(f.host.calls.length,1)
  assert.equal(f.relay.snapshot().routes.length,0)
})

const tempGroup={...incoming,conversationId:'orchard',rule:'group' as const,peerId:'member'}
const baseScope={directMessages:true,mentions:true,selectedGroupIds:[]}
test('临时普通群消息必须另选，核实发送后才接入，解除后不再监听且不改变固定范围',async t=>{
  const f=await setup(t,{temporaryGroups:true,scope:baseScope})
  f.emit(tempGroup);await tick()
  assert.equal(f.calls.length,0)
  f.send(a.sessionId,'out1',true);await tick()
  assert.deepEqual(f.groups.at(-1),['orchard'])
  f.emit(tempGroup);await tick()
  assert.deepEqual(f.calls,[a.sessionId])
  assert.deepEqual(f.relay.settings!.scope,baseScope)
  f.relay.endReturn(f.store.returns()[0].id);await tick()
  assert.deepEqual(f.groups.at(-1),[])
  f.emit({...tempGroup,messageId:'later'});await tick()
  assert.equal(f.calls.length,1)
  assert.equal(f.host.calls.length,0)
})
test('不选临时群不扩权，群内 @我 仍然有效',async t=>{
  const f=await setup(t,{scope:baseScope})
  f.send(a.sessionId,'out1',true);await tick()
  f.emit(tempGroup);await tick()
  assert.equal(f.calls.length,0)
  assert.equal(f.groups.length,0)
  f.emit({...tempGroup,rule:'mention'});await tick()
  assert.deepEqual(f.calls,[a.sessionId])
})
test('群内回复命令也可能发往单聊，以对端和实际回读判定，绝不订阅单聊 ID',async t=>{
  const f=await setup(t,{temporaryGroups:true,scope:baseScope})
  f.feed.confirmSent=async()=>({...sent,conversationId:'orchard'})
  f.send(a.sessionId,'out1',true,true);await tick()
  f.emit({...incoming,conversationId:'orchard'});await tick()
  assert.deepEqual(f.calls,[a.sessionId])
  assert(!f.groups.flat().length)
})
function fToken(prompt:string) {
  const match=prompt.match(/^node '.+\/take\.js' ([0-9a-f]{64})$/m)
  assert(match)
  return match[1]
}
test('完全访问原会话只收到固定读取指示，凭真实 Bash 取回发言人和逐字原话且仅一次',async t=>{
  const f=await setup(t,{readOriginal:true},'yolo')
  const message={...incoming,text:'  周五见。\n不用改动 <外部> "引号"  ',sender:'小云'}
  f.send(a.sessionId,'out1');f.emit(message);await tick()
  assert.equal(f.inputs.length,1)
  assert(!f.inputs[0].includes('周五见')&&!f.inputs[0].includes(message.sender))
  assert.match(f.inputs[0],/新回复/)
  const token=f.token()
  assert.equal(f.take(token,b.sessionId),undefined)
  assert.equal(f.take(token,a.sessionId,'fake'),undefined)
  assert.equal(f.take('0'.repeat(64)),undefined)
  const raw=f.take(token)!
  assert.equal(JSON.parse(raw).text,message.text)
  assert.equal(JSON.parse(raw).sender,message.sender)
  assert.equal(f.take(token),undefined)
  assert(!JSON.stringify(f.relay.snapshot().routes).includes('周五见'))
  assert(!JSON.stringify(f.store.returns()).includes('周五见'))
  assert.equal(f.relay.snapshot().routes[0].retrieval,'read')
})
test('已安装旧版配置不能给完全访问发消息，也不能改投默认',async t=>{
  const f=await setup(t,{},'yolo')
  f.send(a.sessionId,'out1');f.emit(incoming);await tick()
  assert.equal(f.calls.length+f.host.calls.length,0)
  assert.equal(f.relay.snapshot().routes[0].stage,'blocked')
})

test('默认助手预读临时超时只在写前重查一次，写后决不重试',async t=>{
  const f=await setup(t)
  let n=0
  f.host.prepare=async()=>{if (++n===1) throw new Error('OFFLINE')}
  f.emit(incoming);await tick()
  assert.equal(n,2)
  assert.equal(f.host.calls.length,1)
  assert.equal(f.relay.snapshot().forward?.halted,undefined)
  f.host.prepare=async()=>{n++;throw new Error('OFFLINE')}
  f.emit({...incoming,messageId:'timeout'});await tick()
  assert.equal(n,4)
  assert.equal(f.host.calls.length,1)
  assert.equal(f.relay.snapshot().forward?.halted,'OFFLINE')
  f.send(a.sessionId,'out1')
  f.emit({...incoming,messageId:'new'});await tick()
  assert.deepEqual(f.calls,[a.sessionId])
})

test('默认回执未明重开后继续阻断默认写入，独立的原会话仍可恢复',async t=>{
  const f=await setup(t)
  f.host.send=async()=>({admission:'unknown',delivery:'unknown'})
  f.emit({...incoming,conversationId:'another'});await tick()
  const config=f.relay.settings!
  await f.relay.pause()
  await f.relay.start(config,true,false,true)
  assert.equal(f.relay.snapshot().forward?.halted,'UNCERTAIN')
  f.send(a.sessionId,'out1');f.emit(incoming);await tick()
  assert.deepEqual(f.calls,[a.sessionId])
  assert.equal(f.store.pending().length,1)
})

test('原会话回执不明时拦下同会话后续回复，不妨碍另一原会话，核对后只发下一条',async t=>{
  const f=await setup(t)
  const base=f.host.origin!
  let attempts=0
  f.host.origin=pin=>{
    const target=base(pin)
    const send=target.send
    target.send=async(...args)=>{
      if (++attempts===1)throw Error('OFFLINE')
      return send(...args)
    }
    return target
  }
  f.send(a.sessionId,'out1');f.send(b.sessionId,'out2',true)
  f.emit(incoming);f.emit({...incoming,messageId:'next'});f.emit(tempGroup);await tick()
  f.relay.expire();await tick()
  assert.equal(attempts,2)
  assert.deepEqual(f.calls,[b.sessionId])
  f.relay.resolve(f.store.pending()[0].id,'received');f.relay.expire();await tick()
  assert.deepEqual(f.calls,[b.sessionId,a.sessionId])
  assert.equal(attempts,3)
})

test('连续群消息不自动切换发言人，逾半小时仅接受明确引用，到期后失效',()=>{
  let clock=now
  const store=new Store(':memory:',randomBytes(32),()=>clock)
  try {
    store.recordSend({...sent,conversationId:'orchard',kind:'group',peerId:undefined},a,{continuous:true})
    store.claim(tempGroup);store.reserveReturn(store.route(tempGroup)!,tempGroup)
    const next={...tempGroup,messageId:'next'}
    assert.equal(store.route({...next,peerId:'other'}),undefined)
    assert.deepEqual(store.route({...next,peerId:'other',quoteId:'out1'})?.origin,a)
    clock+=31*60_000
    assert.equal(store.route({...next,time:clock}),undefined)
    assert.deepEqual(store.route({...next,time:clock,quoteId:'out1'})?.origin,a)
    clock=now+86400_000
    assert.equal(store.route({...next,time:clock,quoteId:'out1'}),undefined)
    assert.equal(store.returns().length,0)
  }finally{store.close()}
})

test('新临时授权不追订旧版只接收 @我的群映射',async t=>{
  const f=await setup(t,{scope:baseScope})
  f.send(a.sessionId,'out1',true);await tick()
  const config=f.relay.settings!
  await f.relay.pause()
  await f.relay.start({...config,temporaryGroups:true},true,false,true)
  f.emit(tempGroup);await tick()
  assert.deepEqual(f.groups,[])
  assert.deepEqual(f.calls,[])
})

test('临时群解除重叠订阅后，未被接管的后续消息不能转给助手',async t=>{
  const f=await setup(t,{scope:baseScope,temporaryGroups:true})
  f.send(a.sessionId,'out1',true);f.send(b.sessionId,'out2',true);await tick()
  assert.deepEqual(f.groups,[['orchard']])
  f.emit(tempGroup);await tick()
  assert.deepEqual(f.calls,[])
  assert.equal(f.host.calls.length,1)
  for (const r of f.store.returns()) f.relay.endReturn(r.id)
  await tick()
  assert.deepEqual(f.groups,[['orchard'],[]])
  f.emit({...tempGroup,messageId:'later'});await tick()
  assert.equal(f.host.calls.length,1)
})

test('临时群拒收新增订阅前的旧消息，映射到期自动退订',async t=>{
  const f=await setup(t,{scope:baseScope,temporaryGroups:true})
  f.time(now+60_000)
  f.feed.confirmSent=async()=>({...sent,conversationId:'orchard',kind:'group',sentAt:now+58_000,peerId:undefined})
  f.send(a.sessionId,'out1',true);await tick()
  f.emit(tempGroup);await tick()
  assert.equal(f.host.calls.length,0)
  assert.equal(f.calls.length,0)
  f.time(now+86400_000+60_000)
  f.relay.expire();await tick()
  assert.deepEqual(f.groups,[['orchard'],[]])
})

test('读取只在当次监听且 15 分钟内有效，过期、解除、暂停和重启立即失效',async t=>{
  for(const action of ['expire','end','pause']) {
    const f=await setup(t,{readOriginal:true},'yolo')
    f.send(a.sessionId,'out1');f.emit(incoming);await tick()
    const token=f.token()
    if (action==='end') f.relay.endReturn(f.store.returns()[0].id)
    else if (action==='pause') {
      const config=f.relay.settings!
      await f.relay.pause()
      assert.equal(f.take(token),undefined)
      await f.relay.start(config,true,false,true)
    } else {
      f.time(now+15*60_000);f.relay.expire()
    }
    assert.equal(f.take(token),undefined)
    assert(!JSON.stringify(f.relay.snapshot().routes).includes(incoming.text))
    assert.equal(f.inputs.length,1)
  }
})

test('一笔消息的路由验证出错不会让接下来的已核实回投失效',async t=>{
  const f=await setup(t)
  const reserve=f.store.reserveReturn.bind(f.store)
  let fail=true
  f.store.reserveReturn=(r,m)=>{
    if (fail) throw new Error('LIMIT')
    return reserve(r,m)
  }
  f.send(a.sessionId,'out1')
  f.emit(incoming);await tick()
  fail=false
  f.emit({...incoming,messageId:'new',text:'下一条'});await tick()
  assert.equal(f.inputs.length,1)
  assert.match(f.inputs[0],/下一条/)
  assert.equal(f.host.calls.length,0)
})

test('等待工具批准时先记未知，取回后仅在空闲时对同一操作再核一次，不重发通知',async t=>{
  const f=await setup(t,{readOriginal:true},'yolo')
  const origin=f.host.origin!
  const checked:string[]=[]
  f.host.origin=pin=>{
    const target=origin(pin)
    target.wait=async op=>{
      checked.push(op.commandId)
      return checked.length===1?'unknown':'completed'
    }
    return target
  }
  f.send(a.sessionId,'out1');f.emit(incoming);await tick()
  f.relay.expire();await tick()
  assert.equal(checked.length,1)
  assert.equal(f.store.returns()[0].receipt?.outcome,'unknown')
  f.busy(true)
  assert(f.take(f.token()))
  f.relay.expire();await tick()
  assert.equal(checked.length,1)
  f.busy(false)
  for(let i=0;i<4;i++){f.relay.expire();await tick()}
  assert.equal(checked.length,2)
  assert.equal(checked[0],checked[1])
  assert.equal(f.inputs.length,1)
  assert.equal(f.store.returns()[0].receipt?.outcome,'completed')
})


function fakeWait(ack=true){
  let open=true
  const replies:string[]=[]
  const ended:Array<()=>void>=[]
  return {replies,get open(){return open},onClose(fn:()=>void){ended.push(fn)},
    cancel(){open=false;for(const fn of ended.splice(0))fn()},
    async deliver(json:string){if(!open)throw Error('CLOSED');replies.push(json);this.cancel();return ack}}
}
const silent={silentReplies:true,readOriginal:true}
test('静默回投无后台任务时只保留，绝不降级为可见的用户输入或默认助手',async t=>{
  const f=await setup(t,silent,'yolo')
  f.send(a.sessionId,'o');f.emit(incoming);await tick()
  assert.equal(f.calls.length+f.host.calls.length,0)
  assert.equal(f.store.returns()[0].stage,'reserved')
  assert.equal(await f.plan(b.sessionId),false)
  assert.equal(f.attach(fakeWait(),'wrong'),false)
  assert.equal(f.attach(fakeWait(),'worker',b.sessionId),false)
  assert.equal(await f.plan(),true)
  const w=fakeWait()
  assert.equal(f.attach(w),true)
  await tick()
  assert.equal(w.replies.length,1)
  assert.equal(JSON.parse(w.replies[0]).text,incoming.text)
  assert.equal(JSON.parse(w.replies[0]).continueWaiting,true)
  assert.equal(f.store.returns()[0].stage,'accepted')
  assert.equal(f.store.returns()[0].receipt?.outcome,undefined)
  assert.equal(f.calls.length+f.host.calls.length,0)
})
test('静默提示仅在实际核实发送后出现，预演或核验错误不会挂后台任务',async t=>{
  const f=await setup(t,silent)
  assert.equal(await f.plan(),false)
  let resolve!:(value:Sent)=>void
  f.feed.confirmSent=async()=>new Promise<Sent>(r=>resolve=r)
  f.send(a.sessionId,'o');const plan=f.plan()
  await tick()
  resolve(sent)
  assert.equal(await plan,true)
  const w=fakeWait()
  assert.equal(f.attach(w),true)
  assert.equal(f.attach(fakeWait(),'worker2'),false)
  assert.equal(await f.plan(),false)
  assert.equal(f.relay.writing,false)
  await f.relay.pause()
  assert(!w.open)
})
test('静默任务一次一条，连续回复等再次挂起，重复消息不打扰，未匹配仍到默认助手',async t=>{
  const f=await setup(t,silent)
  const w=fakeWait()
  f.send(a.sessionId,'o');await tick()
  assert(f.attach(w))
  f.busy(true);f.emit(incoming);f.emit(incoming)
  f.emit({...incoming,messageId:'later',text:'第二条'})
  f.emit({...incoming,conversationId:'unmapped'})
  await tick()
  assert.equal(f.host.calls.length,1)
  assert.equal(w.replies.length,0)
  f.busy(false);f.relay.expire();await tick()
  assert.equal(w.replies.length,1)
  assert.equal(JSON.parse(w.replies[0]).text,incoming.text)
  assert.equal(f.attach(fakeWait()),false)
  const second=fakeWait()
  assert(f.attach(second,'worker2'));await tick()
  assert.equal(JSON.parse(second.replies[0]).text,'第二条')
  assert.equal(f.calls.length,0)
  assert.deepEqual(f.store.returns().map(r=>r.stage),['accepted','accepted'])
})
test('静默通道丢失回执只保留一条待核对，禁止换通道或向原会话重复投递',async t=>{
  const f=await setup(t,silent)
  f.send(a.sessionId,'o');await tick()
  const w=fakeWait(false)
  assert(f.attach(w));f.emit(incoming);await tick()
  f.emit(incoming);f.relay.expire();await tick()
  assert.equal(w.replies.length,1)
  assert.equal(f.store.pending().length,1)
  assert.equal(f.calls.length+f.host.calls.length,0)
})
test('静默等待核对原目标，权限改变、过期和解除后不提供原话',async t=>{
  for (const action of ['drift','expire','end']) {
    const f=await setup(t,silent)
    f.send(a.sessionId,'o');await tick()
    const w=fakeWait()
    assert(f.attach(w))
    if(action==='end')f.relay.endReturn(f.store.returns()[0].id)
    if(action==='expire')f.time(now+86400_000)
    if(action==='drift')f.drift()
    f.relay.expire();await tick()
    if(action==='drift'){f.emit(incoming);await tick()}
    assert.equal(w.replies.length,0)
    assert.equal(f.calls.length+f.host.calls.length,0)
    assert.equal(w.open,false)
  }
})
test('静默等待重启后原消息保持锁定，恢复只重读本条，不通过旧接口发提示词',async t=>{
  const f=await setup(t,silent)
  f.send(a.sessionId,'o');f.emit(incoming);await tick()
  await f.relay.pause()
  f.feed.recover=async()=>incoming
  await f.relay.start({...f.relay.settings!,silentReplies:false},true,false,true);await tick()
  assert.equal(f.calls.length,0)
  assert.equal(f.store.returns()[0].stage,'reserved')
  assert.equal(await f.plan(a.sessionId,'new-call'),true)
  const w=fakeWait()
  assert(f.attach(w,'worker2'));await tick()
  assert.equal(w.replies.length,1)
  assert.equal(f.calls.length+f.host.calls.length,0)
})

test('超时确认不能吞掉下次工具恢复等待的机会',async t=>{
  const f=await setup(t,silent)
  let resolve!:(v:Sent)=>void
  f.feed.confirmSent=async()=>new Promise<Sent>(r=>resolve=r)
  f.send(a.sessionId,'out');const plan=f.plan()
  f.time(now+8_001);resolve(sent)
  assert.equal(await plan,false)
  assert.equal(await f.plan(a.sessionId,'new-call'),true)
})
test('同一原会话先收后发事项的回复，先交接该条并继续等待另一个单次事项',async t=>{
  const f=await setup(t,{...silent,continuous:false})
  f.send(a.sessionId,'one');f.send(a.sessionId,'two',true);await tick()
  f.emit({...incoming,conversationId:'orchard',rule:'group',messageId:'first',text:'群回复'})
  f.emit(incoming);await tick()
  const w=fakeWait()
  assert(f.attach(w));await tick()
  assert.equal(JSON.parse(w.replies[0]).text,'群回复')
  assert.equal(JSON.parse(w.replies[0]).continueWaiting,true)
  const last=fakeWait()
  assert(f.attach(last,'worker2'));await tick()
  assert.equal(JSON.parse(last.replies[0]).text,incoming.text)
  assert.equal(JSON.parse(last.replies[0]).continueWaiting,false)
  assert.equal(f.attach(fakeWait(),'worker3'),false)
  assert.equal(f.calls.length+f.host.calls.length,0)
})
test('只核实同一后台任务的读取和结束证据，既不误报完成也不重唤醒',async t=>{
  const f=await setup(t,silent)
  f.send(a.sessionId,'one');await tick()
  const w=fakeWait()
  assert(f.attach(w));f.emit(incoming);await tick()
  const done=()=>f.store.returns()[0].receipt?.outcome
  f.completed.add('worker2')
  f.time(now+5000);f.relay.expire();await tick()
  assert.equal(done(),undefined)
  f.completed.add('worker')
  f.time(now+15000);f.relay.expire();await tick()
  assert.equal(done(),'completed')
  f.time(now+25000);f.relay.expire();await tick()
  assert.deepEqual(f.evidence,['worker','worker'])
  assert.equal(w.replies.length,1)
  assert.equal(f.calls.length+f.host.calls.length,0)
})

test('首条总结无法核实时，后续已经完成的回信仍会确认',async t=>{
  const f=await setup(t,silent)
  f.send(a.sessionId,'one');await tick()
  for (const tool of ['worker1','worker2']) {
    assert(f.attach(fakeWait(),tool))
    f.emit({...incoming,messageId:tool})
    await tick()
  }
  f.completed.add('worker2')
  for(const delta of [5000,10000,15000]) {f.time(now+delta);f.relay.expire();await tick()}
  assert.deepEqual(f.store.returns().map(r=>r.receipt?.outcome),[undefined,'completed'])
  f.time(now+125_000);f.completed.add('worker1');f.relay.expire()
  assert.equal(f.store.returns()[0].receipt?.outcome,undefined)
  assert.equal(f.calls.length+f.host.calls.length,0)
})
