/**
 * `MulticaConnector` as an `EventConnector`: profile preflight, dispatch
 * outcomes, personal inbox notices, WebSocket hints and outbound sniffing.
 * All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ObservedToolExecution, SessionBindingInput, VegaEvent } from '@vega/core'
import { registerBinding } from '@vega/core'
import { MulticaConnector, issueBindingInput, toDispatchEvent, trackedOf } from '../../src/multica/connector.js'
import type { MulticaClient } from '../../src/multica/client.js'
import type { MulticaReceipt } from '../../src/multica/receipt.js'
import { fakeRuntime } from '../support/runtime.js'

const WS = '11111111-2222-4333-8444-555555555555'
const ISSUE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const OTHER_ISSUE = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
const AGENT = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
const OTHER_AGENT = '66666666-7777-4888-9999-cccccccccccc'
const ME = '99999999-8888-4777-8666-555555555555'
const RUN = 'cccccccc-dddd-4eee-8fff-000000000001'
const COMMENT = 'dddddddd-eeee-4fff-8000-111111111111'
const NOTICE = 'eeeeeeee-ffff-4000-8111-222222222222'
const NOTICE_TWIN = 'ffffffff-0000-4111-8222-333333333333'
const NOTICE_INFO = '12345678-1234-4123-8333-456789abcdef'
const NOTICE_LATER = '12345678-1234-4123-8333-456789abcdf0'
const PART = 'part-multica-demo'
/** 2026-12-20 09:00 Beijing, floored to the second like the server timestamps. */
const T0 = Date.UTC(2026, 11, 20, 1, 0, 0)
const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

const TRACKED: MulticaReceipt = { id: ISSUE, workspaceId: WS, assigneeId: AGENT, assigneeType: 'agent', identifier: 'DEMO-101', updatedAt: T0 - 30 * MIN, status: 'in_progress' }

interface Remote {
  issues: Record<string, unknown>
  runs: Record<string, unknown>
  comments: Record<string, unknown>
  inbox?: unknown[]
  current?: boolean
  ownIssue?: MulticaReceipt
  assignment?: MulticaReceipt
  subscribed: { signal: AbortSignal; onFrame: (raw: unknown) => void; onReady: () => void }[]
}

const issue = (overrides: Record<string, unknown> = {}) => ({
  id: ISSUE, workspace_id: WS, identifier: 'DEMO-101', title: 'Add offline mode', status: 'in_progress',
  assignee_type: 'agent', assignee_id: AGENT, created_at: iso(T0 - 2 * 60 * MIN), updated_at: iso(T0 - 30 * MIN), ...overrides,
})
const run = (overrides: Record<string, unknown> = {}) => ({
  id: RUN, issue_id: ISSUE, workspace_id: WS, status: 'failed', retry_pending: false, attempt: 3, max_attempts: 3,
  created_at: iso(T0 - 10 * MIN), completed_at: iso(T0 - 3 * MIN), error: 'exit code 1', ...overrides,
})
const comment = (overrides: Record<string, unknown> = {}) => ({
  id: COMMENT, issue_id: ISSUE, workspace_id: WS, content: 'please add tests', created_at: iso(T0 - 6 * MIN), author_name: 'Alice', ...overrides,
})
const notice = (overrides: Record<string, unknown> = {}) => ({
  id: NOTICE, issue_id: ISSUE, workspace_id: WS, recipient_type: 'member', recipient_id: ME, archived: false, read: false,
  created_at: iso(T0 + MIN), type: 'mentioned', severity: 'attention', title: 'Alice mentioned you', body: 'please take a look',
  issue_identifier: 'DEMO-101', issue_status: 'in_progress', details: { comment_id: COMMENT }, ...overrides,
})

function fakeClient(remote: Remote, partition = PART): MulticaClient & { calls: string[] } {
  const calls: string[] = []
  return {
    workspaceId: WS, partition, calls,
    current: async () => remote.current !== false,
    inbox: async () => { calls.push('inbox'); return remote.inbox ?? [] },
    issue: async id => {
      calls.push(`issue:${id}`)
      const found = remote.issues[id]
      if (found === undefined) throw new Error('MULTICA_ISSUE_MISSING')
      return typeof found === 'function' ? (found as () => unknown)() : found
    },
    runs: async id => { calls.push(`runs:${id}`); return remote.runs[id] ?? [] },
    comments: async id => { calls.push(`comments:${id}`); return remote.comments[id] ?? [] },
    verifyOwnIssue: async ref => { calls.push(`own:${ref}`); return remote.ownIssue },
    verifyAssignment: async (id, assigneeId, since, until) => { calls.push(`verify:${id}:${assigneeId}:${since}:${until}`); return remote.assignment },
    subscribe: (signal, onFrame, onReady) => {
      remote.subscribed.push({ signal, onFrame, onReady })
      return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    },
  }
}

