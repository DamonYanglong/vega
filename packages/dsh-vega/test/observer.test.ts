/**
 * Outbound observation: one tool result becomes an `ObservedToolExecution`,
 * and the subscription reads the turn of the session first, then hands the
 * call to the runtime in the background. The tool result is never held back.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ObservedToolExecution } from '@vega/core'
import { DELEGATION_LINE, sessionOwnerTurn } from '../src/adapter/ownerTurn.js'
import type { Owner } from '../src/adapter/ownerTurn.js'
import { BASH_TOOL_NAME, CORE_BASH_TOOL_NAME, observeToolResults, toObservedToolCall } from '../src/observer.js'
import { bashExec, bashFailureResult, bashForegroundResult, delegatedTurn, fakeCtx, fakeLogger, ownerTurn, wokenTurn, type HostEvent } from './helpers.js'

const NOW = Date.UTC(2026, 11, 23, 1, 0, 0)

/** A session whose log holds one turn: the owner's, or one an event woke. */
const sessionOf = (events: HostEvent[]): Owner['session'] => ({ id: 'sess-1', get seq() { return events.length }, readEvents: async () => events as never })
const owner = sessionOf(ownerTurn('帮我把结账页的折扣算好', NOW))
const woken = sessionOf(wokenTurn('[VEGA INBOUND ...]', NOW))

/** A tool result of a session, from that session's own agent. */
const result = (command: string, session = owner, value: Record<string, unknown> = {}) =>
  [{ ...bashExec(command, 'sess-1'), agent: { id: 'sess-1', session } } as unknown as ReturnType<typeof bashExec>, bashForegroundResult(value)] as const

test('only a foreground result of the Bash tool is observed', () => {
  assert.equal(BASH_TOOL_NAME, 'bash')
  assert.equal(CORE_BASH_TOOL_NAME, 'Bash')
  const [send, done] = result('dws chat message send --group cid-demo-1 --content "请验收第三部分"', owner, { exitCode: 0, stdout: { text: '{"ok":true}', truncated: false }, stderr: { text: 'warn-line', truncated: false } })
  assert.deepEqual(toObservedToolCall(send, done, NOW), {
    sessionId: 'sess-1', toolName: 'Bash', command: 'dws chat message send --group cid-demo-1 --content "请验收第三部分"', exitCode: 0, stdout: '{"ok":true}', stderr: 'warn-line', at: NOW,
  })
  assert.equal('at' in toObservedToolCall(send, done)!, false, 'the time is the host\'s to give')
  assert.equal(toObservedToolCall({ ...send, name: 'write' }, done), undefined)
  assert.equal(toObservedToolCall({ ...send, agent: undefined }, done), undefined, 'a call without a session proves nothing')
  assert.equal(toObservedToolCall(send, bashForegroundResult({ kind: 'background', jobId: 'job-1' })), undefined, 'a send that runs on has no receipt yet')
  assert.equal(toObservedToolCall(send, bashForegroundResult({ kind: 'promoted', jobId: 'job-1' })), undefined)
  assert.equal(toObservedToolCall({ ...send, arguments: 'not an object' }, done)!.command, '')
})

test('a failed result has no exit code; its error text is the stderr of the call', () => {
  const [send, failed] = result('dws chat message reply --group cid-demo-1', owner)
  assert.deepEqual(toObservedToolCall(send, bashFailureResult('require_one_of'), NOW), {
    sessionId: 'sess-1', toolName: 'Bash', command: 'dws chat message reply --group cid-demo-1', exitCode: null, stdout: '', stderr: 'require_one_of', at: NOW,
  })
  assert.equal('exitCode' in toObservedToolCall(send, failed)!, true)
})

test('the turn of a session is read from its log: the owner typed in it, or an event woke it', async () => {
  assert.deepEqual(await sessionOwnerTurn(owner), { text: '帮我把结账页的折扣算好', time: NOW })
  assert.equal(await sessionOwnerTurn(woken), undefined)
  assert.equal(await sessionOwnerTurn({ id: 'sess-cold' }), undefined, 'a session without a readable log')
})

