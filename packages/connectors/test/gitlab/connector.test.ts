/**
 * `GitLabConnector` as an `EventConnector`: preflight, water-marked todo and
 * merge-request tracking, envelope coordinates and outbound sniffing.
 * All identifiers, hosts and names are fictional.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import type { ConnectorRuntimeContext, ObservedToolExecution, SessionBinding, VegaEvent } from '@vega/core'
import { GitLabConnector, coordinatesOf, toVegaEvent } from '../../src/gitlab/connector.js'
import type { GitLabClient, GitLabIdentity, GitLabJob, GitLabMergeRequest, GitLabPipeline, GitLabTodo } from '../../src/gitlab/client.js'
import { UNBOUND_SESSION } from '../../src/gitlab/tracker.js'
import { fakePorts } from '../support/helpers.js'
import { fakeRuntime } from '../support/runtime.js'

const T0 = Date.UTC(2026, 11, 19, 2, 0, 0)
const MIN = 60_000
const HOST = 'git.example.invalid'
/** The real client derives the partition from (host, id); mirror that so preflight sees a consistent account. */
const partitionOf = (id: number): string => createHash('sha256').update(`gitlab:v1:${HOST}:${id}`).digest('hex').slice(0, 24)
const IDENTITY: GitLabIdentity = { id: 7, username: 'demo', name: 'Demo User', host: HOST, partition: partitionOf(7) }
const PARTITION = IDENTITY.partition

function mr(overrides: Partial<GitLabMergeRequest> = {}): GitLabMergeRequest {
  return {
    id: 100, iid: 42, projectId: 501, projectPath: 'acme/web', reference: 'acme/web!42', title: 'Add ledger sync', state: 'opened',
    sourceBranch: 'feat/ledger-sync', targetBranch: 'main', unmergeable: false, mergeStatus: 'can_be_merged',
    author: { username: 'demo', name: 'Demo User' }, webUrl: `https://${HOST}/acme/web/-/merge_requests/42`, updatedAt: T0, ...overrides,
  }
}

function todo(overrides: Partial<GitLabTodo> = {}): GitLabTodo {
  return { id: 900, actionName: 'mentioned', targetType: 'MergeRequest', targetUrl: `https://${HOST}/acme/web/-/merge_requests/42`, body: 'Please review', createdAt: T0, updatedAt: T0, author: { id: 3, username: 'alice' }, ...overrides }
}

function pipeline(overrides: Partial<GitLabPipeline> = {}): GitLabPipeline {
  return { id: 7001, status: 'success', ref: 'main', sha: 'abcdef1234567890', updatedAt: T0 + 5 * MIN, ...overrides }
}

interface Remote {
  todos?: GitLabTodo[]
  mrs?: Record<string, GitLabMergeRequest | undefined>
  pipelines?: Record<string, GitLabPipeline[]>
  jobs?: GitLabJob[]
}

function client(remote: Remote, identity = IDENTITY): GitLabClient & { calls: string[] } {
  const calls: string[] = []
  return {
    identity,
    partition: identity.partition,
    calls,
    current: async () => true,
    async pendingTodos() { calls.push('todos'); return remote.todos ?? [] },
    async mergeRequest(project, iid) { calls.push(`mr:${project}/${iid}`); return remote.mrs?.[iid] },
    async pipelinesBySha(project, sha) { calls.push(`pipelines:${project}/${sha}`); return remote.pipelines?.[sha] ?? [] },
    async pipelineJobs(project, id) { calls.push(`jobs:${project}/${id}`); return remote.jobs ?? [] },
  }
}

const runtime = (clock: { now: number }, persisted: { cursor?: string } = {}) => fakeRuntime({ clock, persisted })

function env(fp = fakePorts()) {
  return { process: { run: fp.ports.run, spawn: fp.ports.spawn }, config: {}, now: () => fp.clock.now(), log: () => {} }
}

