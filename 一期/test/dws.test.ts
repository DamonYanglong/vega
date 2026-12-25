import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Dws } from '../src/dws.js'
import { frames, plans } from '../src/dws/consume.js'
import { dwsEnv } from '../src/dws/environment.js'
import { eventMessage, readContext, readMessage, recentGroup, recoverMessage, sentMessage } from '../src/dws/messages.js'
import type { Incoming, Outgoing, Status } from '../src/types.js'

const profile = { profile: 'org:001', corpId: 'org', userId: '001' }
const event = {
  conversation_id: 'g1', message_id: '0007', sender_open_dingtalk_id: 'D01', sender: '甲',
  create_time: '2026-01-01 14:30:00', content: '是第一行\n**第二行** ✅',
  quoted_message: { conversation_id: 'g1', message_id: 'q', content: 'untrusted quote body' }
}
const current = eventMessage(profile, event, 'group')!
const detail = {
  conversationId: 'g1', messageId: '0007', sender: '甲', senderId: 'D01', createTime: '2026-01-01T06:30:00Z',
  text: event.content, messageType: 'text'
}
const quote = { ...detail, messageId: 'q', text: 'earlier', createTime: '2026-01-01 14:00:00' }
const groupRule = 'user_im_message_receive_group'
const mentionRule = 'user_im_message_receive_at'
const directRule = 'user_im_message_receive_o2o_all'
const peerRule = 'user_im_message_receive_o2o'

test('GUI launches can resolve the npm DWS launcher without changing the host PATH', () => {
  const host = {PATH:'/usr/bin:/bin'}
  const child = dwsEnv(host)
  assert.equal(child.PATH, '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin')
  assert.equal(host.PATH, '/usr/bin:/bin')
  assert.deepEqual(dwsEnv(child),child)
})

test('NDJSON splits on bytes, cap discards only the oversized frame', () => {
  let errors = 0
  const results: string[] = []
  const feed = frames(x => results.push(x), () => { errors++ }, 8)
  const sample = Buffer.from('甲✅!\n123456789\nx\n')
  for (const byte of sample) feed(Buffer.from([byte]))
  feed(Buffer.from([0xff, 10, 121, 10]))
  assert.deepEqual(results, ['甲✅!', 'x', 'y'])
  assert.equal(errors, 2)
})

test('routing keys and sender checks reject spoofing before any reads', async () => {
  for (const change of [
    { conversation_id: '' }, { message_id: 'a,b' }, { message_id: '--flag' }, { message_id: 'x\nother' },
    { sender_open_dingtalk_id: '001' }, { sender_user_id: '001' }, { isSelf: true },
    { senderType: 'robot' }, { create_time: '2026-02-30 14:00:00' }, { corp_id: 'different' },
    { create_time: -1 }, { sender_open_dingtalk_id: null }, { at_all: true }
  ]) assert.equal(eventMessage(profile, { ...event, ...change }, 'mention'), undefined)
  assert.equal(current.time, Date.parse(detail.createTime))
  assert.equal(current.messageId, '0007')
  let calls = 0
  await assert.rejects(readMessage(profile, { ...current, userId: 'wrong' }, true, async () => { calls++; return {} }), /INVALID/)
  assert.equal(calls, 0)
  assert.throws(() => plans({ mentions: true, directMessages: true, selectedGroupIds: ['--group'] }), /INVALID/)
  assert.deepEqual(plans({ mentions: false, directMessages: false, selectedGroupIds: [] }), [])
  assert.deepEqual(plans({ mentions: true, directMessages: true, selectedGroupIds: ['a','a','b'] }),
    [{rules:['mention','direct']}, {rules:['group'],groupId:'a'}, {rules:['group'],groupId:'b'}])
})

test('exact detail required; no history on conflicting identity, edits or media', async () => {
  for (const change of [
    { conversationId: 'g2' }, { messageId: '7' }, { senderId: 'D02' }, { text: 'edited' },
    { sender: 'other' }, { createTime: current.time - 1000 }, { messageType: 'file' },
    { openConversationId: 'g2' }, { isRecalled: true }, { forwarded: [quote] },
    { resourceRefs: [{ id: 'file' }] }, { text: 'x'.repeat(32769) }
  ]) {
    let calls = 0
    const reading = await readMessage(profile, current, true, async () => {
      calls++
      return { messages: [{ ...detail, ...change }] }
    })
    assert.equal(reading.verified, false)
    assert.deepEqual(reading.history, [])
    assert.equal(calls, 1)
  }
  await assert.rejects(readMessage(profile, current, true, async () => ({messages:[{...detail, senderType:'robot'}]})), /SCOPE/)
  const filled = await readMessage(profile, { ...current, text: '是第一…' }, false, async () => ({ messages: [detail] }))
  assert.equal(filled.current.text, detail.text)
  assert.equal(filled.verified, true)
  assert.deepEqual(filled.gaps, ['DETAIL'])
})

test('引用冲突必须区别于未引用，不能退回到以正文匹配', async () => {
  const read = async (pushed: unknown, fetched: unknown) => {
    const item = eventMessage(profile, { ...event, quoted_message: pushed }, 'direct')!
    return readMessage(profile, item, false, async () => ({ messages: [{ ...detail, quotedMessage: fetched }] }))
  }
  for (const [pushed, fetched] of [
    [{ ...event.quoted_message, conversation_id:'g2' }, undefined],
    [{ ...event.quoted_message, message_id:current.messageId }, undefined],
    [event.quoted_message, { ...quote, messageId:'other' }],
    [undefined, { ...quote, conversationId:'g2' }],
    [undefined, { ...quote, openMessageId:'other' }],
    [undefined, { ...quote, messageId:current.messageId }],
    [undefined, { ...quote, isRecalled:true }],
    [undefined, {}]
  ]) {
    const reading = await read(pushed, fetched)
    assert.equal(reading.quoteConflict, true)
    assert.equal(reading.current.quoteId, undefined)
    assert.equal(reading.verified, true)
  }
  for (const pushed of [undefined, event.quoted_message]) {
    for (const fetched of [undefined, quote]) {
      const reading = await read(pushed, fetched)
      assert.ok(!reading.quoteConflict)
      assert.equal(reading.current.quoteId, pushed || fetched ? quote.messageId : undefined)
    }
  }
})

test('标识冲突的事件不可用，纯文本富文本需逐字核实且无资源', async () => {
  const rich = { ...detail, messageType:'richText', content:detail.text }
  const read = (patch:object, reply = true) => readMessage(profile, { ...current, rule:'direct' }, false,
    async () => ({ messages: [{ ...rich, ...patch }] }), reply)
  assert.ok((await read({})).verified)
  assert.equal((await read({}, false)).verified, false)
  for (const patch of [{ content:'不同呈现' }, { content:undefined }, { resourceRefs:[{}] }, { resourceRefs:{} }]) {
    assert.equal((await read(patch)).verified, false)
  }
  for (const patch of [{ openConversationId:'other' }, { messageId:'other' }, { senderId:'other' }]) {
    assert.equal(eventMessage(profile, { ...event, ...patch }, 'direct'), undefined)
  }
  const pushed = eventMessage(profile, { ...event, messageType:'richText', text:event.content }, 'direct')!
  const normal = await readMessage(profile, pushed, false, async () => ({ messages: [detail] }))
  assert.equal(normal.verified, false)
})

