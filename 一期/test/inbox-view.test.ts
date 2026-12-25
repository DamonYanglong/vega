import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// 直接运行插件自带的界面脚本，禁用宿主初始化和监听，不加载远程内容。
function view(snapshot:object,expression:string,fields:Record<string,object>={}) {
  const html=readFileSync('plugin/inbox.html','utf8')
  const js=html.split('<script>')[1].split('</script>')[0]
  const code=js.slice(0,js.lastIndexOf('init().catch'))+'\nstate=input; '+expression
  const elements:Record<string,object>={page:{querySelector:()=>({})},notice:{},controls:{},...fields}
  const hooks:Record<string,unknown>={}
  return runInNewContext(code,{input:snapshot,hooks,document:{getElementById:(id:string)=>elements[id],
      addEventListener:(name:string,fn:unknown)=>{hooks[name]=fn}},addEventListener:()=>{}},
    {timeout:1000})
}
const panels=(s:object)=>view(s,'replyPanel()+returnPanel()')

test('手动验收等待可单独渲染，保留开始和结束操作',()=>{
  const html=panels({mode:'live',accounts:[],reply:{stage:'waiting',topics:['展示页'],expires:Date.now()+30000}})
  assert.match(html,/只监听这次回信/)
  assert.match(html,/结束等待/)
})
test('自动回投卡区分复核失败和不在范围的记录，显示名安全转义',()=>{
  const r={stage:'blocked',kind:'group',contact:'<示例>',sessionId:'sess_example',inScope:true,expires:Date.now()+30000}
  const html=panels({mode:'live',autoReturn:true,routes:[r,{...r,stage:'waiting',inScope:false}]})
  assert.match(html,/复核失败，已暂停/)
  assert.match(html,/未在监听范围/)
  assert.match(html,/&lt;示例&gt;/)
  assert(!html.includes('<示例>'))
})

test('原会话回投可随 ZCode 启动，启动设置有变化时需要重新同意',()=>{
  const html=view({mode:'live'},'forwardOptions()')
  assert.match(html,/id="autoStart"[^>]*checked/)
  assert.match(html,/随 ZCode 启动/)
  assert.match(html,/同一账号和监听范围/)
  const fields={
    forward:{checked:true},forwardOptions:{hidden:true},forwardPolicy:{checked:true},consent:{checked:true},
    autoReturn:{checked:false},autoStartOptions:{hidden:false},autoStart:{checked:true}
  }
  const change=(id:string)=>view({mode:'live'},'hooks.change({target:{id:"'+id+'",hasAttribute:()=>false}})',fields)
  change('autoReturn')
  assert.equal(fields.autoStartOptions.hidden,true)
  assert.equal(fields.consent.checked,false)
  fields.autoReturn.checked=true
  change('autoReturn')
  assert.equal(fields.autoStartOptions.hidden,false)
  fields.consent.checked=true
  fields.autoStart.checked=false
  change('autoStart')
  assert.equal(fields.consent.checked,false)
})

test('仅同时确认直转、回投和随启动时提交 autoStart',async()=>{
  for(const [forward,autoReturn,autoStart] of [[false,true,true],[true,false,true],[true,true,false],[true,true,true]]){
    const args=await view({mode:'live'},'call=async(_,a)=>a;let sent;render=x=>{sent=x};act({dataset:{act:"start"}}).then(()=>sent)',{
      forward:{checked:forward},forwardPolicy:{checked:true},consent:{checked:true},
      autoReturn:{checked:autoReturn},autoStart:{checked:autoStart}
    })
    assert.equal(args.autoStart,forward&&autoReturn&&autoStart?true:undefined)
  }
})

test('运行时说明暂停的后果，恢复失败时给出可操作的检查项',()=>{
  const html=view({mode:'live',autoStart:true,running:true,autoReturn:true,forward:{sent:0,skipped:0}},'forwardPanel()')
  assert.match(html,/随 ZCode 启动/)
  assert.match(html,/暂停.*下次自动启动/)
  const failed=view({mode:'welcome',startupFault:'AUTH'},'render(state);page.innerHTML')
  assert.match(failed,/自动启动失败/)
  assert.match(failed,/账号.*授权.*重新开启/)
})

test('临时群与完全访问读取原话默认不选，区分通知和已提供原话',()=>{
  const html=view({mode:'live'},'forwardOptions()')
  for(const id of ['temporaryGroups','readOriginal']) {
    assert(html.includes('id="'+id+'"'))
    assert(!new RegExp('id="'+id+'"[^>]*checked').test(html))
  }
  const got=panels({autoReturn:true,mode:'live',routes:[{stage:'accepted',continuous:true,
    kind:'direct',retrieval:'issued',awaiting:true,expires:Date.now()+60000},
    {stage:'accepted',kind:'direct',retrieval:'read',outcome:'completed'},
    {stage:'accepted',kind:'direct',retrieval:'issued',outcome:'completed'}]})
  assert.match(got,/解除映射/)
  assert.match(got,/等待读取/)
  assert.match(got,/已提供原话/)
  assert.match(got,/未读取/)
  assert.match(html,/完全访问会话自动读取原话/)
})

test('静默回投明确区分未挂起、已挂起、已交接和已完成，禁止把 ACK 当作总结',()=>{
  const row={silent:true,inScope:true,continuous:true,kind:'direct',expires:Date.now()+60000}
  const render=(v:object)=>panels({autoReturn:true,mode:'live',config:{silentReplies:true,readOriginal:true},routes:[{...row,...v}]})
  const offline=render({stage:'reserved',armed:false})
  assert.match(offline,/原会话静默唤醒已开启/)
  assert.match(offline,/已保留回信，等待后台任务/)
  assert.doesNotMatch(offline,/15 分钟/)
  assert.match(render({stage:'waiting',armed:true}),/静默等待中/)
  assert.match(render({stage:'waiting',armed:false}),/等待原会话启动后台任务/)
  const ack=render({stage:'accepted',retrieval:'background'})
  assert.match(ack,/已交给后台，待核对总结/)
  assert.match(ack,/后续回复 · 等待原会话启动后台任务/)
  assert.match(render({stage:'accepted',retrieval:'background',armed:true}),/后续回复 · 静默等待中/)
  assert.doesNotMatch(ack,/已生成总结/)
  assert.match(render({stage:'accepted',retrieval:'background',outcome:'completed'}),/已生成总结/)
})
