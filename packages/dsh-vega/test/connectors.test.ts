/**
 * The connector catalog and the `connectors` mode of the panel. A channel that
 * is off gets a placeholder client and is neither probed nor read; a channel
 * that is on is preflighted, its stream is started through the kernel's
 * `VegaRuntime`, the main session is reminded once, "Recheck" hot-starts it,
 * and the events of every connector go into the pipeline.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { GitLabClient } from '@vega/connectors/gitlab'
import type { MulticaClient } from '@vega/connectors/multica'
import { composePreflightAlert, defineReport } from '@vega/core'
import type { ConnectorRuntimeContext, EventConnector, ObservedToolExecution, SessionBinding, VegaEvent } from '@vega/core'
import { VegaRemote } from '../src/activity.js'
import { createConnectorCatalog, preflightMessage } from '../src/connectors.js'
import type { ConnectorCard, ConnectorCatalogOptions } from '../src/connectors.js'
import type { HostPorts, OutboundMessage, RunResult } from '../src/contract.js'
import type { KvTable } from '@vega/core'
import type { DingTalkConnectorOptions } from '@vega/connectors/dingtalk'
import type { PluginState } from '../src/plugin.js'

const T0 = Date.UTC(2026, 11, 22, 1, 0, 0)
const CORP = 'corp-demo'
const ACCOUNT = 'user-me'
const WS = '11111111-2222-4333-8444-555555555555'

const notFound = (): RunResult => ({ code: 127, stdout: '', stderr: 'command not found' })
const version = (): RunResult => ({ code: 0, stdout: 'demo cli 1.0.0\n', stderr: '' })
const profiles = (current: string[]): RunResult => ({
  code: 0, stderr: '',
  stdout: JSON.stringify({ success: true, profiles: current.map(p => { const [corpId, userId] = p.split(':'); return { profile: p, corpId, userId, status: 'active', isCurrent: true } }) }),
})

/** The DingTalk connector runs with these settings; a live-only subscription to direct chats. */
const config: DingTalkConnectorOptions['config'] = {
  accountId: ACCOUNT, corpId: CORP, artifactTtlMs: 1000, staleAfterMs: 1000,
  listen: { o2o: true, atMe: false, groups: [], liveOnly: true },
}

/** The host ports of the catalog and the kernel storage; they share one set of tables. Every call is recorded. */
function fakePorts(script: Array<() => RunResult> = []) {
  const tables = new Map<string, Map<string, unknown>>()
  const rowsOf = (name: string): Map<string, unknown> => {
    let rows = tables.get(name)
    if (!rows) { rows = new Map(); tables.set(name, rows) }
    return rows
  }
  const table = <T>(name: string): KvTable<T> => {
    const rows = rowsOf(name)
    return {
      get: async key => rows.get(key) as T | undefined,
      put: async (key, value) => { rows.set(key, value) },
      delete: async key => { rows.delete(key) },
      entries: async () => [...rows] as Array<[string, T]>,
      size: async () => rows.size,
    }
  }
  const store = {
    artifacts: table<unknown>('artifacts'), watches: table<unknown>('watches'), deliveries: table<unknown>('deliveries'), checkpoints: table<unknown>('checkpoints'),
    tasks: table<unknown>('tasks'), meta: table<{ value: string }>('meta'), bindings: table<SessionBinding>('bindings'),
  }
  const runs: string[] = []
  const delivered: Array<{ sessionId: string; message: OutboundMessage }> = []
  const spawns: string[][] = []
  const run = async (cmd: string, args: string[]): Promise<RunResult> => { runs.push([cmd, ...args].join(' ')); return script.shift()?.() ?? notFound() }
  const spawn = (_cmd: string, args: string[], _opts: unknown, sink: { onStdoutLine(line: string): void; onStderrLine(line: string): void; onExit(code: number | null, signal: string | null): void }) => {
    spawns.push(args)
    // The listener settles at once: the CLI reports the subscription as ready on stderr, and it exits when it is told to.
    queueMicrotask(() => sink.onStderrLine(`[event] ready event_key=${args[2]} bus_pid=1 subscribe_id=sub-${args[2]}`))
    return { kill() { queueMicrotask(() => sink.onExit(0, null)) } }
  }
  const runtime = {
    storage: { table: async <T>(name: string) => table<T>(name), secret: async () => new Uint8Array(32).fill(7) },
    process: { run, spawn },
    now: () => T0,
    log: () => {},
  }
  const ports = {
    store: async () => store,
    run,
    spawn: () => ({ kill() {} }),
    deliver: async (sessionId: string, message: OutboundMessage) => { delivered.push({ sessionId, message }); return 'accepted' as const },
    now: () => T0,
    secret: () => new Uint8Array(32).fill(7),
    log: () => {},
  } as unknown as HostPorts
  return { ports, runtime, runs, delivered, store, spawns, rowsOf }
}

