import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const plugin = resolve(here, '../../plugin')
const receipt = JSON.stringify({ok:true, outcome:'pending', data:{success:true, result:{openTaskId:'fake-task'}}})
const sid = 'sess_demo'
const tool = 'call_demo'
const sample = 'dws chat message send --user peer --text "假数据" --format json'
const reply = 'dws chat message reply --group room --ref-msg-id cited --ref-sender author '+
  '--content "示例回复" --at-open-dingtalk-ids member,other --yes --format json'

const quotedNotice = {sessionId:sid,toolId:tool,taskId:'fake-task',kind:'group',
  destination:'room',reply:true,refMessageId:'cited',refSender:'author'}

async function lab(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'vega-test-'))
  const folder = join(root,"capture 'lab")
  const fake = join(root,'fake')
  const socket = join(root, 'demo.sock')
  const output = join(root,'output')
  const observed = join(root,'observed')
  const calls = join(root,'calls')
  const server = createServer()
  t.after(() => { server.close(); rmSync(root,{recursive:true,force:true}) })
  mkdirSync(join(folder,'bin'),{recursive:true})
  mkdirSync(fake)
  symlinkSync(process.execPath,join(fake,'node'))
  copyFileSync(join(here,'../src/capture.js'), join(folder,'capture.js'))
  copyFileSync(join(here,'../src/origin-index.js'),join(folder,'origin-index.js'))
  copyFileSync(join(plugin,'bin/dws'),join(folder,'bin/dws'))
  writeFileSync(join(folder,'package.json'),'{"type":"module"}')
  writeFileSync(join(folder,'silent-channel.js'),[
    "import {appendFileSync} from 'node:fs'",
    "export async function askPlan(data){",
    " appendFileSync(process.env.OBSERVED,JSON.stringify(data)+'\\n')",
    " if (process.env.FAIL) throw new Error('虚构异常')",
    " return process.env.PLAN==='yes'",
    "}"
  ].join('\n'))
  // 隔离通信模块，不访问真实监听器。只允许测试进程写入自己的临时目录。
  writeFileSync(join(folder,'channel.js'), [
    "import {appendFileSync} from 'node:fs'",
    "export const channelPath=()=>process.env.SOCKET",
    "export async function notifySend(data){",
    " if(process.env.FAIL) throw new Error('测试通信失败')",
    " await new Promise(done=>setTimeout(done,10))",
    " appendFileSync(process.env.OBSERVED,JSON.stringify(data)+'\\n')",
    "}"
  ].join('\n'))
  writeFileSync(join(fake,'dws'), [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "if(process.env.CHECK_ENV && ('VEGA_TOOL_USE_ID' in process.env || process.env.PATH!==process.env.CHECK_ENV)) process.exit(79)",
    "const stdin = fs.readFileSync(0, 'utf8')",
    "fs.appendFileSync(process.env.CALLS,JSON.stringify({args:process.argv.slice(2),stdin})+'\\n')",
    "process.stderr.write('原错误流\\n')",
    "process.stdout.write(process.env.BIG ? ' '.repeat(2*1024*1024) : process.env.RESULT)",
    "process.exitCode=Number(process.env.EXIT||0)"
  ].join('\n'), {mode:0o700})
  const env = {PATH:fake,
    SOCKET:socket, OBSERVED:observed, CALLS:calls, RESULT:receipt, ZCODE_SESSION_ID:sid}
  const run = (file:string,args:string[],input:string,extra={}) => {
    const result = spawnSync(file,args,{cwd:root,env:{...env,...extra},input,encoding:'utf8',
      timeout:5000,maxBuffer:4*1024*1024})
    assert.ifError(result.error)
    return result
  }
  function hook(command:string,patch={},packaged=false) {
    const input = {hook_event_name:'PreToolUse',tool_name:'Bash',session_id:sid,
      tool_use_id:tool,tool_input:{command,description:'模拟运行',timeout:8000},...patch}
    const definition = JSON.parse(readFileSync(join(plugin,'hooks/hooks.json'),'utf8')).hooks.PreToolUse[0].hooks[0]
    const r = packaged ? run(definition.command,definition.args.map((s:string)=>s.replace('$'+'{ZCODE_PLUGIN_ROOT}',folder)),
      JSON.stringify(input)) : run(process.execPath,[join(folder,'capture.js'),'hook'],JSON.stringify(input))
    assert.equal(r.status,0,r.stderr)
    const data = JSON.parse(r.stdout||'{}')
    if (!data.hookSpecificOutput) { assert.deepEqual(data,{}); return command }
    const changed = data.hookSpecificOutput.updatedInput.command
    assert.deepEqual(data, {hookSpecificOutput:{hookEventName:'PreToolUse',updatedInput:{...input.tool_input,command:changed}}})
    if (!command.startsWith('node ')) assert.ok(changed.endsWith(command))
    return changed
  }
  assert.equal(hook(sample),sample)
  await new Promise<void>((done,reject)=>server.once('error',reject).listen(socket,done))
  chmodSync(socket,0o600)
  const lines = (path:string) => existsSync(path) ? readFileSync(path,'utf8').trim().split('\n').map(s=>JSON.parse(s)) : []
  return {root,folder,env,output,hook,run,observed:()=>lines(observed),calls:()=>lines(calls),
    bash:(cmd:string,extra={})=>run('/bin/bash',['-c',hook(cmd)],'原输入',extra)}
}