function setup(remote: Remote, options: { inbox?: boolean; ack?: (event: VegaEvent, index: number) => 'processed' | 'uncertain'; persisted?: { cursor?: string } } = {}) {
  const clock = { now: T0 }
  const rt = fakeRuntime({ clock, persisted: options.persisted ?? {}, ack: options.ack })
  const client = fakeClient(remote)
  const connector = new MulticaConnector({ client, inbox: options.inbox ?? false })
  return { clock, rt, client, connector }
}

const count = (calls: string[], prefix: string) => calls.filter(call => call.startsWith(prefix)).length

test('toDispatchEvent carries the workspace, issue, assignee and run id as coordinates with an English summary', () => {
  const event = toDispatchEvent('failed', issue(), TRACKED, [run()], [comment()], PART, T0)
  assert.equal(event.id, `dispatch-${TRACKED.updatedAt}`)
  assert.equal(event.partition, PART)
  assert.equal(event.attention, 'direct')
  assert.equal(event.summary, 'Multica DEMO-101 · run failed, retries exhausted')
  assert.deepEqual(event.thread, { id: ISSUE, kind: 'issue', title: 'DEMO-101 · Add offline mode' })
  assert.deepEqual(event.actor, { id: `agent:${AGENT}`, name: `agent ${AGENT}`, isSelf: false, isBot: true })
  assert.equal(event.origin.connector, 'multica')
  assert.equal(event.origin.tool, 'multica')
  assert.equal(event.origin.eventType, 'multica_dispatch_failed')
  assert.match(event.origin.toolHint ?? '', /^Personal Multica connection\. Read-only verification: run `multica issue get/)
  assert.deepEqual(event.origin.coordinates, {
    workspaceId: WS, issueId: ISSUE, identifier: 'DEMO-101', status: 'in_progress', assigneeType: 'agent', assigneeId: AGENT, runId: RUN,
  })
  const body = JSON.parse(event.body)
  assert.equal(body.outcome, 'failed')
  assert.deepEqual(body.latestRun, { id: RUN, status: 'failed', attempt: 3, maxAttempts: 3, completedAt: iso(T0 - 3 * MIN), output: 'exit code 1' })
  assert.deepEqual(body.comments, [{ id: COMMENT, createdAt: iso(T0 - 6 * MIN), author: 'Alice', content: 'please add tests' }])
  assert.equal(typeof event.id, 'string')
})

test('preflight reports the profile state and the token check without leaking the token', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vega-multica-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'config.json')
  const respond = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status })
  const remote: Remote = { issues: {}, runs: {}, comments: {}, subscribed: [] }
  // The real client derives the partition from (server, workspace, token); mirror that so preflight sees the same account.
  const realPartition = createHash('sha256').update(JSON.stringify(['vega/multica/v1', 'https://multica.example.invalid', WS, 'mul_demo_token_0000000000'])).digest('hex')
  const connectorFor = (probe: typeof fetch, partition = realPartition) => new MulticaConnector({ client: fakeClient(remote, partition), configPath, fetch: probe, probeProfile: true })
  const env = { process: { run: async () => ({ code: 1, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) }, config: {}, now: () => T0, log: () => {} }

  const missing = await connectorFor(respond(200, { id: ME })).preflight(env)
  assert.deepEqual([missing.connector, missing.status, missing.binary], ['multica', 'missing-binary', 'multica'])
  assert.match(missing.message ?? '', /No personal Multica profile at .*config\.json/)
  assert.match(missing.installHint ?? '', /Install the Multica CLI/)

  await writeFile(configPath, JSON.stringify({ token: 'mul_demo_token_0000000000' }), { mode: 0o600 })
  const invalid = await connectorFor(respond(200, { id: ME })).preflight(env)
  assert.equal(invalid.status, 'misconfigured')
  assert.match(invalid.message ?? '', /unreadable or incomplete/)

  process.env.MULTICA_TOKEN = 'mul_override_000000000000'
  t.after(() => { delete process.env.MULTICA_TOKEN })
  const overridden = await connectorFor(respond(200, { id: ME })).preflight(env)
  assert.equal(overridden.status, 'misconfigured')
  assert.match(overridden.message ?? '', /identity override environment variables/)
  delete process.env.MULTICA_TOKEN

  await writeFile(configPath, JSON.stringify({ server_url: 'https://multica.example.invalid', workspace_id: WS, token: 'mul_demo_token_0000000000' }), { mode: 0o600 })
  const rejected = await connectorFor(respond(401, { error: 'invalid token' })).preflight(env)
  assert.equal(rejected.status, 'unauthenticated')
  assert.equal(rejected.loginHint, 'Sign in again with the Multica CLI on this machine')
  const unreachable = await connectorFor(async () => { throw new Error('ECONNREFUSED multica.example.invalid') }).preflight(env)
  assert.equal(unreachable.status, 'error')
  assert.match(unreachable.message ?? '', /multica\.example\.invalid is unreachable/)

  const instance = connectorFor(respond(200, { id: ME, name: 'Demo User' }))
  assert.notEqual(realPartition, PART)
  const ready = await instance.preflight(env)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.message, `signed in as member ${ME} in workspace ${WS}`)
  assert.equal(instance.report(), ready)
  const switched = await connectorFor(respond(200, { id: ME }), 'part-of-another-account').preflight(env)
  assert.equal(switched.status, 'misconfigured')
  assert.match(switched.message ?? '', /restart the plugin to rebind/)
  // A placeholder holds no account at all: the report says so instead of blaming another account.
  const unavailable = async (): Promise<never> => { throw new Error('MULTICA_UNBOUND') }
  const placeholder = new MulticaConnector({
    client: { workspaceId: '', partition: 'multica:unbound', current: async () => false, issue: unavailable, runs: unavailable, comments: unavailable, subscribe: unavailable },
    configPath, fetch: respond(200, { id: ME }), probeProfile: true,
  })
  const unbound = await placeholder.preflight(env)
  assert.deepEqual([unbound.status, unbound.message], ['misconfigured', 'The Multica CLI on this machine is signed in, but the connector is bound to no account; use Recheck to bind it'])
  for (const report of [missing, invalid, overridden, rejected, unreachable, ready, switched, unbound]) {
    assert.ok(!JSON.stringify(report).includes('mul_demo_token'), 'the token never appears in a report')
  }
})

test('a tracked issue is announced once when it reaches review, closes its binding and covers the comments it delivered', async t => {
  const remote: Remote = {
    issues: { [ISSUE]: issue({ status: 'in_review', updated_at: iso(T0 - 5 * MIN) }) },
    runs: {}, comments: { [ISSUE]: [comment()] },
    // A mention notice for a comment that the review already delivered must not be announced again.
    inbox: [notice()],
    subscribed: [],
  }
  const { rt, client, connector } = setup(remote, { inbox: true })
  t.after(() => connector.stop())
  await registerBinding(rt.table, 'sess-work', issueBindingInput(TRACKED, PART), T0)
  await connector.start(rt.ctx)
  assert.equal(rt.emitted.length, 1)
  const [event] = rt.emitted
  assert.equal(event?.id, `dispatch-${TRACKED.updatedAt}`)
  assert.equal(event?.origin.eventType, 'multica_dispatch_review')
  assert.equal(event?.summary, 'Multica DEMO-101 · submitted for review')
  assert.equal(event?.timestamp, T0 - 5 * MIN)
  assert.equal(JSON.parse(event!.body).comments[0].content, 'please add tests')
  assert.equal(rt.statuses.at(-1), 'retrying', 'not connected to the event stream yet')
  assert.deepEqual((await rt.access.list({ kind: 'issue', states: ['closed'] })).map(binding => [binding.sessionId, binding.key, binding.extra?.status]), [['sess-work', ISSUE, 'in_review']])
  assert.equal(await connector.tracked(ISSUE), undefined)
  assert.equal(count(client.calls, 'inbox'), 1, 'the inbox list is read once per full pass')
  // The subscription becoming ready re-checks everything once; the covered mention stays silent.
  remote.subscribed[0]!.onReady()
  await connector.settle()
  assert.equal(rt.statuses.at(-1), 'ready')
  assert.equal(count(client.calls, 'inbox'), 2)
  // Nothing is announced twice afterwards.
  assert.equal(await connector.pollOnce(), 0)
  assert.equal(rt.emitted.length, 1)
})

test('blocked is an intermediate outcome: announced under its own id while the binding stays open until the final review', async t => {
  const remote: Remote = { issues: { [ISSUE]: issue({ status: 'blocked', updated_at: iso(T0 - 5 * MIN) }) }, runs: {}, comments: {}, subscribed: [] }
  const { rt, connector } = setup(remote)
  t.after(() => connector.stop())
  await registerBinding(rt.table, 'sess-work', issueBindingInput(TRACKED, PART), T0)
  await connector.start(rt.ctx)
  assert.deepEqual(rt.emitted.map(event => [event.id, event.origin.eventType, event.summary]), [[`dispatch-${TRACKED.updatedAt}:blocked`, 'multica_dispatch_blocked', 'Multica DEMO-101 · blocked or closed']])
  assert.equal((await connector.tracked(ISSUE))?.status, 'blocked')
  assert.equal((await rt.access.list({ kind: 'issue', states: ['open'] })).length, 1)
  // A repeated read of the same blocked state is silent.
  assert.equal(await connector.pollOnce(), 0)
  remote.issues[ISSUE] = issue({ status: 'in_review', updated_at: iso(T0 - 2 * MIN) })
  assert.equal(await connector.pollOnce(), 1)
  assert.deepEqual(rt.emitted.map(event => event.id), [`dispatch-${TRACKED.updatedAt}:blocked`, `dispatch-${TRACKED.updatedAt}`])
  assert.equal((await rt.access.list({ kind: 'issue', states: ['closed'] })).length, 1)
})

test('a run that exhausted its retries is announced as failed with its output and the run id', async t => {
  const remote: Remote = { issues: { [ISSUE]: issue() }, runs: { [ISSUE]: [run()] }, comments: {}, subscribed: [] }
  const { rt, connector } = setup(remote)
  t.after(() => connector.stop())
  await registerBinding(rt.table, 'sess-work', issueBindingInput(TRACKED, PART), T0)
  await connector.start(rt.ctx)
  assert.deepEqual(rt.emitted.map(event => [event.id, event.origin.eventType]), [[`dispatch-${TRACKED.updatedAt}`, 'multica_dispatch_failed']])
  assert.equal(rt.emitted[0]?.origin.coordinates.runId, RUN)
  assert.equal(JSON.parse(rt.emitted[0]!.body).latestRun.output, 'exit code 1')
  // A retry that is still pending is not a failure.
  remote.issues[ISSUE] = issue({ status: 'in_progress', updated_at: iso(T0 + MIN) })
  remote.runs[ISSUE] = [run({ retry_pending: true, attempt: 2 })]
  assert.equal(await connector.pollOnce(), 0)
})

test('the outcome is confirmed by a second read: a change during the fetch announces nothing and keeps the binding', async t => {
  let reads = 0
  const remote: Remote = {
    issues: { [ISSUE]: () => (++reads % 2 === 1 ? issue({ status: 'in_review', updated_at: iso(T0 - 5 * MIN) }) : issue({ status: 'in_progress', updated_at: iso(T0 - 4 * MIN) })) },
    runs: {}, comments: {}, subscribed: [],
  }
  const { rt, connector } = setup(remote)
  t.after(() => connector.stop())
  await registerBinding(rt.table, 'sess-work', issueBindingInput(TRACKED, PART), T0)
  await connector.start(rt.ctx)
  assert.equal(rt.emitted.length, 0)
  assert.equal((await rt.access.list({ kind: 'issue', states: ['open'] })).length, 1)
  // An issue reassigned to someone else ends the dispatch silently.
  remote.issues[ISSUE] = issue({ assignee_id: OTHER_AGENT, updated_at: iso(T0 + MIN) })
  assert.equal(await connector.pollOnce(), 0)
  assert.equal(rt.emitted.length, 0)
  assert.equal((await rt.access.list({ kind: 'issue', states: ['closed'] })).length, 1)
  assert.equal(await connector.tracked(ISSUE), undefined)
})

test('the inbox skips history, groups notices by issue, de-duplicates comment aliases and persists its cursor', async t => {
  const remote: Remote = {
    issues: {}, runs: {},
    comments: { [ISSUE]: [comment({ content: 'please add tests' }), comment({ id: randomUUID(), content: 'unrelated', created_at: iso(T0 - MIN) })] },
    inbox: [
      notice({ id: randomUUID(), created_at: iso(T0 - 10 * MIN) }),
      notice(),
      notice({ id: NOTICE_TWIN, created_at: iso(T0 + MIN), type: 'new_comment', severity: 'info', title: 'New comment' }),
      // Read notices are still analysed; the read flag only drives the unread badge.
      notice({ id: NOTICE_INFO, issue_id: OTHER_ISSUE, read: true, created_at: iso(T0 + 2 * MIN), type: 'status_changed', severity: 'info', title: 'Status changed', body: null,
        issue_identifier: 'DEMO-202', issue_status: 'in_review', details: { from: 'in_progress', to: 'in_review' } }),
    ],
    subscribed: [],
  }
  const persisted: { cursor?: string } = {}
  const { rt, client, connector } = setup(remote, { inbox: true, persisted })
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  assert.deepEqual(rt.emitted.map(event => [event.id, event.attention, event.origin.eventType]), [
    [`inbox:${NOTICE}`, 'direct', 'multica_inbox'],
  ], 'history, informational background notices and the comment twin are skipped')
  const [mention] = rt.emitted
  assert.equal(mention?.timestamp, T0 + MIN)
  assert.deepEqual(mention?.thread, { id: ISSUE, kind: 'issue', title: 'DEMO-101' })
  assert.deepEqual(mention?.debounce, { key: `multica-inbox:${ISSUE}`, windowMs: 4_000 })
  assert.match(mention?.summary ?? '', /^DEMO-101 · 1 notice · Alice mentioned you$/)
  assert.deepEqual(mention?.origin.coordinates, { workspaceId: WS, issueId: ISSUE, identifier: 'DEMO-101', status: 'in_progress', noticeIds: [NOTICE] })
  const body = JSON.parse(mention!.body)
  assert.deepEqual(body.comments, ['please add tests'], 'the referenced comment is read in full, others are not')
  assert.deepEqual(body.items.map((item: { id: string }) => item.id), [NOTICE])
  assert.ok(client.calls.includes(`comments:${ISSUE}`), 'the referenced comment is read once')
  assert.equal(count(client.calls, 'issue:'), 0, 'the list already carried identifier and status')
  const saved = JSON.parse(persisted.cursor!)
  assert.equal(saved.since, T0)
  assert.deepEqual(new Set(saved.seen), new Set([NOTICE, NOTICE_INFO, `comment:${ISSUE}:${COMMENT}`]))
  remote.subscribed[0]!.onReady()
  await connector.settle()
  assert.equal(rt.statuses.at(-1), 'ready')
  // The same list is silent; a restart restores the cursor from the checkpoint.
  assert.equal(await connector.pollOnce(), 0)
  assert.equal(rt.emitted.length, 1)
  await connector.stop()
  remote.inbox = [...remote.inbox!, notice({ id: NOTICE_LATER, created_at: iso(T0 + 3 * MIN), details: {} })]
  const restarted = setup(remote, { inbox: true, persisted })
  t.after(() => restarted.connector.stop())
  await restarted.connector.start(restarted.rt.ctx)
  assert.deepEqual(restarted.rt.emitted.map(event => event.id), [`inbox:${NOTICE_LATER}`])
  assert.equal(restarted.connector.health().unreadGroups, 1, 'only the issue group is still unread')
})

test('a delivery the kernel could not settle is read again with the same id', async t => {
  const remote: Remote = { issues: {}, runs: {}, comments: {}, inbox: [notice()], subscribed: [] }
  const persisted: { cursor?: string } = {}
  const { rt, connector } = setup(remote, { inbox: true, persisted, ack: (_event, index) => (index === 0 ? 'uncertain' : 'processed') })
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  assert.equal(rt.emitted.length, 1)
  assert.deepEqual(JSON.parse(persisted.cursor!).seen, [], 'nothing is marked as announced')
  assert.equal(rt.statuses.at(-1), 'retrying')
  assert.equal(connector.nextDelayMs(), 15_000, 'the list is read again soon')
  assert.equal(await connector.pollOnce(), 1)
  assert.deepEqual(rt.emitted.map(event => event.id), [`inbox:${NOTICE}`, `inbox:${NOTICE}`])
  assert.ok(JSON.parse(persisted.cursor!).seen.includes(NOTICE))
  assert.equal(rt.statuses.at(-1), 'retrying', 'the event stream is not connected in this test')
})

test('websocket frames mark the inbox due and hint tracked issues; frames of other workspaces are ignored', async t => {
  const remote: Remote = { issues: { [ISSUE]: issue() }, runs: {}, comments: {}, inbox: [], subscribed: [] }
  const { rt, client, connector } = setup(remote, { inbox: true })
  t.after(() => connector.stop())
  await registerBinding(rt.table, 'sess-work', issueBindingInput(TRACKED, PART), T0)
  await connector.start(rt.ctx)
  const sink = remote.subscribed[0]!
  assert.equal(count(client.calls, 'inbox'), 1)
  sink.onFrame({ type: 'inbox:new', noticeId: NOTICE })
  assert.equal(await connector.pollOnce(), 0)
  assert.equal(count(client.calls, 'inbox'), 2, 'an inbox frame re-reads the list')
  const reads = count(client.calls, `issue:${ISSUE}`)
  sink.onFrame({ type: 'task:failed', payload: { issue_id: ISSUE, workspace_id: WS, retry_pending: true } })
  sink.onFrame({ type: 'issue:updated', payload: { issue: { id: ISSUE, workspace_id: 'another-workspace' } } })
  await connector.settle()
  assert.equal(count(client.calls, `issue:${ISSUE}`), reads, 'pending retries and other workspaces do not trigger a read')
  remote.issues[ISSUE] = issue({ status: 'in_review', updated_at: iso(T0 - MIN) })
  sink.onFrame({ type: 'issue:updated', payload: { issue: { id: ISSUE, workspace_id: WS } } })
  await connector.settle()
  assert.deepEqual(rt.emitted.map(event => event.origin.eventType), ['multica_dispatch_review'])
  assert.equal(count(client.calls, 'inbox'), 2, 'an issue frame does not re-read the inbox')
  // A ready subscription re-checks everything once, covering changes missed while disconnected.
  sink.onReady()
  await connector.settle()
  assert.equal(count(client.calls, 'inbox'), 3)
  assert.deepEqual(connector.health(), { state: 'connected', issues: 0, inbox: true, degraded: false, unreadGroups: 0, lastSync: T0 })
})

test('start is a no-op for an already aborted signal and nothing is tracked without bindings or inbox', async () => {
  const remote: Remote = { issues: {}, runs: {}, comments: {}, subscribed: [] }
  const { rt, connector } = setup(remote, { inbox: false })
  const abort = new AbortController()
  abort.abort()
  await connector.start({ ...rt.ctx, signal: abort.signal })
  assert.equal(remote.subscribed.length, 0)
  const idle = setup(remote, { inbox: false })
  await idle.connector.start(idle.rt.ctx)
  assert.equal(remote.subscribed.length, 0, 'no socket is opened while nothing is tracked')
  assert.equal(idle.rt.statuses.at(-1), 'ready')
  assert.equal(idle.connector.health().state, 'standby')
  await idle.connector.stop()
})

test('observeOutbound binds the session to the dispatched issue after reading it back, only in the owner turn', async t => {
  const receipt = { id: ISSUE, workspace_id: WS, assignee_id: AGENT, assignee_type: 'agent', identifier: 'DEMO-101', updated_at: iso(T0 - MIN), status: 'in_progress' }
  const remote: Remote = {
    issues: { [ISSUE]: issue({ updated_at: iso(T0 - MIN) }) }, runs: {}, comments: {}, subscribed: [],
    assignment: { ...TRACKED, updatedAt: T0 - 2 * MIN },
  }
  const { connector } = setup(remote)
  t.after(() => connector.stop())
  const env = { process: { run: async () => ({ code: 1, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) }, config: {}, now: () => T0 + 5 * MIN, log: () => {} }
  const base: ObservedToolExecution = {
    sessionId: 'sess-work', toolName: 'Bash', exitCode: 0, stderr: '', cwd: '/work/demo', at: T0 + 5 * MIN, ownerTurn: true,
    command: `multica issue create --title "Add offline mode" --assignee-id ${AGENT} --output json`,
    stdout: JSON.stringify(receipt),
  }
  const expected: SessionBindingInput = {
    connector: 'multica', kind: 'issue', key: ISSUE, partition: PART, threadId: ISSUE, summary: 'DEMO-101',
    extra: { id: ISSUE, workspaceId: WS, assigneeId: AGENT, assigneeType: 'agent', identifier: 'DEMO-101', updatedAt: T0 - MIN, status: 'in_progress' },
  }
  assert.deepEqual(await connector.observeOutbound(base, env), [expected])
  const roundTrip = await registerBinding(fakeRuntime({ clock: { now: T0 } }).table, 'sess-work', expected, T0)
  assert.deepEqual(trackedOf(roundTrip.binding), expected.extra, 'the binding row restores the dispatch')
  // "Uploaded ..." lines written before the JSON are tolerated.
  assert.deepEqual(await connector.observeOutbound({ ...base, stdout: `Uploaded demo.png\n${JSON.stringify(receipt)}` }, env), [expected])
  // A piped dispatch script only leaves a lead: the server timeline confirms it inside the call's time window.
  const piped = 'cd /tmp/demo-task && multica issue assign ' + ISSUE + ' --to-id ' + AGENT + ' --output json > assign.out 2>&1; echo "exit=$?"; python3 -c "\nimport json\nraw = open(\'assign.out\', encoding=\'utf-8\').read()\ntry:\n    d = json.loads(raw)\nexcept Exception:\n    print(raw[:200]); raise SystemExit\nitems = d if isinstance(d, list) else [d]\nfor it in items:\n    print({k: it.get(k) for k in (\'id\',\'status\',\'assignee_id\') if k in it})\n"'
  const verified = await connector.observeOutbound({ ...base, command: piped, stdout: "{'id': 'aaaaaaaa-…', 'status': 'in_progress'}" }, env)
  assert.equal(verified.length, 1)
  assert.equal(verified[0]?.extra?.updatedAt, T0 - 2 * MIN)
  // Owner turn, exit code, output mode, reassignment and account changes all withhold the binding.
  const quiet = setup({ ...remote, issues: { [ISSUE]: issue({ assignee_id: OTHER_AGENT, updated_at: iso(T0 - MIN) }) } })
  const reassigned = await quiet.connector.observeOutbound(base, env)
  assert.deepEqual(reassigned, [])
  assert.deepEqual(await connector.observeOutbound({ ...base, ownerTurn: false }, env), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, ownerTurn: undefined }, env), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, exitCode: 1 }, env), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, command: 'npm test' }, env), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, toolName: 'Read' }, env), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, command: base.command.replace('--output json', '--output text') }, env), [])
  const switched = setup({ ...remote, current: false })
  assert.deepEqual(await switched.connector.observeOutbound(base, env), [])
})

test('bindingsChanged follows a dispatch the moment the runtime stored it: the issue is read and the subscription opens without a poll', async t => {
  const receipt = { ...TRACKED, updatedAt: T0 - MIN }
  const remote: Remote = { issues: { [ISSUE]: issue({ updated_at: iso(T0 - MIN) }) }, runs: {}, comments: {}, subscribed: [] }
  const { connector, rt, client } = setup(remote)
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  await connector.settle()
  assert.deepEqual([remote.subscribed.length, count(client.calls, 'issue:')], [0, 0], 'nothing is dispatched: nothing is followed and no subscription opens')
  // The runtime stores the binding the sniff produced, then tells the connector. A row that is not a dispatch is ignored.
  const stored = (await registerBinding(rt.table, 'sess-work', issueBindingInput(receipt, PART), T0)).binding
  await connector.bindingsChanged([stored, { ...stored, id: 'bind-other', kind: 'expectation', key: 'expect:1', threadId: undefined }])
  await connector.settle()
  assert.deepEqual([remote.subscribed.length, count(client.calls, 'issue:')], [1, 1], 'the issue is read at once and its subscription opens')
  assert.deepEqual(rt.emitted, [], 'the issue is still at work: there is no outcome to announce')
  // The double of the server never confirms the subscription, so the state stays "reconnecting" until it does.
  assert.deepEqual(connector.health(), { state: 'reconnecting', issues: 1, inbox: false, degraded: false, unreadGroups: 0, lastSync: 0 })
  // A connector that is not started ignores the call.
  const idle = setup(remote)
  t.after(() => idle.connector.stop())
  await idle.connector.bindingsChanged([stored])
  assert.deepEqual([remote.subscribed.length, count(idle.client.calls, 'issue:')], [1, 0])
})

test('followIssue verifies ownership with the server and renews the binding of the session', async t => {
  const remote: Remote = { issues: {}, runs: {}, comments: {}, subscribed: [], ownIssue: TRACKED }
  const { rt, client, connector } = setup(remote)
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  const binding = await connector.followIssue('sess-work', 'DEMO-101')
  assert.deepEqual([binding?.sessionId, binding?.key, binding?.kind, binding?.state, binding?.extra?.updatedAt], ['sess-work', ISSUE, 'issue', 'open', TRACKED.updatedAt])
  assert.ok(client.calls.includes('own:DEMO-101'))
  // The same dispatch for the same session is not registered twice.
  assert.equal((await connector.followIssue('sess-work', 'DEMO-101'))?.id, binding?.id)
  assert.equal((await rt.access.list({ kind: 'issue' })).length, 1)
  // Terminal issues are left alone by silent self-healing, and followed when asked explicitly.
  remote.ownIssue = { ...TRACKED, status: 'in_review' }
  assert.equal(await connector.followIssue('sess-other', 'DEMO-101'), undefined)
  assert.ok(await connector.followIssue('sess-other', 'DEMO-101', { explicit: true }))
  remote.ownIssue = undefined
  assert.equal(await connector.followIssue('sess-work', 'DEMO-404'), undefined)
})

test('loadThreadContext returns the comments of the referenced issues, oldest first', async t => {
  const remote: Remote = {
    issues: {}, runs: {},
    comments: {
      [ISSUE]: [comment({ id: randomUUID(), content: 'second', created_at: iso(T0 - MIN) }), comment({ content: 'first' }), { id: 'not-a-uuid', content: 'dropped' }],
      [OTHER_ISSUE]: 'not-an-array',
    },
    subscribed: [],
  }
  const { connector } = setup(remote)
  t.after(() => connector.stop())
  const env = { process: { run: async () => ({ code: 1, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) }, config: {}, now: () => T0, log: () => {} }
  const event = toDispatchEvent('review', issue({ status: 'in_review', updated_at: iso(T0 - MIN) }), TRACKED, [], [], PART, T0)
  const other = { ...event, origin: { ...event.origin, connector: 'dingtalk' } }
  assert.deepEqual(await connector.loadThreadContext([other], env), [])
  const items = await connector.loadThreadContext([other, event], env)
  assert.deepEqual(items.map(item => [item.id, item.author, item.text]), [[COMMENT, 'Alice', 'first'], [items[1]?.id, 'Alice', 'second']])
})

test('a settled issue that went back to work is reopened on a hint and its second review is announced', async t => {
  const remote: Remote = { issues: { [ISSUE]: issue({ status: 'in_progress', updated_at: iso(T0 + MIN) }) }, runs: {}, comments: {}, subscribed: [] }
  const { rt, connector } = setup(remote)
  t.after(() => connector.stop())
  const settled = { ...TRACKED, status: 'in_review' }
  const { binding } = await registerBinding(rt.table, 'sess-work', issueBindingInput(settled, PART), T0)
  await rt.access.update(binding.id, { state: 'closed' })
  await connector.start(rt.ctx)
  assert.equal(rt.emitted.length, 0, 'a closed binding is not inspected')
  remote.subscribed[0]!.onFrame({ type: 'issue:updated', payload: { issue: { id: ISSUE, workspace_id: WS } } })
  await connector.settle()
  const reopened = (await rt.access.list({ kind: 'issue', states: ['open'] }))[0]
  assert.deepEqual([reopened?.id, reopened?.sessionId, reopened?.extra?.updatedAt, reopened?.extra?.status], [binding.id, 'sess-work', T0 + MIN, 'in_progress'])
  assert.equal(rt.emitted.length, 0)
  // The second round ends in a review announced under the new dispatch time.
  remote.issues[ISSUE] = issue({ status: 'in_review', updated_at: iso(T0 + 10 * MIN) })
  assert.equal(await connector.pollOnce(), 1)
  assert.equal(rt.emitted[0]?.id, `dispatch-${T0 + MIN}`)
  assert.equal((await rt.access.list({ kind: 'issue', states: ['closed'] })).length, 1)
})

test('a bound client preflights from its own session and never reads the local profile', async t => {
  const env = { process: { run: async () => ({ code: 1, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) }, config: {}, now: () => T0, log: () => {} }
  const remote: Remote = { issues: {}, runs: {}, comments: {}, subscribed: [] }
  let outcome: 'ok' | 'rejected' | 'down' = 'ok'
  const client = fakeClient(remote)
  client.me = async () => {
    if (outcome === 'rejected') throw Object.assign(new Error('Multica login state invalid'), { code: 'MULTICA_UNAUTHENTICATED' })
    if (outcome === 'down') throw new Error('Multica read failed or the configuration changed')
    return ME
  }
  // The profile path does not exist: a file probe would report a missing CLI.
  const connector = new MulticaConnector({ client, configPath: join(tmpdir(), 'vega-no-such-profile', 'config.json'), inbox: false })
  t.after(() => connector.stop())
  const ready = await connector.preflight(env)
  assert.deepEqual([ready.status, ready.message, ready.binary], ['ready', `signed in as member ${ME} in workspace ${WS}`, 'multica'])
  outcome = 'rejected'
  const rejected = await connector.preflight(env)
  assert.deepEqual([rejected.status, rejected.message, rejected.loginHint], ['unauthenticated', 'Multica rejected the personal token', 'Sign in again with the Multica CLI on this machine'])
  outcome = 'down'
  const down = await connector.preflight(env)
  assert.deepEqual([down.status, down.message], ['error', 'Multica server is unreachable'])
  remote.current = false
  const changed = await connector.preflight(env)
  assert.deepEqual([changed.status, changed.message], ['misconfigured', 'The Multica profile on this machine changed; restart the plugin to rebind'])
  // A client without the identity call (older hosts) is trusted as bound.
  const legacy = new MulticaConnector({ client: fakeClient(remote), configPath: join(tmpdir(), 'vega-no-such-profile', 'config.json'), inbox: false })
  remote.current = true
  assert.equal((await legacy.preflight(env)).status, 'ready')
  // Only a placeholder opts into the profile probe.
  const placeholder = new MulticaConnector({ client: fakeClient(remote), configPath: join(tmpdir(), 'vega-no-such-profile', 'config.json'), inbox: false, probeProfile: true })
  assert.equal((await placeholder.preflight(env)).status, 'missing-binary')
})