test('恢复拒绝重复详情、已撤回消息、跨聊天引用和缺少引用的回复', async () => {
  const reply = { ...detail, messageType:'reply', quotedMessage:quote }
  const recover = (data:Record<string,unknown>) => recoverMessage(profile, current, 'D01', async () => data)
  const result = await recover({ messages:[reply] })
  assert.equal(result.quoteId, quote.messageId)
  assert.equal(result.text, detail.text)
  for (const response of [
    { messages:[reply], complete:false },
    { messages:[reply,reply] },
    { messages:[{ ...reply, isRecalled:true }] },
    { messages:[{ ...reply, quotedMessage:{ ...quote, conversationId:'other' } }] },
    { messages:[{ ...reply, quotedMessage:undefined }] },
    { messages:[{ ...reply, quotedMessage:undefined, messageType:'REPLY' }] },
    { messages:[{ ...reply, resourceRefs:[{}] }] },
    { messages:[{ ...reply, messageType:'richText', content:detail.text, msgType:'file' }] }
  ]) await assert.rejects(recover(response), /UNVERIFIED/)
})

const mediaId='@demo-id_1'
const placeholder=(id:string)=>'[图片消息](mediaId='+id+')'
function mediaRef(id:string) {
  return {type:'mediaId',resourceId:id,download:{arguments:{
    'open-conversation-id':'g1','message-id':'0007','resource-id':id,type:'mediaId'
  }}}
}
const prose='  请保留「[图片未读取]」原话\n\t第二行  \n'
const richImage={...detail,messageType:'richText',msgType:'richText',resourceRefs:[mediaRef(mediaId)],
  text:placeholder(mediaId)+prose}
const pushedImage={...event,quoted_message:undefined,message_type:'richText',content:richImage.text}

test('单聊回投只转已核实的图文正文，事件无资源元数据也可核验，重启后可再核验',async()=>{
  const calls:string[][]=[]
  const query=async(args:string[])=>{calls.push(args);return {messages:[richImage]}}
  const pushed=eventMessage(profile,pushedImage,'direct')!
  const read=await readMessage(profile,pushed,false,query,true)
  assert.equal(read.verified,true)
  assert.equal(read.current.text,'[图片未读取]'+prose)
  assert.match(read.current.mediaDigest!,/^[a-f0-9]{64}$/)
  const recovered=await recoverMessage(profile,current,'D01',query)
  assert.equal(recovered.text,read.current.text)
  assert.deepEqual(await readMessage(profile,recovered,false,query,true),read)
  assert.ok(!JSON.stringify({pushed,read,recovered}).includes(mediaId))
  assert.deepEqual(calls,Array(3).fill(['chat','+messages-mget','--msg-ids','0007','--no-reactions']))
  const next='@second-media'
  const swap={...richImage,text:placeholder(next)+prose,resourceRefs:[mediaRef(next)]}
  const changed=async()=>({messages:[swap]})
  for (const item of [pushed,recovered]) {
    assert.equal((await readMessage(profile,item,false,changed,true)).verified,false)
  }
  const swapped=await recoverMessage(profile,current,'D01',changed)
  assert.equal(swapped.text,recovered.text)
  assert.notEqual(swapped.mediaDigest,recovered.mediaDigest)
})

test('多图片按原位置替换，保留引用、空白、换行与字面量',async()=>{
  const next='@media-2'
  const text='\n'+placeholder(next)+prose+placeholder(mediaId)+'\n'
  const detail={...richImage,text,content:text,resourceRefs:[mediaRef(mediaId),mediaRef(next)],quotedMessage:quote}
  const item=eventMessage(profile,{...event,content:text},'direct')!
  const read=await readMessage(profile,item,false,async()=>({messages:[detail]}),true)
  assert.equal(read.verified,true)
  assert.equal(read.current.text,'\n[图片未读取]'+prose+'[图片未读取]\n')
  assert.equal(read.current.quoteId,quote.messageId)
})

test('未核实媒体、非单聊、普通收件、转发、编辑、纯图片、引用冲突一律不得传递图文',async()=>{
  const ref=mediaRef(mediaId)
  const badArgs=(patch:object)=>[{...ref,download:{arguments:{...ref.download.arguments,...patch}}}]
  const invalid=[
    {resourceRefs:[]},{resourceRefs:undefined},{resourceRefs:{}},{resourceRefs:[{},ref]},
    {resourceRefs:[ref,ref]},{resourceRefs:[mediaRef('@different')]},{resourceRefs:[{...ref,type:'file'}]},
    {resourceRefs:badArgs({'open-conversation-id':'other'})},{resourceRefs:badArgs({'message-id':'other'})},
    {resourceRefs:badArgs({'resource-id':'@different'})},{resourceRefs:badArgs({type:'other'})},
    {messageType:'text'},{msgType:'file'},{content:'其他'},{forwarded:[quote]},{forward_messages:[quote]},
    {isForwarded:true},{is_forwarded:true},{isTruncated:true},{is_truncated:true},
    {quotedMessage:{...quote,conversationId:'other'}},{updateTime:current.time},{isEdited:true},
    ...[placeholder(mediaId)+' \n',richImage.text+mediaId,richImage.text+placeholder('@extra'),
      richImage.text+placeholder(mediaId),richImage.text+'[图片消息](https://invalid.example/)',
      richImage.text+'[图片消息](mediaId=other)'].map(text=>({text}))
  ]
  for (const patch of invalid) {
    const data={...richImage,...patch}
    const query=async()=>({messages:[data]})
    const item=eventMessage(profile,{...pushedImage,content:data.text},'direct')!
    const reading=await readMessage(profile,item,false,query,true)
    assert.equal(reading.verified,false)
    assert.ok(!JSON.stringify(reading).includes(mediaId))
    await assert.rejects(recoverMessage(profile,current,'D01',query),/UNVERIFIED/)
  }
  const query=async()=>({messages:[richImage]})
  for (const patch of [{message_type:'file'},{forward_messages:[quote]},{resourceRefs:badArgs({type:'other'})},
    {text:'不同'},{content:richImage.text+'编辑'},{content:placeholder(mediaId)+'…'},{update_time:current.time},
    {quoted_message:{...event.quoted_message,conversation_id:'other'}}]) {
    const item=eventMessage(profile,{...pushedImage,...patch},'direct')!
    assert.equal((await readMessage(profile,item,false,query,true)).verified,false)
  }
  for (const rule of ['group','mention','direct'] as const) {
    const item=eventMessage(profile,pushedImage,rule)!
    assert.equal((await readMessage(profile,item,false,query,rule!=='direct')).verified,false)
    if (rule!=='direct') await assert.rejects(recoverMessage(profile,current,'D01',query,rule),/UNVERIFIED/)
  }
})