test('toVegaEvent carries host, project, MR iid and pipeline id as coordinates with an English read-only hint', () => {
  const todoSignal = { id: 'todo:900', kind: 'gitlab_todo' as const, summary: 'GitLab todo · acme/web!42 (mentioned)', sentAt: T0, reference: 'acme/web!42', author: { username: 'alice' },
    payload: { host: HOST, kind: 'gitlab_todo', mergeRequest: { title: 'Add ledger sync' }, todos: [{ id: 900 }] } }
  const event = toVegaEvent(todoSignal, PARTITION, 'demo')
  assert.equal(event.id, 'todo:900')
  assert.equal(event.partition, PARTITION)
  assert.equal(event.attention, 'direct')
  assert.deepEqual(event.debounce, { key: 'todo:900', windowMs: 0 })
  assert.deepEqual(event.thread, { id: 'acme/web!42', kind: 'mr', title: 'Add ledger sync' })
  assert.equal(event.origin.connector, 'gitlab')
  assert.equal(event.origin.tool, 'glab')
  assert.equal(event.origin.eventType, 'gitlab_todo')
  assert.deepEqual(event.origin.coordinates, { host: HOST, reference: 'acme/web!42', projectPath: 'acme/web', mrIid: 42, todoIds: [900] })
  assert.match(event.origin.toolHint ?? '', /^Read-only verification: run `glab mr view/)
  assert.deepEqual(event.actor, { id: 'alice', name: 'alice', isSelf: false })
  assert.equal(JSON.parse(event.body).kind, 'gitlab_todo')

  const pipeSignal = { id: 'pipeline:501:7001:success', kind: 'post_merge_pipeline' as const, summary: 'GitLab main-branch pipeline passed · acme/web!42 is ready for a release tag', sentAt: T0, reference: 'acme/web!42',
    payload: { host: HOST, kind: 'post_merge_pipeline', status: 'success', mergeRequest: { mergeCommitSha: 'abcdef1234567890' }, pipeline: { id: 7001, status: 'success' } } }
  assert.deepEqual(coordinatesOf(pipeSignal), { host: HOST, reference: 'acme/web!42', projectPath: 'acme/web', mrIid: 42, pipelineId: 7001, pipelineStatus: 'success', mergeCommitSha: 'abcdef1234567890' })
  assert.equal(toVegaEvent({ ...todoSignal, reference: undefined, payload: { host: HOST, kind: 'gitlab_todo', todos: [] } }, 'p').thread?.kind, 'issue')
  assert.equal(toVegaEvent({ ...todoSignal, author: { username: 'Demo' } }, 'p', 'demo').actor?.isSelf, true)
})

test('preflight reports ready, missing binary, not logged in and a switched account', async () => {
  const user = { code: 0, stdout: JSON.stringify({ id: 7, username: 'demo', name: 'Demo User', web_url: `https://${HOST}/demo` }), stderr: '' }
  const version = { code: 0, stdout: 'glab version 1.55.0\n', stderr: '' }
  const ready = new GitLabConnector({ client: client({}), glabCommand: '/fake/glab' })
  const fpReady = fakePorts({ runScript: [() => version, () => user] })
  const report = await ready.preflight(env(fpReady))
  assert.deepEqual([report.status, report.binary, report.version, report.message], ['ready', '/fake/glab', 'glab version 1.55.0', 'logged in as demo@git.example.invalid'])

  const missing = new GitLabConnector({ client: client({}), glabCommand: 'glab' })
  const fpMissing = fakePorts({ runScript: [() => ({ code: 127, stdout: '', stderr: 'not found' }), () => ({ code: 127, stdout: '', stderr: '' }), () => ({ code: 127, stdout: '', stderr: '' })] })
  const missingReport = await missing.preflight(env(fpMissing))
  assert.equal(missingReport.status, 'missing-binary')
  assert.equal(missingReport.installHint, 'brew install glab')
  assert.equal(missingReport.binary, 'glab')
  assert.equal(fpMissing.runs.length, 3, 'PATH plus the two fallback locations are probed')

  const signedOut = fakePorts({ runScript: [() => version, () => ({ code: 1, stdout: '', stderr: '401 Unauthorized\nlogin required' }), () => ({ code: 1, stdout: '', stderr: '401 Unauthorized\nlogin required' })] })
  const signedOutReport = await new GitLabConnector({ client: client({}), glabCommand: '/fake/glab' }).preflight(env(signedOut))
  assert.deepEqual([signedOutReport.status, signedOutReport.loginHint, signedOutReport.message], ['unauthenticated', 'glab auth login', '401 Unauthorized'])

  const other = { ...user, stdout: JSON.stringify({ id: 8, username: 'someone', web_url: `https://${HOST}/someone` }) }
  const switched = fakePorts({ runScript: [() => version, () => other] })
  const switchedReport = await new GitLabConnector({ client: client({}), glabCommand: '/fake/glab' }).preflight(env(switched))
  assert.equal(switchedReport.status, 'misconfigured')
  assert.match(switchedReport.message ?? '', /restart the plugin to rebind/)

  // A host that kept the channel off hands over a placeholder without an account: the report has no account to print then.
  const placeholder = client({}, { id: 0, username: '', name: '', host: '', partition: 'gitlab:unbound' })
  const unbound = fakePorts({ runScript: [() => version, () => user] })
  const unboundReport = await new GitLabConnector({ client: placeholder, glabCommand: '/fake/glab' }).preflight(env(unbound))
  assert.equal(unboundReport.status, 'misconfigured')
  assert.match(unboundReport.message ?? '', /but the connector is bound to no account; restart the plugin to rebind/)
})

test('the first poll sets a water mark: history is skipped, later todos are emitted once', async t => {
  const clock = { now: T0 }
  const persisted: { cursor?: string } = {}
  const rt = runtime(clock, persisted)
  const remote = client({ todos: [todo({ id: 1, createdAt: T0 - 60 * MIN, updatedAt: T0 - 30 * MIN }), todo({ id: 2, updatedAt: T0 + 1 * MIN })] })
  const connector = new GitLabConnector({ client: remote, glabCommand: '/fake/glab' })
  t.after(() => connector.stop())
  const fp = fakePorts({ runScript: [() => ({ code: 0, stdout: 'glab version 1.55.0\n', stderr: '' })] })
  await connector.start(rt.ctx)
  assert.equal(rt.emitted.length, 1, 'the todo that predates tracking is history')
  assert.equal(rt.emitted[0]?.id, 'todo:2')
  assert.equal(rt.statuses.at(-1), 'ready')
  assert.equal(JSON.parse(persisted.cursor!).since, T0)

  // The same todo is not announced again; a new one is.
  remote.pendingTodos = async () => [todo({ id: 2, updatedAt: T0 + 1 * MIN }), todo({ id: 3, updatedAt: T0 + 2 * MIN, author: { id: 8, username: 'bob', name: 'Bob' } })]
  assert.equal(await connector.pollOnce(), 1)
  assert.deepEqual(rt.emitted.map(event => event.id), ['todo:2', 'todo:3'])
  assert.deepEqual(rt.emitted[1]?.actor, { id: 'bob', name: 'Bob', isSelf: false })

  // Todos authored by the account owner are silent unless actionable.
  remote.pendingTodos = async () => [todo({ id: 4, updatedAt: T0 + 3 * MIN, author: { id: 7, username: 'demo' } }), todo({ id: 5, updatedAt: T0 + 3 * MIN, author: { id: 7, username: 'demo' }, actionName: 'build_failed' })]
  clock.now = T0 + 4 * MIN
  assert.equal(await connector.pollOnce(), 1)
  assert.equal(rt.emitted.at(-1)?.id, 'todo:5')
  assert.equal(rt.emitted.at(-1)?.actor?.isSelf, true)

  // A poll failure degrades the status and backs off instead of throwing.
  remote.pendingTodos = async () => { throw new Error('GITLAB_API_FAILED') }
  assert.equal(await connector.pollOnce(), 0)
  assert.equal(rt.statuses.at(-1), 'retrying')
  assert.equal(connector.nextDelayMs(), 60_000)
  remote.pendingTodos = async () => []
  await connector.pollOnce()
  assert.equal(connector.nextDelayMs(), 60_000, 'idle poll when nothing is awaited')
  await connector.stop()
  assert.equal(await connector.pollOnce(), 0)
})

test('a todo that reports a conflict and the tracker conflict share one id, and own MRs start being tracked', async t => {
  const clock = { now: T0 }
  const rt = runtime(clock, {})
  const conflict = mr({ unmergeable: true, mergeStatus: 'cannot_be_merged', sha: 'cafe1234567890' })
  const remote = client({ todos: [todo({ actionName: 'unmergeable', mergeRequest: conflict })], mrs: { '42': conflict } })
  const connector = new GitLabConnector({ client: remote })
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  assert.deepEqual(rt.emitted.map(event => [event.id, event.origin.eventType]), [['conflict:acme/web!42:cafe1234567890', 'gitlab_todo']])
  assert.equal(rt.emitted[0]?.origin.eventType, 'gitlab_todo')
  assert.deepEqual((await rt.access.list({ kind: 'merge_request' })).map(binding => [binding.key, binding.sessionId, binding.partition]), [['acme/web!42', UNBOUND_SESSION, PARTITION]])
  // The tracker's own conflict detection is the same fact: not announced twice.
  assert.equal(await connector.pollOnce(), 0)
  assert.deepEqual(rt.emitted.map(event => event.id), ['conflict:acme/web!42:cafe1234567890'])
  assert.equal((await connector.tracked('acme/web!42'))?.lastUnmergeable, true)
})

test('a merged MR is followed to its main-branch pipeline and settled afterwards', async t => {
  const clock = { now: T0 }
  const rt = runtime(clock, {})
  const merged = mr({ state: 'merged', mergeCommitSha: 'abcdef1234567890', mergedAt: T0 - MIN, mergedBy: { username: 'alice' } })
  const running = pipeline({ status: 'running', updatedAt: T0 })
  const remote = client({ mrs: { '42': merged }, pipelines: { abcdef1234567890: [running] }, jobs: [{ id: 1, name: 'unit', stage: 'test', status: 'success' }] })
  const connector = new GitLabConnector({ client: remote })
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  await connector.followMr('sess-work', { projectPath: 'acme/web', iid: 42 })
  await connector.pollOnce()
  assert.equal(rt.emitted.length, 0, 'a running pipeline is not terminal')
  assert.equal(connector.nextDelayMs(), 30_000, 'merged MRs waiting for a pipeline are polled faster')
  assert.equal((await connector.tracked('acme/web!42'))?.lastState, 'merged')

  clock.now = T0 + 5 * MIN
  remote.pipelinesBySha = async () => [pipeline({ updatedAt: clock.now })]
  assert.equal(await connector.pollOnce(), 1)
  const [event] = rt.emitted
  assert.equal(event?.origin.eventType, 'post_merge_pipeline')
  assert.equal(event?.id, 'pipeline:501:7001:success')
  assert.deepEqual(event?.origin.coordinates, {
    host: HOST, reference: 'acme/web!42', projectPath: 'acme/web', mrIid: 42, webUrl: `https://${HOST}/acme/web/-/merge_requests/42`,
    pipelineId: 7001, pipelineStatus: 'success', mergeCommitSha: 'abcdef1234567890',
  })
  assert.equal(event?.summary, 'GitLab main-branch pipeline passed · acme/web!42 is ready for a release tag')
  assert.equal(JSON.parse(event!.body).readyForReleaseTag, true)
  assert.equal(event?.thread?.id, 'acme/web!42')
  const tracked = await connector.tracked('acme/web!42')
  assert.equal(tracked?.pipelineSettled, true)
  assert.equal(tracked?.mergeCommitSha, 'abcdef1234567890')
  assert.equal((await rt.access.list({ kind: 'merge_request' }))[0]?.sessionId, 'sess-work', 'the binding stays with the work session')
  // Settled: nothing more is announced for this MR.
  assert.equal(await connector.pollOnce(), 0)
})

test('a merged MR without any pipeline settles after the grace period, announcing it once when merged by someone else', async t => {
  const clock = { now: T0 }
  const rt = runtime(clock, {})
  const merged = mr({ state: 'merged', mergedAt: T0 - 10 * MIN, mergedBy: { username: 'alice', name: 'Alice' } })
  const remote = client({ mrs: { '42': merged }, pipelines: {} })
  const connector = new GitLabConnector({ client: remote })
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  await connector.followMr('sess-work', { projectPath: 'acme/web', iid: 42 })
  await connector.pollOnce()
  assert.deepEqual(rt.emitted.map(event => [event.id, event.origin.eventType, event.summary]), [['merged:acme/web!42', 'merge_request_merged', 'GitLab merged · acme/web!42']])
  assert.equal(JSON.parse(rt.emitted[0]!.body).mergeRequest.mergedBy, 'Alice (@alice)')
  assert.equal((await connector.tracked('acme/web!42'))?.pipelineSettled, true)
})

test('an open MR pipeline failure carries the failed job names and the MR own-branch pipeline id', async t => {
  const clock = { now: T0 }
  const rt = runtime(clock, {})
  const open = mr({ headPipeline: pipeline({ id: 8100, status: 'failed', ref: 'feat/ledger-sync' }), updatedAt: T0 })
  const remote = client({ mrs: { '42': open }, jobs: [{ id: 1, name: 'unit', stage: 'test', status: 'failed', failureReason: 'script_failure' }, { id: 2, name: 'lint', stage: 'test', status: 'success' }] })
  const connector = new GitLabConnector({ client: remote })
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  await connector.followMr('sess-work', { projectPath: 'acme/web', iid: 42 })
  await connector.pollOnce()
  assert.deepEqual(rt.emitted.map(event => [event.id, event.origin.eventType]), [['pipeline:501:8100:failed', 'mr_pipeline']])
  const body = JSON.parse(rt.emitted[0]!.body)
  assert.deepEqual(body.failedJobNames, ['unit'])
  assert.equal(body.readyForReleaseTag, false)
  assert.equal(rt.emitted[0]?.origin.coordinates.pipelineId, 8100)
  // A closed MR settles silently.
  remote.mergeRequest = async () => mr({ state: 'closed' })
  assert.equal(await connector.pollOnce(), 0)
  assert.equal((await rt.access.list({ kind: 'merge_request', states: ['closed'] })).length, 1)
})

test('observeOutbound binds the session to the MR named in the receipt, only in the owner turn', async t => {
  const clock = { now: T0 }
  const rt = runtime(clock, {})
  // glab prints raw JSON (no envelope).
  const fp = fakePorts({ runScript: [() => ({ code: 0, stderr: '', stdout: JSON.stringify({ id: 100, iid: 42, project_id: 501, title: 'Add ledger sync', state: 'opened', references: { full: 'acme/web!42' },
    source_branch: 'feat/ledger-sync', web_url: `https://${HOST}/acme/web/-/merge_requests/42` }) })] })
  const connector = new GitLabConnector({ client: client({}), glabCommand: '/fake/glab' })
  t.after(() => connector.stop())
  const base: ObservedToolExecution = {
    sessionId: 'sess-work', toolName: 'Bash', exitCode: 0, stderr: '', cwd: '/work/web', at: T0, ownerTurn: true,
    command: 'glab mr create --fill --yes',
    stdout: `remote: https://${HOST}/acme/web/-/merge_requests/42`,
  }
  assert.deepEqual(await connector.observeOutbound(base, env(fp)), [{
    connector: 'gitlab', kind: 'merge_request', key: 'acme/web!42', partition: PARTITION, threadId: 'acme/web',
    extra: { projectPath: 'acme/web', iid: 42, webUrl: `https://${HOST}/acme/web/-/merge_requests/42` },
  }])
  // No reference in the receipt: one read-only `glab mr view` resolves it from the command's cwd.
  const resolved = await connector.observeOutbound({ ...base, command: 'glab mr merge 42', stdout: 'Merged' }, env(fp))
  assert.deepEqual(resolved, [{
    connector: 'gitlab', kind: 'merge_request', key: 'acme/web!42', partition: PARTITION, threadId: 'acme/web', summary: 'Add ledger sync',
    extra: { projectPath: 'acme/web', iid: 42, projectId: 501, sourceBranch: 'feat/ledger-sync', webUrl: `https://${HOST}/acme/web/-/merge_requests/42` },
  }])
  assert.deepEqual(fp.runs[0]!.args, ['mr', 'view', '42', '-F', 'json'])
  assert.equal(fp.runs[0]!.opts?.cwd, '/work/web')
  // Background turns, subagents, failures and unrelated commands never create bindings.
  const quiet = fakePorts()
  assert.deepEqual(await connector.observeOutbound({ ...base, ownerTurn: false, stdout: `https://${HOST}/acme/web/-/merge_requests/42` }, env(quiet)), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, ownerTurn: undefined }, env(quiet)), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, exitCode: 1 }, env(quiet)), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, command: 'npm test' }, env(quiet)), [])
  assert.deepEqual(await connector.observeOutbound({ ...base, toolName: 'Read' }, env(quiet)), [])
  assert.equal(fp.runs.length, 1)
})