test('the turn Vega opened in a task session on the instruction of the owner is the owner\'s too; any other turn of that session is not', async () => {
  const INSTRUCTION = '去群里请大家验收第四部分'
  const reseq = (events: HostEvent[], from: number): HostEvent[] => events.map((event, index) => ({ ...event, seq: from + index }))
  const end = (turn: number, seq: number): HostEvent => ({ type: 'turn/end', seq, time: NOW + 1, data: { turn, reason: { kind: 'completed' } } })
  const task = sessionOf([...delegatedTurn(INSTRUCTION, NOW), { type: 'assistant/message', seq: 3, time: NOW + 1, data: { message: { content: [{ type: 'text', text: '好的' }] } } }])
  const isTask = async (id: string) => id === 'sess-1'
  assert.deepEqual(await sessionOwnerTurn(task, isTask), { text: `${DELEGATION_LINE}\n${INSTRUCTION}`, time: NOW })
  assert.equal(await sessionOwnerTurn(task), undefined, 'told nothing about tasks, the host sees a Vega message only')
  assert.equal(await sessionOwnerTurn(task, async () => false), undefined, 'the session is no task of the Vega conversation')
  assert.equal(await sessionOwnerTurn(task, async () => { throw new Error('storage unavailable') }), undefined, 'a lookup that fails proves nothing')

  // A frame of the kernel in the place of the instruction is an external message, whatever its text says.
  const frame = (text: string, turn: number): HostEvent[] => reseq(wokenTurn(text, NOW, turn), 0)
  assert.equal(await sessionOwnerTurn(sessionOf(frame(`[VEGA INBOUND ...]\n${DELEGATION_LINE}\n${INSTRUCTION}`, 1)), isTask), undefined)
  assert.equal(await sessionOwnerTurn(sessionOf(frame(`${DELEGATION_LINE.slice(1)}${INSTRUCTION}`, 1)), isTask), undefined, 'the mark has to open the message')
  // A message that entered the turn later decides: the instruction no longer is what the turn answers to.
  assert.equal(await sessionOwnerTurn(sessionOf([...delegatedTurn(INSTRUCTION, NOW), ...reseq(wokenTurn('[VEGA INBOUND ...]', NOW + 1), 2)]), isTask), undefined)

  // The turn that a reply woke later is not the delegated turn, even in a task session.
  const later = sessionOf([...delegatedTurn(INSTRUCTION, NOW), end(1, 3), ...reseq(wokenTurn('[VEGA INBOUND ...]', NOW + 2, 2), 4)])
  assert.equal(await sessionOwnerTurn(later, isTask), undefined)
  // The owner typing in the task session is the owner's turn as in any session.
  assert.deepEqual(await sessionOwnerTurn(sessionOf([...delegatedTurn(INSTRUCTION, NOW), end(1, 3), ...reseq(ownerTurn('再催一次', NOW + 2, 2), 4)]), isTask), { text: '再催一次', time: NOW + 2 })
})

test('observeToolResults: every foreground Bash call reaches the runtime with the turn of its session; the listener returns at once', async () => {
  const ctx = fakeCtx()
  const logger = fakeLogger()
  const seen: ObservedToolExecution[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const stop = observeToolResults(ctx, {
    ownerTurn: sessionOwnerTurn,
    observe: async call => { await gate; seen.push(call); return [] },
    now: () => NOW,
  }, (level, message, extra) => logger[level]('%s', `${message} ${JSON.stringify(extra ?? {})}`))
  assert.equal(ctx.listeners.get('tools/result')?.size, 1)
  const emit = ([exec, value]: readonly [unknown, unknown]) => ctx.emit('tools/result', exec, value)
  emit(result('dws chat message send --group cid-demo-1 --content hi'))
  emit(result('dws chat message send --group cid-demo-1 --content hi', woken))
  emit(result('ls -la'))
  emit(result('dws chat message send --group cid-demo-1', owner, { kind: 'background' }))
  ctx.emit('tools/result', { ...bashExec('x', 'sess-1'), name: 'write' }, bashForegroundResult({}))
  // The tool result never waits for the runtime: nothing has been handed over until the runtime answers.
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(seen.length, 0)
  release()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(seen.map(call => [call.sessionId, call.command, call.ownerTurn, call.at]), [
    ['sess-1', 'dws chat message send --group cid-demo-1 --content hi', true, NOW],
    ['sess-1', 'dws chat message send --group cid-demo-1 --content hi', false, NOW],
    ['sess-1', 'ls -la', true, NOW],
  ])
  assert.equal(logger.entries.filter(entry => entry.level === 'debug' && entry.text.includes('outbound observed')).length, 3)
  stop()
  assert.equal(ctx.listeners.get('tools/result')?.size ?? 0, 0)
})

test('observeToolResults: a runtime that fails, or a log that cannot be read, is logged and never breaks the tool', async () => {
  const ctx = fakeCtx()
  const logger = fakeLogger()
  const seen: ObservedToolExecution[] = []
  observeToolResults(ctx, {
    ownerTurn: async session => { if (session === woken) throw new Error('log unavailable'); return sessionOwnerTurn(session) },
    observe: async call => { seen.push(call); throw new Error('boom') },
  }, (level, message, extra) => logger[level]('%s', `${message} ${JSON.stringify(extra ?? {})}`))
  ctx.emit('tools/result', ...result('dws chat message send --group cid-demo-1', woken))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(seen.map(call => call.ownerTurn), [false], 'a turn that cannot be read is not the owner\'s')
  assert.ok(logger.entries.some(entry => entry.level === 'warn' && entry.text.includes('observeOutbound failed') && entry.text.includes('boom')))
})
