/**
 * The binding router: an event goes straight to the working session that
 * follows its object, or that took its thread within the last hours;
 * anything else goes to the main session, whose frame asks it to recall
 * the matching session itself. No model is asked on the way.
 * All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BindingRouter, INBOUND_TRUST_RULE_MAIN, UnifiedEventPipeline } from '../src/index.js'
import type { TopicCandidate } from '../src/index.js'
import { event, fakeKernel, MIN, T0 } from './support/kernel.js'

const WORK = 'sess-work'
const OTHER = 'sess-other'
const MAIN = 'sess-main'
const NOW = T0 + MIN

function candidate(overrides: Partial<TopicCandidate> = {}): TopicCandidate {
  return {
    sessionId: WORK,
    title: '结账页折扣计算',
    excerpts: ['结账页折扣计算：优惠券按比例分摊'],
    anchors: ['acme/checkout!42'],
    bindings: [
      { kind: 'merge_request', connector: 'gitlab', key: 'acme/checkout!42', summary: 'Add checkout discount', state: 'open' },
      { kind: 'outbound_message', connector: 'dingtalk', key: 'mid-out-0001', peer: 'Alice', summary: '演示定在周四', threadId: 'cid-o2o-alice', state: 'open' },
    ],
    expectations: [],
    routable: true,
    updatedAt: T0,
    ...overrides,
  }
}

function setup(candidates: TopicCandidate[] | Error, now = () => NOW) {
  const kernel = fakeKernel({ now })
  const router = new BindingRouter({
    candidates: async () => { if (candidates instanceof Error) throw candidates; return candidates },
    now,
  })
  const pipeline = new UnifiedEventPipeline({ ports: kernel.ports, router, mainSession: async () => MAIN })
  return { kernel, pipeline }
}

const pipelineGreen = () => event({
  id: 'pipeline:501:7001:success', connector: 'gitlab', tool: 'glab', eventType: 'mr_pipeline',
  summary: 'GitLab pipeline passed · acme/checkout!42',
  coordinates: { reference: 'acme/checkout!42', projectPath: 'acme/checkout', mrIid: 42 },
  thread: { id: 'acme/checkout!42', kind: 'mr' },
})

const issueNotice = () => event({
  id: 'inbox:issue-1', connector: 'multica', tool: 'multica', eventType: 'multica_inbox', summary: 'WEI-1974 · 1 notice · 返工已推送',
  coordinates: { issueId: 'issue-0001', identifier: 'WEI-1974' }, thread: { id: 'issue-0001', kind: 'issue', title: 'WEI-1974' },
})

const groupReply = () => event({ id: 'mid-in-0002', summary: '演示改到周五可以吗？', thread: { id: 'cid-group-1', kind: 'group' } })

test('an event of an object that a working session follows is delivered to that session; no model is asked', async t => {
  const { kernel, pipeline } = setup([candidate()])
  t.after(() => pipeline.stop())
  assert.equal(await pipeline.ingest(pipelineGreen()), 'processed')
  assert.deepEqual(kernel.delivered.map(item => item.sessionId), [WORK])
  assert.match(kernel.delivered[0]!.payload.text, /Delivered to: this working session\. Evidence for the match: "the session follows acme\/checkout!42"\./)
  // A session that follows the same object later is the one updated most recently.
  const newer = candidate({ sessionId: OTHER, bindings: [{ kind: 'merge_request', connector: 'gitlab', key: 'acme/checkout!42', state: 'open' }], updatedAt: T0 + 30_000 })
  const second = setup([candidate(), newer])
  t.after(() => second.pipeline.stop())
  await second.pipeline.ingest(pipelineGreen())
  assert.deepEqual(second.kernel.delivered.map(item => item.sessionId), [OTHER])
})

test('an event of a thread that a working session took within the last hours continues there; an old route does not', async t => {
  const took = candidate({ bindings: [], recentThreads: { 'route:dingtalk:cid-group-1': T0 } })
  const { kernel, pipeline } = setup([took])
  t.after(() => pipeline.stop())
  await pipeline.ingest(groupReply())
  assert.deepEqual(kernel.delivered.map(item => item.sessionId), [WORK])
  assert.match(kernel.delivered[0]!.payload.text, /Evidence for the match: "this session took this thread within the last hours"\./)
  const stale = setup([candidate({ bindings: [], recentThreads: { 'route:dingtalk:cid-group-1': T0 - 5 * 3_600_000 } })])
  t.after(() => stale.pipeline.stop())
  await stale.pipeline.ingest(groupReply())
  assert.deepEqual(stale.kernel.delivered.map(item => item.sessionId), [MAIN])
})

test('a one-to-one thread stays with the session that took it for a day; a group thread or an older route does not', async t => {
  const HOUR = 3_600_000
  const dmReply = (at: number) => event({ id: 'mid-in-0003', summary: '那先就这样', timestamp: at - MIN, thread: { id: 'cid-o2o-alice', kind: 'dm' } })
  // Twenty hours after the session took the chat (the evening before), the chat continues there.
  const nextMorning = setup([candidate({ bindings: [], recentThreads: { 'route:dingtalk:cid-o2o-alice': T0 } })], () => T0 + 20 * HOUR)
  t.after(() => nextMorning.pipeline.stop())
  await nextMorning.pipeline.ingest(dmReply(T0 + 20 * HOUR))
  assert.deepEqual(nextMorning.kernel.delivered.map(item => item.sessionId), [WORK])
  assert.match(nextMorning.kernel.delivered[0]!.payload.text, /Evidence for the match: "this session took this thread within the last day"\./)
  // Thirty hours later the route has lapsed: the main session recalls.
  const stale = setup([candidate({ bindings: [], recentThreads: { 'route:dingtalk:cid-o2o-alice': T0 } })], () => T0 + 30 * HOUR)
  t.after(() => stale.pipeline.stop())
  await stale.pipeline.ingest(dmReply(T0 + 30 * HOUR))
  assert.deepEqual(stale.kernel.delivered.map(item => item.sessionId), [MAIN])
  // A group thread keeps the short window.
  const groupLate = setup([candidate({ bindings: [], recentThreads: { 'route:dingtalk:cid-group-1': T0 } })], () => T0 + 5 * HOUR)
  t.after(() => groupLate.pipeline.stop())
  await groupLate.pipeline.ingest(event({ id: 'mid-in-0004', summary: '演示改到周五可以吗？', timestamp: T0 + 5 * HOUR - MIN, thread: { id: 'cid-group-1', kind: 'group' } }))
  assert.deepEqual(groupLate.kernel.delivered.map(item => item.sessionId), [MAIN])
})

test('an event nothing is bound to goes to the main session with the recall instruction and the thread in its origin block', async t => {
  const { kernel, pipeline } = setup([candidate()])
  t.after(() => pipeline.stop())
  await pipeline.ingest(issueNotice())
  assert.deepEqual(kernel.delivered.map(item => item.sessionId), [MAIN])
  const text = kernel.delivered[0]!.payload.text
  const lines = text.split('\n')
  // The instructions end with the recall, right before the messages, and the trust rule of this frame carves the hand-over out of its write rule.
  assert.deepEqual(lines.slice(1, 2), ['Delivered to: the Vega main session (no working session is bound to this thread).'])
  assert.equal(lines[3], INBOUND_TRUST_RULE_MAIN)
  assert.match(lines[4]!, /^Recall: no working session follows this object yet\./)
  assert.deepEqual(lines.slice(5, 7), ['', '--- MESSAGES (1, newest event last) ---'])
  assert.match(text, /Recall: no working session follows this object yet\. .*vega_topics.*vega_session_read.*vega_forward/s)
  // The thread is machine coordinates too: the frame names it, so the turn it wakes can bind the object to the session Vega picks.
  const origin = text.split('\n').find(line => line.startsWith('{"connector"'))
  assert.deepEqual(JSON.parse(origin!).thread, { id: 'issue-0001', kind: 'issue', title: 'WEI-1974' })
  assert.equal(kernel.delivered[0]!.payload.meta?.threadId, 'issue-0001')
})

test('a session that follows the object receives its events even when it has been idle for days, and a failing index sends everything to the main session', async t => {
  // The binding is the owner's choice and expires on its own; the activity window is for thread continuity only.
  const idle = candidate({ routable: false, updatedAt: T0 - 5 * 3_600_000 })
  const { kernel, pipeline } = setup([idle])
  t.after(() => pipeline.stop())
  await pipeline.ingest(pipelineGreen())
  assert.deepEqual(kernel.delivered.map(item => item.sessionId), [WORK])
  const broken = setup(new Error('INDEX_DOWN'))
  t.after(() => broken.pipeline.stop())
  assert.equal(await broken.pipeline.ingest(pipelineGreen()), 'processed')
  assert.deepEqual(broken.kernel.delivered.map(item => [item.sessionId, item.outcome]), [[MAIN, 'accepted']])
})
