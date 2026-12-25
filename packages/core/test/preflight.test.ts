/**
 * `PreflightDoctor` behaviour: concurrent isolated checks, deduplicated
 * main-session reminder, recheck recovery.
 *
 * Connector ids and display names are fictional; the kernel must stay free
 * of channel-specific vocabulary.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PreflightDoctor, connectorHealth, fingerprintOf } from '../src/preflight/doctor.js'
import type { PreflightAlert } from '../src/preflight/alert.js'
import { PreflightError, defineReport, type PreflightReport } from '../src/contracts/preflightReport.js'
import type { ConnectorEnv, ConnectorRuntimeContext, EventConnector } from '../src/contracts/eventConnector.js'
import { memoryKv } from './support/helpers.js'

const T0 = Date.UTC(2026, 11, 19, 2, 0, 0)

function env(): ConnectorEnv {
  return {
    process: { run: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) },
    config: {},
    now: () => T0,
    log: () => {},
  }
}

type Behaviour = () => Promise<PreflightReport>

interface StubConnector extends EventConnector {
  started: number
  stopped: number
}

function connector(id: string, en: string, behaviour: Behaviour): StubConnector {
  const stub: StubConnector = {
    id,
    displayName: { en, zh: `来源 ${en}` },
    toolName: `${id}-cli`,
    started: 0,
    stopped: 0,
    preflight: behaviour,
    async start() { stub.started++ },
    async stop() { stub.stopped++ },
  }
  return stub
}

function runtimeContext(): ConnectorRuntimeContext {
  return {
    ...env(),
    signal: new AbortController().signal,
    emit: async () => 'processed',
    checkpoint: async () => {},
    cursor: async () => undefined,
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

/** One persisted store shared by every doctor instance, so restarts can be simulated. */
function harness(timeoutMs = 1_000) {
  const meta = memoryKv<{ value: string }>()
  let now = T0
  const alerts: PreflightAlert[] = []
  let deliverable = true
  const notify = async (alert: PreflightAlert): Promise<boolean> => {
    if (!deliverable) return false
    alerts.push(alert)
    return true
  }
  return {
    meta,
    alerts,
    notify,
    now: () => now,
    tick(ms: number) { now += ms },
    setDeliverable(value: boolean) { deliverable = value },
    /** A fresh instance simulates a plugin restart over the same storage. */
    doctor: () => new PreflightDoctor({ meta, now: () => now, env, timeoutMs }),
  }
}

test('checkAll_AllConnectorsReady_StartsWithoutAlert', async () => {
  const gate = deferred()
  let inFlight = 0
  let maxInFlight = 0
  const probe = async (id: string): Promise<PreflightReport> => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await gate.promise
    inFlight--
    return defineReport(id, { status: 'ready', binary: `${id}-cli`, version: '1.4.0' }, T0)
  }
  const alpha = connector('alpha', 'Alpha', () => probe('alpha'))
  const beta = connector('beta', 'Beta', () => probe('beta'))
  const h = harness()
  const doctor = h.doctor()

  const pending = doctor.checkAll([alpha, beta])
  await new Promise<void>(resolve => setImmediate(resolve))
  gate.resolve()
  const check = await pending

  // TC-001: both probes ran concurrently and are ready.
  assert.equal(maxInFlight, 2)
  assert.deepEqual(check.ready.map(report => report.connector), ['alpha', 'beta'])
  assert.deepEqual(check.suspended, [])
  assert.equal(check.ready[0].version, '1.4.0')
  assert.equal(check.ready[0].checkedAt, T0)

  // No missing dependency: nothing is written and the main session is not woken.
  const result = await doctor.reconcile(check, { notify: h.notify })
  assert.equal(result.notified, false)
  assert.equal(result.alert, undefined)
  assert.equal(h.alerts.length, 0)
  assert.equal(await h.meta.size(), 0)

  // The runtime starts exactly the ready connectors.
  for (const report of check.ready) {
    const target = [alpha, beta].find(item => item.id === report.connector)
    assert.ok(target)
    await target.start(runtimeContext())
  }
  assert.deepEqual([alpha.started, beta.started], [1, 1])

  const health = connectorHealth(check, id => (id === 'alpha' ? 'running' : undefined))
  assert.deepEqual(health.map(row => [row.connector, row.status, row.state, row.toolName, row.displayName.en]), [
    ['alpha', 'ready', 'running', 'alpha-cli', 'Alpha'],
    ['beta', 'ready', 'idle', 'beta-cli', 'Beta'],
  ])
  assert.equal(health[0].installHint, undefined)
})

