import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitCommand } from '../src/origin-index.js'
import { backgroundCompleted } from '../src/background-evidence.js'

test('只有同一后台任务、完整读取和同轮可见的最终回答均成立才确认',t=>{
  const workspace=mkdtempSync(join(tmpdir(),'vega-proof-'))
  const path=join(workspace,'fixture.sqlite')
  const db=new DatabaseSync(path)
  t.after(()=>{db.close();rmSync(workspace,{recursive:true,force:true})})
  const sessionId='sess_demo',toolId='call_demo',workId='exec_example'
  const pin={sessionId,workspace,projectId:'demo'}
  const file='/tmp/demo/'+sessionId+'/'+toolId+'-stdout.log'
  const input={command:waitCommand(),run_in_background:true}
  const originMeta={workId,backgroundSource:'bash'}
  const text=['<task-notification>','<task-id>'+workId+'</task-id>','<tool-use-id>'+toolId+'</tool-use-id>',
    '<output-file>'+file+'</output-file>','<status>completed</status>',
    '<summary>Background command "示例" completed (exit code 0)</summary>','</task-notification>'].join('\n')
  db.exec('CREATE TABLE tasks(task_id,workspace_path,project_id,host_id,mode,archived,deleted,cli_deleted);'+
    'CREATE TABLE session(id,directory,permission,time_archived,time_deleted);'+
    'CREATE TABLE session_entry(session_id,type,data); CREATE TABLE message(id,session_id,sequence,data);'+
    'CREATE TABLE part(id,session_id,message_id,data,time_created); CREATE TABLE session_input(session_id,kind,status,promoted_message_id,payload)')
  db.prepare("INSERT INTO tasks VALUES (?,?,'demo','local','build',0,0,0)").run(sessionId,workspace)
  db.prepare('INSERT INTO session VALUES (?,?,?,NULL,NULL)').run(sessionId,workspace,JSON.stringify({mode:'build'}))
  db.prepare("INSERT INTO session_entry VALUES (?,'runtime/execution_state',?)")
    .run(sessionId,JSON.stringify({mode:'build',planEnabled:false}))
  const msg=(id:string,n:number,data:object)=>db.prepare('INSERT INTO message VALUES (?,?,?,?)').run(id,sessionId,n,JSON.stringify(data))
  const part=(id:string,data:object)=>db.prepare('INSERT INTO part VALUES (?,?,?,?,1)').run(id,sessionId,id,JSON.stringify(data))
  msg('launch',1,{role:'assistant'})
  part('launch',{type:'tool',tool:'Bash',callID:toolId,state:{status:'completed',input,
    output:'Command running in background with ID: '+workId+'. Output is being written to: '+file+'. You will be notified when it completes.'}})
  db.prepare("INSERT INTO session_input VALUES (?,'backgroundNotification','promoted','notice',?)")
    .run(sessionId,JSON.stringify({text,taskId:workId,originMeta}))
  msg('notice',2,{role:'user',synthetic:true,visibility:'model-only',source:'background_task',anchor:{turnId:'previous'},
    metadata:{inputPresentation:'task_notification',originMeta}})
  part('notice',{type:'text',text})
  const assistant={role:'assistant',parentID:'notice',anchor:{turnId:'next'},time:{completed:100},semantics:{uiVisibility:'visible'}}
  msg('read',3,{...assistant,finish:'tool-calls'})
  part('read',{type:'tool',tool:'Read',state:{status:'completed',input:{file_path:file},metadata:{
    readFileState:{path:file,isPartialView:false},serialization:{truncated:false}}}})
  msg('answer',5,{...assistant,finish:'stop'})
  part('answer',{type:'text',text:'模拟总结'})
  const check=()=>backgroundCompleted(pin,toolId,path,path)
  assert.equal(check(),true)
  assert.equal(backgroundCompleted(pin,'wrong',path,path),false)
  assert.equal(backgroundCompleted({...pin,projectId:'other'},toolId,path,path),false)
  const tables=['part','message','session_input']
  for (const name of tables) db.exec('CREATE TEMP TABLE fixture_'+name+' AS SELECT * FROM '+name)
  for(const patch of [
    "UPDATE part SET session_id='sess_other' WHERE id='answer'",
    "UPDATE part SET data=json_set(data,'$.state.output','other') WHERE id='launch'",
    "UPDATE session_input SET status='queued'",
    "UPDATE message SET data=json_set(data,'$.synthetic',0) WHERE id='notice'",
    "UPDATE message SET data=json_set(data,'$.metadata.originMeta.workId','wrong') WHERE id='notice'",
    "UPDATE part SET data=json_set(data,'$.state.status','failed') WHERE id='read'",
    "UPDATE part SET data=json_set(data,'$.state.input.file_path','other') WHERE id='read'",
    "UPDATE part SET data=json_set(data,'$.state.metadata.readFileState.isPartialView',1) WHERE id='read'",
    "UPDATE message SET data=json_set(data,'$.parentID','wrong') WHERE id='answer'",
    "UPDATE message SET data=json_set(data,'$.anchor.turnId','other') WHERE id='answer'",
    "UPDATE message SET data=json_set(data,'$.finish','tool-calls') WHERE id='answer'",
    "UPDATE message SET data=json_remove(data,'$.time.completed') WHERE id='answer'",
    "UPDATE message SET sequence=7 WHERE id='read'",
    "UPDATE part SET data=json_set(data,'$.text','  ') WHERE id='answer'",
    "UPDATE part SET data=json_set(data,'$.text','other') WHERE id='notice'",
    "UPDATE message SET sequence=8 WHERE id='launch'",
    "UPDATE part SET data=json_set(data,'$.ignored',json('true')) WHERE id='answer'",
    "UPDATE part SET data=json_set(data,'$.synthetic',json('true')) WHERE id='answer'"
  ]){
    db.exec(patch)
    assert.equal(check(),false,patch)
    for (const name of tables) db.exec('DELETE FROM '+name+'; INSERT INTO '+name+' SELECT * FROM fixture_'+name)
  }
})
