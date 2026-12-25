import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { originMode, readingSession, sendingSession, verifyOrigin, waitCommand, waitingSession } from '../src/origin-index.js'
import type { Outgoing } from '../src/types.js'
import { contextSession, contextCommand } from '../src/origin-index.js'

test('本地普通会话必须仍然属于原项目、启用变更前确认且未归档',t=>{
  const dir=mkdtempSync(join(tmpdir(),'vega-index-'))
  const path=join(dir,'test.sqlite')
  const runtime=join(dir,'session.sqlite')
  const pin={workspace:dir,sessionId:'sess_pinned',projectId:'sample'}
  assert.equal(verifyOrigin(pin,path,runtime),false)
  const db=new DatabaseSync(path)
  const cli=new DatabaseSync(runtime)
  cli.exec('CREATE TABLE session(id,directory,permission,time_archived,time_deleted)')
  cli.exec('CREATE TABLE session_entry(session_id,type,data)')
  cli.prepare("INSERT INTO session_entry VALUES (?,'runtime/execution_state',?)")
    .run(pin.sessionId,JSON.stringify({mode:'build',planEnabled:false}))
  const mode=(mode:string)=>cli.prepare('UPDATE session SET permission=?').run(JSON.stringify({mode}))
  t.after(()=>{cli.close();db.close();rmSync(dir,{recursive:true,force:true})})
  db.exec("CREATE TABLE tasks(task_id,workspace_path,project_id,host_id,mode,archived,deleted,cli_deleted)")
  db.prepare("INSERT INTO tasks VALUES (?,?,?,'local','build',0,0,0)").run(pin.sessionId,dir,pin.projectId)
  assert.equal(verifyOrigin(pin,path,runtime),false)
  cli.prepare("INSERT INTO session VALUES (?,?,NULL,NULL,NULL)").run(pin.sessionId,dir)
  for(const value of ['guarded','unknown','plan']){
    mode(value)
    assert.equal(verifyOrigin(pin,path,runtime),false)
  }
  mode('build')
  assert.equal(verifyOrigin(pin,path,runtime),true)
  for (const change of ["directory='/unrelated'","permission='bad JSON'","time_archived=1","time_deleted=1"]){
    cli.exec('UPDATE session SET '+change)
    assert.equal(verifyOrigin(pin,path,runtime),false)
    cli.prepare('UPDATE session SET directory=?,time_archived=null,time_deleted=null').run(dir)
    mode('build')
  }
  for (const state of [{mode:'guarded',planEnabled:false},{mode:'build',planEnabled:true}]) {
    cli.prepare('UPDATE session_entry SET data=?').run(JSON.stringify(state))
    assert.equal(verifyOrigin(pin,path,runtime),false)
  }
  cli.prepare('UPDATE session_entry SET data=?').run(JSON.stringify({mode:'build',planEnabled:false}))
  for (const patch of [{sessionId:'sess_else'},{workspace:'/other'},{projectId:'other'}])
    assert.equal(verifyOrigin({...pin,...patch},path,runtime),false)
  for(const change of ["host_id='remote'","mode='guarded'","mode=null",'archived=1','deleted=1','cli_deleted=1']) {
    db.exec('BEGIN; UPDATE tasks SET '+change)
    // 模拟任务在核对与发送之间发生了变更。
    db.exec('COMMIT')
    assert.equal(verifyOrigin(pin,path,runtime),false)
    db.exec("UPDATE tasks SET host_id='local',mode='build',archived=0,deleted=0,cli_deleted=0")
  }
})

function sendingFixture(t: TestContext,mode:'build'|'yolo'='build') {
  const dir=mkdtempSync(join(tmpdir(),'vega-sending-session-'))
  const index=join(dir,'index.sqlite')
  const runtime=join(dir,'runtime.sqlite')
  const db=new DatabaseSync(index)
  const cli=new DatabaseSync(runtime)
  t.after(()=>{cli.close();db.close();rmSync(dir,{recursive:true,force:true})})
  const pin={sessionId:'sess_example',projectId:'demo-project',workspace:dir}
  const notice:Outgoing={sessionId:pin.sessionId,toolId:'call_example',taskId:'ticket',
    kind:'group',destination:'demo-group',startedAt:Date.parse('2026-01-02T11:00:00+08:00')}
  db.exec('CREATE TABLE tasks(task_id,workspace_path,project_id,host_id,mode,archived,deleted,cli_deleted)')
  db.prepare("INSERT INTO tasks VALUES (?,?,?,'local','build',0,0,0)").run(pin.sessionId,dir,pin.projectId)
  cli.exec(`CREATE TABLE session(id,directory,permission,time_archived,time_deleted);
    CREATE TABLE session_entry(session_id,type,data);
    CREATE TABLE part(session_id,time_created,data);`)
  cli.prepare('INSERT INTO session VALUES (?,?,?,NULL,NULL)').run(pin.sessionId,dir,JSON.stringify({mode}))
  cli.prepare("INSERT INTO session_entry VALUES (?,'runtime/execution_state',?)")
    .run(pin.sessionId,JSON.stringify({mode,planEnabled:false}))
  const call={type:'tool',tool:'Bash',callID:notice.toolId,state:{status:'running'}}
  const add=(patch:object={},offset=0,sid=pin.sessionId)=>cli.prepare('INSERT INTO part VALUES (?,?,?)')
    .run(sid,notice.startedAt+offset,JSON.stringify({...call,...patch}))
  const locate=()=>sendingSession(notice,index,runtime)
  return {db,cli,pin,add,locate,index,runtime}
}

