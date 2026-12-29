#!/usr/bin/env node
/**
 * Isolated drill on the real DSH host: connector → unified pipeline → the
 * Vega conversation with a `[VEGA INBOUND]` frame that carries the
 * coordinates of its origin and names the session that sent the message the
 * reply quotes → `vega_forward` → that session, woken by the hand-over.
 *
 * What runs, in order, all in the web profile of a fresh DSH home:
 *   1. The plugin starts: the preflight and the listeners of the connector
 *      on the CLI double, then the Vega conversation.
 *   2. The drill signs in the way a browser does (the tokenized launch URL),
 *      creates a working session and sends the prompt of the owner through
 *      the API of the host. The turn that follows is the turn of the owner;
 *      only such a turn binds a session to what it sends.
 *   3. The model double calls `bash` with a send through the CLI double; the
 *      host reports the tool result, the connector reads the receipt back and
 *      binds the session to the thread.
 *   4. The drill releases the reply: an @-mention that quotes the message
 *      (ordinary messages of whitelisted groups in `listen.groups` also enter
 *      as direct events, while unlisted groups are not subscribed).
 *      The connector turns it into an event, the pipeline indexes it, and
 *      the frame reaches the Vega conversation with the working session in
 *      its candidate block; the model double hands the reply over with
 *      `vega_forward`, the hand-over wakes the session, and its model
 *      answers. Nothing reaches a working session without that hand-over.
 *   5. The owner asks the Vega conversation for a task. The model double
 *      answers with `vega_task`. The turn of that task session is not a turn
 *      of the owner, but it runs on the instruction the owner gave, so Vega
 *      marks the instruction it hands over: the send of the task session
 *      binds the task the same way, and a second reply is named for it and
 *      reaches it the same way.
 * The script then reads the events of the sessions through the API of the
 * host (the records the interface shows) and the storage of the plugin, and
 * prints what it found. Times in the output are Beijing time.
 *
 * Isolation: a fresh directory under the temporary directory of the user is
 * the whole DSH home (`DSH_HOME`); the model and the CLI are fixture doubles;
 * every identifier and text is fictional. The profile of the user, the real
 * CLI and the real model service are neither read nor written.
 *
 * Usage (the package has to be built first):
 *   node packages/dsh-vega/scripts/isolated-drill.mjs
 *   DSH_APP, DSH_BIN    the packaged host and its CLI (defaults: the macOS app)
 *   DRILL_WEB_PORT,     ports of the host and of the model double; `0`, the
 *   FAKE_MODEL_PORT     default, lets the system pick a free one (a fixed port
 *                       in the ephemeral range can be taken by any connection)
 *   VEGA_DRILL_KEEP=1   keep the drill directory after a pass (a failed drill
 *                       always keeps it)
 */
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const APP = process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const BIN = process.env.DSH_BIN ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
const MODEL_PORT = process.env.FAKE_MODEL_PORT ?? '0'
const WEB_PORT = process.env.DRILL_WEB_PORT ?? '0'
const KEEP = process.env.VEGA_DRILL_KEEP === '1'
/** The prompt of the owner: the working session asks the group to accept the third part. */
const OWNER_PROMPT = '请用 dws 给四人群（cid-1）发消息，请对方验收第三部分；拿到回复后把结论整理成清单。'
/** The prompt of the owner to the Vega conversation: it delegates a task that asks another group to accept the fourth part. */
const DELEGATE_PROMPT = '开一个任务：请用 dws 给五人群（cid-2）发消息，请对方验收第四部分；拿到回复后把结论整理成清单。'
/** The replies of the drill; the listeners of the CLI double emit each one once its gate file exists. */
const REPLY_ID = 'msg-in-reply-1'
const REPLY2_ID = 'msg-in-reply-2'

let outcome = 'failed'
let step = 'setup'
let started = false

