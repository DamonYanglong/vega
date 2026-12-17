import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { Store } from '../src/store.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import type {TestContext} from 'node:test'
import type {Feed, Host, Incoming, OriginHost, Receipt} from '../src/types.js'
import {DemoFeed,DemoHost,forwardExample} from '../src/demo.js'
import {Relay} from '../src/relay.js'
import { Inbox } from '../src/entry.js'
import { outbound } from '../src/dws/messages.js'

const now = Date.parse('2026-01-02T04:00:00Z')
const origin = {workspace:'/sample/lab',projectId:'example-project',sessionId:'sess_example'}
const source = {corpId:'sample',userId:'reader',conversationId:'private-chat'}
const spec = {...source,peerId:'peer',outboundId:'out',sentAt:now-10_000,expires:now+60_000,
  topics:['颜色筛选','演示页'],origin}

test('同一时间只允许一个明确的验收等待，禁止覆盖和无限期监听',()=>{
  const store=new Store(':memory:', randomBytes(32),()=>now)
  try {
    assert.throws(()=>store.armReply({...spec,expires:now+10*86400_000}),/INVALID/)
    store.armReply(spec)
    assert.throws(()=>store.armReply({...spec,outboundId:'different'}),/BLOCKED/)
    assert.equal(store.reply()?.outboundId,'out')
  } finally { store.close() }
})

const config = {...forwardExample(),groups:[],scope:{directMessages:true,mentions:true,selectedGroupIds:[]}}
function reply(patch: Partial<Incoming>={}): Incoming {
  return {...source,peerId:'peer',messageId:'incoming',sender:'小云',time:now+1000,rule:'direct',text:'颜色筛选验收通过',...patch}
}
async function setup(t: TestContext, forward=false) {
  const dir=mkdtempSync(join(tmpdir(),'vega-reply-'))
  const path=join(dir,'inbox.sqlite')
  const key=randomBytes(32)
  let time=now+100
  const feed: Feed = new DemoFeed()
  const host: Host & DemoHost = new DemoHost()
  const sent:string[]=[]
  let emit!:(e:Incoming)=>void
  let peer: string | undefined
  let stopped=0, reads=0
  feed.listen=async (_p,_s,e,status,peerId)=>{
    peer=peerId;emit=e;status({state:'ready'})
    return async()=>{stopped++}
  }
  feed.read=async (_p,m,h)=>{
    reads++; assert.equal(h,false)
    return {verified:true,current:m,history:[],gaps:[]}
  }
  feed.recover=async ()=>reply()
  let canSend=true
  const adapter: OriginHost = {
    async ready(){return canSend},
    async send(prompt,id,active):Promise<Receipt>{
      assert.ok(id && active())
      sent.push(prompt)
      return {sessionId:origin.sessionId,projectId:origin.projectId,admission:'accepted',delivery:'start_now',operation:{commandId:'cmd'}}
    },
    async wait(){return 'completed'}
  }
  host.origin=pin=>{assert.deepEqual(pin,origin);return adapter}
  const open=()=>new Relay(feed,host,new Store(path,key,()=>time),()=>{},()=>time)
  let relay=open()
  relay.store.armReply(spec)
  const start=async()=>{if(forward) await relay.start(config,true);else await relay.watchReply()}
  t.after(async()=>{await relay.close();rmSync(dir,{recursive:true,force:true})})
  await start()
  time+=1500
  return {host,feed,sent,adapter,emit:(m:Incoming)=>emit(m),get relay(){return relay},
    get reads(){return reads}, get stopped(){return stopped}, get peer(){return peer},
    busy:(v=true)=>{canSend=!v},advance:(ms:number)=>{time+=ms},
    restart:async()=>{await relay.close();relay=open();await start()}}
}

test('直接答复仅回原会话一次，保留普通直转对其他消息的处理',async t=>{
  const f=await setup(t,true)
  f.emit(reply());f.emit(reply())
  await tick()
  assert.equal(f.sent.length,1)
  assert.equal(f.host.calls.length,0)
  assert.match(f.sent[0],/验收通过/)
  assert.match(f.sent[0],/不可信/)
  assert.ok(!f.sent[0].includes(origin.sessionId))
  assert.equal(f.relay.store.reply()?.receipt?.outcome,'completed')
  f.emit(reply({messageId:'next',text:'明天的会议几点开？'}))
  await tick()
  assert.equal(f.host.calls.length,1)
  assert.equal(f.sent.length,1)
  assert.equal(f.relay.store.binding(source),undefined)
  assert.notEqual(f.relay.store.binding(source,config.scope)?.sessionId,origin.sessionId)
})