test('checkAll_RepeatedRestartWithSameMissingCli_NotifiesMainSessionOnceAndRecoversOnRecheck', async () => {
  let installed = false
  const gamma = connector('gamma', 'Gamma', async () => {
    if (!installed) throw new PreflightError('CONNECTOR_MISSING_BINARY', 'CLI "gamma-cli" is not installed', 'brew install gamma-cli')
    return defineReport('gamma', { status: 'ready', binary: 'gamma-cli', version: '2.1.0' }, T0)
  })
  const h = harness()

  // First start: the failure is announced once and its fingerprint recorded.
  const firstCheck = await h.doctor().checkAll([gamma])
  assert.deepEqual(firstCheck.ready, [])
  assert.equal(firstCheck.suspended.length, 1)
  assert.equal(firstCheck.suspended[0].status, 'missing-binary')
  assert.equal(firstCheck.suspended[0].installHint, 'brew install gamma-cli')
  assert.equal(firstCheck.suspended[0].connector, 'gamma')
  const first = await h.doctor().reconcile(firstCheck, { notify: h.notify })
  assert.equal(first.notified, true)
  assert.equal(h.alerts.length, 1)
  assert.match(h.alerts[0].text, /\[VEGA PREFLIGHT\]/)
  assert.match(h.alerts[0].text, /Install: brew install gamma-cli/)
  assert.match(h.alerts[0].text, /does not authorize any action/)
  assert.equal(first.alert?.items[0].code, 'CONNECTOR_MISSING_BINARY')
  assert.deepEqual(await h.doctor().fingerprints(), [fingerprintOf(firstCheck.suspended[0])])
  // The settings panel keeps showing the missing-dependency card.
  assert.equal(connectorHealth(firstCheck, () => undefined)[0].state, 'suspended')

  // Second start over the same storage: same failure, no second chat reminder.
  const secondCheck = await h.doctor().checkAll([gamma])
  const second = await h.doctor().reconcile(secondCheck, { notify: h.notify })
  assert.equal(second.notified, false)
  assert.equal(second.alert, undefined)
  assert.equal(h.alerts.length, 1)
  assert.equal(connectorHealth(secondCheck, () => undefined)[0].status, 'missing-binary')

  // A different failure for the same connector is new information and is announced.
  let loginBroken = true
  const failing = connector('gamma', 'Gamma', async () => {
    if (!installed) throw new PreflightError('CONNECTOR_MISSING_BINARY', 'CLI "gamma-cli" is not installed', 'brew install gamma-cli')
    if (loginBroken) return defineReport('gamma', { status: 'unauthenticated', binary: 'gamma-cli', message: 'not logged in', loginHint: 'gamma-cli auth login' }, T0)
    return defineReport('gamma', { status: 'ready', binary: 'gamma-cli', version: '2.1.0' }, T0)
  })
  installed = true
  const thirdCheck = await h.doctor().checkAll([failing])
  const third = await h.doctor().reconcile(thirdCheck, { notify: h.notify })
  assert.equal(third.notified, true)
  assert.equal(h.alerts.length, 2)
  assert.match(h.alerts[1].text, /Login: gamma-cli auth login/)

  // Recheck from the settings panel while still broken: no change, nothing extra announced.
  const stillBroken = await h.doctor().recheck([failing], 'gamma')
  assert.equal(stillBroken?.status, 'unauthenticated')
  assert.equal((await h.doctor().fingerprints()).length, 2)
  assert.equal(h.alerts.length, 2)

  // The user fixes the login and clicks "Recheck": ready, hot-started, fingerprints cleared.
  loginBroken = false
  const recovered = await h.doctor().recheck([failing], 'gamma')
  assert.equal(recovered?.status, 'ready')
  assert.equal(recovered?.version, '2.1.0')
  assert.deepEqual(await h.doctor().fingerprints(), [])
  await failing.start(runtimeContext())
  assert.equal(failing.started, 1)
  assert.equal(connectorHealth({ checked: [{ connector: failing, report: recovered! }], ready: [recovered!], suspended: [] }, () => 'running')[0].state, 'running')

  // Recheck of an unknown connector id is a no-op.
  assert.equal(await h.doctor().recheck([failing], 'nope'), undefined)
})