const off = { dingtalk: false, gitlab: false, multica: false }
const never = async (): Promise<never> => { throw new Error('MUST_NOT_BE_CALLED') }

test('a channel that is off gets a placeholder: nothing is probed, no local credential is read, and the main session is not told', async () => {
  const fp = fakePorts()
  const catalog = await createConnectorCatalog({ ports: fp.ports, config, enabled: off, gitlabClient: never, multicaClient: never, commandTimeoutMs: 5_000,
    notify: never, runtime: fp.runtime, ingest: never })
  const cards = await catalog.start()
  assert.deepEqual(cards.map(card => [card.id, card.enabled, card.state, card.report]), [
    ['dingtalk', false, 'idle', undefined], ['gitlab', false, 'idle', undefined], ['multica', false, 'idle', undefined],
  ])
  assert.deepEqual(fp.runs, [])
  assert.deepEqual(cards.map(card => card.partition), [`${CORP}:${ACCOUNT}`, 'gitlab:unbound', 'multica:unbound'])
  await catalog.stop()
})

test('switching GitLab on reads the login of glab at once: the connector does not stay on its placeholder until a restart', async () => {
  const partition = createHash('sha256').update('gitlab:v1:git.example:7').digest('hex').slice(0, 24)
  const client: GitLabClient = {
    identity: { id: 7, username: 'alice', name: 'Alice', host: 'git.example', partition }, partition,
    current: async () => true, pendingTodos: async () => [], mergeRequest: async () => undefined, pipelinesBySha: async () => [], pipelineJobs: async () => [],
  }
  // Off while the catalog is built, so no login is read; once it is switched on, glab answers the preflight with the same account.
  const fp = fakePorts([version, () => ({ code: 0, stdout: JSON.stringify({ id: 7, username: 'alice', name: 'Alice', web_url: 'https://git.example/alice' }), stderr: '' })])
  const read: string[] = []
  const catalog = await createConnectorCatalog({ ports: fp.ports, config, enabled: { ...off }, commandTimeoutMs: 5_000,
    gitlabClient: async () => { read.push('glab'); return client }, multicaClient: never,
    notify: async () => true, runtime: fp.runtime, ingest: never })
  await catalog.start()
  assert.deepEqual(read, [], 'nothing is read for a channel that is off')
  const card = (await catalog.apply({ action: 'toggle', id: 'gitlab', enabled: true })).find(item => item.id === 'gitlab')!
  assert.deepEqual(read, ['glab'], 'the switch reads the login itself, not what was on when the catalog was built')
  assert.deepEqual([card.enabled, card.partition, card.report?.status, card.state], [true, partition, 'ready', 'running'])
  await catalog.stop()
})

test('every card says whether the panel may switch it; switching Multica on reads the local profile once and starts the follow-up, switching it off reads nothing more', async () => {
  const client: MulticaClient = {
    workspaceId: WS, partition: `multica:${WS}`, current: async () => true, me: async () => 'member-1',
    issue: async () => undefined, runs: async () => [], comments: async () => [], subscribe: async () => {},
  } as unknown as MulticaClient
  const fp = fakePorts()
  const read: string[] = []
  const catalog = await createConnectorCatalog({ ports: fp.ports, config, enabled: { ...off }, commandTimeoutMs: 5_000, gitlabClient: never,
    multicaClient: async () => { read.push('multica'); return client },
    notify: async () => true, runtime: fp.runtime, ingest: never, fixed: ['dingtalk'] })
  // The DingTalk account is bound in the connection panel; every other card carries the switch.
  assert.deepEqual((await catalog.start()).map(card => [card.id, card.enabled, card.switchable]), [['dingtalk', false, false], ['gitlab', false, true], ['multica', false, true]])
  assert.deepEqual(read, [], 'nothing is read while the channel is off')
  const on = (await catalog.apply({ action: 'toggle', id: 'multica', enabled: true })).find(card => card.id === 'multica')!
  assert.deepEqual(read, ['multica'], 'the switch reads the profile itself, not what was on when the catalog was built')
  assert.deepEqual([on.enabled, on.switchable, on.partition, on.report?.status, on.state], [true, true, `multica:${WS}`, 'ready', 'running'])
  assert.match(on.report?.message ?? '', /signed in as member member-1 in workspace/)
  const stopped = (await catalog.apply({ action: 'toggle', id: 'multica', enabled: false })).find(card => card.id === 'multica')!
  assert.deepEqual([stopped.enabled, stopped.switchable, stopped.state, read], [false, true, 'stopped', ['multica']])
  await catalog.stop()
})