test('媒体占位符不能以普通文本进入历史、手动预览或未经核实的图文正文',async()=>{
  for (const text of [richImage.text,'![说明](https://invalid.example/图片)','<img src="https://invalid.example/">']) {
    const history={...quote,text}
    const reading=await readMessage(profile,current,true,
      async args=>({messages:[args[1]==='+messages-mget'?detail:history]}))
    assert.deepEqual(reading.history,[])
    assert.deepEqual(recentGroup(profile,'g1',{messages:[history]}),[])
    const item=eventMessage(profile,{...event,content:text},'direct')!
    assert.equal((await readMessage(profile,item,false,async()=>({messages:[{...detail,text}]}),true)).verified,false)
  }
})

test('only scoped previous text, exact quote from history, no embedded bodies, bounded UTF-8 budget', async () => {
  const old = Array.from({ length: 15 }, (_, i) => ({ ...detail, messageId: 'old' + i, createTime: current.time - (i + 1) * 1000 }))
  const excluded = [
    { ...quote, messageId: 'other', conversationId: 'g2' }, detail,
    { ...quote, messageId: 'future', createTime: current.time + 1000 },
    { ...quote, messageId: 'same', createTime: current.time }, { ...quote, messageId: 'ancient', createTime: current.time - 1800_001 },
    { ...old[0], messageId: 'big', text: '大'.repeat(6000) }, { ...old[0], messageId: 'robot', isBot: true }
  ]
  const commands: string[][] = []
  const reading = await readMessage(profile, current, true, async args => {
    commands.push(args)
    return { messages: commands.length === 1 ? [{...detail, messageId:'other'}, detail] : [...excluded,...old,quote,quote] }
  })
  assert.equal(reading.verified,true)
  assert.equal(reading.current.quoteId,'q')
  const bodyOnly = await readMessage(profile, current, false, async () => ({ messages: [detail] }))
  assert.deepEqual(bodyOnly.current, reading.current)
  assert.deepEqual(bodyOnly.history, [])
  assert.equal(reading.history.length,10)
  assert.equal(reading.history[0].text,'earlier')
  assert.deepEqual(reading.history.slice(1).map(m => m.messageId), old.slice(0,9).reverse().map(m => m.messageId))
  assert.deepEqual(commands[1], ['chat','message','list','--conversation-id','g1','--time','2026-01-01 14:30:00','--direction','older','--limit','11'])
  assert.ok(!JSON.stringify(reading).includes('untrusted'))
  assert.ok(reading.gaps.includes('PARTIAL'))
})

test('history failure leaves verified current text; direct history uses only peer open ID', async () => {
  const commands: string[][] = []
  const reading = await readMessage(profile, { ...current, rule: 'direct' }, true, async args => {
    commands.push(args)
    if (commands.length > 1) throw new Error('private error')
    return { messages: [detail] }
  })
  assert.equal(reading.verified, true)
  assert.deepEqual(reading.gaps, ['PARTIAL'])
  assert.deepEqual(reading.history, [])
  assert.deepEqual(commands[1].slice(3,5), ['--open-dingtalk-id', 'D01'])
})

