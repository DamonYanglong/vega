/**
 * Local fake model (OpenAI-compatible chat/completions) for the isolated
 * drill only; it listens on 127.0.0.1. Every answer is scripted and all data
 * is fictional.
 *
 * What a request is, judged from the system prompt and the text of the turn
 * (every user message after the last assistant message; DSH injects its
 * runtime context as user messages too):
 * - routing: the topic router of the kernel (`You route external events`).
 *   The answer is the JSON array it asks for: a message continues the task
 *   that holds an outbound record, with a phrase of its quote as evidence.
 * - the Vega conversation (`You are Vega,`): a greeting when it was just
 *   created, an acknowledgement of a task result, `vega_task` when the owner
 *   asks for a task (the task asks another group to accept the fourth part),
 *   a short answer otherwise. An inbound frame (`[VEGA INBOUND`) that names
 *   a session in its candidate block is handed over with `vega_forward` to
 *   that session; one that names nobody is acknowledged.
 * - a working session or a task session: a hand-over of the Vega
 *   conversation (`[VEGA FORWARD`) gets a summary of the reply it carries;
 *   a turn without a tool result calls the
 *   `bash` tool of DSH with a send through the fake CLI (the third part in
 *   the first group, the fourth part in the second one); after the tool
 *   result it reports the send.
 * - anything else (recall cards, insight batches): `{}`, which the caller
 *   counts as an unusable answer.
 * Streaming (SSE) and plain responses are both supported.
 */
import { createServer } from 'node:http'

const PORT = Number(process.env.FAKE_MODEL_PORT ?? 63998)
const DWS = process.env.FAKE_DWS ?? 'dws'

/** Plain text of an OpenAI message content. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('')
  return ''
}

/** The part a text names (`第三部分`), or nothing. A message of the drill names the part its group was asked to accept. */
const partOf = (text) => /第[一二三四五六七八九十]+部分/u.exec(String(text ?? ''))?.[0]

/** The routing answer of the kernel's topic router: one decision per message, in order. */
function routing(lastUser) {
  let data
  try { data = JSON.parse(lastUser) } catch { return { kind: 'text', text: '[]' } }
  const messages = Array.isArray(data?.messages) ? data.messages : []
  const tasks = Array.isArray(data?.tasks) ? data.tasks : []
  const decisions = messages.map((message, index) => {
    const none = { id: `m${index + 1}`, verdict: 'none' }
    // The part the message names picks the session that asked for it (its bindings or excerpts carry the same part), one holding an outbound record first.
    const key = partOf(message?.text)
    const names = key ? tasks.filter(task => partOf(JSON.stringify(task)) === key) : []
    const target = names.findIndex(task => Array.isArray(task?.bindings) && task.bindings.some(binding => binding?.kind === 'outbound_message'))
    if (!key || target < 0) return none
    // Prefer a phrase shared by the message and the session material; fall back to the quote or text prefix.
    const msgText = String(message?.text ?? '')
    const evidence = msgText.includes(`${key}验收`)
      ? `${key}验收`
      : String(message?.quote ?? msgText).replace(/\s+/g, ' ').trim().slice(0, 12)
    return evidence.length >= 2 ? { id: `m${index + 1}`, verdict: 'update', task: `t${tasks.indexOf(names[target]) + 1}`, evidence } : none
  })
  return { kind: 'text', text: JSON.stringify(decisions) }
}