test('the DingTalk CLI is missing: the channel is suspended and the main session is reminded once; once the CLI works, "Recheck" starts the stream', async () => {
  const script: Array<() => RunResult> = [notFound, notFound, notFound]
  const fp = fakePorts(script)
  const notified: OutboundMessage[] = []
  const catalog = await createConnectorCatalog({ ports: fp.ports, config, enabled: { ...off, dingtalk: true }, gitlabClient: never, multicaClient: never, commandTimeoutMs: 5_000,
    notify: async message => { notified.push(message); return true }, runtime: fp.runtime, ingest: never })
  const dingtalk = (await catalog.start()).find(card => card.id === 'dingtalk')!
  assert.deepEqual([dingtalk.enabled, dingtalk.state, dingtalk.report?.status, dingtalk.code], [true, 'suspended', 'missing-binary', 'CONNECTOR_MISSING_BINARY'])
  assert.match(dingtalk.report?.installHint ?? '', /Install the DingTalk Workbench CLI/)
  assert.deepEqual(fp.runs.map(command => command.split(' ')[0]), ['dws', '/opt/homebrew/bin/dws', '/usr/local/bin/dws'])
  assert.equal((catalog.cards().find(card => card.id === 'gitlab'))?.report, undefined, 'a channel that is off stays unchecked')
  assert.equal(notified.length, 1)
  assert.deepEqual([notified[0]!.summary, notified[0]!.meta.source, notified[0]!.meta.messageId, notified[0]!.meta.sentAt],
    ['Connector check · dingtalk needs attention', 'vega-preflight', 'preflight:dingtalk:missing-binary', T0])
  assert.match(notified[0]!.text, /^\[VEGA PREFLIGHT\]/)
  assert.match(notified[0]!.text, /dingtalk/)

  // A restart with the same failure stays silent.
  script.push(notFound, notFound, notFound)
  await catalog.start()
  assert.equal(notified.length, 1)

  // The CLI is installed and signed in: "Recheck" starts the listener.
  script.push(version, () => profiles([`${CORP}:${ACCOUNT}`]))
  const after = (await catalog.apply({ action: 'recheck', id: 'dingtalk' })).find(card => card.id === 'dingtalk')!
  assert.deepEqual([after.state, after.report?.status, after.code, after.enabled], ['running', 'ready', undefined, true])
  assert.deepEqual(fp.spawns.map(args => args.slice(0, 4)), [['event', 'consume', 'user_im_message_receive_o2o_all', '--flatten']])
  assert.equal(notified.length, 1)
  await catalog.stop()
})

test('the reminder has a stable id per failure set and an English text without credentials', () => {
  const alert = composePreflightAlert([{ connector: 'gitlab', displayName: { en: 'GitLab', zh: 'GitLab' }, status: 'unauthenticated', binary: 'glab', code: 'CONNECTOR_UNAUTHENTICATED', loginHint: 'glab auth login' }])
  const message = preflightMessage(alert, T0)
  assert.deepEqual([message.summary, message.meta.messageId, message.meta.chatType, message.meta.sentAt], ['Connector check · gitlab needs attention', 'preflight:gitlab:unauthenticated', 'event', T0])
  assert.match(message.text, /glab auth login/)
  assert.equal(message.text, alert.text)
})

