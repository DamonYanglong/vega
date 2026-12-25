/**
 * Topic index: candidates and cards built from sessions, turns, profile
 * cards, bindings and the threads the pipeline routed. Identifiers come
 * from the text and from the ids any MCP tool was given; credentials never
 * do. All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ModelTopicRouter, registerBinding, setBindingState, threadRouteKey, TopicIndex, TopicProfileStore, UnifiedEventPipeline, identifiersOf, mcpIdentifiers } from '../src/index.js'
import type { HarnessPorts, SessionBinding, SessionPort, ThreadRoute } from '../src/index.js'
import { event, fakeKernel, MIN, table, T0 } from './support/kernel.js'

const WORK = 'sess-work'
const DORMANT = 'sess-dormant'
const MAIN = 'sess-main'
const DAY = 24 * 3_600_000

function setup() {
  const kernel = fakeKernel()
  const sessions: SessionPort = {
    ...kernel.ports.sessions,
    list: async () => [
      { id: MAIN, title: 'Vega', cwd: '/work', updatedAt: T0 },
      { id: WORK, title: '结账页折扣计算', workspaceTitle: 'checkout', model: 'model-primary', cwd: '/work/checkout', updatedAt: T0 },
      { id: DORMANT, updatedAt: T0 - 3 * DAY },
      { id: 'sess-hidden', title: 'hidden', cwd: '/work', updatedAt: T0, hidden: true },
    ],
    readTurns: async sessionId => sessionId === WORK ? [
      { index: 0, role: 'user', text: '帮我把 acme/checkout!42 的折扣算好，需求 1100032_1', at: T0 - 5 * MIN },
      {
        index: 1, role: 'assistant', text: '折扣按行分摊；联调时间等 Alice 确认', at: T0 - 4 * MIN,
        toolCalls: [
          { name: 'mcp__demo__get_demand', input: { demandId: '1100032_1', token: 'secret-token-value' }, ok: true },
          { name: 'mcp__demo__get_issue', input: { issue_key: 'TEAM-128', note: 'a long free text that is not an identifier' }, ok: true },
          { name: 'mcp__demo__update_issue', input: { id: 'TEAM-999' }, ok: false },
        ],
      },
    ] : [],
  }
  const ports: Pick<HarnessPorts, 'storage' | 'sessions' | 'process' | 'now' | 'log'> = { ...kernel.ports, sessions }
  const profiles = new TopicProfileStore(table())
  return { kernel, ports, profiles, index: new TopicIndex({ ports, profiles, exclude: id => id === MAIN }) }
}

test('candidates carry excerpts, identifiers, waits and bindings of every visible working session', async () => {
  const { ports, profiles, index } = setup()
  await profiles.put({ sessionId: WORK, stamp: 'turn-2', goal: '完成结账页折扣计算', tags: ['折扣计算'], peers: ['Alice'], open: ['联调时间'], aliases: [], anchors: ['acme/checkout!42'], updatedAt: T0 })
  const bindings = await ports.storage.table<SessionBinding>('bindings')
  await registerBinding(bindings, WORK, { connector: 'dingtalk', partition: 'part-demo', kind: 'expectation', key: 'expect:1', peer: 'Alice', summary: '联调时间定在周五可以吗？' }, T0)
  await registerBinding(bindings, WORK, { connector: 'gitlab', partition: 'part-gitlab', kind: 'merge_request', key: 'acme/checkout!42', summary: 'Add checkout discount' }, T0)
  const expired = await registerBinding(bindings, WORK, { connector: 'multica', partition: 'part-multica', kind: 'issue', key: 'TEAM-128', summary: 'Expired wait' }, T0)
  await setBindingState(bindings, expired.binding.id, 'expired')
  const routes = await ports.storage.table<ThreadRoute>('thread_routes')
  await routes.put(threadRouteKey('dingtalk', 'cid-o2o-alice'), { sessionId: WORK, at: T0 - MIN })
  await routes.put(threadRouteKey('gitlab', 'acme/checkout!42'), { sessionId: WORK, at: T0 - 2 * DAY })

  const candidates = await index.candidates()
  assert.deepEqual(candidates.map(candidate => [candidate.sessionId, candidate.routable]), [[WORK, true], [DORMANT, false]], 'newest first; hidden and main sessions stay out')
  const work = candidates[0]!
  assert.equal(work.title, '结账页折扣计算')
  assert.deepEqual(work.excerpts, ['帮我把 acme/checkout!42 的折扣算好，需求 1100032_1', '折扣按行分摊；联调时间等 Alice 确认'])
  // Identifiers of the text and of the successful MCP calls; a failed call and a credential never contribute.
  assert.deepEqual(work.anchors, ['acme/checkout!42', '1100032_1', 'mcp:demo 1100032_1', 'mcp:demo TEAM-128'])
  assert.equal(work.profile?.goal, '完成结账页折扣计算')
  assert.deepEqual(work.bindings.map(binding => `${binding.kind} ${binding.key}`).sort(), ['expectation expect:1', 'merge_request acme/checkout!42'])
  assert.deepEqual(work.expectations, [{ peer: 'Alice', question: '联调时间定在周五可以吗？' }])
  assert.deepEqual(work.activeThread, { at: T0 - MIN }, 'the thread taken within the window counts, the old one does not')
  // A session without a title takes its first user line; one without turns keeps only its id.
  const untitled = new TopicIndex({ ports: { ...ports, sessions: { ...ports.sessions, list: async () => [{ id: 'sess-plain', updatedAt: T0 }], readTurns: async () => [{ index: 0, role: 'assistant', text: '先看配置' }, { index: 1, role: 'user', text: '帮忙看一下结账页的报错', at: T0 }] } } })
  assert.equal((await untitled.candidates())[0]?.title, '帮忙看一下结账页的报错')
  assert.equal((await new TopicIndex({ ports }).candidates()).find(candidate => candidate.sessionId === DORMANT)?.title, DORMANT)
})

test('cards list what vega_topics shows and an identifier is matched verbatim', async () => {
  const { ports, index } = setup()
  const bindings = await ports.storage.table<SessionBinding>('bindings')
  await registerBinding(bindings, DORMANT, { connector: 'gitlab', partition: 'part-gitlab', kind: 'merge_request', key: 'acme/billing!57', summary: 'Split reconciliation', peer: 'Bob' }, T0)
  const cards = await index.cards()
  assert.deepEqual(cards.map(card => [card.sessionId, card.active, card.workspaceTitle, card.model]), [[WORK, true, 'checkout', 'model-primary'], [DORMANT, false, undefined, undefined]])
  assert.deepEqual(cards[1]!.bindings.map(binding => [binding.kind, binding.key, binding.peer]), [['merge_request', 'acme/billing!57', 'Bob']])
  assert.deepEqual(cards[1]!.peers, ['Bob'])
  assert.deepEqual(TopicIndex.search(cards, 'acme/billing!57').map(card => card.sessionId), [DORMANT])
  assert.deepEqual(TopicIndex.search(cards, 'acme/billing').map(card => card.sessionId), [DORMANT])
  assert.deepEqual(TopicIndex.search(cards, '折扣').map(card => card.sessionId), [WORK])
  assert.equal(TopicIndex.search(cards, '').length, 2)
  assert.deepEqual(TopicIndex.search(cards, 'zzz-unknown-word'), [])
})

test('the pipeline records which working session took a thread and the index reads it back', async t => {
  const { kernel, ports, index } = setup()
  const router = new ModelTopicRouter({
    llm: { async complete() { return '[{"id":"m1","verdict":"update","task":"t1","evidence":"折扣按行分摊"}]' }, async listModels() { return [] } },
    candidates: () => index.candidates(), exclude: id => id === MAIN, fastModel: 'fast-demo', now: () => T0 + MIN,
  })
  const pipeline = new UnifiedEventPipeline({ ports, router, mainSession: async () => MAIN })
  t.after(() => pipeline.stop())
  const before = (await index.candidates())[0]
  assert.equal(before?.activeThread, undefined)
  const group = { id: 'cid-group-dev', kind: 'group' as const }
  assert.equal(await pipeline.ingest(event({ id: 'mid-1', summary: '折扣按行分摊的边界情况怎么处理？', body: '折扣按行分摊的边界情况怎么处理？', thread: group })), 'processed')
  assert.equal(kernel.delivered[0]?.sessionId, WORK)
  // The index now knows that this session took the thread, so its next message finds it again.
  assert.deepEqual((await index.candidates())[0]?.activeThread, { at: T0 })
  assert.equal((await (await ports.storage.table<ThreadRoute>('thread_routes')).entries()).map(([key]) => key)[0], threadRouteKey('dingtalk', 'cid-group-dev'))

  // A different thread from an unknown sender must never inherit activeThread continuity from cid-group-dev.
  const stranger = event({
    id: 'mid-2',
    summary: '联调时间定在周几？',
    body: '联调时间定在周几？',
    actor: { id: 'ou-mallory', name: 'Mallory', isSelf: false },
    thread: { id: 'cid-o2o-mallory', kind: 'dm' },
  })
  assert.equal(await pipeline.ingest(stranger), 'processed')
  assert.equal(kernel.delivered[1]?.sessionId, MAIN, 'a different thread from a stranger must fall back to the main session')
})

test('TopicIndex builds recall profile cards on demand, prunes deleted sessions and reopens a closed session after a new turn', async () => {
  const kernel = fakeKernel()
  let turnsCount = 2
  const prompts: string[] = []
  const llm = {
    async complete(req: { messages: Array<{ content: string }> }) {
      prompts.push(req.messages[0]?.content ?? '')
      return JSON.stringify({
        goal: '推进结账页优惠券分摊与联调（合成概括）',
        closed: true,
        tags: ['acme/checkout!42', '折扣按行分摊', '不存在的幻觉标签'],
        peers: ['Alice', 'Phantom'],
        aliases: ['优惠分摊改造'],
        open: ['等待周五联调窗口确认'],
      })
    },
    async listModels() { return [] },
  }
  let listedIds = [WORK, 'sess-gone']
  const sessions: SessionPort = {
    ...kernel.ports.sessions,
    list: async () => listedIds.map(id => ({ id, title: '结账页折扣计算', cwd: '/work/checkout', updatedAt: T0 - 3 * MIN })),
    readTurns: async sessionId => {
      if (sessionId !== WORK) return []
      const base = [
        { index: 0, role: 'user' as const, text: '帮我把 acme/checkout!42 的折扣算好', at: T0 - 5 * MIN },
        { index: 1, role: 'assistant' as const, text: '折扣按行分摊；联调时间等 Alice 确认', at: T0 - 4 * MIN },
      ]
      return turnsCount > 2 ? [...base, { index: 2, role: 'user' as const, text: '补一下满减叠加边界', at: T0 - MIN }] : base
    },
  }
  const ports = { ...kernel.ports, sessions, llm }
  const profiles = new TopicProfileStore(table())
  await profiles.put({ sessionId: 'sess-gone', stamp: 'old', goal: 'old', tags: [], peers: [], open: [], aliases: [], anchors: [], updatedAt: T0 - DAY })
  const index = new TopicIndex({ ports, profiles, fastModel: 'fast-demo', exclude: id => id === MAIN })

  listedIds = [WORK]
  await index.sweep()
  assert.equal(prompts.length, 1)
  assert.equal(await profiles.get('sess-gone'), undefined, 'cards of deleted sessions are pruned')
  const built = await profiles.get(WORK)
  assert.ok(built)
  assert.equal(built.goal, '推进结账页优惠券分摊与联调（合成概括）', 'synthesized goal does not have to be a literal substring')
  assert.deepEqual(built.tags, ['acme/checkout!42', '折扣按行分摊'], 'tags must be verbatim substrings')
  assert.deepEqual(built.peers, ['Alice'], 'peers must be verbatim substrings')
  assert.deepEqual(built.aliases, ['优惠分摊改造'])
  assert.deepEqual(built.open, ['等待周五联调窗口确认'])
  assert.equal(built.closed, true)

  // While the session stays at the closed stamp it is not routable; once a new turn arrives its stamp advances and it reopens.
  assert.equal((await index.candidates())[0]?.routable, false)
  turnsCount = 3
  assert.equal((await index.candidates())[0]?.routable, true)
})

test('identifier extraction keeps short ids and leaves credentials and free text alone', () => {
  assert.deepEqual(identifiersOf('需求 1100032_1，MR acme/checkout!42，单 TEAM-128，提交 12345678，分支 feature/checkout-discount'), ['1100032_1', 'acme/checkout!42', 'TEAM-128', '12345678', 'feature/checkout-discount'])
  assert.deepEqual(mcpIdentifiers('mcp__tickets__show', { ticket: 'ABC-1', ids: [7, 'ABC-2', 'has space'], api_key: 'AKIAIOSFODNN7EXAMPLE', query: 'select everything', comment: 'done' }), ['mcp:tickets ABC-1', 'mcp:tickets 7', 'mcp:tickets ABC-2'])
  assert.deepEqual(mcpIdentifiers('mcp__tickets__show', { id: 'x'.repeat(60) }), [])
  assert.deepEqual(mcpIdentifiers('read_file', { id: 'ABC-1' }), [], 'only MCP tools contribute their arguments')
  assert.deepEqual(mcpIdentifiers('mcp__tickets__show', 'ABC-1'), [])
})