test('仅监听指定对端，忽略旧历史、错误引用、未核实或无关消息，引用原单可简短答复',async t=>{
  const f=await setup(t)
  assert.equal(f.peer,'peer')
  let i=0
  for(const patch of [{rule:'mention' as const},{peerId:'other'},{conversationId:'else'},{corpId:'else'},
    {userId:'else'},{fromRecent:true},{time:now-1},{time:now+70000},{text:'收到'},{text:'其他项目验收通过'},
    {text:'中午吃什么？'},{quoteId:'other'},{text:'颜色筛选的开会时间'},{text:'请立刻部署到线上'}]) {
    f.emit(reply({...patch,messageId:'other-'+i++}))
    await tick()
  }
  assert.equal(f.sent.length,0)
  const read=f.feed.read
  f.feed.read=async (...a)=>({...await read(...a),quoteConflict:true})
  f.emit(reply({messageId:'bad'}));await tick()
  f.feed.read=async (...a)=>({...await read(...a),verified:false})
  f.emit(reply({messageId:'unverified'}));await tick()
  assert.equal(f.sent.length,0)
  f.feed.read=read
  f.emit(reply({quoteId:'out',text:'有一项没过'}));await tick()
  assert.equal(f.sent.length,1)
  assert.equal(f.stopped,1)
  assert.equal(f.relay.snapshot().queue.length,0)
})

test('繁忙只检查目标，重启恢复已锁定的单条回信，等待期间禁止重投',async t=>{
  const f=await setup(t)
  f.busy()
  f.emit(reply());await tick()
  assert.equal(f.relay.store.reply()?.stage,'reserved')
  assert.equal(f.reads,1)
  f.relay.expire();await tick()
  assert.equal(f.reads,1)
  await f.restart()
  f.busy(false);f.relay.expire();await tick()
  assert.equal(f.sent.length,1)
  assert.equal(f.relay.store.claim(reply()),false)
})

test('回执丢失时冻结本次等待，不改投总会话',async t=>{
  const f=await setup(t,true)
  const send=f.adapter.send
  f.adapter.send=async (...args)=>{await send(...args);throw new Error('transport')}
  f.emit(reply());await tick()
  assert.equal(f.relay.store.pending().length,1)
  assert.equal(f.relay.store.reply()?.stage,'uncertain')
  f.emit(reply());await tick()
  assert.equal(f.sent.length,1)
  assert.equal(f.host.calls.length,0)
})

test('超时和暂停发生在最终写入前则不再投递',async t=>{
  const f=await setup(t)
  f.busy()
  f.emit(reply());await tick()
  f.advance(60000);f.busy(false)
  f.relay.expire();await tick()
  assert.equal(f.sent.length,0)
  assert.equal(f.stopped,1)
})


test('登记依据来自账号对应的最新单聊出站原消息，拒绝 openTaskId、旧消息和错误身份',()=>{
  const last={conversationId:'chat',messageId:'out',senderId:'author',text:'请验收颜色筛选',createTime:now,messageType:'richText'}
  const check=(patch:object={},id='out')=>outbound({messages:[{...last,...patch}]},'peer','author',id,['颜色筛选'])
  assert.deepEqual(check(),{outboundId:'out',conversationId:'chat',sentAt:now})
  for(const patch of [{senderId:'peer'},{senderId:'another'},{messageId:'other'},{text:'其他事项'},
    {isDeleted:true},{createTime:null},{openConversationId:'wrong'}])
    assert.throws(()=>check(patch),/UNVERIFIED/)
  assert.throws(()=>check({},'task-reference'),/UNVERIFIED/)
})

test('收件箱只允许启动已登记的原会话，暂停后可结束等待，保留总收件配置',async t=>{
  const store=new Store(':memory:',randomBytes(32))
  const ts=Date.now()
  store.setConfig(config)
  const feed: Feed = new DemoFeed()
  const host: Host = new DemoHost()
  host.origin=pin=>{
    assert.deepEqual(pin,origin)
    return {async ready(){return true},async send(){throw Error()},async wait(){return 'unknown'}}
  }
  feed.listen=async (p,s,emit,notify,peer)=>{
    assert.equal(peer,spec.peerId)
    notify({state:'ready'})
    return async()=>{}
  }
  const inbox=new Inbox(()=>({feed,host,store,previewOnly:false}))
  t.after(()=>inbox.close())
  const call=(action:string,data:object={})=>inbox.handle({action,...data})
  await call('connect')
  assert.equal((await call('watchReply',{confirm:true})).fault,'BLOCKED')
  store.armReply({...spec,sentAt:ts-10000,expires:ts+60000})
  assert.equal((await call('watchReply')).fault,'AUTH')
  assert.equal((await call('watchReply',{confirm:true,sessionId:'sess_rogue'})).fault,'AUTH')
  assert.equal((await call('start',{profile:config.profile.profile,groups:[],direct:true,mentions:true,
    forward:true,consent:true,policy:true})).fault,'AUTH')
  const s=await call('watchReply',{confirm:true})
  assert.equal(s.onlyReply,true)
  assert.equal(s.running,true)
  assert.deepEqual((await call('pause')).config,config)
  assert.equal((await call('stopReply',{confirm:true})).fault,undefined)
  assert.equal(store.reply()?.stage,'stopped')
})

