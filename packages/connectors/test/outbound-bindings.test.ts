/**
 * UT-003 / TC-003: a successful outbound CLI run in the owner's turn makes
 * the matching connector register one unified `SessionBinding` row for the
 * working session. Every channel writes to the same table, so the recall
 * candidates and the handoff see them alike.
 * All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ObservedToolExecution, SessionBinding, SessionBindingInput } from '@vega/core'
import { bindingEvidence, listBindings, transferBindings } from '@vega/core'
import { DEFAULT_CONFIG } from '../src/shared/sourceContracts.js'
import { DingTalkConnector } from '../src/dingtalk/connector.js'
import { GitLabConnector } from '../src/gitlab/connector.js'
import type { GitLabClient, GitLabIdentity } from '../src/gitlab/client.js'
import { MulticaConnector } from '../src/multica/connector.js'
import { fakePorts, ok } from './support/helpers.js'
import { fakeRuntime } from './support/runtime.js'

const T0 = Date.UTC(2026, 11, 20, 1, 0, 0)
const MIN = 60_000
const SESSION = 'sess-work'
const DWS_PROFILE = '9000000001:user-demo-0001'
const SELF_OPEN = 'ou-me-0001'
const PEER = 'ou-alice-0001'
const CONVERSATION = 'cid-o2o-alice'
const HOST = 'git.example.invalid'
const ISSUE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const AGENT = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
const WS = '11111111-2222-4333-8444-555555555555'

type Sniffer = { observeOutbound?(call: ObservedToolExecution, ctx: unknown): Promise<SessionBindingInput[]> }

test('observeOutbound_DwsGlabMultica_RegistersUnifiedSessionBindings', async t => {
  const clock = { now: T0 + 10 * MIN }
  const rt = fakeRuntime({ clock })
  const dwsPorts = fakePorts({ runScript: [
    () => ok({ openTaskId: 'task-0001', sendStatus: 'SUCCESS', openMessageId: 'mid-out-0001', openConversationId: CONVERSATION, retryable: false }),
    () => ok({ messages: [{ messageId: 'mid-out-0001', openMessageId: 'mid-out-0001', conversationId: CONVERSATION, openConversationId: CONVERSATION,
      createTime: '2026-12-20 09:00:30', text: 'Demo build is ready for review', sender: 'Me', senderOpenDingTalkId: SELF_OPEN, isSelf: true }] }),
    () => ok({ conversationInfo: { openConversationId: CONVERSATION, singleChat: true, title: 'Alice' } }),
  ] })
  const identity: GitLabIdentity = { id: 7, username: 'demo', name: 'Demo User', host: HOST, partition: 'part-gitlab-demo' }
  const gitlabClient: GitLabClient = {
    identity, partition: identity.partition, current: async () => true,
    pendingTodos: async () => [], mergeRequest: async () => undefined, pipelinesBySha: async () => [], pipelineJobs: async () => [],
  }
  const multicaClient = {
    workspaceId: WS, partition: 'part-multica-demo', current: async () => true,
    issue: async () => ({ id: ISSUE, workspace_id: WS, identifier: 'DEMO-101', title: 'Add offline mode', status: 'in_progress',
      assignee_type: 'agent', assignee_id: AGENT, updated_at: new Date(T0).toISOString() }),
    runs: async () => [], comments: async () => [], subscribe: async () => {},
  }
  const connectors = [
    new DingTalkConnector({ ports: dwsPorts.ports, config: { ...DEFAULT_CONFIG, corpId: '9000000001', accountId: 'user-demo-0001', listen: { o2o: true, atMe: false, groups: [], liveOnly: true }, dwsBinary: '/fake/dws' }, dwsCommand: '/fake/dws' }),
    new GitLabConnector({ client: gitlabClient, glabCommand: '/fake/glab' }),
    new MulticaConnector({ client: multicaClient, inbox: false }),
  ]
  for (const connector of connectors) t.after(() => connector.stop?.())
  const env = { process: { run: dwsPorts.ports.run, spawn: dwsPorts.ports.spawn }, config: {}, now: () => clock.now, log: () => {} }
  const calls: ObservedToolExecution[] = [
    {
      sessionId: SESSION, toolName: 'Bash', exitCode: 0, stderr: '', at: T0 + MIN, ownerTurn: true,
      command: `dws chat message send --open-dingtalk-id ${PEER} --content "Demo build is ready for review" --profile ${DWS_PROFILE} --format json`,
      stdout: JSON.stringify({ ok: true, outcome: 'pending', data: { success: true, result: { openTaskId: 'task-0001' } } }),
    },
    {
      sessionId: SESSION, toolName: 'Bash', exitCode: 0, stderr: '', cwd: '/work/demo', at: T0 + 2 * MIN, ownerTurn: true,
      command: 'glab mr create --fill --yes',
      stdout: `remote: https://${HOST}/acme/web/-/merge_requests/42`,
    },
    {
      sessionId: SESSION, toolName: 'Bash', exitCode: 0, stderr: '', at: T0 + 3 * MIN, ownerTurn: true,
      command: `multica issue create --title "Add offline mode" --assignee-id ${AGENT} --output json`,
      stdout: JSON.stringify({ id: ISSUE, workspace_id: WS, assignee_id: AGENT, assignee_type: 'agent', identifier: 'DEMO-101', updated_at: new Date(T0).toISOString(), status: 'in_progress' }),
    },
  ]

  // The runtime registers what each connector extracts, exactly as `VegaRuntime.observeToolExecution` does.
  const register = async (connector: Sniffer, call: ObservedToolExecution): Promise<SessionBinding[]> => {
    if (!connector.observeOutbound || !rt.ctx.bind) return []
    const rows: SessionBinding[] = []
    for (const input of await connector.observeOutbound(call, env)) rows.push(await rt.ctx.bind(call.sessionId, input))
    return rows
  }
  const [message, mergeRequest, issue] = await Promise.all(connectors.map((connector, index) => register(connector as Sniffer, calls[index]!)))

  // One unified table: three rows for the same working session, one per channel, all open.
  const bindings = await listBindings(rt.table, { sessionId: SESSION }, clock.now)
  assert.equal(bindings.length, 3)
  assert.deepEqual(
    bindings.map(binding => [binding.connector, binding.kind, binding.key, binding.state, binding.threadId]).sort(),
    [
      ['dingtalk', 'outbound_message', 'mid-out-0001', 'open', CONVERSATION],
      ['gitlab', 'merge_request', 'acme/web!42', 'open', 'acme/web'],
      ['multica', 'issue', ISSUE, 'open', ISSUE],
    ].sort(),
  )
  const DAY = 86_400_000
  // Rows start when the outbound action happened: the message binding at the verified send time, the others now.
  assert.deepEqual(
    bindings.map(binding => [binding.id.slice(0, 5), binding.createdAt, binding.expiresAt]).sort(),
    [['bind-', T0 + 30_000, T0 + 30_000 + DAY], ['bind-', clock.now, clock.now + DAY], ['bind-', clock.now, clock.now + DAY]].sort(),
  )
  assert.deepEqual([message?.[0]?.peer, message?.[0]?.summary], ['Alice', 'Demo build is ready for review'])
  assert.equal(mergeRequest?.[0]?.summary, undefined, 'a bare receipt carries no title')
  assert.equal(issue?.[0]?.summary, 'DEMO-101')

  // A later inbound event finds the session through the key of any of the three rows.
  for (const key of ['mid-out-0001', 'acme/web!42', ISSUE]) {
    const hits = (await listBindings(rt.table, {}, clock.now)).filter(binding => binding.key === key)
    assert.deepEqual(hits.map(binding => binding.sessionId), [SESSION])
  }

  // The recall candidates see the same three clues, by kind and connector.
  assert.deepEqual(
    bindingEvidence(bindings).map(item => [item.connector, item.kind]).sort(),
    [['dingtalk', 'outbound_message'], ['gitlab', 'merge_request'], ['multica', 'issue']].sort(),
  )

  // Background turns and failed runs register nothing, for every connector.
  for (const [index, connector] of connectors.entries()) {
    assert.deepEqual(await register(connector as Sniffer, { ...calls[index]!, ownerTurn: false }), [])
    assert.deepEqual(await register(connector as Sniffer, { ...calls[index]!, sessionId: 'sess-bg', ownerTurn: undefined, exitCode: 1 }), [])
  }
  assert.equal((await listBindings(rt.table, { sessionId: 'sess-bg' }, clock.now)).length, 0)

  // A handoff moves every open binding of the session in one step.
  assert.equal(await transferBindings(rt.table, SESSION, 'sess-handoff', clock.now), 3)
  assert.equal((await listBindings(rt.table, { sessionId: SESSION }, clock.now)).length, 0)
  assert.deepEqual(
    (await listBindings(rt.table, { sessionId: 'sess-handoff' }, clock.now)).map(binding => binding.key).sort(),
    [ISSUE, 'acme/web!42', 'mid-out-0001'].sort(),
  )
})
