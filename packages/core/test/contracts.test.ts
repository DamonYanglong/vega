/**
 * Contract-layer guarantees: plain-JSON payloads, envelope normalization and
 * structural text hygiene. All sample data is fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineVegaEvent, isVegaEvent, SUMMARY_MAX_LENGTH, type VegaEvent } from '../src/contracts/vegaEvent.js'
import { defineReport, errorCodeOf, reportFromError, PreflightError } from '../src/contracts/preflightReport.js'
import { oneLine, redactSecrets, stripUnsafeControls, truncate } from '../src/contracts/text.js'
import type { DeliverPayload, SessionTurnRecord } from '../src/contracts/harnessPorts.js'

const T0 = Date.UTC(2026, 11, 19, 2, 0, 0)

const base: VegaEvent = {
  id: 'msg-0001',
  partition: 'acct-demo',
  attention: 'direct',
  timestamp: T0,
  actor: { id: 'u-alice', name: 'Alice' },
  thread: { id: 'cid-1', kind: 'dm' },
  debounce: { key: 'cid-1', windowMs: 20_000, maxWaitMs: 45_000 },
  summary: 'Is the demo moved to Friday?',
  body: 'Is the demo moved to Friday?',
  origin: { connector: 'chat', tool: 'chat-cli', eventType: 'message', coordinates: { conversationId: 'cid-1', messageId: 'msg-0001' }, toolHint: 'Read-only: chat-cli message list --conversation cid-1' },
}

test('defineVegaEvent derives a clean single-line summary from the body', () => {
  const { summary: _omitted, ...withoutSummary } = base
  const event = defineVegaEvent({ ...withoutSummary, body: '  Second\r\nline is here\u202Ehidden  \n\nthird line' })
  assert.equal(event.summary, 'Second', 'the summary comes from the first non-empty line')
  assert.equal(event.body, '  Second\r\nline is herehidden  \n\nthird line', 'layout is kept, the bidi override is removed')
  assert.equal(defineVegaEvent({ ...withoutSummary, body: '\n\n  First real line\nnext' }).summary, 'First real line')
  assert.equal(defineVegaEvent({ ...withoutSummary, summary: '  Custom\u200F summary\t value  ' }).summary, 'Custom summary value')
  assert.equal(isVegaEvent(event), true)
})

test('defineVegaEvent truncates long summaries to the documented limit', () => {
  const body = 'x'.repeat(SUMMARY_MAX_LENGTH + 40)
  const { summary: _omitted, ...withoutSummary } = base
  const event = defineVegaEvent({ ...withoutSummary, body })
  assert.equal(Array.from(event.summary).length, SUMMARY_MAX_LENGTH)
  assert.ok(event.summary.endsWith('…'))
  assert.equal(event.body, body, 'the body is never truncated')
})

test('isVegaEvent rejects malformed envelopes from untrusted boundaries', () => {
  assert.equal(isVegaEvent(null), false)
  assert.equal(isVegaEvent({ ...base, attention: 'urgent' }), false)
  assert.equal(isVegaEvent({ ...base, timestamp: 'today' }), false)
  assert.equal(isVegaEvent({ ...base, origin: { connector: 'chat' } }), false)
  assert.equal(isVegaEvent({ ...base, origin: { connector: 7, coordinates: {} } }), false)
  assert.equal(isVegaEvent({ ...base, body: undefined }), false)
})

test('contract payloads survive a JSON round trip unchanged', () => {
  const report = defineReport('chat', { status: 'unauthenticated', binary: 'chat-cli', message: 'not logged in', loginHint: 'chat-cli auth login' }, T0, 12)
  const binding = {
    id: 'bind-0001', sessionId: 'sess-a', connector: 'chat', partition: 'acct-demo', kind: 'outbound_message', key: 'msg-out-1',
    threadId: 'cid-1', peer: 'Alice', summary: 'Sent: demo is moved', state: 'open', createdAt: T0, expiresAt: T0 + 86_400_000,
    extra: { deliveryId: 'd-1' },
  }
  const payload: DeliverPayload = { kind: 'inbound', text: '[VEGA INBOUND chat | tool=chat-cli]\n{"a":1}', summary: 'Is the demo moved to Friday?', meta: { connector: 'chat' } }
  const turns: SessionTurnRecord[] = [{ index: 1, role: 'user', text: 'hello', at: T0, toolCalls: [{ name: 'Bash', input: { command: 'chat-cli message list' }, ok: true }] }]
  const round = <T>(value: T): T => JSON.parse(JSON.stringify(value))
  assert.deepEqual(round(base), base)
  assert.deepEqual(round(report), report)
  assert.deepEqual(round(binding), binding)
  assert.deepEqual(round(payload), payload)
  assert.deepEqual(round(turns), turns)
})

test('defineReport drops hints on ready and keeps the right hint per failure', () => {
  const ready = defineReport('chat', { status: 'ready', binary: 'chat-cli', installHint: 'stale', loginHint: 'stale' }, T0, 3)
  assert.equal(ready.installHint, undefined)
  assert.equal(ready.loginHint, undefined)
  assert.equal(ready.message, undefined)
  const missing = reportFromError('chat', 'chat-cli', new PreflightError('CONNECTOR_MISSING_BINARY', 'not installed', 'brew install chat-cli'), T0, 4)
  assert.deepEqual([missing.status, errorCodeOf(missing), missing.installHint, missing.loginHint], ['missing-binary', 'CONNECTOR_MISSING_BINARY', 'brew install chat-cli', undefined])
  assert.equal(errorCodeOf(ready), undefined)
  const unauthenticated = reportFromError('chat', 'chat-cli', new PreflightError('CONNECTOR_UNAUTHENTICATED', 'expired', 'chat-cli auth login'), T0, 4)
  assert.equal(unauthenticated.status, 'unauthenticated')
  assert.equal(unauthenticated.loginHint, 'chat-cli auth login')
  const crash = reportFromError('chat', 'chat-cli', 'boom\n   at somewhere', T0, 4)
  assert.equal(crash.status, 'error')
  assert.equal(crash.message, 'boom')
})

test('stripUnsafeControls removes bidi overrides and C0/C1 controls but keeps layout', () => {
  assert.equal(stripUnsafeControls('a\u0000b\u0007c\u007Fd\u009Fe'), 'abcde')
  assert.equal(stripUnsafeControls('visible\u202Egnp.exe'), 'visiblegnp.exe')
  assert.equal(stripUnsafeControls('x\u061Cy\u200Bz\u2066w\u2069'), 'xyzw')
  assert.equal(stripUnsafeControls('line1\nline2\ttab\rcr'), 'line1\nline2\ttab\rcr')
})

test('oneLine folds whitespace and truncates to code points, not UTF-16 units', () => {
  assert.equal(oneLine('  a \n b\t\tc  '), 'a b c')
  assert.equal(truncate('ab😀cd', 4), 'ab😀…')
  assert.equal(truncate('abc', 3), 'abc')
  assert.equal(truncate('   ', 3), '')
})

test('redactSecrets removes credentials by shape, not by keyword lists', () => {
  assert.equal(redactSecrets('Authorization: Bearer abc.DEF-123'), 'Authorization: Bearer [REDACTED]')
  assert.equal(redactSecrets('api_key = "sk-live-0123456789"'), 'api_key=[REDACTED]')
  assert.equal(redactSecrets('password: hunter2seek'), 'password=[REDACTED]')
  assert.equal(redactSecrets('Cookie: session=abc123; other=1'), 'Cookie: [REDACTED]')
  assert.equal(redactSecrets('token: ghp_0123456789012345678901 next'), 'token=[REDACTED] next')
  assert.equal(redactSecrets('sk-0123456789abcdef0123'), '[REDACTED]')
  assert.equal(redactSecrets('glpat-abcdefghijklmnop'), '[REDACTED]')
  assert.equal(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----'), '[REDACTED PRIVATE KEY]')
  assert.equal(redactSecrets('the token economy is a normal topic'), 'the token economy is a normal topic')
  assert.equal(redactSecrets('password hunter2seek-account'), 'password [REDACTED]')
  assert.equal(redactSecrets('api_key="abc"'), 'api_key="abc"', 'values too short to be secrets are left alone')
  assert.equal(redactSecrets('Alice asked about the Friday demo'), 'Alice asked about the Friday demo')
})
