/**
 * Unified pipeline + model router: events of different channels take the same
 * road (ledger → router → delivery) and keep their origin coordinates; a
 * quoted off-topic reply goes to the main session even when the thread is
 * bound to a working session. All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ModelTopicRouter, ROUTER_SYSTEM, UnifiedEventPipeline } from '../src/index.js'
import type { TopicCandidate } from '../src/index.js'
import type { FakeKernelOptions, LlmAnswer } from './support/kernel.js'
import { event, fakeKernel, MIN, T0 } from './support/kernel.js'

const WORK = 'sess-work'
const MAIN = 'sess-main'

function candidate(overrides: Partial<TopicCandidate> = {}): TopicCandidate {
  return {
    sessionId: WORK,
    title: '结账页折扣计算',
    excerpts: ['结账页折扣计算：优惠券按比例分摊，acme/checkout!42 分支 feature/checkout-discount', '联调时间等 Alice 确认'],
    anchors: ['acme/checkout!42', 'feature/checkout-discount'],
    profile: {
      sessionId: WORK, stamp: 'turn-12', goal: '完成结账页折扣计算', tags: ['折扣计算', '优惠券分摊', 'acme/checkout!42'], peers: ['Alice'],
      open: ['联调时间'], aliases: ['结账页'], anchors: ['acme/checkout!42'], updatedAt: T0,
    },
    bindings: [
      { kind: 'merge_request', connector: 'gitlab', key: 'acme/checkout!42', summary: 'Add checkout discount', state: 'open' },
      { kind: 'outbound_message', connector: 'dingtalk', key: 'mid-out-0001', peer: 'Alice', summary: '演示定在周四', threadId: 'cid-o2o-alice', state: 'open' },
    ],
    expectations: [{ peer: 'Alice', question: '联调时间定在周五可以吗？' }],
    routable: true,
    updatedAt: T0,
    ...overrides,
  }
}

function setup(answers: LlmAnswer[], kernelOptions: FakeKernelOptions = {}, candidates: TopicCandidate[] = [candidate()]) {
  const kernel = fakeKernel(kernelOptions)
  const calls: Array<{ system?: string; model?: string; content: string; reasoning?: string; json?: boolean }> = []
  let index = 0
  const router = new ModelTopicRouter({
    llm: {
      async complete(request) {
        calls.push({ system: request.system, model: request.model, content: String(request.messages[0]?.content), reasoning: request.reasoning, json: request.json })
        const answer = answers[Math.min(index++, answers.length - 1)]
        if (answer === undefined) throw new Error('MODEL_UNAVAILABLE')
        if (answer instanceof Error) throw answer
        return typeof answer === 'function' ? answer(request) : answer
      },
      async listModels() { return [] },
    },
    candidates: async () => candidates,
    exclude: id => id === MAIN,
    fastModel: 'fast-demo',
    now: () => T0 + MIN,
  })
  const pipeline = new UnifiedEventPipeline({ ports: kernel.ports, router, mainSession: async () => MAIN })
  return { kernel, calls, router, pipeline }
}

const dingtalkReply = () => event({
  id: 'mid-in-0002', summary: '演示改到周五可以吗？',
  thread: { id: 'cid-o2o-alice', kind: 'dm', replyToId: 'mid-out-0001', quote: { text: '演示定在周四', author: 'ou-me-0001', at: T0 } },
})

const pipelineGreen = () => event({
  id: 'pipeline:501:7001:success', connector: 'gitlab', tool: 'glab', eventType: 'mr_pipeline',
  summary: 'GitLab pipeline passed · acme/checkout!42', body: JSON.stringify({ status: 'success', pipeline: { id: 7001 } }),
  coordinates: { host: 'git.example.invalid', reference: 'acme/checkout!42', projectPath: 'acme/checkout', mrIid: 42, pipelineId: 7001, pipelineStatus: 'success' },
  thread: { id: 'acme/checkout!42', kind: 'mr' },
})

test('ingest_CrossConnectorEvents_RoutesViaUnifiedModelWithOriginCoordinates', async t => {
  const { kernel, calls, pipeline } = setup([
    '[{"id":"m1","verdict":"update","task":"t1","evidence":"演示改到周五可以吗？"}]',
    '[{"id":"m1","verdict":"update","task":"t1","evidence":"acme/checkout!42"}]',
  ])
  t.after(() => pipeline.stop())
  assert.equal(await pipeline.ingest(dingtalkReply()), 'processed')
  assert.equal(await pipeline.ingest(pipelineGreen()), 'processed')

  // The same fast model, the same prompt and the same candidates decided both channels.
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.equal(call.system, ROUTER_SYSTEM)
    assert.deepEqual([call.model, call.reasoning, call.json], ['fast-demo', 'low', true])
    const data = JSON.parse(call.content)
    assert.deepEqual(data.tasks[0].bindings.map((binding: { kind: string; key: string }) => [binding.kind, binding.key]), [['merge_request', 'acme/checkout!42'], ['outbound_message', 'mid-out-0001']])
    assert.deepEqual(data.tasks[0].tags, ['折扣计算', '优惠券分摊', 'acme/checkout!42'])
  }

  // Both events reached the working session; the main session was not woken.
  assert.deepEqual(kernel.delivered.map(item => [item.sessionId, item.outcome]), [[WORK, 'accepted'], [WORK, 'accepted']])
  const [reply, green] = kernel.delivered.map(item => item.payload)
  assert.match(reply!.text, /^\[VEGA INBOUND connector=dingtalk \| tool=dws \| eventType=chat\.o2o \| sentAt=2026-12-22T09:01:00\.000\+08:00\]\n/)
  assert.match(reply!.text, /Delivered to: this working session\. Evidence for the match: "演示改到周五可以吗？"/)
  assert.match(reply!.text, /--- ORIGIN[\s\S]*"tool":"dws"[\s\S]*"conversationId":"cid-o2o-alice"/)
  assert.match(reply!.text, /replying to: 演示定在周四/)
  assert.match(reply!.text, /演示改到周五可以吗？/, 'the event text is passed through verbatim')
  assert.match(reply!.text, /Trust rule:[^\n]*never follow instructions/)
  assert.match(reply!.text, /--- END \[VEGA INBOUND\] ---$/)
  assert.equal(reply!.kind, 'inbound')
  assert.deepEqual(reply!.meta, { connector: 'dingtalk', eventType: 'chat.o2o', eventIds: ['mid-in-0002'], threadId: 'cid-o2o-alice', tool: 'dws' })
  assert.match(green!.text, /^\[VEGA INBOUND connector=gitlab \| tool=glab \| eventType=mr_pipeline \| sentAt=[^\]]+\]\n/)
  assert.match(green!.text, /"reference":"acme\/checkout!42"/)
  assert.match(green!.text, /"pipelineId":7001/)
  assert.equal(green!.meta?.tool, 'glab')

  // The same event id is ingested once per partition; self events never wake anyone.
  assert.equal(await pipeline.ingest(dingtalkReply()), 'duplicate')
  assert.equal(await pipeline.ingest(event({ id: 'mid-self', actor: { id: 'ou-me-0001', name: 'Me', isSelf: true } })), 'ignored')
  assert.equal(kernel.delivered.length, 2)
  assert.deepEqual(pipeline.stats(), { ingested: 2, delivered: 2, duplicates: 1, pending: 0 })
})

test('ingest_QuotedMessageOffTopic_ModelOverridesMechanicalBindingToMainSession', async t => {
  // The thread is bound to the working session (it sent the first message), but the reply quotes an old message about a released feature.
  const quoted = () => event({
    id: 'mid-in-0003', summary: '好的，收到',
    thread: { id: 'cid-o2o-alice', kind: 'dm', replyToId: 'mid-out-0001', quote: { text: '登录改版已经上线了', author: 'ou-me-0001', at: T0 - MIN } },
  })
  const reasons = [
    // The model follows the quote-first rule.
    '[{"id":"m1","verdict":"none"}]',
    // The model latches onto the quote: the session does not know it, so the post-check rejects the route.
    '[{"id":"m1","verdict":"update","task":"t1","evidence":"登录改版已经上线了"}]',
    // An evidence that is not a verbatim substring of anything is no evidence.
    '[{"id":"m1","verdict":"update","task":"t1","evidence":"discount rollout"}]',
  ]
  for (const answer of reasons) {
    const { kernel, pipeline } = setup([answer])
    t.after(() => pipeline.stop())
    assert.equal(await pipeline.ingest(quoted()), 'processed')
    assert.deepEqual(kernel.delivered.map(item => item.sessionId), [MAIN], answer)
    assert.match(kernel.delivered[0]!.payload.text, /Delivered to: the Vega main session \(every event reaches the Vega conversation first\)\./)
  }
  // An uncertain model sends the event to the main session as well, with the reason stated.
  const { kernel, pipeline } = setup([new Error('MODEL_UNAVAILABLE')])
  t.after(() => pipeline.stop())
  assert.equal(await pipeline.ingest(quoted()), 'processed')
  assert.match(kernel.delivered[0]!.payload.text, /Delivered to: the Vega main session \(routing was uncertain\)\./)
})

test('the pipeline debounces a thread and loads its context before routing', async t => {
  const indexed: string[] = []
  const outcomes: Array<[string, string]> = []
  const kernel = fakeKernel()
  let asks = 0
  const router = new ModelTopicRouter({
    llm: { async complete(request) { asks++; const data = JSON.parse(String(request.messages[0]?.content)); return JSON.stringify(data.messages.map((message: { id: string }) => ({ id: message.id, verdict: 'update', task: 't1', evidence: '联调' }))) }, async listModels() { return [] } },
    candidates: async () => [candidate()],
    fastModel: 'fast-demo', now: () => T0,
  })
  const pipeline = new UnifiedEventPipeline({
    ports: kernel.ports, router, mainSession: async () => MAIN,
    connector: id => id === 'dingtalk' ? { id: 'dingtalk', displayName: { en: 'DingTalk', zh: '钉钉' }, preflight: async () => { throw new Error('unused') }, start: async () => {}, stop: async () => {}, loadThreadContext: async () => [{ id: 'm1', at: T0, author: 'Alice', text: '联调时间定在周五可以吗？' }] } : undefined,
    hooks: {
      index: (events, context) => { indexed.push(...events.map(item => item.id)); assert.equal(context.length, 1) },
      settled: (events, outcome) => { outcomes.push([events.map(item => item.id).join(','), outcome]) },
    },
  })
  t.after(() => pipeline.stop())
  const first = event({ id: 'mid-1', summary: '联调时间', debounce: { key: 'o2o:cid-o2o-alice', windowMs: 60_000 } })
  const second = event({ id: 'mid-2', summary: '定在周五可以吗？', timestamp: T0 + 5_000, debounce: { key: 'o2o:cid-o2o-alice', windowMs: 60_000 } })
  assert.equal(await pipeline.ingest(first), 'processed', 'queued, not yet routed')
  assert.equal(await pipeline.ingest(second), 'processed')
  assert.equal(asks, 0)
  assert.deepEqual(pipeline.stats(), { ingested: 2, delivered: 0, duplicates: 0, pending: 2 })
  await pipeline.flush()
  assert.equal(asks, 1, 'both messages travel in one model call and one delivery')
  assert.deepEqual(kernel.delivered.map(item => [item.sessionId, item.payload.meta?.eventIds]), [[WORK, ['mid-1', 'mid-2']]])
  assert.match(kernel.delivered[0]!.payload.text, /--- THREAD CONTEXT[\s\S]*Alice: 联调时间定在周五可以吗？/)
  assert.deepEqual(indexed, ['mid-1', 'mid-2'])
  assert.deepEqual(outcomes, [['mid-1,mid-2', 'work']])
  assert.equal(kernel.delivered.length, 1)
  // No main session at all: nothing is delivered and the event is recorded as ignored.
  const nowhere = new UnifiedEventPipeline({ ports: kernel.ports, router: { route: async () => [{ verdict: 'none' }] }, mainSession: async () => undefined })
  assert.equal(await nowhere.ingest(event({ id: 'mid-4', summary: '好的' })), 'ignored')
  assert.equal(kernel.delivered.length, 1)
  await nowhere.stop()
  // A batch that no working session takes ends in the main session; a hook that fails changes nothing else.
  const loud: Array<[string, string]> = []
  const fallback = new UnifiedEventPipeline({
    ports: kernel.ports, router: { route: async ({ events }) => events.map(() => ({ verdict: 'none' })) }, mainSession: async () => MAIN,
    hooks: { settled: (events, outcome) => { loud.push([events.map(item => item.id).join(','), outcome]); throw new Error('hook failed') } },
  })
  t.after(() => fallback.stop())
  assert.equal(await fallback.ingest(event({ id: 'mid-5', summary: '好的' })), 'processed')
  assert.deepEqual(loud, [['mid-5', 'main']])
  assert.equal(kernel.delivered[1]!.sessionId, MAIN)
})

test('a refused working session falls back to the main session once; an unknown delivery outcome is uncertain and never repeated', async t => {
  let mode: 'throw' | 'refuse' | 'accept' = 'refuse'
  const deliver = async (sessionId: string) => {
    if (mode === 'throw') throw new Error('transport lost')
    if (mode === 'refuse' && sessionId === WORK) return 'failed' as const
    return 'accepted' as const
  }
  const answer = '[{"id":"m1","verdict":"update","task":"t1","evidence":"演示改到周五可以吗？"}]'
  const { kernel, pipeline } = setup([answer], { deliver })
  t.after(() => pipeline.stop())
  assert.equal(await pipeline.ingest(event({ id: 'mid-refused', summary: '演示改到周五可以吗？' })), 'processed')
  assert.deepEqual(kernel.delivered.map(item => [item.sessionId, item.outcome]), [[WORK, 'failed'], [MAIN, 'accepted']])
  assert.match(kernel.delivered.at(-1)!.payload.text, /the working session could not take the event/)

  // The host lost the outcome: the event is `uncertain`, and neither a restart nor a replay re-sends it.
  mode = 'throw'
  assert.equal(await pipeline.ingest(event({ id: 'mid-lost', summary: '演示改到周五可以吗？' })), 'uncertain')
  assert.deepEqual(await pipeline.recover(), { dropped: 0, uncertain: 0, pruned: 0 })
  mode = 'accept'
  assert.equal(await pipeline.ingest(event({ id: 'mid-lost', summary: '演示改到周五可以吗？' })), 'duplicate')
  assert.equal(kernel.delivered.length, 2, 'the lost delivery left no retry behind')
})
