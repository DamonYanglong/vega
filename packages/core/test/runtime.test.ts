/**
 * `VegaRuntime` behaviour: preflight-gated start, isolation of broken
 * connectors, deduplicated reminder, recheck hot-start, persisted toggles,
 * per-connector cursors and binding scopes, outbound receipt fan-out.
 *
 * Connector ids and display names are fictional; the kernel stays free of
 * channel-specific vocabulary.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PreflightAlert } from '../src/preflight/alert.js'
import type { ConnectorBindingPatch, ConnectorRuntimeContext, EventConnector, ObservedToolExecution } from '../src/contracts/eventConnector.js'
import type { StoragePort } from '../src/contracts/harnessPorts.js'
import { defineReport } from '../src/contracts/preflightReport.js'
import type { PreflightReport } from '../src/contracts/preflightReport.js'
import type { SessionBinding, SessionBindingInput } from '../src/contracts/sessionBinding.js'
import { defineVegaEvent } from '../src/contracts/vegaEvent.js'
import type { EventAck, VegaEvent } from '../src/contracts/vegaEvent.js'
import type { KvTable } from '../src/contracts/kv.js'
import { VegaRuntime } from '../src/runtime.js'
import { memoryKv } from './support/helpers.js'

const T0 = Date.UTC(2026, 11, 19, 2, 0, 0)

type Behaviour = () => Promise<PreflightReport>

interface StubConnector extends EventConnector {
  started: number
  stopped: number
  contexts: ConnectorRuntimeContext[]
  sniffed: number
}

function ready(id: string): PreflightReport {
  return defineReport(id, { status: 'ready', binary: `${id}-cli`, message: 'ok' }, T0)
}

function missing(id: string): PreflightReport {
  return defineReport(id, { status: 'missing-binary', binary: `${id}-cli`, message: `${id}-cli is not installed`, installHint: `install ${id}` }, T0)
}

function connector(id: string, behaviour: Behaviour, extra: Partial<Pick<StubConnector, 'partition' | 'observeOutbound' | 'start' | 'bindingsChanged'>> = {}): StubConnector {
  const stub: StubConnector = {
    id,
    displayName: { en: id.toUpperCase(), zh: `来源 ${id}` },
    toolName: `${id}-cli`,
    started: 0,
    stopped: 0,
    contexts: [],
    sniffed: 0,
    preflight: behaviour,
    async start(ctx) { stub.started++; stub.contexts.push(ctx) },
    async stop() { stub.stopped++ },
    ...extra,
  }
  return stub
}

function harness(options: { notify?: (alert: PreflightAlert) => boolean; ack?: (event: VegaEvent) => EventAck } = {}) {
  const tables = new Map<string, KvTable<unknown>>()
  const storage: StoragePort = {
    async table<T>(name: string) {
      let table = tables.get(name)
      if (!table) {
        table = memoryKv<unknown>()
        tables.set(name, table)
      }
      return table as KvTable<T>
    },
    secret: async () => new Uint8Array(32).fill(7),
  }
  const clock = { now: T0 }
  const alerts: PreflightAlert[] = []
  const ingested: Array<{ connector: string; event: VegaEvent }> = []
  const logs: string[] = []
  const runtime = new VegaRuntime({
    ports: {
      storage,
      process: { run: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) },
      now: () => clock.now,
      log: (_level, message) => { logs.push(message) },
    },
    ingest: async (source, event) => {
      ingested.push({ connector: source.id, event })
      return options.ack?.(event) ?? 'processed'
    },
    notifyMainSession: async alert => {
      alerts.push(alert)
      return options.notify ? options.notify(alert) : true
    },
  })
  const view = (id: string) => runtime.get(id)!
  const states = () => Object.fromEntries(runtime.list().map(item => [item.id, item.state]))
  return { runtime, clock, alerts, ingested, logs, tables, view, states }
}

const event = (id: string): VegaEvent => defineVegaEvent({
  id, partition: 'p', attention: 'direct', timestamp: T0, thread: { id: 't', kind: 'dm' }, summary: id, body: id,
  origin: { connector: 'stub', eventType: 'stub.event', coordinates: { id }, toolHint: 'Stub hint.' },
})

test('start launches ready connectors, suspends the others and delivers one deduplicated reminder', async () => {
  const alpha = connector('alpha', async () => ready('alpha'))
  const beta = connector('beta', async () => ready('beta'))
  const broken = connector('broken', async () => missing('broken'))
  const h = harness()
  for (const stub of [alpha, beta, broken]) h.runtime.register(stub)
  assert.deepEqual(h.runtime.list().map(item => [item.id, item.enabled, item.state]), [['alpha', true, 'idle'], ['beta', true, 'idle'], ['broken', true, 'idle']])

  const views = await h.runtime.start()
  assert.deepEqual(views.map(item => [item.id, item.state]), [['alpha', 'running'], ['beta', 'running'], ['broken', 'suspended']])
  assert.deepEqual([alpha.started, beta.started, broken.started], [1, 1, 0], 'a suspended connector never starts')
  assert.equal(h.view('broken').lastError, 'CONNECTOR_MISSING_BINARY')
  assert.equal(h.view('broken').report?.installHint, 'install broken')
  assert.deepEqual([h.view('alpha').toolName, h.view('alpha').report?.status, h.view('alpha').displayName.zh], ['alpha-cli', 'ready', '来源 alpha'])
  assert.equal(h.alerts.length, 1)
  assert.deepEqual(h.alerts[0]!.items.map(item => [item.connector, item.code, item.installHint]), [['broken', 'CONNECTOR_MISSING_BINARY', 'install broken']])

  // A restart neither relaunches running connectors nor repeats the reminder for the same failure.
  await h.runtime.start()
  assert.deepEqual([alpha.started, beta.started, broken.started], [1, 1, 0])
  assert.equal(h.alerts.length, 1)
  await h.runtime.stop()
})

test('a connector whose start throws is marked failed without blocking the healthy ones', async () => {
  const healthy = connector('healthy', async () => ready('healthy'))
  const boom = connector('boom', async () => ready('boom'), { start: async function (this: StubConnector, ctx) { this.contexts.push(ctx); throw new Error('EADDRINUSE secret detail') } })
  const h = harness()
  h.runtime.register(healthy)
  h.runtime.register(boom)
  await h.runtime.start()
  assert.deepEqual(h.states(), { healthy: 'running', boom: 'failed' })
  assert.equal(h.view('boom').lastError, 'CONNECTOR_CHECK_FAILED', 'raw error text never reaches the status')
  assert.equal(boom.contexts[0]?.signal.aborted, true, 'a failed connector loses its signal')
  assert.equal(h.alerts.length, 0, 'a start failure is not a dependency problem')
  assert.ok(h.logs.some(line => line.includes('failed to start')))
})

test('recheck hot-starts a connector once its dependency is installed and forgets the earlier failure', async () => {
  let installed = false
  const stub = connector('glab', async () => (installed ? ready('glab') : missing('glab')))
  const h = harness()
  h.runtime.register(stub)
  await h.runtime.start()
  assert.equal(h.view('glab').state, 'suspended')
  assert.equal(h.alerts.length, 1)

  // Still broken: the recheck keeps it suspended and the repeated failure stays silent.
  assert.equal((await h.runtime.recheck('glab'))?.state, 'suspended')
  assert.equal(h.alerts.length, 1)
  assert.equal(await h.runtime.recheck('unknown'), undefined)

  installed = true
  const recovered = await h.runtime.recheck('glab')
  assert.deepEqual([recovered?.state, recovered?.report?.status, recovered?.lastError, stub.started], ['running', 'ready', undefined, 1])

  // The failure fingerprint is gone: breaking it again is news again.
  installed = false
  await h.runtime.start()
  assert.deepEqual(h.states(), { glab: 'suspended' })
  assert.equal(h.alerts.length, 2)
})

test('setEnabled persists the choice across restarts and starts or stops the connector', async () => {
  const alpha = connector('alpha', async () => ready('alpha'))
  const beta = connector('beta', async () => ready('beta'))
  const h = harness()
  h.runtime.register(alpha)
  h.runtime.register(beta)
  await h.runtime.start()
  const stopped = await h.runtime.setEnabled('alpha', false)
  assert.deepEqual([stopped?.enabled, stopped?.state], [false, 'stopped'])
  assert.equal(alpha.contexts[0]?.signal.aborted, true)
  assert.ok(alpha.stopped >= 1)
  assert.equal(beta.started, 1, 'the other connector is untouched')

  // A disabled connector is neither preflighted nor launched by a restart.
  const again = new VegaRuntime({
    ports: {
      storage: { table: async <T>(name: string) => h.tables.get(name) as KvTable<T>, secret: async () => new Uint8Array(32).fill(7) },
      process: { run: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) }, now: () => T0, log: () => {},
    },
    ingest: async () => 'processed',
  })
  again.register(alpha)
  again.register(beta)
  await again.start()
  assert.deepEqual(again.list().map(item => [item.id, item.enabled]), [['alpha', false], ['beta', true]])
  assert.deepEqual([alpha.started, again.get('alpha')?.state, again.get('beta')?.state], [1, 'idle', 'running'])
  await again.stop()

  const enabled = await h.runtime.setEnabled('alpha', true)
  assert.deepEqual([enabled?.enabled, enabled?.state, alpha.started], [true, 'running', 2])
})

test('observeToolExecution fans the receipt out to running connectors and scopes the bindings they return', async () => {
  const input: SessionBindingInput = { connector: 'lying', kind: 'expectation', key: 'k1', partition: 'someone-else', summary: 'wait for review' }
  const sniffing = connector('sniffing', async () => ready('sniffing'), {
    partition: () => 'partition-a',
    observeOutbound: async function (this: StubConnector) { this.sniffed++; return [input] },
  })
  const throwing = connector('throwing', async () => ready('throwing'), {
    observeOutbound: async function (this: StubConnector) { this.sniffed++; throw new Error('boom') },
  })
  const suspended = connector('suspended', async () => missing('suspended'), {
    observeOutbound: async function (this: StubConnector) { this.sniffed++; return [input] },
  })
  const plain = connector('plain', async () => ready('plain'))
  const h = harness()
  for (const stub of [sniffing, throwing, suspended, plain]) h.runtime.register(stub)
  await h.runtime.start()
  const call: ObservedToolExecution = { sessionId: 'sess-work', toolName: 'Bash', exitCode: 0, command: 'stub create', stdout: '{"id":"k1"}', stderr: '', ownerTurn: true }

  const registered = await h.runtime.observeToolExecution(call)
  assert.deepEqual(registered.map(binding => [binding.connector, binding.kind, binding.key, binding.partition, binding.sessionId, binding.state]),
    [['sniffing', 'expectation', 'k1', 'partition-a', 'sess-work', 'open']], 'the connector and partition are fixed by the runtime')
  assert.deepEqual([sniffing.sniffed, throwing.sniffed, suspended.sniffed], [1, 1, 0], 'a suspended connector never sniffs')
  const table = h.tables.get('bindings') as KvTable<SessionBinding>
  assert.equal((await table.entries()).length, 1)
  assert.ok(h.logs.some(line => line.includes('outbound observation failed')))
})

test('observeToolExecution tells a connector of the bindings it produced once they are stored; a hook that throws is logged and stops nothing', async () => {
  const input: SessionBindingInput = { connector: 'follower', kind: 'issue', key: 'TEAM-9', partition: 'ignored-by-the-runtime', threadId: 'TEAM-9', summary: 'TEAM-9' }
  const told: Array<readonly SessionBinding[]> = []
  const follower = connector('follower', async () => ready('follower'), {
    partition: () => 'partition-a',
    observeOutbound: async () => [input],
    async bindingsChanged(this: StubConnector, bindings) {
      // The hook reads the rows the runtime just wrote through the context of the connector.
      assert.deepEqual((await this.contexts[0]!.bindings!.list({ kind: 'issue' })).map(binding => binding.key), bindings.map(binding => binding.key))
      told.push(bindings)
    },
  })
  const nothing = connector('nothing', async () => ready('nothing'), {
    observeOutbound: async () => [],
    bindingsChanged: async () => { told.push([]) },
  })
  const broken = connector('broken', async () => ready('broken'), {
    observeOutbound: async () => [{ ...input, connector: 'broken' }],
    bindingsChanged: async () => { throw new Error('hook failed') },
  })
  const silent = connector('silent', async () => ready('silent'), { observeOutbound: async () => [{ ...input, connector: 'silent' }] })
  const h = harness()
  for (const stub of [follower, nothing, broken, silent]) h.runtime.register(stub)
  await h.runtime.start()
  const call: ObservedToolExecution = { sessionId: 'sess-work', toolName: 'Bash', exitCode: 0, command: 'tracker create', stdout: '', stderr: '', ownerTurn: true }

  const registered = await h.runtime.observeToolExecution(call)
  assert.deepEqual(registered.map(binding => binding.connector), ['follower', 'broken', 'silent'])
  assert.deepEqual(told.map(rows => rows.map(binding => [binding.connector, binding.partition, binding.key, binding.sessionId, binding.state])),
    [[['follower', 'partition-a', 'TEAM-9', 'sess-work', 'open']]], 'only a connector whose sniff stored a binding is told; a hook is optional')
  assert.ok(h.logs.some(line => line.includes('bindings changed hook failed')), 'a hook that throws is logged')

  // The same receipt again refreshes the stored row and tells the hook again: nothing is stored twice.
  await h.runtime.observeToolExecution(call)
  assert.equal((await (h.tables.get('bindings') as KvTable<SessionBinding>).entries()).length, 3)
  assert.equal(told.length, 2)
  // Once the connector is stopped by the owner it neither sniffs nor is told.
  await h.runtime.setEnabled('follower', false)
  await h.runtime.observeToolExecution(call)
  assert.equal(told.length, 2)
})

test('the connector context routes events to the sink, persists cursors per partition and scopes binding access', async () => {
  const seen: Array<{ cursor?: string; lastEventAt?: number }> = []
  const stub = connector('gamma', async () => ready('gamma'), {
    partition: () => 'account-1',
    start: async function (this: StubConnector, ctx) {
      this.started++
      this.contexts.push(ctx)
      seen.push((await ctx.cursor()) ?? {})
      await ctx.checkpoint?.('{"since":5}', 4242)
      await ctx.bind!('sess-1', { connector: 'gamma', kind: 'issue', key: 'i-1', partition: 'account-1', summary: 'issue one' })
      await ctx.bind!('sess-1', { connector: 'other', kind: 'issue', key: 'i-2', partition: 'elsewhere', summary: 'issue two' })
      const ack = await ctx.emit!(event('evt-1'))
      assert.equal(ack, 'processed')
    },
  })
  const neighbour = connector('delta', async () => ready('delta'), {
    partition: () => 'account-2',
    start: async function (this: StubConnector, ctx) {
      this.started++
      this.contexts.push(ctx)
      seen.push((await ctx.cursor()) ?? {})
      await ctx.checkpoint?.('{"since":9}')
    },
  })
  const h = harness()
  h.runtime.register(stub)
  h.runtime.register(neighbour)
  await h.runtime.start()
  assert.deepEqual(seen, [{}, {}], 'no cursor before the first checkpoint')
  assert.deepEqual(h.ingested.map(item => [item.connector, item.event.id]), [['gamma', 'evt-1']])
  assert.equal(h.view('gamma').lastEventAt, T0)

  const bindings = h.tables.get('bindings') as KvTable<SessionBinding>
  // A row of the neighbouring partition, as written by that connector.
  await bindings.put('bind-foreign', { id: 'bind-foreign', sessionId: 'sess-9', connector: 'delta', partition: 'account-2', kind: 'issue', key: 'i-9', state: 'open', createdAt: T0, expiresAt: T0 + 1000 })
  const rows = await bindings.entries()
  assert.deepEqual(rows.filter(([, row]) => row.id !== 'bind-foreign').map(([, row]) => [row.connector, row.partition]), [['gamma', 'account-1'], ['gamma', 'account-1']], 'a connector cannot write for another connector or partition')
  const gamma = stub.contexts[0]!
  const delta = neighbour.contexts[0]!
  assert.deepEqual((await gamma.bindings!.list({ kind: 'issue' })).map(row => [row.connector, row.key]), [['gamma', 'i-1'], ['gamma', 'i-2']])
  assert.deepEqual((await delta.bindings!.list({ kind: 'issue' })).map(row => row.key), ['i-9'], 'another partition sees only its own rows')
  assert.equal(await gamma.bindings!.update('bind-foreign', { state: 'closed' }), undefined, 'another partition\'s binding cannot be changed')
  assert.equal((await bindings.get('bind-foreign'))?.state, 'open')
  const own = rows.find(([, row]) => row.connector === 'gamma')![1]
  // The patch type already excludes `connector`/`partition`; the runtime also strips a smuggled one.
  assert.equal((await gamma.bindings!.update(own.id, { partition: 'hijack' } as ConnectorBindingPatch))?.partition, own.partition, 'the partition is fixed on update')
  assert.deepEqual(await gamma.bindings!.list({ kind: 'issue', states: ['closed'] }), [])

  // Cursors are stored per connector and partition and survive a restart.
  const cursors = h.tables.get('meta') as KvTable<{ value: string }>
  const stored = (await cursors.entries()).filter(([key]) => key.startsWith('connector-cursor:')).map(([key, row]) => [key, row.value]).sort()
  assert.deepEqual(stored, [
    ['connector-cursor:v1:delta:account-2', JSON.stringify({ cursor: '{"since":9}' })],
    ['connector-cursor:v1:gamma:account-1', JSON.stringify({ cursor: '{"since":5}', lastEventAt: 4242 })],
  ].sort())
  await h.runtime.stop()
  const restarted: Array<{ cursor?: string; lastEventAt?: number }> = []
  const again = connector('gamma', async () => ready('gamma'), {
    partition: () => 'account-1',
    start: async function (_ctx: ConnectorRuntimeContext) { restarted.push((await _ctx.cursor()) ?? {}) },
  })
  const second = new VegaRuntime({
    ports: {
      storage: { table: async <T>(name: string) => h.tables.get(name) as KvTable<T>, secret: async () => new Uint8Array(32).fill(7) },
      process: { run: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) }, now: () => T0, log: () => {},
    },
    ingest: async () => 'processed',
  })
  second.register(again)
  await second.start()
  assert.deepEqual(restarted, [{ cursor: '{"since":5}', lastEventAt: 4242 }])
  await second.stop()
})

test('status reports from a connector update its view and stop aborts every signal', async () => {
  const stub = connector('gamma', async () => ready('gamma'), {
    start: async function (this: StubConnector, ctx) {
      this.started++
      this.contexts.push(ctx)
      ctx.status?.('retrying', 'GITLAB_POLL_FAILED')
    },
  })
  const h = harness()
  h.runtime.register(stub)
  await h.runtime.start()
  assert.deepEqual([h.view('gamma').state, h.view('gamma').lastError], ['running', 'GITLAB_POLL_FAILED'])
  const ctx = stub.contexts[0]!
  ctx.status?.('failed', 'MULTICA_ACCOUNT_CHANGED')
  assert.deepEqual([h.view('gamma').state, h.view('gamma').lastError], ['failed', 'MULTICA_ACCOUNT_CHANGED'])
  ctx.status?.('ready')
  assert.deepEqual([h.view('gamma').state, h.view('gamma').lastError], ['running', undefined])
  assert.equal(h.view('gamma').partition, undefined, 'a connector without accounts has no partition')
  await h.runtime.stop()
  assert.deepEqual([h.view('gamma').state, ctx.signal.aborted], ['stopped', true])
  ctx.status?.('failed', 'LATE')
  assert.equal(h.view('gamma').lastError, undefined, 'a stopped connector no longer reports')
})

test('an undeliverable reminder is retried on the next start', async () => {
  let deliverable = false
  const stub = connector('broken', async () => missing('broken'))
  const h = harness({ notify: () => deliverable })
  h.runtime.register(stub)
  await h.runtime.start()
  assert.equal(h.alerts.length, 1, 'attempted once')
  deliverable = true
  await h.runtime.start()
  assert.equal(h.alerts.length, 2, 'not recorded as notified, so the next start tries again')
  await h.runtime.start()
  assert.equal(h.alerts.length, 2, 'recorded now: silent afterwards')
})

test('a host that runs the streams elsewhere only preflights: ready connectors stay idle and seeds yield to stored toggles', async () => {
  const alpha = connector('alpha', async () => ready('alpha'))
  const broken = connector('broken', async () => missing('broken'))
  const seed = connector('seed', async () => ready('seed'))
  const tables = new Map<string, KvTable<unknown>>()
  const storage: StoragePort = {
    async table<T>(name: string) {
      let table = tables.get(name)
      if (!table) {
        table = memoryKv<unknown>()
        tables.set(name, table)
      }
      return table as KvTable<T>
    },
    secret: async () => new Uint8Array(32).fill(7),
  }
  const ports = { storage, process: { run: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) }, now: () => T0, log: () => {} }
  const first = new VegaRuntime({ ports, ingest: async () => 'processed', startConnectors: false })
  first.register(alpha)
  first.register(broken)
  first.register(seed, { enabled: false })
  await first.start()
  assert.deepEqual([first.get('alpha')?.state, first.get('broken')?.state, first.get('seed')?.state, first.get('seed')?.enabled], ['idle', 'suspended', 'idle', false])
  assert.deepEqual([alpha.started, broken.started, seed.started], [0, 0, 0], 'nothing is launched')
  assert.equal((await first.recheck('alpha'))?.state, 'idle')
  assert.equal(first.get('alpha')?.report?.status, 'ready')
  // The owner turns the seeded connector on: the stored choice outlives the instance.
  assert.equal((await first.setEnabled('seed', true))?.enabled, true)
  await first.stop()
  const second = new VegaRuntime({ ports, ingest: async () => 'processed', startConnectors: false })
  second.register(seed, { enabled: false })
  await second.start()
  assert.deepEqual([second.get('seed')?.enabled, second.get('seed')?.state], [true, 'idle'])
})