test('the switch is stored and outlives the catalog; an unknown connector is refused; the account of the connection panel is not switched here', async () => {
  const fp = fakePorts()
  const options: ConnectorCatalogOptions = { ports: fp.ports, config, enabled: { ...off, gitlab: true }, gitlabClient: never, multicaClient: never, commandTimeoutMs: 5_000,
    notify: async () => true, runtime: fp.runtime, ingest: never, fixed: ['dingtalk'] }
  const catalog = await createConnectorCatalog(options)
  await catalog.start()
  const toggled = await catalog.apply({ action: 'toggle', id: 'gitlab', enabled: false })
  assert.equal(toggled.find(card => card.id === 'gitlab')?.enabled, false)
  await assert.rejects(catalog.apply({ action: 'recheck', id: 'nope' }), /UNKNOWN_CONNECTOR/)
  // The DingTalk account is bound in the connection panel: the card may be rechecked, not switched.
  await assert.rejects(catalog.apply({ action: 'toggle', id: 'dingtalk', enabled: true }), /UNKNOWN_CONNECTOR/)
  assert.deepEqual((await catalog.apply({ action: 'recheck', id: 'dingtalk' })).map(card => [card.id, card.enabled]), [['dingtalk', false], ['gitlab', false], ['multica', false]])
  // A new catalog on the same store sees the stored choice, which wins over the configuration seed.
  const again = await createConnectorCatalog(options)
  assert.equal(again.cards().find(card => card.id === 'gitlab')?.enabled, false)
  assert.deepEqual((await again.start()).map(card => [card.id, card.state]), [['dingtalk', 'idle'], ['gitlab', 'idle'], ['multica', 'idle']])
  await catalog.stop()
  await again.stop()
})

test('a switch the owner stored on outlives the catalog: the login is read when the catalog is rebuilt, so the channel never starts on its placeholder', async () => {
  const client: MulticaClient = {
    workspaceId: WS, partition: `multica:${WS}`, current: async () => true, me: async () => 'member-1',
    issue: async () => undefined, runs: async () => [], comments: async () => [], subscribe: async () => {},
  } as unknown as MulticaClient
  const fp = fakePorts()
  const read: string[] = []
  const options: ConnectorCatalogOptions = { ports: fp.ports, config, enabled: { ...off }, commandTimeoutMs: 5_000, gitlabClient: never,
    multicaClient: async () => { read.push('multica'); return client },
    notify: async () => true, runtime: fp.runtime, ingest: never, fixed: ['dingtalk'] }
  const first = await createConnectorCatalog(options)
  await first.start()
  await first.apply({ action: 'toggle', id: 'multica', enabled: true })
  await first.stop()
  // The plugin restarts on the same store: the configuration seed still says off, the stored switch says on.
  read.length = 0
  const again = await createConnectorCatalog(options)
  const multica = (await again.start()).find(card => card.id === 'multica')!
  assert.deepEqual(read, ['multica'], 'the login is read for a channel the owner switched on, whatever the seed says')
  assert.deepEqual([multica.enabled, multica.partition, multica.report?.status, multica.state], [true, `multica:${WS}`, 'ready', 'running'])
  assert.doesNotMatch(multica.report?.message ?? '', /another account/)
  await again.stop()
})

test('GitLab: after the login "Recheck" rebuilds the connector with the real account', async () => {
  const fp = fakePorts()
  let loggedIn = false
  const client: GitLabClient = {
    identity: { id: 7, username: 'demo', name: 'Demo User', host: 'git.example.invalid', partition: 'part-gitlab-demo' },
    partition: 'part-gitlab-demo', current: async () => true,
    pendingTodos: async () => [], mergeRequest: async () => undefined, pipelinesBySha: async () => [], pipelineJobs: async () => [],
  }
  const catalog = await createConnectorCatalog({ ports: fp.ports, config, enabled: { ...off, gitlab: true }, commandTimeoutMs: 5_000, notify: async () => true,
    multicaClient: never, runtime: fp.runtime, ingest: never, gitlabClient: async () => (loggedIn ? client : undefined) })
  const before = (await catalog.start()).find(card => card.id === 'gitlab')!
  assert.deepEqual([before.partition, before.state, before.code], ['gitlab:unbound', 'suspended', 'CONNECTOR_MISSING_BINARY'])
  loggedIn = true
  const after = (await catalog.apply({ action: 'recheck', id: 'gitlab' })).find(card => card.id === 'gitlab')!
  assert.equal(after.partition, 'part-gitlab-demo')
  // The CLI is still missing for the preflight in this fixture; the account is bound now.
  assert.equal(after.state, 'suspended')
  await catalog.stop()
})