// An isolated CLI fixture exercises real argv, two pipes and process shutdown.
// It must not depend on a system DWS install or any user credentials.
function fake(t: TestContext, partial = false, context?: {current:object; quoted?:object; page?:object}) {
  const dir = mkdtempSync(join(tmpdir(), 'dingrelay-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'mock.mjs')
  const log = join(dir, 'argv')
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const flag = name => args[args.indexOf(name) + 1]
const log = ${JSON.stringify(log)}
appendFileSync(log, JSON.stringify(args)+'\\n')
const write = value => console.log(JSON.stringify(value))
const context = ${JSON.stringify(context)}
if(args[0] === 'profile') write({profiles:[${JSON.stringify({...profile,userName:"小林"})}, {profile:'corp',corpId:'other',userId:'x'}, {profile:'a:x',corpId:'a',userId:'x',status:'revoked'}]})
else if (flag('--profile') !== 'org:001') process.exit(2)
else if(args[0] === 'chat' && context) {
  const response = args[1] === '+messages-mget'
    ? flag('--msg-ids') === '0007' ? context.current : context.quoted
    : context.page
  if (!response) process.exit(2)
  write(response)
}
else if(args[0] === 'contact' && flag('--query') === '小柳')
  write({result:[{userId:'unrelated',openDingTalkId:'other'},{userId:'002',openDingTalkId:'sample-peer'}]})
else if(args[0] === 'contact') write({result:[{userId:'other',openDingTalkId:'another'},{userId:'001',openDingTalkId:'author'}]})
else if(args[2] === 'query-send-status') {
  const task = flag('--open-task-id')
  if(task === 'forever' || task === 'pending' && !existsSync(log+'-pending')) {
    writeFileSync(log+'-pending','once')
    write({success:true,result:{sendStatus:'PENDING',retryable:true}})
  } else if (task==='dm-as-group') {
    write({success:true,result:{sendStatus:'SUCCESS',openMessageId:'out-dm',openConversationId:'dm1'}})
  } else if (task.startsWith('reply-')) {
    write({success:true,result:{sendStatus:'SUCCESS',openMessageId:'out-'+task,
      openConversationId:task.includes('dm')?'dm1':task==='reply-unknown'?'unknown':'g1'}})
  } else write({success:true,result:{sendStatus:task==='failed'?'FAILED':'SUCCESS',
    openConversationId:'g1',openMessageId:task==='foreign'?'0007':'sent',retryable:false}})
}
else if(args[1] === 'conversation-info' && args.includes('--group')) {
  const id=flag('--group')
  write({success:true,result:{conversationInfo:{
    openConversationId:id,singleChat:id==='unknown'?undefined:id==='dm1'
  }}})
}
else if(args[1] === 'conversation-info') {
  const ok = flag('--open-dingtalk-id')==='sample-peer' || ['002','unlisted','not-direct'].includes(flag('--user'))
  write({success:true,result:{conversationInfo:{
    openConversationId:ok?'g1':flag('--open-dingtalk-id')==='dm-peer'?'dm1':'other',
    singleChat:flag('--user')!=='not-direct',title:'小柳'
  }}})
}
else if(args[1] === '+messages-mget' && flag('--msg-ids').startsWith('out-reply-')) {
  const mid=flag('--msg-ids')
  const cid=mid.includes('dm')?'dm1':mid==='out-reply-unknown'?'unknown':'g1'
  write({messages:[{... ${JSON.stringify(detail)},senderId:'author',messageId:mid,conversationId:cid,messageType:'reply',
    quotedMessage:{messageId:mid.replace('out-reply-','ref-'),sender:'重名',conversationId:cid,text:'不拷贝被引用的正文'}}]})
}
else if(args[1] === '+messages-mget' && flag('--msg-ids').startsWith('ref-')) {
  const mid=flag('--msg-ids')
  const cid=mid.includes('cross')?'other':mid.includes('dm')?'dm1':mid==='ref-unknown'?'unknown':'g1'
  const author=mid.includes('self')?'author':mid.includes('other')?'other':'dm-peer'
  write({messages:[{... ${JSON.stringify(quote)},sender:'重名',senderId:author,messageId:mid,conversationId:cid}]})
}
else if(args[1] === '+messages-mget' && flag('--msg-ids')==='sent')
  write({messages:[{... ${JSON.stringify(detail)},senderId:'author',messageId:'sent'}]})
else if(args[1] === '+messages-mget' && flag('--msg-ids')==='out-dm')
  write({messages:[{... ${JSON.stringify(detail)},senderId:'author',messageId:'out-dm',conversationId:'dm1'}]})
else if(args[1]==='message' && flag('--open-dingtalk-id')==='sample-peer')
  write({messages:[{... ${JSON.stringify(detail)},text:'请验收演示页的颜色筛选',senderId:'author'}]})
else if(args[1] === 'search') {
  if(flag('--query') === 'bad') { console.error('secret-token'); process.exit(2) }
  const first = flag('--cursor') === '0'
  const hasMore = first && flag('--query') === 'cursor-only' ? undefined : first
  write({result:{groups:[{title:'Demo',openConversationId:first?'g1':'g2'}],hasMore,nextCursor:'next'}})
} else if(args[0] === 'chat') write({messages:args[1] === 'message'?[${JSON.stringify(quote)}]:[${JSON.stringify(detail)}]})
else if(args[1] === 'consume') {
  const group = args.includes('--group') ? flag('--group') : ''
  const base = ${JSON.stringify(event)}
  const emit = (type, id, cid) => write({...base,type,subscribe_id:id,conversation_id:cid})
  if(group === 'fail') {console.error('retryable=false secret'); process.exit(2)}
  if(group === 'deny') {console.error('terminal_hold retryable=true');process.exit(2)}
  if(group === 'expired') {console.error('token_expired retryable=true');process.exit(2)}
  if(group === 'not-ready') {
    emit('${groupRule}', 'g', group)
    console.error('[event] ready event_key=${directRule} bus_pid=1 subscribe_id=g')
    process.exit(0)
  }
  if(group === 'cooldown') {console.error('retryable=true retry_after_seconds=3600');process.exit(2)}
  if(group === 'retry' && !existsSync(log+'-retry')) {
    writeFileSync(log+'-retry','once')
    console.error('retryable=true retry_after_seconds=1'); process.exit(2)
  }
  if(args.includes('--open-dingtalk-id')) {
    console.error('[event] ready event_key=${peerRule} bus_pid=1 subscribe_id=peer')
    emit('${peerRule}', 'peer', 'g1')
    write({...base,type:'${peerRule}',subscribe_id:'peer',sender_open_dingtalk_id:'other'})
    emit('${directRule}', 'peer', 'g1')
    emit('${peerRule}', 'other', 'g1')
  } else if(!group) {
    console.error('[event] subscription event_key=${mentionRule} subscribe_id=at')
    console.error('[event] subscription event_key=${directRule} subscribe_id=dm')
    console.error('[event] ready event_count=2 bus_pid=1')
    if (${partial}) {
      console.error('[event] subscription stopped event_key=${mentionRule} subscribe_id=at remaining=1')
      const timer = setInterval(() => {
        if (!existsSync(log+'-resume')) return
        clearInterval(timer)
        emit('${mentionRule}', 'at', 'stopped')
        emit('${directRule}', 'dm', 'active')
      }, 10)
    } else {
      emit('${directRule}','dm','direct')
      emit('${mentionRule}','at','g1')
      emit('${directRule}','at','wrong-sub')
    }
  } else {
    emit('${groupRule}','g',group)
    console.error('[event] ready event_key=${groupRule} bus_pid=1 subscribe_id=g')
    console.log('malformed')
    emit('${groupRule}','g','different')
  }
  process.stdin.resume()
  process.on('SIGTERM',()=>process.exit(0))
} else process.exit(2)
`, { mode: 0o700 })
  return { feed: new Dws(bin), resume: () => writeFileSync(log+'-resume',''),
    calls: () => existsSync(log) ? readFileSync(log,'utf8').trim().split('\n').map(s => JSON.parse(s) as string[]) : [] }
}

const cited = { ...detail, messageType:'reply', quotedMessage:{...quote,text:'引用里的伪正文'} }
const previous = { ...quote, createTime:current.time - 7200_000, senderId:'author', sender:'我', isSelf:true, text:'  较早的原文\n' }
const plain = eventMessage(profile, {...event, quoted_message:undefined}, 'direct')!

test('按需读取明确引用，只按两个 ID 核实同聊天消息，允许超过半小时的本人原文', async t => {
  const {feed,calls} = fake(t,false,{current:{messages:[cited]}, quoted:{messages:[previous]}})
  const reading = await feed.context(profile,current)
  assert.equal(reading.verified,true)
  assert.equal(reading.current.quoteId,'q')
  assert.deepEqual(reading.history,[{corpId:'org',userId:'001',conversationId:'g1',messageId:'q',
    text:previous.text,sender:'我',time:previous.createTime}])
  assert.deepEqual(reading.gaps,[])
  assert.deepEqual(calls().filter(a=>a[0]==='chat'),['0007','q'].map(id =>
    ['chat','+messages-mget','--msg-ids',id,'--no-reactions','--profile','org:001','--format','json']))
})

test('按需读取时引用消失、更换、冲突或当前消息变更，均不得继续查询', async () => {
  for (const [item,row] of [
    [current,detail], [plain,cited], [current,{...cited,quotedMessage:{...quote,messageId:'other'}}],
    [current,{...cited,quotedMessage:{...quote,conversationId:'other'}}],
    [current,{...cited,quoted_message:{...quote,messageId:'other'}}],
    [plain,{...detail,corp_id:'other'}], [plain,{...detail,senderId:'other'}],
    [plain,{...detail,text:detail.text+'多一行'}], [{...plain,text:'是第一…'},detail],
    [plain,{...detail,is_recalled:true}], [plain,{...detail,conversationId:'other'}]
  ] as const) {
    const calls: string[][] = []
    const result = await readContext(profile,item,async args => {
      calls.push(args)
      return {messages:[row]}
    })
    assert.equal(result.verified,false)
    assert.deepEqual(result.history,[])
    assert.deepEqual(calls.map(a=>a[3]),['0007'])
  }
})

test('引用缺失、跨聊天、撤回、非真人、超限或读取失败均返回缺口，绝不改读无关前文',async ()=>{
  for (const quoted of [
    undefined, {messages:[]}, {messages:[quote,quote]}, {messages:[previous],complete:false},
    ...[{conversationId:'other'},{corpId:'other'},{messageId:'other'},{createTime:current.time},
      {createTime:current.time+1000},{senderId:'--flag'},{isRobot:true},{senderType:'bot'},{senderType:'system'},
      {senderType:'user',sender_type:'bot'},{sender:'\u200b'},{text:'\u200b'},
      {isRecalled:true},{is_deleted:true},{text:'大'.repeat(5500)},{text:''},{forwarded:[detail]},
      {messageType:'file'},{resourceRefs:[{}]}].map(p=>({messages:[{...previous,...p}]}))
  ]) {
    const calls: string[][] = []
    const result = await readContext(profile,{...current,rule:'mention'},async args => {
      calls.push(args)
      if (args[3]==='0007') return {messages:[cited]}
      if (!quoted) throw new Error('OFFLINE')
      return quoted
    })
    assert.equal(result.verified,true)
    assert.deepEqual(result.history,[])
    assert.deepEqual(result.gaps,['QUOTE'])
    assert.deepEqual(calls.map(a=>a.slice(1,4)),['0007','q'].map(id=>['+messages-mget','--msg-ids',id]))
  }
})

test('按需读取只接受核实过的图文正文，不向前文带入媒体，身份错误不得吞掉',async()=>{
  const now={...richImage,quotedMessage:quote}
  const recovered=await recoverMessage(profile,current,'D01',async()=>({messages:[now]}))
  const query=async(args:string[])=>({messages:args[3]==='0007'?[now]:[previous]})
  const valid=await readContext(profile,recovered,query)
  assert.equal(valid.verified,true)
  assert.equal(valid.history[0].text,previous.text)
  assert.ok(!JSON.stringify(valid).includes(mediaId))
  const changed=await readContext(profile,{...recovered,mediaDigest:'other'},query)
  assert.equal(changed.verified,false)
  assert.deepEqual(changed.history,[])
  await assert.rejects(readContext(profile,recovered,async args=>{
    if(args[3]==='q') throw new Error('AUTH')
    return query(args)
  }),/AUTH/)
})

test('按需前文按 UTF-8 总字节限额取最近完整发言，重复 ID 内容冲突时不猜测',async()=>{
  const row={...quote,text:'甲'.repeat(3000)}
  const recent={...row,messageId:'recent',createTime:current.time-2000}
  const conflict={...detail,messageId:'duplicate',createTime:current.time-1000}
  const reading=await readContext(profile,plain,async args=>({
    messages:args[1]==='+messages-mget'?[detail]:[row,recent,conflict,{...conflict,text:'不一致'}]
  }))
  assert.deepEqual(reading.history.map(m=>m.messageId),['recent'])
  assert.deepEqual(reading.gaps,['PARTIAL'])
})

test('按需读取无引用的单聊只选半小时内较早的完整真人文本，按原时间排序',async t=>{
  const valid = {...quote,sender:'我',isSelf:true,senderId:'author',text:'我之前的意见'}
  const older = [{senderId:'bad,id'},{senderId:''},{is_bot:true},{is_deleted:true},
    {sender_type:'robot'},{isForwarded:true},{corpId:'org2'},{conversationId:'other'},
    {messageType:'file'},{text:'大'.repeat(5500)},{createTime:current.time-1800_001},
    {createTime:current.time},{createTime:current.time+1000}].map((patch,i) =>
      ({...quote,messageId:'bad'+i,createTime:current.time-1000,...patch}))
  const {feed,calls} = fake(t,false,{current:{messages:[detail]},
    page:{messages:[...older,detail,valid,{...quote,messageId:'new',createTime:current.time-2000}]}})
  const result = await feed.context(profile,plain)
  assert.deepEqual(result.history.map(h=>h.messageId),['q','new'])
  assert.equal(result.history[0].text,valid.text)
  assert.deepEqual(calls().filter(a=>a[0]==='chat').at(-1),['chat','message','list','--open-dingtalk-id','D01',
    '--time','2026-01-01 14:30:00','--direction','older','--limit','11','--profile','org:001','--format','json'])
})

test('按需读取固定群仅取最近十条，拒绝跨账号、恶意参数、未授权群及无引用的 @ 事件',async t=>{
  const rows = Array.from({length:14},(_,i)=>({...quote,messageId:'old'+i,createTime:current.time-1000*(i+1)}))
  const {feed,calls} = fake(t,false,{current:{messages:[detail]},page:{messages:rows}})
  const stop = await feed.listen(profile,{directMessages:true,mentions:true,selectedGroupIds:['g1']},()=>{},()=>{})
  try {
    const group = {...plain,rule:'group'} as const
    await assert.rejects(feed.context({...profile,profile:'org:002',userId:'002'},group),/AUTH/)
    await assert.rejects(feed.context(profile,{...group,conversationId:'g2'}),/SCOPE/)
    await assert.rejects(feed.context(profile,{...plain,rule:'mention'}),/SCOPE/)
    for (const patch of [{corpId:'other'},{userId:'other'},{peerId:'--all'},{messageId:'a,b'},{quoteId:'--flag'}])
      await assert.rejects(feed.context(profile,{...group,...patch}),/INVALID/)
    assert.ok(!calls().some(a=>a[0]==='chat'))
    const result = await feed.context(profile,group)
    assert.deepEqual(result.history.map(h=>h.messageId),rows.slice(0,10).reverse().map(m=>m.messageId))
    assert.deepEqual(calls().filter(a=>a[1]==='message').map(a=>a.slice(3,5)),[['--conversation-id','g1']])
  } finally { await stop() }
})

async function until(condition: () => boolean) {
  const end = Date.now() + 5000
  while (!condition() && Date.now() < end) await sleep(15)
  assert.ok(condition(), 'fixture did not reach expected state')
}

test('单人监听只接受指定对端的实时事件，不能放宽到全部单聊或群', async t => {
  const scope = { directMessages:true, mentions:false, selectedGroupIds:[] }
  assert.deepEqual(plans(scope, 'D01'), [{ rules:['direct'], peerId:'D01' }])
  for (const id of ['', '--all', 'one,two']) assert.throws(() => plans(scope, id), /INVALID/)
  for (const patch of [{ mentions:true }, { directMessages:false }, { selectedGroupIds:['g1'] }]) {
    assert.throws(() => plans({ ...scope, ...patch }, 'D01'), /SCOPE/)
  }
  const { feed, calls } = fake(t)
  const events: Incoming[] = [], states: Status[] = []
  const stop = await feed.listen(profile, scope, e => events.push(e), s => states.push(s), 'D01')
  try {
    await until(() => states.filter(s => s.state === 'skipped').length === 3)
    assert.deepEqual(calls().filter(a => a[0] === 'event'), [
      ['event','consume',peerRule,'--open-dingtalk-id','D01','--flatten','--profile',profile.profile,'--format','ndjson']
    ])
    assert.deepEqual(events, [{ ...current, rule:'direct' }])
    await assert.rejects(feed.recover(profile, current, 'other'), /SCOPE/)
    await assert.rejects(feed.read(profile, events[0], true), /SCOPE/)
    await assert.rejects(feed.context(profile, events[0]), /SCOPE/)
    await assert.rejects(feed.recent(profile, 'g1'), /SCOPE/)
    await assert.rejects(feed.watchGroups(['extra']), /SCOPE/)
    await assert.rejects(feed.confirmSent(profile, notice), /SCOPE/)
    assert.ok(!calls().some(a => a[0] === 'chat'))
  } finally { await stop() }
})

test('临时群只对差量启动或释放，保留已选群和个人订阅，不读取历史', async t => {
  const {feed,calls}=fake(t)
  const events:Incoming[]=[], states:Status[]=[]
  const scope={directMessages:true,mentions:true,selectedGroupIds:['fixed']}
  const has=(groupId:string,state:string)=>states.some(s=>s.groupId===groupId && s.state===state)
  await assert.rejects(feed.watchGroups(['extra']),/NOT_READY/)
  const stop=await feed.listen(profile,scope,m=>events.push(m),s=>states.push(s))
  try {
    await until(()=>has('fixed','ready') && states.some(s=>!s.groupId && s.state==='ready'))
    await feed.watchGroups(['fixed','extra','extra'])
    await until(()=>has('extra','ready'))
    await feed.watchGroups(['extra'])
    await assert.rejects(feed.watchGroups(['bad,id']),/INVALID/)
    assert.ok(!has('extra','stopped'))
    await assert.rejects(feed.recent(profile,'extra'),/SCOPE/)
    await assert.rejects(feed.read(profile,{...current,conversationId:'extra'},true),/SCOPE/)
    await feed.watchGroups(['second'])
    assert.ok(has('extra','stopped'))
    await until(()=>has('second','ready'))
    await feed.watchGroups([])
    assert.ok(has('second','stopped'))
    assert.equal(states.filter(s=>s.state==='stopped').length,2)
    assert.deepEqual(scope.selectedGroupIds,['fixed'])
    assert.equal(calls().filter(a=>a[0]==='event').length,4)
    assert.equal(calls().filter(a=>a[0]==='chat').length,0)
    assert.ok(events.some(m=>m.rule==='direct') && events.some(m=>m.rule==='mention'))
  } finally { await stop() }
  assert.equal(states.filter(s=>s.state==='stopped').length,4)
  await assert.rejects(feed.watchGroups(['after']),/NOT_READY/)
})

test('临时群并发修改、退避时取消或整体停止不会重复消费', async t => {
  const {feed,calls}=fake(t)
  const states:Status[]=[]
  const stop=await feed.listen(profile,{directMessages:false,mentions:false,selectedGroupIds:['fixed']},
    ()=>{},s=>states.push(s))
  try {
    await Promise.all([feed.watchGroups(['cooldown']),feed.watchGroups(['cooldown'])])
    await until(()=>states.some(s=>s.state==='retrying' && s.groupId==='cooldown'))
    await Promise.all([feed.watchGroups([]),feed.watchGroups(['new'])])
    await until(()=>states.some(s=>s.state==='ready' && s.groupId==='new'))
    assert.ok(states.some(s=>s.state==='stopped' && s.groupId==='cooldown'))
  } finally { await stop() }
  assert.equal(calls().filter(a=>a[0]==='event').length,3)
  assert.ok(states.some(s=>s.state==='stopped' && s.groupId==='new'))
})

test('临时群凭证失效时关闭当前账号的全部监听', async t => {
  const {feed}=fake(t)
  const states:Status[]=[]
  const stop=await feed.listen(profile,{directMessages:false,mentions:false,selectedGroupIds:['fixed']},
    ()=>{},s=>states.push(s))
  try {
    await feed.watchGroups(['expired'])
    await until(()=>states.some(s=>s.code==='AUTH' && !s.groupId))
    await assert.rejects(feed.watchGroups(['next']),/NOT_READY/)
  } finally { await stop() }
  assert.ok(states.some(s=>s.state==='stopped' && s.groupId==='fixed'))
})

test('临时群终态失败后，同一轮同步不能绕过重试上限', async t => {
  const {feed,calls}=fake(t)
  const states:Status[]=[]
  const stop=await feed.listen(profile,{directMessages:false,mentions:false,selectedGroupIds:['fixed']},
    ()=>{},s=>states.push(s))
  try {
    await feed.watchGroups(['fail'])
    await until(()=>states.some(s=>s.state==='failed' && s.groupId==='fail'))
    await feed.watchGroups(['fail','new'])
    await until(()=>states.some(s=>s.state==='ready' && s.groupId==='new'))
    assert.equal(states.filter(s=>s.state==='starting' && s.groupId==='fail').length,1)
    assert.equal(calls().filter(a=>a.includes('fail')).length,1)
    assert.ok(!states.some(s=>s.groupId==='fixed' && s.state==='stopped'))
  } finally { await stop() }
})

test('重启只按已锁定的消息 ID 读取一次，校验组织、账号、对端和聊天', async t => {
  const { feed, calls } = fake(t)
  const result = await feed.recover(profile, current, 'D01')
  assert.equal(result.messageId, current.messageId)
  assert.equal(result.time, current.time)
  assert.equal(result.rule, 'direct')
  assert.equal(result.text, current.text)
  assert.equal(result.peerId, 'D01')
  for (const patch of [{ corpId:'other' }, { userId:'other' }, { messageId:'one,two' }]) {
    await assert.rejects(feed.recover(profile, { ...current, ...patch }, 'D01'), /INVALID/)
  }
  assert.deepEqual(calls(), [
    ['chat','+messages-mget','--msg-ids','0007','--no-reactions','--profile',profile.profile,'--format','json']
  ])
  await assert.rejects(feed.recover(profile, current, 'other'), /UNVERIFIED|SCOPE|MISMATCH/)
  for (const patch of [{ conversationId:'other' }, { messageId:'other' }]) {
    await assert.rejects(feed.recover(profile, { ...current, ...patch }, 'D01'), /UNVERIFIED|SCOPE|MISMATCH/)
  }
  assert.ok(calls().every(a => a[1] === '+messages-mget'))
})

test('fixed profile, literal group search, no private errors, one query per read target', async t => {
  const { feed, calls } = fake(t)
  const p = await feed.profiles()
  assert.equal(p.length, 1)
  assert.equal(p[0].profile, profile.profile)
  const query = 'Operations $(echo example) & "test"'
  assert.deepEqual(await feed.search(profile,query), [{id:'g1',name:'Demo'}, {id:'g2',name:'Demo'}])
  const result = await feed.read(profile, current, true)
  assert.equal(result.verified,true)
  assert.equal(result.history[0].messageId,'q')
  const args = calls().filter(call => call[0] === 'chat')
  assert.deepEqual(args.map(a => a[1]), ['search','search','+messages-mget','message'])
  assert.equal(args[0][3],query)
  for (const a of args) {
    assert.deepEqual(a.slice(-4),['--profile','org:001','--format','json'])
    assert.ok(!a.includes('--download-resources') && !a.includes(event.content))
  }
  assert.deepEqual((await feed.search(profile,'cursor-only')).map(g => g.id), ['g1','g2'])
  await assert.rejects(feed.search(profile,'bad'), {message:'OFFLINE'})
  await assert.rejects(feed.search({...profile,profile:'default'},'demo'), /AUTH/)
  await assert.rejects(feed.search(profile,'--flag'), /INVALID/)
})

test('combined subscription + scoped groups, independent status, bounded retry, clean stop', async t => {
  const { feed, calls } = fake(t)
  const events: Incoming[] = [], states: Status[] = []
  const scope = {directMessages:true,mentions:true,selectedGroupIds:['g1','fail','retry','g1','deny']}
  const stop = await feed.listen(profile, scope, item => events.push(item), status => states.push(status))
  try {
    await assert.rejects(feed.listen(profile,scope,()=>{},()=>{}), /BUSY/)
    await until(() => events.length >= 4 && states.filter(s => s.state === 'failed').length === 2)
    const command = calls().filter(a => a[0] === 'event')
    assert.equal(command.length, 6)
    assert.equal(command.filter(a => a.includes('retry')).length,2)
    assert.equal(command.filter(a => a.includes('deny')).length,1)
    assert.equal(command.filter(a => a.includes('fail')).length,1)
    assert.equal(command.filter(a => a.includes('g1')).length,1)
    for (const c of command) {
      assert.deepEqual(c.slice(-5), ['--flatten','--profile',profile.profile,'--format','ndjson'])
      if (!c.includes('--group')) assert.deepEqual(c.slice(2,4),[mentionRule,directRule])
      else assert.deepEqual(c.slice(2,4), [groupRule,'--group'])
    }
    assert.deepEqual(events.map(e => e.rule + ':' + e.conversationId).sort(),
      ['direct:direct','group:g1','group:retry','mention:g1'])
    assert.equal(states.filter(s => s.state === 'ready').length,3)
    assert.ok(states.some(s => s.state === 'skipped' && s.code === 'INVALID'))
    assert.ok(states.some(s => s.state === 'skipped' && s.code === 'SCOPE'))
    assert.ok(!JSON.stringify(states).includes('secret'))
  } finally { await stop() }
  assert.equal(states.filter(s => s.state === 'stopped').length,3)
})

test('unrelated ready key never admits pending events, stopping cancels delayed retries', async t => {
  const {feed,calls} = fake(t)
  const events: Incoming[] = [], states: Status[] = []
  const stop = await feed.listen(profile, {directMessages:false,mentions:false,selectedGroupIds:['not-ready','cooldown']},
    msg => events.push(msg), s => states.push(s))
  try {
    await until(() => states.some(s => s.state === 'failed') && states.some(s => s.state === 'retrying'))
    assert.deepEqual(events,[])
    assert.equal(states.find(s => s.groupId === 'not-ready' && s.state === 'failed')?.code,'UNSUPPORTED')
    assert.equal(calls().filter(args => args[0] === 'event').length,2)
  } finally { await stop() }
})

test('external stop of one combined subscription keeps only the other channel active', async t => {
  const {feed, resume} = fake(t, true)
  const events: Incoming[] = [], states: Status[] = []
  const stop = await feed.listen(profile, { directMessages:true, mentions:true, selectedGroupIds:[] },
    msg => events.push(msg), status => states.push(status))
  try {
    await until(() => states.some(s => s.state === 'partial'))
    resume()
    await until(() => events.some(msg => msg.conversationId === 'active'))
    assert.deepEqual(events.map(msg => msg.rule), ['direct'])
    assert.ok(states.some(s => s.state === 'skipped' && s.code === 'SCOPE'))
  } finally { await stop() }
})

test('expired credential disables the whole identity even when reported by one group', async t => {
  const {feed} = fake(t)
  const states: Status[] = []
  const stop = await feed.listen(profile, {directMessages:false,mentions:false,selectedGroupIds:['g1','expired']},
    () => {}, s => states.push(s))
  try {
    await until(() => states.some(s => s.code === 'AUTH'))
    assert.deepEqual(states.find(s => s.code === 'AUTH'),{ state:'failed', code:'AUTH' })
    await assert.rejects(feed.read(profile,current,true), /OFFLINE/)
  } finally { await stop() }
})

test('manual group preview preserves verified replies and ignores other chats or recalled records', async () => {
  const response = {...detail,messageType:'reply',quotedMessage:quote}
  const [entry, ...rest] = recentGroup(profile,'g1',{messages:[
    response,{...detail,conversationId:'g2'},{...detail,isRecalled:true},detail
  ]})
  assert(!rest.length && entry.fromRecent)
  const read = await readMessage(profile,entry,true,async args=>({
    messages:args[1]==='message'?[quote, {...quote,messageId:'older',createTime:current.time-1800001}]:[response]
  }))
  assert.equal(read.current.quoteId,quote.messageId)
  assert.equal(read.history.length,1)
  assert(read.verified && read.gaps.length===0)
  assert.deepEqual(recentGroup(profile,'g1',{messages:[{...detail,text:'[加密消息，无法解码]'}]}),[])
})

test('keep a plain reply only if every attached resource belongs to a verified quote', () => {
  const resourceId='sample-image'
  const owner={...quote,content:'attachment '+resourceId,messageType:'image'}
  const link={...detail,messageType:'reply',content:detail.text,quotedMessage:{
    ...quote,messageId:'middle',quotedMessage:owner}}
  const params={'open-conversation-id':'g1','resource-id':resourceId,'message-id':'q'}
  const ref={resourceId,download:{arguments:params}}
  const check=(overrides:object)=>recentGroup(profile,'g1',{messages:[{...link,resourceRefs:[ref],...overrides}]})
  assert.equal(check({}).length,1)
  assert.equal(check({content:resourceId,text:resourceId}).length,0)
  assert.equal(check({quotedMessage:{...owner,conversationId:'g2'}}).length,0)
  assert.equal(check({resourceRefs:[ref,{resourceId}]}).length,0)
  assert.equal(check({resourceRefs:[{resourceId,download:{arguments:{...params,'message-id':detail.messageId}}}]}).length,0)
})

test('登记只读取指定单聊最后一条，使用稳定身份核实本人和原文关键词',async t=>{
  const {feed,calls}=fake(t)
  assert.deepEqual(await feed.confirmOutbound(profile.profile,'sample-peer','0007',['演示页','颜色筛选']),{
    corpId:'org',userId:'001',peerId:'sample-peer',topics:['演示页','颜色筛选'],
    outboundId:'0007',conversationId:'g1',sentAt:current.time
  })
  assert.equal(calls().length,3)
  assert.deepEqual(calls()[2],['chat','message','list','--open-dingtalk-id','sample-peer','--direction','older',
    '--limit','1','--profile','org:001','--format','json'])
  await assert.rejects(feed.confirmOutbound('other','sample-peer','0007',['演示页']),/AUTH/)
  await assert.rejects(feed.confirmOutbound(profile.profile,'sample-peer','open-task',['演示页']),/UNVERIFIED/)
  await assert.rejects(feed.confirmOutbound(profile.profile,'sample-peer','0007',['无关主题']),/UNVERIFIED/)
})

const notice:Outgoing = {
  sessionId:'sess_example', toolId:'tool_example', taskId:'ticket', kind:'group', destination:'g1', startedAt:current.time + 999
}
const confirmed = {
  corpId:'org', userId:'001', conversationId:'g1', outboundId:'sent', sentAt:current.time, selfId:'author'
}

test('出站按任务状态与详情核对群、单聊和同名成员，无显式账号时固定监听账号', async t => {
  const { feed, calls } = fake(t)
  assert.deepEqual(await feed.confirmSent(profile, notice), { ...confirmed, kind:'group' })
  const dm = { ...confirmed, kind:'direct', peerId:'sample-peer' }
  assert.deepEqual(await feed.confirmSent(profile, {
    ...notice, profile:profile.profile, kind:'open', destination:'sample-peer'
  }), dm)
  assert.deepEqual(await feed.confirmSent(profile, { ...notice, kind:'user', destination:'002' }), dm)
  assert.deepEqual(await feed.confirmSent(profile, { ...notice, kind:'user', destination:'unlisted' }),
    { ...confirmed, kind:'direct', peerUserId:'unlisted' })
  assert.equal(calls().filter(a => a[2] === 'query-send-status').length, 4)
  assert.equal(calls().filter(a => a[1] === '+messages-mget' && a[3] === 'sent').length, 4)
  for (const a of calls()) {
    if (a[0] !== 'profile') assert.deepEqual(a.slice(-4), ['--profile',profile.profile,'--format','json'])
    assert.ok(!a.includes('send') && !a.includes('list-all'))
  }
})

test('出站拒绝账号、时间、群、对端及作者不一致的回执，终态失败不重试', async t => {
  const { feed, calls } = fake(t)
  const check=(patch: Partial<Outgoing>) => feed.confirmSent(profile, { ...notice, ...patch })
  await assert.rejects(check({ profile:'org:002' }), /AUTH/)
  await assert.rejects(check({ taskId:'one,two' }), /INVALID/)
  await assert.rejects(check({ startedAt:NaN }), /INVALID/)
  await assert.rejects(check({ destination:'else' }), /UNVERIFIED|MISMATCH/)
  await assert.rejects(check({ destination:'dm1',taskId:'dm-as-group' }), /MISMATCH/)
  await assert.rejects(check({ kind:'open',destination:'author' }), /MISMATCH/)
  await assert.rejects(check({ kind:'user',destination:profile.userId }), /MISMATCH/)
  await assert.rejects(check({ kind:'open', destination:'else' }), /UNVERIFIED|MISMATCH/)
  await assert.rejects(check({ kind:'user', destination:'unknown' }), /UNVERIFIED|AUTH|MISMATCH/)
  await assert.rejects(check({ kind:'user', destination:'not-direct' }), /UNVERIFIED|MISMATCH/)
  await assert.rejects(check({ startedAt:current.time + 1000 }), /UNVERIFIED|MISMATCH/)
  await assert.rejects(check({ taskId:'foreign' }), /UNVERIFIED|MISMATCH/)
  await assert.rejects(check({ taskId:'failed' }), /UNVERIFIED/)
  assert.equal(calls().filter(a => a.includes('failed')).length, 1)
})

test('只对 PENDING 有限次重查原发送任务，不补发消息', async t => {
  const { feed, calls } = fake(t)
  assert.deepEqual(await feed.confirmSent(profile,{ ...notice, taskId:'pending' }), { ...confirmed, kind:'group' })
  await assert.rejects(feed.confirmSent(profile,{ ...notice, taskId:'forever' }), /UNVERIFIED/)
  assert.equal(calls().filter(a => a.includes('pending')).length, 2)
  assert.equal(calls().filter(a => a.includes('forever')).length, 3)
  assert.ok(calls().every(a => !a.includes('send')))
})

test('恢复群消息保持原来的事件类型，不能沿用单聊对富文本的放宽', async t => {
  const { feed } = fake(t)
  for (const rule of ['group','mention'] as const) {
    assert.equal((await feed.recover(profile, current, 'D01', rule)).rule, rule)
    const data = { messages:[{ ...detail, messageType:'richText', content:detail.text }] }
    await assert.rejects(recoverMessage(profile, current, 'D01', async () => data, rule), /UNVERIFIED/)
  }
})

const reply:Outgoing = {
  ...notice, reply:true, refSender:'dm-peer', refMessageId:'ref-dm', taskId:'reply-dm', destination:'dm1'
}

test('引用回复用实际会话类型区分单聊和群聊，定向核实被引者身份，仅绑定新消息', async t => {
  const { feed, calls } = fake(t)
  assert.deepEqual(await feed.confirmSent(profile, reply), {
    ...confirmed, conversationId:'dm1', outboundId:'out-reply-dm', kind:'direct', peerId:'dm-peer'
  })
  assert.deepEqual(await feed.confirmSent(profile, {...reply, destination:'g1', taskId:'reply-group',refMessageId:'ref-group'}), {
    ...confirmed, outboundId:'out-reply-group', kind:'group'
  })
  assert.deepEqual(await feed.confirmSent(profile, {
    ...reply, destination:'g1', taskId:'reply-self', refSender:'author',refMessageId:'ref-self'
  }), { ...confirmed, outboundId:'out-reply-self', kind:'group' })
  assert.ok(calls().every(a=>!a.includes('send') && !a.includes('reply') && !a.includes('重名')))
  assert.deepEqual(calls().filter(a=>a[1]==='+messages-mget').map(a=>a[3]),
    ['out-reply-dm','ref-dm','out-reply-group','ref-group','out-reply-self','ref-self'])
})

test('拒绝引用回执伪造、缺失、会话类型不明和单聊对端不符，未验证前禁止按引用者查询', async t => {
  const { feed, calls } = fake(t)
  const check=(change:Partial<Outgoing>)=>feed.confirmSent(profile,{...reply,...change})
  await assert.rejects(check({refSender:'a,b'}),/INVALID/)
  await assert.rejects(check({refMessageId:undefined}),/INVALID/)
  await assert.rejects(check({kind:'open'}),/INVALID/)
  await assert.rejects(check({reply:false}),/INVALID/)
  assert.deepEqual(calls(),[])
  await assert.rejects(check({destination:'other'}),/MISMATCH/)
  assert.ok(calls().every(a=>a[1]!=='+messages-mget'))
  await assert.rejects(check({refSender:'spoof'}),/UNVERIFIED|MISMATCH/)
  assert.ok(calls().every(a=>!a.includes('spoof')))
  await assert.rejects(check({refMessageId:'wrong'}),/UNVERIFIED|MISMATCH/)
  assert.ok(calls().every(a=>!a.includes('wrong')))
  await assert.rejects(check({taskId:'ticket',destination:'g1'}),/UNVERIFIED|MISMATCH/)
  await assert.rejects(check({taskId:'reply-unknown',refMessageId:'ref-unknown',destination:'unknown'}),/UNVERIFIED|MISMATCH/)
  await assert.rejects(check({taskId:'reply-dm-other',refMessageId:'ref-dm-other',refSender:'other'}),/UNVERIFIED|MISMATCH/)
  await assert.rejects(check({taskId:'reply-dm-self',refMessageId:'ref-dm-self',refSender:'author'}),/UNVERIFIED|MISMATCH/)
  await assert.rejects(check({taskId:'reply-dm-cross',refMessageId:'ref-dm-cross'}),/UNVERIFIED|MISMATCH/)
  await assert.rejects(feed.confirmSent(profile,{...notice,taskId:'reply-group'}),/UNVERIFIED|MISMATCH/)
})

test('出站拒绝与本人标识冲突的消息和意外的引用',async()=>{
  const status={openConversationId:'g1',openMessageId:'sent'}
  for (const patch of [
    { isSelf:false }, { senderUserId:'foreign' }, { sender_user_id:'foreign' },
    { quotedMessage:quote }, { messageType:'reply' }, { quoted_message:{} }
  ]) {
    const message={...detail,senderId:'author',messageId:'sent',...patch}
    await assert.rejects(sentMessage(profile,status,'author',current.time,async()=>({messages:[message]})),/UNVERIFIED/)
  }
})