function pythonAvailable(root:string) {
  const python = spawnSync('python3',['-I','-c','import sys;print(sys.executable)'],{encoding:'utf8'})
  if (python.status !== 0) return false
  symlinkSync(python.stdout.trim(),join(root,'fake','python3'))
  return true
}

test('取回工具仅接受本插件完整命令，使用钩子自身的 Node，禁止串联、重定向和路径替换',async t=>{
  const f=await lab(t)
  const file=join(realpathSync(f.folder),'take.js')
  writeFileSync(file,"process.stdout.write(process.env.VEGA_TOOL_USE_ID)")
  const token='ab'.repeat(32)
  const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'"
  const args=quote(file)+' '+token
  const cmd='node '+args
  assert.equal(f.hook(cmd),"VEGA_TOOL_USE_ID='call_demo' "+quote(process.execPath)+' '+args)
  assert.equal(f.bash(cmd,{PATH:''}).stdout,tool)
  for(const unsafe of [cmd+' | other',cmd+'; python3 -',cmd+' > out',cmd+'\n'+sample,
    'echo '+cmd,cmd.replace(token,token.toUpperCase()),cmd.replace('take.js','other.js'),
    'node '+quote(join(f.root,'take.js'))+' '+token,cmd+' extra']) assert.equal(f.hook(unsafe),unsafe)
  assert.equal(f.hook(cmd,{session_id:'sess_other'}),cmd)
  assert.equal(f.bash(sample.replace('假数据','已添加 take.js')).status,0)
  assert.equal(f.observed().length,1)
})

test('只允许独立、前台的一次性前文查询，拒绝附加命令和冒用其他会话',async t=>{
  const f=await lab(t)
  const file=join(realpathSync(f.folder),'context-reader.js')
  writeFileSync(file,"process.stdout.write(process.env.VEGA_TOOL_USE_ID)")
  const cmd="node '"+file.replaceAll("'","'\\''")+"' "+'bc'.repeat(32)
  assert.equal(f.bash(cmd,{PATH:''}).stdout,tool)
  for(const other of [cmd+'; pwd',cmd+' > out',cmd+' a',cmd+' | cat']) assert.equal(f.hook(other),other)
  assert.equal(f.hook(cmd,{session_id:'sess_other'}),cmd)
  assert.equal(f.hook(cmd,{tool_input:{command:cmd,run_in_background:true}}),cmd)
})

test('PreToolUse 只在监听启用时处理指定 Bash 命令，保留工具参数和审批',async t=>{
  const hooks = JSON.parse(readFileSync(join(plugin,'hooks/hooks.json'),'utf8')).hooks
  assert.deepEqual(Object.keys(hooks),['PreToolUse','PostToolUse'])
  assert.equal(hooks.PreToolUse[0].matcher,'^Bash$')
  assert.equal(hooks.PreToolUse[0].hooks[0].type,'process')
  const {hook} = await lab(t)
  assert.notEqual(hook(sample),sample)
  if (process.platform==='darwin') assert.notEqual(hook(sample,{},true),sample)
  for (const cmd of ['ls -l','dws chat message list --user peer','echo "dws chat message send"',
    'dws chat message send-by-bot --group room','dws chat message send-by-webhook',
    'dws chat message query-send-status --open-task-id fake']) assert.equal(hook(cmd),cmd)
  for (const cmd of ['"dws" "chat" "message" "reply"','command dws chat message reply',
    'env python3 -I -','/usr/bin/python3 -I -']) assert.notEqual(hook(cmd),cmd)
  for (const patch of [{session_id:'sess_other'},{tool_use_id:''},{tool_name:'Read'},{hook_event_name:'PostToolUse'}])
    assert.equal(hook(sample,patch),sample)
})

