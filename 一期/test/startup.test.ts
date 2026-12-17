import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Inbox } from '../src/entry.js'
import { Store, hasAutoStart } from '../src/store.js'
import { DemoFeed, DemoHost, forwardExample } from '../src/demo.js'
import type { Feed, Host, Scope } from '../src/types.js'

const start={action:'start',profile:'sample:reader',direct:false,mentions:true,groups:['orchard'],
  forward:true,consent:true,policy:true,autoReturn:true,autoStart:true}
function lab(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'vega-start-'))
  const db=join(dir,'inbox.sqlite')
  const key=randomBytes(32)
  const open=()=>new Store(db,Buffer.from(key))
  const scopes:Scope[]=[]
  const feed:Feed=new DemoFeed()
  const host:Host=new DemoHost()
  feed.listen=async (_p,scope,_fn,status)=>{scopes.push(scope);status({state:'ready'});return async()=>{}}
  feed.confirmSent=async ()=>{throw Error()}
  host.origin=()=>{throw Error()}
  const all:Inbox[]=[]
  function make(){
    const inbox=new Inbox(()=>({feed,host,store:open(),previewOnly:false}),()=>{},
      {listen:async()=>async()=>{},identify:()=>undefined})
    all.push(inbox)
    return inbox
  }
  async function enable() {
    const app=make()
    await app.handle({action:'connect'})
    await app.handle({action:'search',profile:start.profile,query:'春季'})
    const res=await app.handle(start)
    assert.equal(res.autoStart,true)
    await app.close()
    assert(hasAutoStart(db))
  }
  t.after(async()=>{ for (const a of all) await a.close(); rmSync(dir,{recursive:true,force:true}) })
  return {make,open,enable,db,scopes,host,feed}
}

test('旧配置不等于后台授权，未启用时不读取钥匙串或启动监听',async t=>{
  const f=lab(t)
  assert.equal(hasAutoStart(f.db),false)
  const db=f.open()
  db.setConfig(forwardExample())
  db.close()
  assert.equal(hasAutoStart(f.db),false)
  const ui=f.make()
  await ui.handle({action:'connect'})
  for (const patch of [{autoReturn:false},{forward:false},{consent:false},{policy:false},{autoStart:'true'}])
    assert((await ui.handle({...start,...patch})).fault)
  assert.equal(f.scopes.length,0)
})
test('只恢复用户确认的账号和范围，正常退出保留，手动暂停取消下次启动',async t=>{
  const f=lab(t)
  await f.enable()
  const next=f.make()
  await next.restore()
  const state=await next.handle({action:'state'})
  assert.equal(state.autoReturn,true)
  assert.equal(state.autoStart,true)
  assert.equal(state.running,true)
  assert.deepEqual(f.scopes,Array(2).fill({directMessages:false,mentions:true,selectedGroupIds:['orchard']}))
  assert.equal((await next.handle({action:'pause'})).autoStart,false)
  await next.close()
  assert.equal(hasAutoStart(f.db),false)
})
test('启动时会话权限变动应停止并提示，不投递也不反复尝试',async t=>{
  const f=lab(t)
  await f.enable()
  f.host.grant=async()=>false
  const next=f.make()
  await next.restore()
  const state=await next.handle({action:'state'})
  assert.equal(state.startupFault,'AUTH')
  assert(!state.running)
  assert.equal(f.scopes.length,1)
  await next.close()
  assert.equal(hasAutoStart(f.db),false)
})
test('更换范围不会继承原先的自动启动授权',async t=>{
  const f=lab(t)
  await f.enable()
  const db=f.open()
  db.setConfig(forwardExample())
  db.close()
  assert(!hasAutoStart(f.db))
})

test('临时群和完全访问读取原话需独立显式启用，恢复时与已确认配置一同校验',async t=>{
  const f=lab(t)
  f.feed.watchGroups=async()=>{}
  const ui=f.make()
  await ui.handle({action:'connect'})
  await ui.handle({action:'search',profile:start.profile,query:'春季'})
  for (const patch of [{temporaryGroups:'false'},{readOriginal:1},{autoStart:false,autoReturn:false,temporaryGroups:true}])
    assert((await ui.handle({...start,...patch})).fault)
  const first=await ui.handle({...start,temporaryGroups:true,readOriginal:true})
  assert(first.running)
  await ui.close()
  const next=f.make()
  await next.restore()
  const state=await next.handle({action:'state'})
  const config=state.config as import('../src/types.js').AppConfig
  assert.equal(config.temporaryGroups,true)
  assert.equal(config.readOriginal,true)
  assert.equal(config.continuous,true)
})

test('升级从旧版已授权配置恢复静默模式，只保留单聊和提及，不开启临时群',async t=>{
  const f=lab(t)
  await f.enable()
  const db=f.open()
  const old={...db.getConfig<import('../src/types.js').AppConfig>()!,scope:{directMessages:true,mentions:true,selectedGroupIds:[]},
    groups:[],temporaryGroups:false,readOriginal:true,continuous:true}
  delete old.silentReplies
  db.setConfig(old)
  db.setAutoStart(true)
  db.close()
  const ui=f.make()
  await ui.restore()
  const snapshot=await ui.handle({action:'state'})
  assert.equal(snapshot.running,true)
  assert.deepEqual(snapshot.config,{...old,silentReplies:true})
  assert.deepEqual(f.scopes.at(-1),old.scope)
})