const say = (text = '') => process.stdout.write(`${text}\n`)
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const fail = (what) => { throw new Error(what) }
/** An error that ends a wait at once, instead of letting it run to its deadline. */
const fatal = (what) => Object.assign(new Error(what), { fatal: true })
/** A moment as Beijing wall time: `HH:MM:SS`, or with the date when `date` is set. */
const clock = (ms = Date.now(), date = false) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', ...(date ? { year: 'numeric', month: '2-digit', day: '2-digit' } : {}),
}).format(new Date(ms)).replace('T', ' ')

if (!existsSync(APP)) {
  say(`[drill] the packaged host was not found at ${APP}; set DSH_APP and DSH_BIN`)
  process.exit(1)
}

// The whole home of the drill lives under the temporary directory of the user; nothing else is touched.
const ISO = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-vega-iso-drill-'))
const DWS_DIR = join(ISO, 'fake-dws')
const DWS = join(DWS_DIR, 'dws')
const SCENARIO = join(DWS_DIR, 'scenario.json')
const CALLS = join(DWS_DIR, 'calls.log')
const GATE = join(DWS_DIR, 'reply-now')
const GATE2 = join(DWS_DIR, 'reply-2-now')
const MODEL_DIR = join(ISO, 'fake-model')
const DOT = join(ISO, 'vega-dot')
const WORK = join(ISO, 'work')
const STORE = join(ISO, 'storages', 'vega.json')
for (const dir of [DWS_DIR, MODEL_DIR, DOT, WORK]) mkdirSync(dir, { recursive: true })
say(`[drill] ${clock(Date.now(), true)} home ${ISO}`)
// A crash before the drill proper leaves no directory behind; a drill that ran keeps its logs, also when it failed.
process.on('exit', () => { if (!started && !KEEP) rmSync(ISO, { recursive: true, force: true }) })