test('bindingsChanged polls at once for the merge request the runtime just bound, instead of at the next idle poll', async t => {
  const clock = { now: T0 }
  const rt = runtime(clock, {})
  const c = client({ mrs: { 42: mr({ updatedAt: T0 + MIN }) }, todos: [] })
  const connector = new GitLabConnector({ client: c })
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  const reads = () => c.calls.filter(call => call.startsWith('mr:')).length
  assert.equal(reads(), 0, 'the first poll found nothing tracked')
  // The runtime stores the binding of a `glab mr create` receipt, then tells the connector.
  const fp = fakePorts({ runScript: [() => ({ code: 0, stderr: '', stdout: JSON.stringify({ id: 100, iid: 42, project_id: 501, title: 'Add ledger sync', state: 'opened', references: { full: 'acme/web!42' },
    source_branch: 'feat/ledger-sync', web_url: `https://${HOST}/acme/web/-/merge_requests/42` }) })] })
  const call: ObservedToolExecution = {
    sessionId: 'sess-work', toolName: 'Bash', exitCode: 0, stderr: '', cwd: '/work/web', at: T0, ownerTurn: true,
    command: 'glab mr create --fill --yes', stdout: `remote: https://${HOST}/acme/web/-/merge_requests/42`,
  }
  const [input] = await connector.observeOutbound(call, env(fp))
  await rt.ctx.bind!('sess-work', input)
  await connector.bindingsChanged()
  assert.deepEqual(c.calls.filter(call => call.startsWith('mr:')), ['mr:acme/web/42'], 'the merge request is polled now, by the path of its project')
  // Nothing to poll for a connector that is not running.
  await connector.stop()
  await connector.bindingsChanged()
  assert.equal(reads(), 1)
})

test('followMr renews an existing binding and keeps the longest expiry', async t => {
  const clock = { now: T0 }
  const rt = runtime(clock, {})
  const connector = new GitLabConnector({ client: client({}) })
  t.after(() => connector.stop())
  await connector.start(rt.ctx)
  const first = await connector.followMr('sess-work', { projectPath: 'acme/web', iid: 42, title: 'Add ledger sync' })
  assert.equal(first?.sessionId, 'sess-work')
  assert.equal(first?.expiresAt, T0 + 24 * 3600_000)
  clock.now = T0 + 60 * MIN
  const renewed = await connector.followMr(undefined, { projectPath: 'acme/web', iid: 42 })
  assert.equal(renewed?.id, first?.id)
  assert.equal(renewed?.sessionId, 'sess-work')
  assert.equal(renewed?.expiresAt, T0 + 25 * 60 * MIN)
  assert.equal((await rt.access.list({ kind: 'merge_request' })).length, 1)
})
