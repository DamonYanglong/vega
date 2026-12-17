import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { DemoFeed, DemoHost, example } from '../src/demo.js'
import { activate, deactivate, Inbox } from '../src/entry.js'
import type { Relay } from '../src/relay.js'
import { Store } from '../src/store.js'
import type { Feed, Group, Profile } from '../src/types.js'

type Args = Record<string, unknown>
type Snapshot = ReturnType<Relay['snapshot']> & { mode: string; accounts: Profile[] }
const { profile: account, groups } = example()
const profile = account.profile
const selection = { profile, groups: ['orchard'], direct: false, mentions: false }
const approval = { selected: [], policy: true, sessionId: '  fixed-session  ' }

// Exercise the same action boundary as the view, without installing a plugin
// or invoking a DWS executable, Keychain, real host grant or model.
function fixture(t: TestContext, previewOnly = false) {
  const feed: Feed = new DemoFeed()
  const host = new DemoHost()
  const store = new Store(':memory:', randomBytes(32))
  const inbox = new Inbox(() => ({ feed, host, store, previewOnly }))
  t.after(async () => {
    try { await inbox.close() } finally { store.close() }
  })
  const call = (action: string, args: Args = {}) => inbox.handle({ action, ...args })
  async function state(action = 'state', args: Args = {}) {
    const result = await call(action, args)
    assert.equal(result.fault, undefined, action)
    return result as Snapshot
  }
  async function fault(code: string, action: string, args?: Args) {
    assert.deepEqual(await call(action, args), { fault: code }, action)
  }
  async function start() {
    await state('connect')
    assert.deepEqual(await call('search', { profile, query: '春季' }), { groups: [groups[0]] })
    await state('start', selection)
    await tick()
    return (await state()).current!.id
  }
  return { feed, host, store, inbox, call, state, fault, start }
}

test('inbox selects one group, previews chosen context and writes exactly once after confirmation', async t => {
  const { state, call, fault, host } = fixture(t)
  assert.equal((await state()).mode, 'welcome')
  const connected = await state('connect')
  assert.equal(connected.mode, 'live')
  assert.equal(connected.running, false)
  assert.deepEqual(connected.accounts, [account])
  assert.deepEqual(await call('search', { profile, query: '春季' }), { groups: [groups[0]] })
  await state('start', selection)
  await tick()
  const inbox = await state()
  assert.deepEqual(inbox.queue.map(row => row.conversationId), ['orchard', 'orchard'])
  assert.deepEqual(inbox.statuses, [{ state: 'ready', groupId: 'orchard' }])
  assert.equal(inbox.duplicates, 1)
  assert(inbox.revision > connected.revision)
  assert.deepEqual(await call('version'), { revision: inbox.revision })
  const { id, verified, message, history } = inbox.current!
  assert(verified)
  assert.deepEqual(history, [])
  await fault('AUTH', 'preview', { id, selected: [] })
  await fault('STALE', 'preview', { id, ...approval, selected: ['earlier'] })
  const full = (await state('history', { id, enabled: true })).current!
  assert.deepEqual(full.history.map(m => m.messageId), ['earlier'])
  const preview = { id, ...approval, selected: ['earlier'] }
  const draft = (await state('preview', preview)).current!.draft!
  assert.equal(draft.target.sessionId, 'fixed-session')
  assert(draft.prompt.includes(message.text) && draft.prompt.includes(full.history[0].text))
  assert(!draft.prompt.includes(message.sender))
  await fault('INVALID', 'send', { id, token: draft.token, confirm: 'true' })
  await state('cancel', { id })
  await fault('STALE', 'send', { id, token: draft.token, confirm: true })
  assert.equal(host.calls.length, 0)
  const { token, prompt } = (await state('preview', preview)).current!.draft!
  const confirm = { id, token, confirm: true }
  const sent = await state('send', confirm)
  assert.equal(sent.results[0].outcome, 'completed')
  assert.equal(sent.current?.binding?.sessionId, 'fixed-session')
  await fault('STALE', 'send', confirm)
  assert.deepEqual(host.calls, [{ sessionId: 'fixed-session', prompt }])
  const next = sent.current!.id
  assert(sent.current?.historyOn && !sent.current.readWithHistory)
  assert((await state('read', { id: next })).current?.readWithHistory)
  await fault('INVALID', 'unbind', { id: next })
  assert.equal((await state('unbind', { id: next, confirm: true })).current?.binding, undefined)
  assert.equal((await state('ignore', { id: next })).queue.length, 0)
  await fault('BLOCKED', 'clear', { confirm: true })
  assert.equal((await state('pause')).running, false)
  await fault('BLOCKED', 'clear')
  assert.equal((await state('clear', { confirm: true })).mode, 'welcome')
  await fault('NOT_READY', 'read', { id })
})

