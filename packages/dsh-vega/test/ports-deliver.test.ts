/**
 * `HostPorts.deliver`: resolveAgent → followup (a `webhook` source) →
 * sessions.flush, with its three outcomes. The kernel composes the frame of an
 * event; the host delivers the text verbatim and adds the source marker only.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createHostPorts, noticeSummary } from '../src/ports.js'
import { FakeSessionController, fakeAgent, fakeLogger, fakeSessions, outboundMessage } from './helpers.js'

test('the collapsed row shows a Vega notice as it is, and names any other source in front', () => {
  const notice = outboundMessage()
  notice.summary = '需要你决定 · 整理清单'
  assert.equal(noticeSummary(notice), notice.summary)
  const reminder = outboundMessage('Connector check', 'vega-preflight')
  assert.equal(noticeSummary(reminder), reminder.summary)
  const other = outboundMessage('body', 'demo')
  other.summary = 'first line'
  assert.equal(noticeSummary(other), 'demo · first line')
})

test('an idle session: followup opens a new turn and wakes it; accepted after the flush', async () => {
  const controller = new FakeSessionController()
  controller.agents.set('sess-1', fakeAgent('sess-1', 'idle'))
  const sessions = fakeSessions(true)
  const logger = fakeLogger()
  const ports = createHostPorts({ sessionController: controller, sessions, logger })
  const outcome = await ports.deliver('sess-1', outboundMessage('已按不可信模板包装的正文'))
  assert.equal(outcome, 'accepted')
  assert.deepEqual(controller.resolved, ['sess-1'])
  const agent = controller.agents.get('sess-1')!
  assert.equal(agent.status, 'running', 'followup turns the agent running at once')
  assert.equal(agent.messages.length, 1)
  const message = agent.messages[0]!
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'webhook', provider: 'vega', form: 'notice', summary: '已按不可信模板包装的正文' }, 'the origin is an external event (the webhook kind, titled as such by the client), in the notice form with a one-line summary')
  assert.equal((message.content[0] as { text: string }).text, '已按不可信模板包装的正文', 'the frame of the kernel is delivered verbatim: no header of the host is added')
  assert.deepEqual(sessions.flushes, [{ id: 'sess-1' }], 'the session is persisted before the delivery is reported')
  assert.ok(logger.entries.some((entry) => entry.level === 'info' && entry.text.includes('delivery accepted')))
  assert.doesNotMatch(JSON.stringify(logger.entries), /sess-1|已按不可信模板包装的正文/)
})

test('a busy session: the message is queued by the persistent inbox; queued', async () => {
  const controller = new FakeSessionController()
  controller.agents.set('sess-1', fakeAgent('sess-1', 'running'))
  const ports = createHostPorts({ sessionController: controller, sessions: fakeSessions(true), logger: fakeLogger() })
  const outcome = await ports.deliver('sess-1', outboundMessage())
  assert.equal(outcome, 'queued')
  assert.equal(controller.agents.get('sess-1')!.messages.length, 1, 'delivered all the same; the inbox orders it')
})

test('a missing session (resolveAgent answers with an error): failed, nothing delivered', async () => {
  const controller = new FakeSessionController()
  const sessions = fakeSessions(true)
  const logger = fakeLogger()
  const ports = createHostPorts({ sessionController: controller, sessions, logger })
  assert.equal(await ports.deliver('sess-missing', outboundMessage()), 'failed')
  assert.equal(sessions.flushes.length, 0)
  assert.ok(logger.entries.some((entry) => entry.level === 'warn' && entry.text.includes('session not resolvable')))
})

test('followup ran but the persistence did not acknowledge: the outcome is unknown, not a clear refusal to retry', async () => {
  const controller = new FakeSessionController()
  controller.agents.set('sess-1', fakeAgent('sess-1'))
  const logger = fakeLogger()
  const ports = createHostPorts({ sessionController: controller, sessions: fakeSessions(false), logger })
  await assert.rejects(ports.deliver('sess-1', outboundMessage()), /did not acknowledge/)
  assert.equal(controller.agents.get('sess-1')?.messages.length, 1)
  assert.ok(logger.entries.some((entry) => entry.level === 'error' && entry.text.includes('did not acknowledge')))
})

test('an injection that the persistence did not acknowledge is neither a success nor retryable', async () => {
  const controller = new FakeSessionController()
  const agent = fakeAgent('sess-1')
  controller.agents.set(agent.id, agent)
  const ports = createHostPorts({ sessionController: controller, sessions: fakeSessions(false), logger: fakeLogger() })
  await assert.rejects(ports.deliver(agent.id, outboundMessage(), { wake: false }), /did not acknowledge/)
  assert.equal(agent.injected.length, 1)
  assert.equal(agent.messages.length, 0)
})

test('no sessionController service: failed, and an error is logged', async () => {
  const logger = fakeLogger()
  const ports = createHostPorts({ sessions: fakeSessions(), logger })
  assert.equal(await ports.deliver('sess-1', outboundMessage()), 'failed')
  assert.ok(logger.entries.some((entry) => entry.level === 'error' && entry.text.includes('sessionController is not mounted')))
})

test('a busy session with busyEnter=steer of DSH: agent.steer interjects instead of queueing', async () => {
  const controller = new FakeSessionController()
  const agent = fakeAgent('sess-1', 'running')
  controller.agents.set('sess-1', agent)
  const logger = fakeLogger()
  const ports = createHostPorts({
    sessionController: controller,
    sessions: fakeSessions(true),
    settings: { describe: () => [{ ns: 'ui-conversation', value: { busyEnter: 'steer' } }] },
    logger,
  }, { busyDelivery: 'follow-dsh' })
  const outcome = await ports.deliver('sess-1', outboundMessage('外部更新全文'))
  assert.equal(outcome, 'queued')
  assert.equal(agent.steered.length, 1, 'steer is used')
  assert.ok(logger.entries.some(e => e.text.includes('delivery steered')))
})

test('a busy session with busyDelivery=wait-idle: followup opens the new turn once the session is idle again', async () => {
  const controller = new FakeSessionController()
  const agent = fakeAgent('sess-1', 'running')
  controller.agents.set('sess-1', agent)
  const ports = createHostPorts({
    sessionController: controller,
    sessions: fakeSessions(true),
    logger: fakeLogger(),
  }, { busyDelivery: 'wait-idle' })
  let done = false
  const pending = ports.deliver('sess-1', outboundMessage('等空闲再投')).then(r => { done = true; return r })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(done, false, 'nothing is queued while the session is busy')
  assert.equal(agent.messages.length, 0)
  agent.settleIdle()
  const outcome = await pending
  assert.equal(outcome, 'accepted')
  assert.equal(agent.steered.length, 0)
  assert.equal(agent.messages.length, 1)
})