const children = []
/** Starts a process of the host and keeps its output in files under the drill directory. */
const startHost = (name, args) => {
  const child = spawn(APP, [BIN, ...args], {
    cwd: ISO,
    env: {
      ...process.env, DSH_HOME: ISO, ELECTRON_RUN_AS_NODE: '1', FAKE_API_KEY: 'fake-key',
      FAKE_DWS: DWS, FAKE_DWS_SCENARIO: SCENARIO, FAKE_DWS_LOG: CALLS, FAKE_MODEL_PORT: MODEL_PORT,
      PATH: `${DWS_DIR}:${process.env.PATH ?? ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const chunks = { out: [], err: [] }
  child.stdout.on('data', (chunk) => chunks.out.push(chunk))
  child.stderr.on('data', (chunk) => chunks.err.push(chunk))
  const closed = new Promise((settled) => child.on('close', (code, signal) => {
    writeFileSync(join(ISO, `${name}.out.log`), Buffer.concat(chunks.out))
    writeFileSync(join(ISO, `${name}.err.log`), Buffer.concat(chunks.err))
    settled({ code, signal })
  }))
  children.push(child)
  return { child, closed, text: (stream) => Buffer.concat(chunks[stream]).toString('utf8') }
}
const stop = async (child) => {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([new Promise((done) => child.once('close', done)), sleep(8_000)])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}
/** Processes of the CLI double that outlived their host. */
const listeners = () => execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  .split('\n').filter((line) => line.includes(`${DWS} event consume`)).map((line) => Number(line.trim().split(/\s+/)[0])).filter(Number.isInteger)

const textOf = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('') : ''
const parse = (line) => { try { return JSON.parse(line) } catch { return undefined } }
/** Rows of one table of the plugin storage: `{ key, ...row }`. */
const rows = (table) => {
  if (!existsSync(STORE)) return []
  return Object.entries((parse(readFileSync(STORE, 'utf8'))?.tables ?? {})[table] ?? {}).map(([key, row]) => ({ key, ...row }))
}
const readCalls = () => (existsSync(CALLS) ? readFileSync(CALLS, 'utf8') : '').split('\n').filter(Boolean).map((line) => parse(line)?.join(' ') ?? '')
/** Waits until the probe returns a value; `undefined` at the deadline. A fatal error of the probe ends the wait at once. */
const until = async (probe, what, timeoutMs) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let value
    try { value = await probe() } catch (error) { if (error?.fatal) throw error; value = undefined }
    if (value !== undefined) return value
    await sleep(1_000)
  }
  say(`[drill] timed out waiting for ${what}`)
  return undefined
}
const cut = (text, width) => JSON.stringify(String(text)).slice(0, width)

// The doubles: the CLI with a scenario written now, and the model.
copyFileSync(join(PKG, 'test/fixtures/fake-dws/dws'), DWS)
chmodSync(DWS, 0o700)
copyFileSync(join(PKG, 'test/fixtures/fake-model/server.mjs'), join(MODEL_DIR, 'server.mjs'))
const sentAt = clock(Date.now(), true)
writeFileSync(SCENARIO, `${JSON.stringify({
  currentProfile: 'dingfakecorp:10001',
  profiles: [{ profile: 'dingfakecorp:10001', corpId: 'dingfakecorp', corpName: '虚构企业甲', userId: '10001', userName: '测试用户甲', clientId: 'fake-client-id', status: 'active', expiresAt: '2099-01-01T00:00:00+08:00', refreshExpAt: '2099-02-01T00:00:00+08:00', isPrimary: false, isCurrent: true, isOrgCurrent: true }],
  self: { corpId: 'dingfakecorp', userId: '10001', openDingTalkId: 'openid-self-0001' },
  sendTaskId: 'task-out-1', sentMessageId: 'msg-out-1', sendStatus: 'SUCCESS',
  // The send of the task session goes to a second group under its own task and message ids.
  outbound: [{ match: 'cid-2', sendTaskId: 'task-out-2', sentMessageId: 'msg-out-2', conversationId: 'cid-2' }],
  conversationInfo: { 'cid-1': { openConversationId: 'cid-1', singleChat: false, title: '虚构群聊' }, 'cid-2': { openConversationId: 'cid-2', singleChat: false, title: '虚构群聊乙' } },
  messages: {
    'msg-out-1': { messageId: 'msg-out-1', conversationId: 'cid-1', senderOpenDingTalkId: 'openid-self-0001', senderUserId: '10001', createTime: sentAt, text: '请验收第三部分', isSelf: true },
    'msg-out-2': { messageId: 'msg-out-2', conversationId: 'cid-2', senderOpenDingTalkId: 'openid-self-0001', senderUserId: '10001', createTime: sentAt, text: '请验收第四部分', isSelf: true },
  },
  // Each reply mentions the owner and quotes the message of its session; only the listener of the @-rule emits it, and only after its gate file exists.
  events: [{
    type: 'user_im_message_receive_at', event_id: 'evt-reply-1', message_id: REPLY_ID, conversation_id: 'cid-1',
    sender: '测试用户乙', sender_open_dingtalk_id: 'openid-peer-0001', subscribe_id: 'sub-user_im_message_receive_at',
    create_time: 'at-emission', event_time: 0, timestamp: 0, content: '@测试用户甲 第三部分验收通过，只剩两处边界用例待补。',
    quoted_message: { message_id: 'msg-out-1', conversation_id: 'cid-1', sender_open_dingtalk_id: 'openid-self-0001', create_time: sentAt, content: '请验收第三部分' },
    require_key: 'user_im_message_receive_at',
  }, {
    type: 'user_im_message_receive_at', event_id: 'evt-reply-2', message_id: REPLY2_ID, conversation_id: 'cid-2',
    sender: '测试用户丙', sender_open_dingtalk_id: 'openid-peer-0002', subscribe_id: 'sub-user_im_message_receive_at',
    create_time: 'at-emission', event_time: 0, timestamp: 0, content: '@测试用户甲 第四部分验收通过，可以合入。',
    quoted_message: { message_id: 'msg-out-2', conversation_id: 'cid-2', sender_open_dingtalk_id: 'openid-self-0001', create_time: sentAt, content: '请验收第四部分' },
    require_key: 'user_im_message_receive_at', emitWhen: GATE2,
  }],
  emitWhen: GATE, eventIntervalMs: 10_000,
}, null, 1)}\n`)

// The overlay of the drill: the model double as the only model, and the plugin in the configured mode on the CLI double.
// It is written once the port of the model double is known.
const PATCH = join(ISO, 'drill.patch.yml')
const overlay = (modelOrigin) => `${[
  '- insert:',
  '    - id: llm-pi-ai-fake-local',
  "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
  '      config:',
  '        provider: fake-local',
  '        displayName: Fake Local Model (isolated drill)',
  '        apiKeyEnv: FAKE_API_KEY',
  '        api: openai-completions',
  `        baseURL: ${modelOrigin}/v1`,
  '        models:',
  '          - id: fake-model',
  '            name: Fake Model',
  '            contextWindow: 128000',
  '- id: agent-default-model',
  '  config:',
  '    provider: fake-local',
  '    model: fake-model',
  '- id: dsh-vega',
  '  config:',
  '    connectionMode: configured',
  '    dwsEnabled: true',
  // The drill reads no personal profile of the machine: Multica is on by default and is switched off here.
  '    multicaEnabled: false',
  "    fastModel: 'fake-local:fake-model'",
  '    listen: { "o2o": true, "atMe": true, "groups": ["cid-1", "cid-2"] }',
  `    dwsCommand: ${DWS}`,
  "    profile: ''",
  '    commandTimeoutMs: 20000',
  '    maxOutputBytes: 4194304',
  `    dot: { "enabled": true, "cwd": "${DOT}" }`,
].join('\n')}\n`

try {
  started = true
  // 1. The web profile of the drill home loads the plugin of this checkout, by link.
  step = 'install'
  execFileSync(APP, [BIN, 'plugin', '--profile', 'web', 'add', PKG], { cwd: ISO, env: { ...process.env, DSH_HOME: ISO, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 })

  step = 'model'
  const model = spawn(process.execPath, [join(MODEL_DIR, 'server.mjs')], {
    env: { ...process.env, FAKE_MODEL_PORT: MODEL_PORT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const modelLog = []
  model.stderr.on('data', (chunk) => { modelLog.push(chunk); appendFileSync(join(MODEL_DIR, 'err.log'), chunk) })
  children.push(model)
  const modelOrigin = await until(async () => modelLog.join('').match(/\[fake-model\] listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1], 'the model double', 20_000)
  if (!modelOrigin) fail('the model double did not start')
  writeFileSync(PATCH, overlay(modelOrigin))

  step = 'boot'
  say(`[drill] ${clock()} the web profile boots`)
  const web = startHost('web', ['--profile', 'web', '--patch', PATCH, '--host', '127.0.0.1', '--port', WEB_PORT, '--no-open'])
  /** Ends a wait at once when the web profile is gone, with what it wrote. */
  const alive = () => {
    if (web.child.exitCode !== null || web.child.signalCode !== null) throw fatal(`the web profile exited early (${web.child.exitCode ?? web.child.signalCode})\n${web.text('err').slice(-1500)}`)
    return true
  }

  // 2. Sign in like the browser: the launch URL signs the cookie the API of the host then accepts.
  step = 'sign-in'
  const launch = await until(async () => { alive(); return web.text('out').match(/dsh web: (http:\/\/\S+)/)?.[1] }, 'the launch URL of the web profile', 120_000)
  if (!launch) fail(`the web profile printed no launch URL\n${web.text('err').slice(-2000)}`)
  const origin = new URL(launch).origin
  const signed = await fetch(launch, { redirect: 'manual' })
  const cookie = signed.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ')
  if (signed.status !== 303 || !cookie) fail(`sign-in failed: HTTP ${signed.status}, ${signed.headers.getSetCookie().length} cookie(s)`)
  /** One unary call to the host: the envelope of the connection, with the named arguments of the method. */
  let sequence = 0
  const call = async (endpoint, args) => {
    const rpcId = `${++sequence}-${randomUUID()}`
    const response = await fetch(`${origin}/api/${endpoint}`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
    })
    const envelope = await response.json().catch(() => undefined)
    if (!response.ok || envelope?.type !== 'server-response' || envelope.rpcId !== rpcId) fail(`${endpoint}: HTTP ${response.status} ${cut(envelope, 300)}`)
    const result = envelope.result
    if (!result?.ok) fail(`${endpoint}: ${result?.error?.code ?? 'no result'} ${result?.error?.message ?? ''}`)
    return result.value
  }
  /** The events of one session as the interface reads them, oldest first. */
  const sessionEvents = async (sessionId) => {
    const page = await call('session/events', { request: { address: { kind: 'session', sessionId }, maxMessages: 200 } })
    return (page.records ?? []).map((record) => record.event ?? record).filter((event) => event && typeof event.type === 'string')
  }
  say(`[drill] ${clock()} signed in; the API of the host answers`)

  step = 'ready'
  const ready = await until(async () => {
    alive()
    const consuming = readCalls().filter((call) => call.startsWith('event consume') && call.includes('user_im_message_receive_at')).length
    return consuming > 0 && modelLog.join('').includes('The Vega conversation has just been created') ? true : undefined
  }, 'the listeners and the Vega conversation', 120_000)
  if (!ready) fail('the plugin did not start\n' + web.text('err').slice(-2000))
  say(`[drill] ${clock()} the plugin runs: listeners of the CLI double up, Vega conversation ready`)

  // 3. The owner opens a working session and asks; only the turn of the owner binds a session to what it sends.
  step = 'owner'
  const { sessionId } = await call('session/create', { request: { cwd: WORK } })
  await call('session/prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: OWNER_PROMPT }], clientTimeZone: 'Asia/Shanghai' } })
  say(`[drill] ${clock()} the owner asked in working session ${sessionId}`)

  step = 'binding'
  const binding = await until(async () => { alive(); return rows('bindings').find((item) => item.kind === 'outbound_message' && item.sessionId === sessionId) }, 'the binding of the send', 120_000)
  if (!binding) fail(`no binding was registered for the working session\n${web.text('err').slice(-2000)}`)
  say(`[drill] ${clock()} binding: ${binding.connector} ${binding.kind} thread=${binding.threadId} key=${binding.key} state=${binding.state} summary=${cut(binding.summary, 60)}`)

  // 4. The reply arrives, reaches the Vega conversation, and is handed over.
  step = 'reply'
  writeFileSync(GATE, '')
  say(`[drill] ${clock()} the reply is released: an @-mention quoting ${binding.key}`)
  step = 'delivery'
  const ledger = await until(async () => { alive(); return rows('event_ledger').find((item) => item.messageId === REPLY_ID && item.sessionId !== undefined) }, 'the ledger row of the reply', 120_000)
  if (!ledger) fail(`the reply was not delivered anywhere\n${web.text('err').slice(-2000)}`)
  const dot = rows('meta').find((item) => item.key === 'dot-session')?.value
  if (!dot) fail('the Vega conversation was not recorded in the storage of the plugin')
  say(`[drill] ${clock()} ledger: ${ledger.source} message=${ledger.messageId} conversation=${ledger.conversationId} state=${ledger.state}${ledger.reason ? ` (${ledger.reason})` : ''} session=${ledger.sessionId === dot ? 'the Vega conversation' : ledger.sessionId}`)

  // What reached the Vega conversation and the session: the frame with its candidate block, the hand-over, and the answer of the session's model.
  step = 'session events'
  /** A message of Vega in a session's log that starts with `mark`: an inbound frame or a hand-over. */
  const isVega = (event, mark) => event.type === 'user/message' && event.data?.source?.provider === 'vega' && textOf(event.data.content).startsWith(mark)
  const isInbound = (event) => isVega(event, '[VEGA INBOUND')
  const isForward = (event) => isVega(event, '[VEGA FORWARD')
  /** Whether a Vega message of that mark was followed by the answer of the session's model. */
  const answered = (list, mark) => list.some((event, index) => isVega(event, mark) && list.slice(index + 1).some((item) => item.type === 'assistant/message'))
  const handedOver = (list, target) => list.some((event) => event.type === 'tool/call' && event.data?.name === 'vega_forward' && String(event.data.arguments ?? '').includes(target))
  const events = await until(async () => { const list = await sessionEvents(sessionId); return answered(list, '[VEGA FORWARD') ? list : undefined }, 'the hand-over and the answer of the working session', 60_000)
  const dotEvents = await until(async () => { const list = await sessionEvents(dot); return answered(list, '[VEGA INBOUND') && handedOver(list, sessionId) ? list : undefined }, 'the frame and the hand-over in the Vega conversation', 60_000)
  /** The records of a session the way the interface shows them. */
  const shownOf = (events) => events.flatMap((event) => {
    const data = event.data ?? {}
    if (event.type === 'turn/start' || event.type === 'turn/end') return [`${event.type}`]
    if (event.type === 'user/message') return [`user (${data.source?.kind}${data.source?.provider ? `/${data.source?.provider}` : ''}) ${cut(textOf(data.content), 110)}`]
    if (event.type === 'assistant/message') return [`assistant ${cut(textOf(data.message?.content), 130)}`]
    if (event.type === 'tool/call') return [`tool ${data.name} ${cut(data.arguments, 90)}`]
    return []
  })
  say('[drill] the Vega conversation, as the interface shows it:')
  for (const line of shownOf(dotEvents ?? [])) say(`         ${line}`)
  say('[drill] the working session, as the interface shows it:')
  for (const line of shownOf(events ?? [])) say(`         ${line}`)
  const calls = readCalls()
  say(`[drill] CLI calls (${calls.length}): ${calls.filter((call) => !call.startsWith('event consume')).map((call) => call.split(' ').slice(0, 3).join(' ')).join(' | ')}`)
  say(`[drill] listeners started: ${calls.filter((call) => call.startsWith('event consume')).length}`)
  const lines = modelLog.join('').split('\n')
  // No model routes on the way: the index names the sessions in the frame, and the Vega conversation alone decides where an event goes.
  const routing = lines.filter((line) => line.includes('system: You route external events')).length
  say(`[drill] routing requests to the model double: ${routing} (0 expected: every event reaches the Vega conversation first)`)
  if (routing) fail('a routing model was asked: nothing is routed on the way to the Vega conversation')
  const frame = (dotEvents ?? []).find(isInbound)
  const frameText = frame ? textOf(frame.data.content) : ''
  const candidate = frameText.split('\n').find((line) => line.startsWith('- ') && line.includes(`session ${sessionId} ·`))
  const woken = (events ?? []).find(isForward)
  const settled = rows('bindings').find((item) => item.key === binding.key)
  const route = rows('thread_routes').find((item) => item.sessionId === sessionId)
  for (const [index, event] of (dotEvents ?? []).entries()) {
    if (!isInbound(event)) continue
    const text = frameText.split('\n')
    say(`[drill] frame in the Vega conversation (collapsed row "${event.data.source?.summary}"):`)
    for (const line of text.filter((line) => line.startsWith('- ') || line.startsWith('--- WORKING SESSIONS'))) say(`         ${line.slice(0, 200)}`)
    say(`         ${text.find((line) => line.startsWith('{"connector"')) ?? 'origin line missing'}`)
    const call = (dotEvents ?? []).slice(index + 1).find((item) => item.type === 'tool/call' && item.data?.name === 'vega_forward')
    say(`[drill] the Vega conversation handed it over: ${call ? cut(call.data.arguments, 160) : 'no vega_forward call after the frame'}`)
    const answer = (dotEvents ?? []).slice(index + 1).find((item) => item.type === 'assistant/message' && textOf(item.data?.message?.content))
    say(`[drill] the Vega conversation answered: ${String(answer ? textOf(answer.data?.message?.content) : '').slice(0, 160)}`)
  }
  say(`[drill] hand-over in the working session (collapsed row "${woken?.data?.source?.summary}"): ${cut(woken ? textOf(woken.data.content).split('\n').slice(2).join(' ') : '', 200)}`)
  for (const [index, event] of (events ?? []).entries()) {
    if (!isForward(event)) continue
    const answer = (events ?? []).slice(index + 1).find((item) => item.type === 'assistant/message')
    say(`[drill] the session answered: ${String(answer ? textOf(answer.data?.message?.content) : '').slice(0, 160)}`)
  }
  say(`[drill] binding after the hand-over: state=${settled?.state} answerCount=${settled?.extra?.answerCount} · thread route recorded: ${route ? 'yes' : 'no'}`)
  if (ledger.state !== 'accepted' || ledger.sessionId !== dot || !frame || !frameText.includes(REPLY_ID) || !frameText.includes('cid-1')) {
    fail('the reply did not reach the Vega conversation as an accepted [VEGA INBOUND] frame with its origin')
  }
  if (!candidate) fail('the frame does not name the working session in its candidate block')
  if (!textOf(frame.data.content).includes('"thread":{"id":"cid-1"')) fail('the origin block of the frame does not name the thread')
  if (!woken || !handedOver(dotEvents ?? [], sessionId)) fail('the Vega conversation did not hand the reply over to the working session')
  if (settled?.state !== 'closed' || settled?.extra?.answerCount !== 1 || !route) fail('the hand-over did not answer the wait of the session and record the thread route')

  // 5. The owner asks the Vega conversation for a task: the turn of the task session is not the owner's, but it runs on the instruction the owner gave.
  step = 'delegate'
  await call('session/prompt', { request: { requestId: randomUUID(), sessionId: dot, mode: 'queue', content: [{ type: 'text', text: DELEGATE_PROMPT }], clientTimeZone: 'Asia/Shanghai' } })
  say(`[drill] ${clock()} the owner asked the Vega conversation for a task`)
  step = 'delegated binding'
  const taskBinding = await until(async () => { alive(); return rows('bindings').find((item) => item.kind === 'outbound_message' && item.key === 'msg-out-2' && item.sessionId !== undefined) }, 'the binding of the send of the task session', 120_000)
  if (!taskBinding) fail(`the task session did not bind its send\n${web.text('err').slice(-2000)}`)
  const taskSession = taskBinding.sessionId
  const taskRow = rows('tasks').find((item) => item.key === taskSession)
  say(`[drill] ${clock()} the task session ${taskSession} bound its send: ${taskBinding.connector} ${taskBinding.kind} thread=${taskBinding.threadId} key=${taskBinding.key} state=${taskBinding.state} summary=${cut(taskBinding.summary, 60)} · a task of the Vega conversation: ${taskRow ? `yes ("${taskRow.title}")` : 'no'}`)
  step = 'delegated reply'
  writeFileSync(GATE2, '')
  say(`[drill] ${clock()} the second reply is released: an @-mention quoting ${taskBinding.key}`)
  step = 'delegated delivery'
  const ledger2 = await until(async () => { alive(); return rows('event_ledger').find((item) => item.messageId === REPLY2_ID && item.sessionId !== undefined) }, 'the ledger row of the second reply', 120_000)
  if (!ledger2) fail(`the second reply was not delivered anywhere\n${web.text('err').slice(-2000)}`)
  say(`[drill] ${clock()} ledger: ${ledger2.source} message=${ledger2.messageId} conversation=${ledger2.conversationId} state=${ledger2.state}${ledger2.reason ? ` (${ledger2.reason})` : ''} session=${ledger2.sessionId === dot ? 'the Vega conversation' : ledger2.sessionId}`)
  step = 'delegated session events'
  const taskEvents = await until(async () => { const list = await sessionEvents(taskSession); return answered(list, '[VEGA FORWARD') ? list : undefined }, 'the hand-over and the answer of the task session', 60_000)
  const dotEvents2 = await until(async () => { const list = await sessionEvents(dot); return handedOver(list, taskSession) ? list : undefined }, 'the hand-over in the Vega conversation', 60_000)
  say('[drill] the task session, as the interface shows it:')
  for (const line of shownOf(taskEvents ?? [])) say(`         ${line}`)
  const taskFrame = (dotEvents2 ?? []).filter(isInbound).find((event) => textOf(event.data.content).includes(REPLY2_ID))
  const taskCandidate = taskFrame && textOf(taskFrame.data.content).split('\n').find((line) => line.startsWith('- ') && line.includes(`session ${taskSession} ·`))
  const taskWoken = (taskEvents ?? []).find(isForward)
  const taskAnswer = taskWoken ? (taskEvents ?? []).slice((taskEvents ?? []).indexOf(taskWoken) + 1).find((item) => item.type === 'assistant/message') : undefined
  say(`[drill] candidate block for the second reply: ${taskCandidate ? cut(taskCandidate, 200) : 'names the task session: no'}`)
  say(`[drill] the task session answered: ${String(taskAnswer ? textOf(taskAnswer.data?.message?.content) : '').slice(0, 160)}`)
  if (!taskRow || ledger2.state !== 'accepted' || ledger2.sessionId !== dot || !taskFrame || !textOf(taskFrame.data.content).includes('cid-2')) {
    fail('the second reply did not reach the Vega conversation as an accepted [VEGA INBOUND] frame with its origin')
  }
  if (!taskCandidate || !taskWoken) fail('the Vega conversation did not name the task session for the second reply and hand it over')
  outcome = 'passed'
} catch (error) {
  say(`[drill] FAILED at ${step}: ${error instanceof Error ? error.message : String(error)}`)
  say('[drill] what the doubles saw:')
  for (const call of readCalls().slice(-14)) say(`         CLI ${cut(call, 150)}`)
  try {
    for (const line of readFileSync(join(MODEL_DIR, 'err.log'), 'utf8').split('\n').filter((line) => line.includes('request:') || line.includes('answer:')).slice(-14)) say(`         ${line.slice(0, 190)}`)
  } catch { /* the model double wrote nothing yet */ }
  for (const table of ['bindings', 'event_ledger', 'thread_routes', 'tasks']) for (const row of rows(table)) say(`         ${table} ${cut(row, 220)}`)
} finally {
  for (const child of children.reverse()) await stop(child)
  for (const pid of listeners()) { try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ } }
  if (outcome === 'passed' && !KEEP) {
    // The profile reached the checkout through one link: the link goes first, so nothing below it is ever followed.
    const link = join(ISO, 'profiles', 'web', 'node_modules', 'dsh-vega')
    if (existsSync(link) && lstatSync(link).isSymbolicLink()) unlinkSync(link)
    rmSync(ISO, { recursive: true, force: true })
  }
  if (outcome !== 'passed' || KEEP) say(`[drill] kept ${ISO} for inspection`)
}

say(`[drill] ${clock()} ${outcome}`)
process.exit(outcome === 'passed' ? 0 : 1)