test('the events of the connectors go into the pipeline; a tool receipt reaches the running connectors and what they extract is bound', async () => {
  const fp = fakePorts()
  const ingested: Array<{ connector: string; event: VegaEvent }> = []
  const observed: ObservedToolExecution[] = []
  let starts = 0
  const stream: EventConnector = {
    id: 'stream', displayName: { en: 'Stream', zh: 'Stream' },
    preflight: async () => defineReport('stream', { status: 'ready', binary: 'stream' }, T0),
    async start(context: ConnectorRuntimeContext) {
      starts++
      assert.equal(await context.emit({ id: 'in-1', partition: 'demo', attention: 'direct', timestamp: T0, summary: 'hello', body: 'hello', origin: { connector: 'stream', coordinates: {} } }), 'processed')
    },
    async stop() {},
    async observeOutbound(call) {
      observed.push(call)
      return call.exitCode === 0 && call.ownerTurn === true ? [{ connector: 'stream', kind: 'expectation', key: 'build:42', partition: 'demo' }] : []
    },
  }
  const suspended: EventConnector = {
    id: 'suspended', displayName: { en: 'Suspended', zh: 'Suspended' },
    preflight: async () => { throw new Error('CONNECTOR_MISSING_BINARY') },
    start: never, stop: async () => {}, observeOutbound: never,
  }
  const catalog = await createConnectorCatalog({ ports: fp.ports, config, enabled: off, gitlabClient: never, multicaClient: never, commandTimeoutMs: 5_000,
    notify: async () => true, runtime: fp.runtime, extra: [stream, suspended],
    ingest: async (connector, event) => { ingested.push({ connector: connector.id, event }); return 'processed' } })
  const cards = await catalog.start()
  // No fixed list here: every card carries the switch, the further connectors of the host included.
  assert.deepEqual(cards.map(card => [card.id, card.enabled, card.state, card.switchable]), [
    ['dingtalk', false, 'idle', true], ['gitlab', false, 'idle', true], ['multica', false, 'idle', true], ['stream', true, 'running', true], ['suspended', true, 'suspended', true],
  ])
  assert.deepEqual([starts, ingested.map(item => [item.connector, item.event.id])], [1, [['stream', 'in-1']]])
  assert.equal(cards.find(card => card.id === 'stream')!.lastEventAt, T0)
  assert.equal(catalog.connector('stream'), stream)
  assert.equal(catalog.connector('nope'), undefined)

  const bindings = await catalog.observe({ sessionId: 'session-a', toolName: 'Bash', command: 'stream send', exitCode: 0, stdout: '', stderr: '', ownerTurn: true })
  const refused = await catalog.observe({ sessionId: 'session-a', toolName: 'Bash', command: 'stream send', exitCode: 1, stdout: '', stderr: '', ownerTurn: true })
  await catalog.observe({ sessionId: 'session-b', toolName: 'Bash', command: 'stream send', exitCode: 0, stdout: '', stderr: '', ownerTurn: false })
  // A suspended connector is not running: its `observeOutbound` (which would throw) is never asked.
  assert.deepEqual([observed.length, bindings.map(binding => [binding.sessionId, binding.connector, binding.key]), refused], [3, [['session-a', 'stream', 'build:42']], []])
  assert.deepEqual([...fp.rowsOf('bindings')].map(([key, binding]) => [key === `bind:${(binding as SessionBinding).id}`, (binding as SessionBinding).kind]), [[true, 'expectation']])
  await catalog.stop()
  assert.deepEqual((await catalog.observe({ sessionId: 'session-a', toolName: 'Bash', command: 'x', exitCode: 0, stdout: '', stderr: '' })).length, 0, 'nothing runs after the stop')
})

async function remoteFixture(t: TestContext, catalog: { cards(): ConnectorCard[]; apply(command: never): Promise<ConnectorCard[]> } | undefined) {
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose() })
  new TypertRegistry(ctx)
  const gateway = new TypertGatewayService(ctx, {})
  const state = { running: false, connectors: catalog } as unknown as PluginState
  const remote = new VegaRemote(ctx, state)
  const peer = (kind: string) => ({ ctx, principal: { kind }, signal: new AbortController().signal, interactions: 'none', id: 'test' }) as unknown as PeerScope
  const call = (input: unknown, kind = 'owner') =>
    gateway.invoke({ namespace: 'vega', method: 'activity', args: { input }, peer: peer(kind) }) as Promise<
      { ok: true; snapshot: { connectors?: ConnectorCard[] } } | { ok: false; error: string }
    >
  return { call, state, remote, ctx }
}

