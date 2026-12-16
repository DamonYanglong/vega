import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Dws } from '../src/dws.js'
import { frames, plans } from '../src/dws/consume.js'
import { dwsEnv } from '../src/dws/environment.js'
import { eventMessage, readMessage } from '../src/dws/messages.js'
import type { Incoming, Status } from '../src/types.js'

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
function fake(t: TestContext, partial = false) {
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
if(args[0] === 'profile') write({profiles:[${JSON.stringify(profile)}, {profile:'corp',corpId:'other',userId:'x'}, {profile:'a:x',corpId:'a',userId:'x',status:'revoked'}]})
else if (flag('--profile') !== 'org:001') process.exit(2)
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
  if(!group) {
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
    calls: () => readFileSync(log,'utf8').trim().split('\n').map(s => JSON.parse(s) as string[]) }
}

async function until(condition: () => boolean) {
  const end = Date.now() + 5000
  while (!condition() && Date.now() < end) await sleep(15)
  assert.ok(condition(), 'fixture did not reach expected state')
}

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