test('inbox rejects forged group choices, ambiguous identities and malformed UI requests', async t => {
  const { state, call, fault, feed, host, inbox } = fixture(t)
  await fault('NOT_READY', 'search', { profile, query: 'x' })
  assert.deepEqual(await inbox.handle({ action: [] }), { fault: 'INVALID' })
  const other = { ...account, profile: 'other:reader', corpId: 'other' }
  feed.profiles = async () => [account, other, other]
  await state('connect')
  await fault('AUTH', 'search', { profile: other.profile, query: '' })
  await fault('AUTH', 'start', { ...selection, profile: 'unlisted' })
  await fault('STALE', 'start', selection)
  await call('search', { profile, query: '春季' })
  await fault('STALE', 'start', { ...selection, groups: ['studio'] })
  await fault('SCOPE', 'start', { ...selection, groups: [] })
  await fault('INVALID', 'start', { ...selection, groups: ['orchard', 'orchard'] })
  await fault('INVALID', 'start', { ...selection, direct: 'true' })
  await fault('INVALID', 'search', { profile, query: 'x'.repeat(4097) })
  await fault('INVALID', 'other')
  assert.equal((await state()).running, false)
  await state('start', selection)
  await fault('BUSY', 'connect')
  await fault('BUSY', 'demo')
  await fault('BUSY', 'search', { profile, query: 'x' })
  await fault('INVALID', 'history', { enabled: 'true' })
  assert.equal(host.calls.length, 0)
})

test('inbox drops late search results and does not leak provider errors', async t => {
  const { state, call, fault, feed } = fixture(t)
  await state('connect')
  feed.search = async () => { throw new Error('untrusted provider text') }
  await fault('INTERNAL', 'search', { profile, query: '春季' })
  let complete!: (groups: Group[]) => void
  feed.search = () => new Promise(resolve => { complete = resolve })
  const stale = call('search', { profile, query: '春季' })
  await state('start', { ...selection, groups: [], direct: true })
  complete(groups)
  assert.deepEqual(await stale, { fault: 'STALE' })
  await state('pause')
  await fault('STALE', 'start', selection)
})

test('inbox serializes connection changes and restores saved groups only for their owner', async t => {
  const { state, call, fault, feed, store } = fixture(t)
  store.setConfig(example())
  let finish!: (profiles: Profile[]) => void
  const profiles = new Promise<Profile[]>(resolve => { finish = resolve })
  feed.profiles = () => profiles
  const connection = call('connect')
  await fault('BUSY', 'start', selection)
  await fault('BUSY', 'clear', { confirm: true })
  await fault('NOT_READY', 'search', { profile, query: '春季' })
  const other = { ...account, profile: 'other:reader', corpId: 'other' }
  finish([account, other])
  assert.equal((await connection).mode, 'live')
  await fault('STALE', 'start', { ...selection, profile: other.profile })
  const resumed = await state('start', { ...selection, keepHistory: true })
  assert.deepEqual(resumed.config?.groups, [groups[0]])
  assert.deepEqual(resumed.config?.historyFor, ['orchard'])
})

test('inbox keeps history consent only when requested and invalidates drafts on pause', async t => {
  const { state, fault, start, host, store } = fixture(t)
  const id = await start()
  await state('history', { id, enabled: true })
  const token = (await state('preview', { id, ...approval })).current!.draft!.token
  assert.deepEqual((await state('pause')).queue, [])
  await state('start', { ...selection, keepHistory: true })
  await tick()
  const fresh = (await state()).current!
  assert.notEqual(fresh.id, id)
  assert(fresh.historyOn && fresh.history.length === 1)
  await fault('STALE', 'send', { id: fresh.id, token, confirm: true })
  await state('pause')
  await state('start', selection)
  assert.deepEqual(store.getConfig<{historyFor: string[]}>()?.historyFor, [])
  assert.equal(host.calls.length, 0)
})

test('inbox requires reconfirmation after rejection and manual review of uncertain admission', async t => {
  const { start, state, fault, host } = fixture(t)
  const id = await start()
  const send = async () => {
    const draft = (await state('preview', { id, ...approval })).current!.draft!
    return state('send', { id, confirm: true, token: draft.token })
  }
  host.send = async () => ({ admission: 'rejected', delivery: 'none' })
  assert.equal((await send()).current?.error, 'REJECTED')
  const fresh = await state('reopen', { id })
  assert(fresh.current?.verified && !fresh.current.draft)
  host.send = async () => { throw new Error('untrusted upstream data') }
  const lost = await send()
  assert.equal(lost.pending.length, 1)
  await fault('BLOCKED', 'preview', { id: lost.current!.id, ...approval })
  const attempt = lost.pending[0].id
  const decision = { attempt, decision: 'received', confirm: true }
  await fault('BLOCKED', 'resolve', { ...decision, confirm: false })
  await fault('AUTH', 'resolve', { ...decision, attempt: 'forged' })
  await fault('INVALID', 'resolve', { ...decision, decision: 'retry' })
  await state('pause')
  await fault('BLOCKED', 'clear', { confirm: true })
  assert.deepEqual((await state('resolve', decision)).pending, [])
  await fault('AUTH', 'resolve', decision)
})

test('inbox permits reading in preview-only mode without requesting any host permission', async t => {
  const { start, host, state, fault, inbox } = fixture(t, true)
  let grants = 0
  host.grant = async () => { grants++; return true }
  const id = await start()
  const result = await state('read', { id })
  assert(result.previewOnly && result.current?.verified)
  await fault('KEYCHAIN', 'preview', { id, ...approval })
  assert.equal(grants, 0)
  await inbox.close()
  await fault('OFFLINE', 'state')
})