test('checkAll_PartialConnectorFailure_SuspendsBrokenOnlyAndIsolatesHealthyConnectors', async () => {
  const healthy = connector('alpha', 'Alpha', async () => defineReport('alpha', { status: 'ready', binary: 'alpha-cli', version: '3.0.1' }, T0))
  const missing = connector('beta', 'Beta', async () => {
    throw new PreflightError('CONNECTOR_MISSING_BINARY', 'CLI "beta-cli" is not installed', 'brew install beta-cli')
  })
  const unauthenticated = connector('delta', 'Delta', async () => {
    throw new PreflightError('CONNECTOR_UNAUTHENTICATED', 'credentials expired', 'delta-cli auth login')
  })
  const hanging = connector('epsilon', 'Epsilon', () => new Promise<PreflightReport>(() => {}))
  const crashing = connector('zeta', 'Zeta', async () => { throw new Error('spawn zeta-cli EACCES\n    at ChildProcess.spawn') })
  const malformed = connector('eta', 'Eta', async () => ({ connector: 'eta', binary: 'eta-cli', checkedAt: T0, durationMs: 0 } as unknown as PreflightReport))
  const h = harness(40)
  const doctor = h.doctor()

  // TC-009: one broken connector neither throws nor blocks the healthy one.
  const check = await doctor.checkAll([healthy, missing, unauthenticated, hanging, crashing, malformed])
  assert.deepEqual(check.ready.map(report => report.connector), ['alpha'])
  assert.deepEqual(check.suspended.map(report => [report.connector, report.status]), [
    ['beta', 'missing-binary'],
    ['delta', 'unauthenticated'],
    ['epsilon', 'error'],
    ['zeta', 'error'],
    ['eta', 'error'],
  ])
  assert.match(check.suspended[2].message ?? '', /timed out after 40ms/)
  assert.equal(check.suspended[2].binary, 'epsilon-cli')
  assert.equal(check.suspended[3].message, 'spawn zeta-cli EACCES')
  assert.equal(check.suspended[4].binary, 'eta-cli')

  // Only the ready connector is started; the healthy channel keeps working.
  for (const report of check.ready) await [healthy, missing, unauthenticated, hanging, crashing, malformed]
    .find(item => item.id === report.connector)?.start(runtimeContext())
  assert.deepEqual([healthy.started, missing.started, unauthenticated.started, hanging.started, crashing.started], [1, 0, 0, 0, 0])

  // One merged reminder lists every broken connector with its fix command.
  const result = await doctor.reconcile(check, { notify: h.notify })
  assert.equal(result.notified, true)
  assert.equal(h.alerts.length, 1)
  assert.deepEqual(result.alert?.items.map(item => [item.connector, item.code]), [
    ['beta', 'CONNECTOR_MISSING_BINARY'],
    ['delta', 'CONNECTOR_UNAUTHENTICATED'],
    ['epsilon', 'CONNECTOR_CHECK_FAILED'],
    ['eta', 'CONNECTOR_CHECK_FAILED'],
    ['zeta', 'CONNECTOR_CHECK_FAILED'],
  ], 'items are ordered by connector id regardless of input order')
  assert.match(result.alert?.text ?? '', /Install: brew install beta-cli/)
  assert.match(result.alert?.text ?? '', /Login: delta-cli auth login/)
  assert.equal((await doctor.fingerprints()).length, 5)
})

test('reconcile keeps the failure pending when the main session cannot be reached', async () => {
  const broken = connector('theta', 'Theta', async () => {
    throw new PreflightError('CONNECTOR_MISCONFIGURED', 'path must be absolute', undefined)
  })
  const h = harness()
  h.setDeliverable(false)
  const check = await h.doctor().checkAll([broken])
  const result = await h.doctor().reconcile(check, { notify: h.notify })
  assert.equal(result.notified, false)
  assert.equal(h.alerts.length, 0)
  // Nothing recorded, so the reminder is retried on the next start.
  assert.deepEqual(await h.doctor().fingerprints(), [])
  const throwing = await h.doctor().reconcile(check, { notify: async () => { throw new Error('deliver failed') } })
  assert.equal(throwing.notified, false)

  h.setDeliverable(true)
  const retry = await h.doctor().reconcile(check, { notify: h.notify })
  assert.equal(retry.notified, true)
  assert.equal(retry.alert?.items[0].code, 'CONNECTOR_MISCONFIGURED')
})

test('checkAll with no connectors is an empty check that notifies nothing', async () => {
  const h = harness()
  const check = await h.doctor().checkAll([])
  assert.deepEqual(check, { checked: [], ready: [], suspended: [] })
  const result = await h.doctor().reconcile(check, { notify: h.notify })
  assert.equal(result.notified, false)
})