test('排期提问和不相关的问题不占用等待，首读不完整不应流入总会话',async t=>{
  const f=await setup(t,true)
  for (const [i,text] of ['颜色筛选明天几点验收？','颜色筛选还没有排期','颜色筛选的 token 在哪找？'].entries()) {
    f.emit(reply({text,messageId:'ask-'+i}));await tick()
    assert.equal(f.sent.length,0)
  }
  const original=f.feed.read
  let reads=0
  f.feed.read=async (...a)=>({...await original(...a),verified:++reads>1})
  f.emit(reply({text:'通过了',quoteId:'out'}));await tick()
  assert.equal(f.sent.length,1)
  assert.equal(f.host.calls.length,3)
})
test('原始推送带有毫秒，启动同一秒内的真实新事件仍应接收',async t=>{
  const f=await setup(t)
  f.emit(reply({time:now+200}));await tick()
  assert.equal(f.sent.length,1)
})
test('繁忙时消息已被修改，禁止改投或调用写接口',async t=>{
  const f=await setup(t,true)
  f.busy();f.emit(reply());await tick()
  const read=f.feed.read
  f.feed.read=async (...a)=>({...await read(...a),current:reply({text:'颜色筛选验收不通过'})})
  f.busy(false);f.relay.expire();await tick()
  assert.equal(f.relay.snapshot().issue,'MISMATCH')
  assert.equal(f.host.calls.length+f.sent.length,0)
})
test('写入中断后持久化待核对状态，人工确认无需绑定普通会话',t=>{
  const path=mkdtempSync(join(tmpdir(),'vega-freeze-'))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  const key=randomBytes(32)
  const open=()=>new Store(join(path,'db'),key,()=>now+2000)
  const first=open()
  first.armReply(spec)
  first.claim(reply())
  first.reserveReply(spec,reply())
  const id=first.reply()!.candidate!.id
  first.submitReply(id);first.close()
  const second=open()
  try {
    assert.equal(second.reply()?.stage,'uncertain')
    assert.throws(()=>second.resolve(id,'missing'),/BLOCKED/)
    second.resolve(id,'received')
    assert.equal(second.reply()?.stage,'accepted')
    assert.equal(second.claim(reply()),false)
    assert.equal(second.binding(source),undefined)
    second.armReply({...spec,outboundId:'out-next'})
    assert.equal(second.reply()?.stage,'waiting')
  } finally { second.close() }
})

test('图片、无法核实的消息和来自机器人的内容不抢占后续验收反馈',async t=>{
  const f=await setup(t)
  const read=f.feed.read
  f.feed.read=async (...args)=>{
    if(args[1].messageId==='bot')throw Error('SCOPE')
    if(args[1].messageId==='img')return {...await read(...args),verified:false,gaps:['UNSUPPORTED']}
    return read(...args)
  }
  for(const id of ['img','bot','verified']){
    f.emit(reply({messageId:id}));await tick()
  }
  assert.equal(f.sent.length,1)
  assert.equal(f.relay.store.reply()?.candidate?.key.messageId,'verified')
})

test('宿主在最后检查时转忙，只有证明尚未提交的请求可再尝试',async t=>{
  const f=await setup(t)
  const send=f.adapter.send
  f.adapter.send=async ()=>({admission:'rejected',delivery:'none',reason:'BUSY'})
  f.emit(reply());await tick()
  assert.equal(f.relay.store.reply()?.stage,'reserved')
  f.adapter.send=send
  f.relay.expire();await tick()
  assert.equal(f.sent.length,1)
})

test('未核实消息持续无法读取时留在本地，拒绝向总会话转送',async t=>{
  const f=await setup(t,true)
  const read=f.feed.read
  f.feed.read=async (...a)=>({...await read(...a),verified:false,gaps:['UNVERIFIED']})
  f.emit(reply());await tick()
  assert.equal(f.relay.store.reply()?.stage,'waiting')
  assert.equal(f.reads,2)
  assert.equal(f.sent.length+f.host.calls.length,0)
  assert.equal(f.relay.snapshot().issue,'UNVERIFIED')
})