test('新建默认助手首轮索引为 default，仅在双重 build 和专用 Read 路径核对通过时允许查前文',t=>{
  const {pin,db,cli,add,index,runtime}=sendingFixture(t)
  const req={sessionId:pin.sessionId,toolId:'call_example',token:'a1'.repeat(32)}
  const file=join(pin.workspace,'.vega-context-'+req.token+'.txt')
  const read=()=>contextSession(req,file,index,runtime)
  db.exec("UPDATE tasks SET mode='default'")
  add({tool:'Read',state:{status:'running',input:{file_path:file}}})
  assert.deepEqual(read(),{pin,mode:'build'})
  assert.equal(verifyOrigin(pin,index,runtime),false)
  assert.equal(contextSession({...req,toolId:'other'},file,index,runtime),undefined)
  assert.equal(contextSession({...req,token:'f'.repeat(64)},file,index,runtime),undefined)
  cli.exec("UPDATE part SET data=json_set(data,'$.state.input.file_path','outside')")
  assert.equal(read(),undefined)
  cli.exec('DELETE FROM part')
  add({tool:'Bash',state:{status:'running',input:{command:contextCommand(req.token)}}})
  assert.equal(contextSession(req,undefined,index,runtime),undefined)
  db.exec("UPDATE tasks SET mode='build'")
  assert.deepEqual(contextSession(req,undefined,index,runtime),{pin,mode:'build'})
  cli.exec("UPDATE part SET data=json_set(data,'$.state.status','completed')")
  assert.equal(contextSession(req,undefined,index,runtime),undefined)
})

test('发信定位允许索引滞后的 yolo，默认的原会话校验仍只接受 build',t=>{
  const {db,cli,index,runtime,pin,add,locate}=sendingFixture(t)
  add()
  assert.equal(originMode(pin,index,runtime),'build')
  assert.equal(verifyOrigin(pin,index,runtime),true)
  cli.exec("UPDATE session SET permission=json_object('mode','yolo')")
  assert.equal(originMode(pin,index,runtime),undefined)
  assert.equal(locate(),undefined)
  cli.exec("UPDATE session_entry SET data=json_set(data,'$.mode','yolo')")
  for (const mode of ['build','yolo']) {
    db.prepare('UPDATE tasks SET mode=?').run(mode)
    assert.equal(originMode(pin,index,runtime),'yolo')
    assert.equal(verifyOrigin(pin,index,runtime),false)
    assert.deepEqual(locate(),pin)
  }
  cli.exec("UPDATE session SET permission=json_object('mode','build')")
  assert.equal(originMode(pin,index,runtime),undefined)
  assert.equal(locate(),undefined)
  cli.exec("UPDATE session_entry SET data=json_set(data,'$.mode','build')")
  assert.equal(originMode(pin,index,runtime),undefined)
})

test('yolo 不能绕过项目、索引、权限、执行状态、计划、归档和唯一性复核',t=>{
  const {index,runtime,pin,add,locate}=sendingFixture(t,'yolo')
  add()
  assert.deepEqual(locate(),pin)
  for (const patch of [{sessionId:'sess_other'},{workspace:'/other'},{projectId:'other'}])
    assert.equal(originMode({...pin,...patch},index,runtime),undefined)
  for (const [source,change] of [
    ['db',"UPDATE tasks SET mode='guarded'"],['db',"UPDATE tasks SET archived=1"],
    ['db',"UPDATE tasks SET cli_deleted=1"],['db',"UPDATE tasks SET deleted=1"],
    ['db',"INSERT INTO tasks SELECT * FROM tasks"],
    ['cli',"UPDATE session SET permission='bad json'"],['cli',"UPDATE session SET time_deleted=1"],
    ['cli',"UPDATE session SET time_archived=1"],
    ['cli',"UPDATE session_entry SET data=json_remove(data,'$.planEnabled')"],
    ['cli',"UPDATE session_entry SET data=json_set(data,'$.planEnabled',1)"],
    ['cli',"INSERT INTO session_entry SELECT * FROM session_entry"]
  ] as const) {
    const f=sendingFixture(t,'yolo')
    f.add()
    f[source].exec(change)
    assert.equal(originMode(f.pin,f.index,f.runtime),undefined,change)
    assert.equal(f.locate(),undefined,change)
  }
})

test('只认发信会话内唯一且正在执行或已完成的 Bash 调用，其他会话同名调用不能代替',t=>{
  const {add,locate,pin}=sendingFixture(t)
  add({},0,'sess_other')
  add({callID:'call_other'})
  add({type:'text'})
  add({tool:'Read'})
  for (const status of ['pending','failed','error','cancelled']) add({state:{status}})
  assert.equal(locate(),undefined)
  add()
  assert.deepEqual(locate(),pin)
  add({state:{status:'completed'}})
  assert.equal(locate(),undefined)
})