test('the panel: the `connectors` mode returns the health rows and runs a recheck; an unknown id and a caller who is not the owner are refused', async t => {
  const fp = fakePorts()
  const client: MulticaClient = {
    workspaceId: WS, partition: 'part-multica-demo', current: async () => true,
    issue: async () => undefined, runs: async () => [], comments: async () => [], subscribe: async () => {},
  } as unknown as MulticaClient
  const catalog = await createConnectorCatalog({ ports: fp.ports, config, enabled: { ...off, multica: true }, gitlabClient: never, commandTimeoutMs: 5_000, notify: async () => true,
    runtime: fp.runtime, ingest: async () => 'processed', multicaClient: async () => client })
  t.after(() => catalog.stop())
  await catalog.start()
  const { call, state, remote, ctx } = await remoteFixture(t, catalog as never)
  // Even where the upstream policy lets a guest through, the remote itself refuses.
  ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  const read = await call({ mode: 'connectors' })
  assert.ok(read.ok)
  assert.deepEqual(read.snapshot.connectors?.map(card => [card.id, card.enabled]), [['dingtalk', false], ['gitlab', false], ['multica', true]])
  // The bound client is trusted without the identity call: no profile is read.
  assert.equal(read.snapshot.connectors?.find(card => card.id === 'multica')?.partition, 'part-multica-demo')
  assert.equal((await call({ mode: 'connectors', command: { action: 'recheck', id: 'nope' } })).ok, false)
  assert.equal((await call({ mode: 'connectors', command: { action: 'explode', id: 'multica' } })).ok, false)
  assert.equal((await call({ mode: 'connectors', command: { action: 'toggle', id: 'multica', enabled: 'yes' } })).ok, false)
  // Without the owner on the invocation the remote refuses before any read.
  assert.equal((await remote.activity({ mode: 'connectors' }, new AbortController().signal)).ok, false)
  assert.equal((await call({ mode: 'connectors' }, 'guest')).ok, false)
  const rechecked = await call({ mode: 'connectors', command: { action: 'recheck', id: 'multica' } })
  assert.equal(rechecked.ok, true)
  assert.equal(rechecked.snapshot.connectors?.find(card => card.id === 'multica')?.state, 'running')
  assert.equal(state.activityRpcSeen, true)
  const missing = await remoteFixture(t, undefined)
  assert.deepEqual(await missing.call({ mode: 'connectors' }), { ok: false, error: 'Connector status is not available yet.' })
})

test('a failing connector never holds back the healthy ones, and a failing stream is reported with its error', async () => {
  const fp = fakePorts()
  let context: ConnectorRuntimeContext | undefined
  const broken: EventConnector = {
    id: 'broken', displayName: { en: 'Broken', zh: 'Broken' },
    preflight: async () => defineReport('broken', { status: 'ready', binary: 'broken' }, T0),
    async start(runtime) { context = runtime; throw new Error('CONNECTOR_CHECK_FAILED') },
    stop: async () => {}, observeOutbound: never,
  }
  const healthy: EventConnector = { id: 'healthy', displayName: { en: 'Healthy', zh: 'Healthy' }, preflight: async () => defineReport('healthy', { status: 'ready', binary: 'healthy' }, T0), start: async () => {}, stop: async () => {} }
  const catalog = await createConnectorCatalog({ ports: fp.ports, config, enabled: off, gitlabClient: never, multicaClient: never, commandTimeoutMs: 5_000, notify: async () => true,
    runtime: fp.runtime, ingest: async () => 'processed', extra: [broken, healthy] })
  const cards = await catalog.start()
  assert.deepEqual(cards.map(card => [card.id, card.state, card.lastError]), [
    ['dingtalk', 'idle', undefined], ['gitlab', 'idle', undefined], ['multica', 'idle', undefined], ['broken', 'failed', 'CONNECTOR_CHECK_FAILED'], ['healthy', 'running', undefined],
  ])
  assert.equal(cards.find(card => card.id === 'broken')!.code, undefined, 'a stream that broke after a ready preflight carries no preflight code')
  // The stream that failed to start reports nothing any more: its context is aborted.
  assert.equal(context?.signal.aborted, true)
  await catalog.stop()
})