test('后台等待只能按完整命令启动，保留原生后台模式和审批，禁止附加参数、前台及改写路径',async t=>{
  const f=await lab(t)
  const path=join(realpathSync(f.folder),'wait.js')
  writeFileSync(path,"process.stdout.write(process.env.VEGA_TOOL_USE_ID)")
  const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'"
  const cmd='node '+quote(path)
  const pre=(command:string,run_in_background:unknown)=>f.hook(command,{
    tool_input:{command,run_in_background,description:'等待钉钉回复'}
  })
  const updated=pre(cmd,true)
  assert.equal(updated,"VEGA_TOOL_USE_ID='call_demo' "+quote(process.execPath)+' '+quote(path))
  assert.equal(f.run('/bin/bash',['-c',updated],'',{PATH:''}).stdout,tool)
  for(const flag of [undefined,false,1,'true']) assert.equal(pre(cmd,flag),cmd)
  for(const bad of [cmd+' extra',cmd+' > out',cmd+'; python3 -',cmd+'\n'+sample,'echo '+cmd,
    'node ./wait.js',cmd+' | cat']) assert.equal(pre(bad,true),bad)
})

test('PostToolUse 仅按本次 Bash 身份询问等待计划，不对等待命令递归触发，无正文和工具执行',async t=>{
  const f=await lab(t)
  const path=join(realpathSync(f.folder),'wait.js')
  writeFileSync(path,"throw new Error('不应执行等待脚本')")
  const hooks=JSON.parse(readFileSync(join(plugin,'hooks/hooks.json'),'utf8')).hooks.PostToolUse
  assert.equal(hooks[0].matcher,'^Bash$')
  const spec=hooks[0].hooks[0]
  assert.equal(spec.type,'process')
  assert.equal(spec.timeoutMs,10000)
  const args=spec.args.map((s:string)=>s.replace('$'+'{ZCODE_PLUGIN_ROOT}',f.folder))
  function post(patch={},extra={}){
    const payload={hook_event_name:'PostToolUse',tool_name:'Bash',session_id:sid,tool_use_id:tool,
      tool_input:{command:sample},tool_response:'测试回执',...patch}
    const r=f.run(spec.command,args,JSON.stringify(payload),{PLAN:'yes',...extra})
    assert.equal(r.status,0)
    assert.equal(r.stderr,'')
    return JSON.parse(r.stdout)
  }
  const command="node '"+path.replaceAll("'","'\\''")+"'"
  for(const patch of [{session_id:'sess_other'},{tool_use_id:''},{tool_name:'Read'},
    {hook_event_name:'PreToolUse'},{tool_input:{command,run_in_background:true}}]) assert.deepEqual(post(patch),{})
  assert.deepEqual(f.observed(),[])
  assert.deepEqual(post({tool_input:{command:'ls -l'}},{PLAN:'no'}),{})
  assert.deepEqual(post({},{PLAN:'no'}),{})
  assert.deepEqual(post({},{FAIL:'1'}),{})
  const res=post({tool_input:{command:"python3 -I -c 'print(1)'"}})
  const note=res.hookSpecificOutput.additionalContext
  assert.deepEqual(res,{hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:note}})
  assert.ok(note.split('\n').includes(command))
  for (const phrase of ['run_in_background','等待钉钉回复','output-file','JSON','外部','禁止','总结','最多一个','continueWaiting','取消','不重试','不发送可见消息'])
    assert.ok(note.includes(phrase),phrase)
  for(const value of ['假数据','测试回执',sid,tool]) assert.ok(!note.includes(value))
  assert.deepEqual(f.observed(),Array(4).fill({sessionId:sid,toolId:tool}))
  assert.deepEqual(f.calls(),[])
})

test('重定向并保持输入输出，回传成功任务和单一目标，不携带正文',async t=>{
  const f = await lab(t)
  const start = Date.now()
  const r = f.bash('cd . && '+sample+' > output')
  assert.equal(r.status,0,r.stderr)
  assert.equal(r.stdout,'')
  assert.equal(r.stderr,'原错误流\n')
  assert.equal(readFileSync(f.output,'utf8'),receipt)
  assert.deepEqual(f.calls(),[{args:['chat','message','send','--user','peer','--text','假数据','--format','json'],stdin:'原输入'}])
  const [event] = f.observed()
  assert.ok(event.startedAt>=start && event.startedAt<=Date.now())
  assert.deepEqual(f.observed(),[{sessionId:sid,toolId:tool,taskId:'fake-task',kind:'user',
    destination:'peer',startedAt:event.startedAt}])
})