test('extension registers only the inbox view tool and can run the bundled offline demo', async t => {
  let open!: () => Promise<void>
  let run!: (args: Args) => Promise<Args>
  const opened: string[] = []
  const counts: (number | null)[] = []
  t.after(deactivate)
  activate({
    extension: { dataPath: '' },
    slots: { update(id, patch) {
      assert.equal(id, 'messages')
      assert.deepEqual(Object.keys(patch), ['badge'])
      counts.push(patch.badge)
    } },
    commands: { register(id, command) { assert.equal(id, 'inbox'); open = command } },
    views: {
      register(id, definition) {
        assert.equal(id, 'inbox')
        const view = definition as { entry: string; tools: { inbox: { run: typeof run } } }
        assert.equal(view.entry, 'inbox.html')
        assert.deepEqual(Object.keys(view.tools), ['inbox'])
        run = view.tools.inbox.run
      },
      async open(id) { opened.push(id) }
    }
  })
  await open()
  assert.deepEqual(opened, ['inbox'])
  assert.equal((await run({ action: 'state' })).mode, 'welcome')
  assert.equal((await run({ action: 'demo' })).mode, 'demo')
  await tick()
  const demo = await run({ action: 'state' }) as Snapshot
  assert.equal(demo.queue.length, 3)
  assert.equal(demo.duplicates, 1)
  assert.deepEqual(counts, [1, 2, 3])
  await deactivate()
  assert.equal(counts.at(-1), null)
  assert.deepEqual(await run({ action: 'version' }), { fault: 'OFFLINE' })
})

test('failed profile read closes the store and returns to a blank inbox', async t => {
  const { feed, store, fault, state } = fixture(t)
  feed.profiles = async () => { throw Error('private upstream output') }
  await fault('INTERNAL', 'connect')
  assert.equal((await state()).mode, 'welcome')
  assert.throws(() => store.getConfig())
})

test('only the selected group can be read once, and original names require explicit selection',async t=>{
  const {state,start,feed,fault}=fixture(t)
  let reads=0
  feed.recent=async (p,group)=>{
    reads++
    return [{corpId:p.corpId,userId:p.userId,conversationId:group,messageId:'new',
      sender:'示例用户',text:'虚构对话',rule:'group',time:Date.now(),fromRecent:true}]
  }
  const id=await start()
  await fault('SCOPE','recent',{group:'studio'})
  const recent=await state('recent',{group:'orchard'})
  assert.equal(reads,1)
  assert.equal(recent.queue.length,3)
  assert.equal(recent.queue.at(-1)?.fromRecent,true)
  await state('history',{id,enabled:true})
  const draft=(await state('preview',{id, ...approval, names:true,selected:['earlier']})).current!.draft!
  assert(draft.prompt.includes('小夏') && draft.prompt.includes('林禾'))
  await state('cancel',{id})
  const next=(await state('preview',{id, ...approval, selected:['earlier']})).current!.draft!
  assert(!next.prompt.includes('小夏') && !next.prompt.includes('林禾'))
  await state('pause')
  await fault('SCOPE','recent',{group:'orchard'})
})

test('自动回投必须显式选择直转，禁止手填目标，不得绕过同意或抢占原等待',async t=>{
  const {state,fault}=fixture(t)
  await state('connect')
  const auto={profile,groups:[],direct:true,mentions:true,autoReturn:true}
  await fault('BLOCKED','start',auto)
  await fault('INVALID','start',{...auto,autoReturn:'true'})
  await fault('AUTH','start',{...auto,forward:true})
  const ok={...auto,forward:true,consent:true,policy:true}
  await fault('BLOCKED','start',{...ok,origin:'fake'})
  await fault('BLOCKED','start',{...ok,sessionId:'fake'})
  await fault('UNSUPPORTED','start',ok)
})
test('收件箱仅展示当前账号的映射，解除需要二次确认，不能指定任意目标', async t=>{
  const {state,fault,store}=fixture(t)
  await state('connect')
  const sent={corpId:account.corpId,userId:account.userId,conversationId:'group',kind:'group' as const,
    sentAt:Date.now(),selfId:'self',outboundId:'out1'}
  const origin={sessionId:'sess_demo',projectId:'demo',workspace:'/fiction/a'}
  store.recordSend(sent,origin)
  store.recordSend({...sent,userId:'other'},origin)
  await state('start',{profile,groups:[],direct:true,mentions:false})
  const {routes}=await state('pause')
  assert.equal(routes.length,1)
  assert.equal(routes[0].sessionId,origin.sessionId)
  assert(!JSON.stringify(routes).includes('out1'))
  await fault('AUTH','endReturn',{route:routes[0].id})
  await fault('AUTH','endReturn',{route:store.returns()[1].id,confirm:true})
  const ended=await state('endReturn',{route:routes[0].id,confirm:true})
  assert.deepEqual(ended.routes,[])
})