function decide(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  // The turn is what follows the last assistant message: DSH puts runtime context, skill catalogs and the time in as user messages.
  let lastAssistant = -1
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'assistant') { lastAssistant = i; break }
  const turn = messages.slice(lastAssistant + 1)
  const users = turn.filter(message => message.role === 'user')
  const userText = users.map(message => textOf(message.content)).join('\n')
  const lastUser = users.length ? textOf(users.at(-1).content) : ''
  const hasToolResult = turn.some(message => message.role === 'tool')
  const systemText = messages.filter(message => message.role === 'system').map(message => textOf(message.content)).join('\n')
  // The fourth part is asked for by a task the owner delegated, in the second group; the third part by the working session.
  // Read from the whole conversation: after a tool call the turn holds the tool result only.
  const fourth = messages.some(message => message.role === 'user' && textOf(message.content).includes('第四部分'))

  if (systemText.startsWith('You route external events')) return routing(lastUser)
  if (systemText.includes('Create a concise title')) return { kind: 'text', text: fourth ? '第四部分验收跟进' : '第三部分验收跟进' }
  if (systemText.includes('Build a session recall card')) {
    return { kind: 'text', text: fourth
      ? '{"goal":"跟进第四部分验收","closed":false,"tags":["请验收第四部分"],"peers":["Carol"],"aliases":[],"open":["等待第四部分验收结论"]}'
      : '{"goal":"跟进第三部分验收","closed":false,"tags":["请验收第三部分"],"peers":["Alice"],"aliases":[],"open":["等待第三部分验收结论"]}' }
  }
  if (systemText.includes('You are Vega,')) {
    if (userText.includes('The Vega conversation has just been created')) {
      return { kind: 'text', text: '你好，我是 Vega。在这里你可以直接告诉我目标：我会把需要独立推进的工作开成任务会话，跟进同事的回复，并在需要你决定时问你。第一个目标是什么？' }
    }
    if (userText.includes('[VEGA TASK outcome=')) return { kind: 'text', text: '任务有了结果，我先记下，等你需要时再说。' }
    // The turn after a hand-over holds the tool result only: it is told by the assistant message that made the call.
    if (hasToolResult && messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call?.function?.name === 'vega_forward'))) {
      return { kind: 'text', text: '已把这条回复转交给跟进它的会话，有结论时我再告诉你。' }
    }
    if (userText.includes('[VEGA INBOUND')) {
      // The candidate block names a working session by `- title · session <id> · why`: the first one is handed the matter over.
      const block = userText.slice(userText.indexOf('--- WORKING SESSIONS THAT MAY OWN THIS'))
      const candidate = block.startsWith('---') ? /- [^\n]*?· session (\S+) ·/.exec(block) : undefined
      if (!candidate) return { kind: 'text', text: '收到一条外部消息，没有需要跟进的会话，我已了解，现在不需要你操作。' }
      // The entry of the message after the header: its `[time] @name:` head and its `↳ replying to:` line are left out, the body is kept.
      const entry = []
      for (const line of userText.slice(userText.indexOf('--- MESSAGES')).split('\n').slice(1)) {
        if (line === '' || line.startsWith('---')) break
        entry.push(line)
      }
      const reply = entry.map(line => line.trim()).filter(line => line && !/^\[[^\]]*\] @[^:]*:$/.test(line) && !line.startsWith('↳'))
        .map(line => line.replace(/^\[[^\]]*\] @[^:]*: /, '')).join(' ') || '群里有了新回复'
      return { kind: 'tool', name: 'vega_forward', arguments: JSON.stringify({ sessionId: candidate[1], message: `对方在群里回复了：「${reply}」请跟进，并把结论整理成清单。` }) }
    }
    if (userText.includes('开一个任务') && !hasToolResult) {
      return { kind: 'tool', name: 'vega_task', arguments: JSON.stringify({ title: '第四部分验收跟进', instruction: '请用 dws 给五人群（cid-2）发消息，请对方验收第四部分；拿到回复后把结论整理成清单。' }) }
    }
    if (hasToolResult) return { kind: 'text', text: '任务已经开出，在“活动”里可以看到；它有结果时我会告诉你。' }
    return { kind: 'text', text: '好的。请告诉我第一个目标。' }
  }
  if (userText.includes('[VEGA INBOUND') || userText.includes('[VEGA FORWARD')) {
    return { kind: 'text', text: fourth
      ? '对方已回复：「第四部分验收通过，可以合入」。我把结论整理进清单。'
      : '对方已回复：「第三部分验收通过，只剩两处边界用例待补」。我把结论整理进清单；下一步：等对方补齐用例后再对一次。' }
  }
  if (hasToolResult) {
    return { kind: 'text', text: fourth
      ? '已向群里发出第四部分的验收请求，等对方回复；收到后我把结论整理成清单。'
      : '已向群里发出第三部分的验收请求，等 Alice 回复；收到后我把结论整理进清单。' }
  }
  return {
    kind: 'tool',
    name: 'bash',
    arguments: JSON.stringify(fourth
      ? { command: `${DWS} chat message send --group cid-2 --content "请验收第四部分" --format json`, description: '发送第四部分验收通知（隔离验证）' }
      : { command: `${DWS} chat message send --group cid-1 --content "请验收第三部分" --format json`, description: '发送第三部分验收通知（隔离验证）' }),
  }
}

function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

const server = createServer((req, res) => {
  if (req.method !== 'POST' || !/\/chat\/completions/.test(req.url ?? '')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
    return
  }
  let raw = ''
  req.on('data', part => { raw += part })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(raw) } catch { /* an unreadable request gets the fallback answer */ }
    const answer = decide(body)
    process.stderr.write(`[fake-model] request: stream=${body.stream === true} messages=${(body.messages ?? []).length} -> ${answer.kind}${answer.name ? `:${answer.name}` : ''}\n`)
    for (const message of body.messages ?? []) {
      const text = textOf(message.content)
      process.stderr.write(`[fake-model]   ${message.role}: ${text.slice(0, 200).replace(/\n/g, ' ⏎ ')}\n`)
    }
    if (answer.kind === 'text') process.stderr.write(`[fake-model]   answer: ${answer.text.slice(0, 200)}\n`)
    if (body.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      if (answer.kind === 'tool') {
        res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_fake_1', type: 'function', function: { name: answer.name, arguments: '' } }] }))
        res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: answer.arguments } }] }))
        res.write(chunk({}, 'tool_calls'))
      } else {
        res.write(chunk({ role: 'assistant', content: answer.text }))
        res.write(chunk({}, 'stop'))
      }
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    const message = answer.kind === 'tool'
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_fake_1', type: 'function', function: { name: answer.name, arguments: answer.arguments } }] }
      : { role: 'assistant', content: answer.text }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'fake-model', choices: [{ index: 0, message, finish_reason: answer.kind === 'tool' ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }))
  })
})

server.listen(PORT, '127.0.0.1', () => {
  // `FAKE_MODEL_PORT=0` lets the system pick a free port; the line names the one in use.
  const { port } = server.address()
  process.stderr.write(`[fake-model] listening on http://127.0.0.1:${port}/v1\n`)
})