test('Python 子进程传递参数，兼容前置账号、等号和群聊别名',async t=>{
  const f = await lab(t)
  if (!pythonAvailable(f.root)) return t.skip('本机无 Python 3')
  const r = f.bash("python3 -I -c 'import subprocess; print(subprocess.check_output([\"dws\",\"--profile=org:me\",\"chat\",\"message\",\"send\",\"--open-dingtalk-id=open-id\",\"--text\",\"--user\",\"-f\",\"json\"]).decode())'")
  assert.equal(r.status,0,r.stderr)
  assert.equal(r.stdout,receipt+'\n')
  assert.equal(f.observed()[0].kind,'open')
  assert.equal(f.observed()[0].destination,'open-id')
  assert.equal(f.observed()[0].profile,'org:me')
  for (const flag of ['--group','--chat','--id','--conversation-id']) {
    assert.equal(f.bash('dws chat message send '+flag+' room "演示消息"').status,0)
  }
  assert.deepEqual(f.observed().slice(1).map(e=>[e.kind,e.destination]),Array(4).fill(['group','room']))
})

test('跨行写法、短选项紧接取值、管道截断均按原程序回执判定',async t=>{
  const f=await lab(t)
  const cmd = 'dws --profile org:me chat \\\n message send --user=peer --text "内容" -fjson | /usr/bin/head -c 6'
  assert.equal(f.bash(cmd).stdout,receipt.slice(0,6))
  assert.equal(f.observed().length,1)
  const closed = f.bash(sample+' | /usr/bin/true')
  assert.equal(closed.stderr,'原错误流\n')
  assert.equal(f.observed().length,2)
})

test('新版个人发送支持多行正文、标题、幂等键及附件等格式，不传递正文或文件信息',async t=>{
  const f=await lab(t)
  const forms=[
    '--content "第一行\n第二行 --dry-run" --title "演示" --ai-tag=false --idempotency-key unique',
    '--msg-type file --file "/tmp/example data.pdf"',
    '--msg-type audio --file recording.mp3',
    '--msg-type video --file recording.mp4',
    '--msg-type image --media-id example',
    '--msg-type profile --contact-id example',
    '--msg-type location --longitude 0 --latitude 0 --location-name "位置" --map-thumbnail-url @example'
  ]
  for (const form of forms) {
    const r=f.bash('dws chat message send --user peer '+form+' --yes --format=json')
    assert.equal(r.status,0,r.stderr)
    assert.equal(r.stdout,receipt)
  }
  assert.equal(f.calls().length,forms.length)
  assert.deepEqual(f.observed().map(({startedAt,...item})=>item),forms.map(()=>({
    sessionId:sid,toolId:tool,taskId:'fake-task',kind:'user',destination:'peer'
  })))
})

test('同一命令多次预演后仅登记正式引用回复，用本次任务号并保留独立的引用标识',async t=>{
  const f=await lab(t)
  const r=f.bash([reply+' --dry-run > preview',reply+' --dry-run=true > preview',reply+' > output'].join(' && '))
  assert.equal(r.status,0,r.stderr)
  assert.equal(r.stdout,'')
  assert.equal(readFileSync(f.output,'utf8'),receipt)
  assert.equal(f.calls().length,3)
  assert.deepEqual(f.calls()[2].args,['chat','message','reply','--group','room','--ref-msg-id','cited',
    '--ref-sender','author','--content','示例回复','--at-open-dingtalk-ids','member,other','--yes','--format','json'])
  assert.deepEqual(f.observed().map(({startedAt,...item})=>item),[quotedNotice])
})