test('发信调用的时间窗口包含两端，早一毫秒或晚一毫秒均拒绝登记',t=>{
  const {add,locate,pin,cli}=sendingFixture(t)
  for (const offset of [-3600001,-3600000,2000,2001]) {
    cli.exec('DELETE FROM part')
    add({state:{status:'completed'}},offset)
    assert.deepEqual(locate(),offset===-3600000 || offset===2000 ? pin : undefined,String(offset))
  }
})

test('发信会话仍须核实本地项目唯一性、工作区路径和两处运行时授权',t=>{
  for (const [source,change] of [
    ['db',"UPDATE tasks SET host_id='remote'"],
    ['db',"UPDATE tasks SET project_id=''"],
    ['db',"UPDATE tasks SET mode='guarded'"],
    ['db',"UPDATE tasks SET workspace_path='/other'"],
    ['db',"INSERT INTO tasks SELECT * FROM tasks"],
    ['cli',"UPDATE session SET directory='/other'"],
    ['cli',"UPDATE session SET permission=json_object('mode','guarded')"],
    ['cli',"UPDATE session_entry SET data=json_set(data,'$.mode','guarded')"],
    ['cli',"UPDATE session_entry SET data=json_set(data,'$.planEnabled',1)"],
    ['cli',"UPDATE session SET time_archived=1"]
  ] as const) {
    const fixture=sendingFixture(t)
    fixture.add()
    assert.deepEqual(fixture.locate(),fixture.pin)
    fixture[source].exec(change)
    assert.equal(fixture.locate(),undefined,change)
  }
})

test('仅当前完整读取命令可领取原话，串联、重定向、其他会话或旧工具均无效',t=>{
  const {add,cli,pin,index,runtime}=sendingFixture(t,'yolo')
  const token='a'.repeat(64)
  const reader=fileURLToPath(new URL('../src/take.js',import.meta.url)).replaceAll("'","'\\''")
  const cmd="node '"+reader+"' "+token
  const request={token,sessionId:pin.sessionId,toolId:'call_example'}
  const get=()=>readingSession(request,index,runtime)
  for(const command of [cmd+' | cat',cmd+' > file','echo '+token,'node /other '+token,cmd+'; echo ok']) {
    cli.exec('DELETE FROM part')
    add({state:{status:'running',input:{command}}})
    assert.equal(get(),undefined)
  }
  cli.exec('DELETE FROM part')
  add({state:{status:'running',input:{command:cmd}}})
  assert.deepEqual(get(),pin)
  assert.equal(readingSession({...request,toolId:'other'},index,runtime),undefined)
  cli.exec("UPDATE part SET data=json_set(data,'$.state.status','completed')")
  assert.equal(get(),undefined)
})

test('原生后台等待只接受同一会话唯一的完整 Bash 调用，启动工具完成后仍可复核',t=>{
  const {add,cli,db,pin,index,runtime}=sendingFixture(t)
  const path=fileURLToPath(new URL('../src/wait.js',import.meta.url))
  const command="node '"+path.replaceAll("'","'\\''")+"'"
  assert.equal(waitCommand(),command)
  const req={sessionId:pin.sessionId,toolId:'call_example'}
  const get=()=>waitingSession(req,index,runtime)
  const state={status:'running',input:{command,run_in_background:true}}
  for(const patch of [
    {tool:'Read'},{callID:'call_other'},{type:'text'},
    ...['pending','failed','cancelled','error'].map(status=>({state:{...state,status}})),
    ...[false,undefined,1,'true'].map(run_in_background=>({state:{...state,input:{command,run_in_background}}})),
    ...[command+' extra',command+' | cat',command+' > file','echo '+command,'node /other/wait.js',command+'; true']
      .map(command=>({state:{...state,input:{command,run_in_background:true}}}))
  ]) {
    cli.exec('DELETE FROM part')
    add(patch)
    assert.equal(get(),undefined)
  }
  cli.exec('DELETE FROM part')
  add({state},0,'sess_other')
  assert.equal(get(),undefined)
  add({state})
  assert.deepEqual(get(),pin)
  cli.exec("UPDATE part SET data=json_set(data,'$.state.status','completed')")
  assert.deepEqual(get(),pin)
  add({state})
  assert.equal(get(),undefined)
  cli.exec('DELETE FROM part')
  add({state})
  db.exec('UPDATE tasks SET archived=1')
  assert.equal(get(),undefined)
})

test('新监听拒绝上次退出前启动的旧等待调用，交接时仍可核验长时间等待的命令',t=>{
  const {pin,index,runtime,add}=sendingFixture(t)
  add({state:{status:'completed',input:{command:waitCommand(),run_in_background:true}}})
  const req={sessionId:pin.sessionId,toolId:'call_example'}
  const verify=waitingSession
  assert.equal(verify(req,index,runtime,Date.parse('2026-01-02T11:00:01+08:00')),undefined)
  assert.deepEqual(verify(req,index,runtime,Date.parse('2026-01-02T10:59:59+08:00')),pin)
})