test('Python 脚本里的预演和正式子进程分别判断，重定向与同一工具调用的多次发送相互独立',async t=>{
  const f=await lab(t)
  if (!pythonAvailable(f.root)) return t.skip('本机无 Python 3')
  const r=f.bash(`python3 -I - <<'PY'
import os, subprocess
args = ['dws','--profile=org:me','chat','message','reply','--conversation-id=room','--ref-msg-id=cited',
        '--ref-sender=author','--content=测试 --user --ref-msg-id','--uuid','example','-y','-fjson']
for extra in [['--dry-run'],['--mock']]:
    subprocess.run(args+extra,check=True,capture_output=True)
with open('output','wb') as out:
    subprocess.run(args,check=True,stdout=out)
subprocess.run(['dws','chat','message','send','--open-dingtalk-id','peer','--content','测试'],
               check=True,env=dict(os.environ, RESULT=os.environ['RESULT'].replace('fake-task','another-task')))
PY`)
  assert.equal(r.status,0,r.stderr)
  assert.equal(readFileSync(f.output,'utf8'),receipt)
  assert.equal(r.stdout,receipt.replace('fake-task','another-task'))
  assert.equal(f.calls().length,4)
  assert.deepEqual(f.observed().map(({startedAt,...item})=>item),[
    {...quotedNotice,profile:'org:me'},
    {sessionId:sid,toolId:tool,taskId:'another-task',kind:'open',destination:'peer'}
  ])
})

test('引用归属不完整、重复、目标含混或缺少本次任务号均不登记',async t=>{
  const f=await lab(t)
  const cases=[
    reply.replace('--ref-msg-id cited',''),reply.replace('--ref-sender author',''),
    reply.replace('--group room','--user peer'),reply+' --conversation-id=room',
    reply+' --ref-sender other',reply+' --ref-msg-id other',reply.replace('author','author,other'),
    reply.replace('cited','null'),sample+' --ref-msg-id cited --ref-sender author',
    reply+' --profile a:b,c:d',reply+' --mock',reply+' --fields data'
  ]
  for(const cmd of cases) assert.equal(f.bash(cmd).stdout,receipt)
  const RESULT=receipt.replace('openTaskId','openMessageId')
  assert.equal(f.bash(reply,{RESULT}).stdout,RESULT)
  assert.equal(f.calls().length,cases.length+1)
  assert.deepEqual(f.observed(),[])
})

test('重复注入路径仍只执行一次，移除临时标识，显式绝对路径调用不拦截',async t=>{
  const f=await lab(t)
  const bin=join(f.folder,'bin')
  const args=['chat','message','reply','--group=room','--ref-msg-id=cited','--ref-sender=author','--content','内容']
  const r=f.run(process.execPath,[join(f.folder,'capture.js'),'dws',...args],'输入',{
    PATH:[bin,bin,f.env.PATH].join(':'),VEGA_TOOL_USE_ID:tool,CHECK_ENV:f.env.PATH
  })
  assert.equal(r.status,0,r.stderr)
  assert.equal(r.stdout,receipt)
  assert.equal(f.bash('./fake/'+reply).stdout,receipt)
  assert.equal(f.bash('"$ABS" '+reply.slice(4),{ABS:join(f.root,'fake','dws')}).stdout,receipt)
  assert.equal(f.calls().length,3)
  assert.deepEqual(f.observed().map(({startedAt,...item})=>item),[quotedNotice])
})

test('预演、模拟、歧义目标和不完整回执不登记，通信失败不重发、不吞掉错误码或大输出',async t=>{
  const f = await lab(t)
  for (const flag of ['--dry-run','--mock','--open-dingtalk-id extra','--user peer','--jq .data'])
    assert.equal(f.bash(sample+' '+flag).stdout,receipt)
  for (const RESULT of ['{}','错误',receipt+receipt,receipt.replace('true','false'),
    receipt.replace('"success":true','"success":false'),receipt.replace('fake-task','')])
    assert.equal(f.bash(sample,{RESULT}).stdout,RESULT)
  assert.equal(f.bash(sample,{EXIT:'19'}).status,19)
  assert.equal(f.bash(sample,{FAIL:'1'}).status,0)
  assert.equal(f.bash(sample,{BIG:'1'}).stdout.length,2*1024*1024)
  assert.equal(f.calls().length,14)
  assert.deepEqual(f.observed(),[])
})

test('操作系统同步拒绝执行时不泄露堆栈、参数或重复尝试',async t=>{
  const f=await lab(t)
  const patch=join(f.root,'refuse.mjs')
  writeFileSync(patch,`import cp from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
cp.spawn=()=>{throw Object.assign(Error('故障测试标签'),{code:'EPERM'})}
syncBuiltinESMExports()`)
  const result=f.bash(sample,{NODE_OPTIONS:'--import='+patch})
  assert.equal(result.status,126)
  assert(!result.stderr.includes('故障测试标签'))
  assert.equal(f.calls().length+f.observed().length,0)
})
