/** 用回环服务器和虚构身份检验原生 fetch、WebSocket，不访问用户的 Multica。 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { multicaClient } from '../../src/multica/client.js'

const workspace_id = randomUUID(), id = randomUUID(), token = 'mul_fixture'
const original = { workspace_id, token, server_url: 'https://example.test' }
const issue = { workspace_id, id, status: 'done' }
const run = { workspace_id, issue_id: id, id: randomUUID(), status: 'completed' }
const comment = { issue_id: id, id: randomUUID(), content: '验收材料' }

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'vega-multica-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json')
  const save = (data: unknown) => writeFile(file, JSON.stringify(data), { mode: 0o600 })
  return { file, save }
}

test('仅读本人受信配置，拒绝非个人身份、不安全地址、无效工作区和可被替换的文件', async t => {
  const { file, save } = await fixture(t)
  assert.equal(await multicaClient(file), undefined)
  for (const bad of [
    {}, { ...original, token: 'mat_fake' }, { ...original, token: 'mul_x\r\n' },
    { ...original, workspace_id: '../../' }, { ...original, server_url: 'http://example.test' },
    { ...original, server_url: 'https://user:pass@example.test' }, { ...original, server_url: 'https://example.test/?x=1' },
    { ...original, server_url: 'file:///tmp' }, { ...original, extra: ' '.repeat(300_000) },
  ]) {
    await save(bad)
    assert.equal(await multicaClient(file), undefined)
  }
  await save(original)
  await symlink(file, file + '.link')
  assert.equal(await multicaClient(file + '.link'), undefined)
  await chmod(file, 0o666)
  assert.equal(await multicaClient(file), undefined)
})

test('分区随服务、工作区和身份变化，旧实例不再连接，公开字段无凭据', async t => {
  const { file, save } = await fixture(t)
  await save(original)
  const client = await multicaClient(file)
  assert.ok(client)
  assert.equal(client.workspaceId, workspace_id)
  assert.match(client.partition, /^[a-f0-9]{64}$/)
  assert.equal(JSON.stringify(client).includes(token), false)
  await save({ ...original, server_url: 'wss://example.test/ws', app_url: 'https://web.example.test' })
  assert.equal(await client.current(), true)
  for (const change of [{ token: 'mul_other' }, { workspace_id: randomUUID() }, { server_url: 'https://other.test' }]) {
    await save({ ...original, ...change })
    const next = await multicaClient(file)
    assert.ok(next)
    assert.notEqual(next.partition, client.partition)
    assert.equal(await client.current(), false)
  }
})

test('CLI 环境覆盖或托管任务身份存在时，不接管默认配置或继续旧连接', async t => {
  const { file, save } = await fixture(t)
  await save(original)
  const client = await multicaClient(file)
  assert.ok(client)
  for (const key of [
    'MULTICA_TOKEN', 'MULTICA_SERVER_URL', 'MULTICA_WORKSPACE_ID', 'MULTICA_PROFILE',
    'MULTICA_AGENT_ID', 'MULTICA_TASK_ID', 'MULTICA_TASK_CONFIG_ROOT', 'MULTICA_DAEMON_PORT',
  ]) {
    const before = process.env[key]
    try {
      process.env[key] = 'override'
      assert.ok(!(await multicaClient(file)), key)
      assert.equal(await client.current(), false)
    } finally {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    }
  }
})

async function local(t: TestContext) {
  const { file, save } = await fixture(t)
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const config = { ...original, server_url: 'http://127.0.0.1:' + addr.port }
  await save(config)
  const client = await multicaClient(file)
  assert.ok(client)
  return { client, config, save, server, signal: AbortSignal.timeout(3000) }
}

test('只允许目标 issue 的三种 GET，切换账号后阻止旧实例发请求或订阅', async t => {
  const { client, config, save, server, signal } = await local(t)
  const seen: string[] = []
  server.on('request', (req, res) => {
    seen.push(req.method + ' ' + req.url)
    assert.equal(req.headers.authorization, 'Bearer ' + token)
    assert.equal(req.headers['x-workspace-id'], workspace_id)
    res.end(JSON.stringify([issue, [run], [comment]][seen.length - 1]))
  })
  assert.deepEqual(await client.issue(id, signal), issue)
  assert.deepEqual(await client.runs(id, signal), [run])
  assert.deepEqual(await client.comments(id, signal), [comment])
  await assert.rejects(client.issue('../me', signal))
  await assert.rejects(client.issue(id, AbortSignal.abort()))
  await save({ ...config, token: 'mul_other' })
  await assert.rejects(client.runs(id, signal))
  await assert.rejects(client.subscribe(signal, () => {}, () => {}))
  const prefix = 'GET /api/issues/' + id
  assert.deepEqual(seen, [prefix, prefix + '/task-runs', prefix + '/comments?recent=3'])
})

test('拒绝重定向、错误归属、超大分块和异常正文，错误不携带原文', async t => {
  const { client, server, signal } = await local(t)
  let requests = 0
  server.on('request', (_req, res) => {
    switch (++requests) {
      case 1: res.writeHead(307, { Location: '/redirect' }); break
      case 2: res.end(JSON.stringify({ ...issue, workspace_id: randomUUID() })); return
      case 3: res.end(JSON.stringify([{ ...run, issue_id: randomUUID() }])); return
      case 4: res.end(JSON.stringify([{ ...comment, issue_id: randomUUID() }])); return
      case 5: res.write('['); res.end(' '.repeat(4_194_304) + ']'); return
      case 6: res.statusCode = 403; break
    }
    res.end(token)
  })
  for (const action of ['issue', 'issue', 'runs', 'comments', 'runs', 'issue', 'issue'] as const) {
    await assert.rejects(client[action](id, signal), e => e instanceof Error && !String(e).includes(token))
  }
  assert.equal(requests, 7)
})

test('请求期间身份改变，丢弃已收到的旧账号结果', async t => {
  const { client, server, config, save, signal } = await local(t)
  server.on('request', async (_req, res) => {
    await save({ ...config, workspace_id: randomUUID() })
    res.end(JSON.stringify(issue))
  })
  await assert.rejects(client.issue(id, signal))
})

// 支持包含完整个人通知的文本帧，交由 Node 原生客户端执行实际升级和连接清理。
async function socketFixture(t: TestContext, replies: string[], switchBeforeUpgrade = false) {
  const { server, client, save, config } = await local(t)
  const sent = t.mock.method(WebSocket.prototype, 'send')
  server.on('upgrade', async (req, socket) => {
    t.after(() => { socket.destroy() })
    assert.equal(req.url, '/ws?workspace_id=' + workspace_id)
    if (switchBeforeUpgrade) await save({ ...config, token: 'mul_other' })
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.once('data', () => {
      for (const msg of replies) {
        const bytes = Buffer.from(msg)
        assert.ok(bytes.length <= 0xffff)
        const header = bytes.length < 126 ? [0x81, bytes.length] : [0x81, 126, bytes.length >> 8, bytes.length & 255]
        socket.write(Buffer.concat([Buffer.from(header), bytes]))
      }
    })
  })
  return { client, sent, server }
}

test('WebSocket 仅在鉴权应答后就绪，认证信息只走首帧，断开时停止消费', async t => {
  const ack = '{"type":"auth_ack"}'
  const event = { type: 'task:completed', payload: { issue_id: id } }
  const { client, sent } = await socketFixture(t, [ack, ack, 'bad frame', JSON.stringify(event), JSON.stringify(event)])
  const stop = new AbortController()
  const sequence: unknown[] = []
  await client.subscribe(AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]), raw => {
    sequence.push(raw)
    stop.abort()
  }, () => sequence.push('ready'))
  assert.deepEqual(sequence, ['ready', event])
  assert.equal(sent.mock.calls.length, 1)
  assert.deepEqual(JSON.parse(String(sent.mock.calls[0].arguments[0])), { type: 'auth', payload: { token } })
})

test('鉴权失败不能转发提前抵达的消息或把连接标记成就绪', async t => {
  const { client } = await socketFixture(t, ['{"type":"task:completed"}', '{"error":"invalid token"}', '{"type":"auth_ack"}'])
  let seen = false
  await assert.rejects(client.subscribe(AbortSignal.timeout(3000), () => { seen = true }, () => { seen = true }))
  assert.equal(seen, false)
})

test('握手等待期间换号，升级后也不能再发送旧令牌', async t => {
  const { client, sent } = await socketFixture(t, ['{"error":"invalid token"}'], true)
  await assert.rejects(client.subscribe(AbortSignal.timeout(3000), () => {}, () => {}))
  assert.equal(sent.mock.calls.length, 0)
})

test('断线后结束本次订阅，重连交给调用者', async t => {
  const { server, client, signal } = await local(t)
  let attempts = 0
  server.on('upgrade', (_req, socket) => { attempts++; socket.destroy() })
  await assert.rejects(client.subscribe(signal, () => {}, () => {}))
  assert.equal(attempts, 1)
})

test('个人通知只读 me 和 inbox，保留本工作区本人未归档的已读和未读，不请求写入', async t => {
  const { client, server, signal } = await local(t)
  const me = { id: randomUUID() }
  const notice = { workspace_id, id: randomUUID(), recipient_type: 'member', recipient_id: me.id, archived: false, read: false }
  const active = [notice, { ...notice, id: randomUUID(), read: true }]
  const seen: string[] = []
  server.on('request', (req, res) => {
    seen.push(req.method + ' ' + req.url)
    assert.equal(req.headers.authorization, 'Bearer ' + token)
    assert.equal(req.headers['x-workspace-id'], workspace_id)
    res.end(JSON.stringify(req.url === '/api/me' ? me : [...active,
      { ...notice, archived: true }, { ...notice, workspace_id: randomUUID() },
      { ...notice, recipient_type: 'agent' }, { ...notice, recipient_id: randomUUID() },
      {}, null, { ...notice, archived: undefined },
    ]))
  })
  assert.ok(client.inbox)
  assert.deepEqual(await client.inbox(signal), active)
  assert.deepEqual(seen, ['GET /api/me', 'GET /api/inbox'])
})

test('按需核实指定工单的历史提及，只返回明确提到本人且未删除的原始评论，普通评论回读范围不变', async t => {
  const { client, server, signal } = await local(t)
  const me = { id: randomUUID() }
  const content = '请 [@同事](mention://member/' + me.id + ') 确认'
  const first = { ...comment, author_type: 'agent', author_id: randomUUID(), content }
  const second = { ...comment, workspace_id, id: randomUUID(), author_type: 'member', author_id: randomUUID(),
    deleted_at: null, content: '抄送 [同事](mention://member/' + me.id.toUpperCase() + ')' }
  const calls: string[] = []
  server.on('request', (req, res) => {
    calls.push(req.method + ' ' + req.url)
    assert.equal(req.headers['x-workspace-id'], workspace_id)
    const ignored = [
      { content: content.replace(me.id, randomUUID()) }, { content: content.replace('member', 'agent') },
      { content: content.replace(me.id, me.id + '0') }, { content: 'mention://member/' + me.id },
      { content: null }, { content: '@同事' }, { deleted_at: '2026-01-01T00:00:00Z' }, { id: 'bad' },
    ]
    res.end(JSON.stringify(req.url === '/api/me' ? me : req.url?.endsWith('recent=3') ? [comment] :
      [first, ...ignored.map(extra => ({ ...first, id: randomUUID(), ...extra })), second]))
  })
  assert.ok(client.mentionHistory)
  assert.deepEqual(await client.mentionHistory(id, signal), [first, second])
  assert.deepEqual(await client.comments(id, signal), [comment])
  const prefix = 'GET /api/issues/' + id + '/comments?recent='
  assert.deepEqual(calls, ['GET /api/me', prefix + '100', prefix + '3'])
})

test('历史提及回读拒绝错误归属、身份漂移、非法工单和已取消请求', async t => {
  const { client, server, signal } = await local(t)
  const me = { id: randomUUID() }
  const calls: string[] = []
  server.on('request', (req, res) => {
    calls.push(req.url!)
    const row = { ...comment, content: '[@本人](mention://member/' + me.id + ')' }
    res.end(JSON.stringify(req.url === '/api/me' ? me :
      [calls.length === 2 ? { ...row, issue_id: randomUUID() } : { ...row, workspace_id: randomUUID() }]))
  })
  assert.ok(client.mentionHistory)
  await assert.rejects(client.mentionHistory('../bad', signal))
  await assert.rejects(client.mentionHistory(id, AbortSignal.abort()))
  assert.equal(calls.length, 0)
  await assert.rejects(client.mentionHistory(id, signal))
  await assert.rejects(client.mentionHistory(id, signal))
  me.id = randomUUID()
  await assert.rejects(client.mentionHistory(id, signal))
  const route = '/api/issues/' + id + '/comments?recent=100'
  assert.deepEqual(calls, ['/api/me', route, '/api/me', route, '/api/me'])
})

test('派工补证须在 120 秒内唯一匹配本人、工单和指派对象，回执取活动时间', async t => {
  const { client, server, signal } = await local(t)
  const me = { id: randomUUID() }, assigneeId = randomUUID()
  const at = Date.parse('2026-01-01T00:01:00Z')
  const active = { ...issue, identifier: 'TEST-2', assignee_id: assigneeId, assignee_type: 'squad',
    status: 'todo', updated_at: new Date(at + 4000).toISOString() }
  const change = { id: randomUUID(), type: 'activity', action: 'assignee_changed', actor_type: 'member',
    actor_id: me.id, details: { to_id: assigneeId, to_type: 'squad' }, created_at: new Date(at).toISOString() }
  let ticket: unknown = active, timeline: unknown = [{ type: 'comment' }, change], truncated = 'comment'
  const calls: string[] = []
  server.on('request', (req, res) => {
    assert.equal(req.method, 'GET')
    assert.equal(req.headers['x-workspace-id'], workspace_id)
    if (req.url?.endsWith('/timeline')) res.setHeader('X-Timeline-Truncated', truncated)
    calls.push(req.url!)
    res.end(JSON.stringify(req.url === '/api/me' ? me : req.url?.endsWith('/timeline') ? timeline : ticket))
  })
  assert.ok(client.verifyAssignment)
  const verify = (target: string = id, owner: string = assigneeId, from = at - 60_000, to = at + 60_000) =>
    client.verifyAssignment!(target, owner, from, to, signal)
  for (const pending of [verify('bad'), verify(id, '../'), verify(id, assigneeId, at - 60_001),
    verify(id, assigneeId, NaN), verify(id, assigneeId, at + 60_001)]) assert.equal(await pending, undefined)
  assert.equal(calls.length, 0)
  assert.deepEqual(await verify(), { id, workspaceId: workspace_id, assigneeId, assigneeType: 'squad',
    identifier: active.identifier, updatedAt: at, status: 'todo' })
  const route = '/api/issues/' + id
  assert.deepEqual(calls, ['/api/me', route, route + '/timeline'])
  truncated = 'activity,comment'
  assert.equal(await verify(), undefined)
  truncated = ''
  for (const patch of [{ actor_id: randomUUID() }, { actor_type: 'agent' }, { issue_id: randomUUID() },
    { workspace_id: randomUUID() }, { details: { ...change.details, to_type: 'agent' } },
    { details: { ...change.details, to_id: randomUUID() } }, { type: 'comment' }, { action: 'created' },
    { created_at: '2026-01-01' }, { created_at: new Date(at - 61_000).toISOString() },
    { created_at: new Date(at + 61_000).toISOString() }]) {
    timeline = [{ ...change, ...patch }]
    assert.equal(await verify(), undefined)
  }
  timeline = [change, { ...change, id: randomUUID() }]
  assert.equal(await verify(), undefined)
  timeline = [change]
  for (const patch of [{ assignee_id: randomUUID() }, { assignee_type: 'member' }, { status: 'done' },
    { status_category: 'cancelled' }, { identifier: 'bad' }, { workspace_id: randomUUID() }, { id: randomUUID() }]) {
    ticket = { ...active, ...patch }
    assert.equal(await verify(), undefined)
  }
})

test('本人未核实、读取中换号或请求已取消，不得继续拉取个人通知', async t => {
  const { client, server, signal, save, config } = await local(t)
  const seen: string[] = []
  server.on('request', async (req, res) => {
    seen.push(req.url!)
    if (seen.length === 3) await save({ ...config, token: 'mul_other' })
    res.end(JSON.stringify({ id: [token, '00000000-0000-0000-0000-000000000000', randomUUID()][seen.length - 1] }))
  })
  assert.ok(client.inbox)
  await assert.rejects(client.inbox(AbortSignal.abort()))
  for (let i = 0; i < 4; i++) {
    await assert.rejects(client.inbox(signal), e => e instanceof Error && !String(e).includes(token))
  }
  assert.deepEqual(seen, ['/api/me', '/api/me', '/api/me'])
})

test('个人通知整表按字节限制，响应结构错误、超限或收到时账号已变化，整批丢弃', async t => {
  const { client, server, signal, config, save } = await local(t)
  const me = { id: randomUUID() }
  let attempts = 0
  server.on('request', async (req, res) => {
    if (req.url === '/api/me') return res.end(JSON.stringify(me))
    switch (++attempts) {
      case 1: return res.end('[' + ' '.repeat(4_194_304) + ']')
      case 2: return res.end(JSON.stringify({ error: token }))
      case 3: res.writeHead(200, { 'Content-Length': 64 * 1024 * 1024 }); return res.end('[]')
      default: await save({ ...config, workspace_id: randomUUID() }); res.end('[]')
    }
  })
  assert.ok(client.inbox)
  assert.deepEqual(await client.inbox(signal), [])
  for (let i = 0; i < 3; i++) {
    await assert.rejects(client.inbox(signal), e => e instanceof Error && !String(e).includes(token))
  }
  assert.equal(attempts, 4)
})

test('个人通知仅转发受支持的刷新提示，忽略未知类型、异工作区和帧正文，保留工单事件', async t => {
  const types = ['inbox:new', 'inbox:read', 'inbox:unread', 'inbox:archived', 'inbox:unarchived',
    'inbox:batch-read', 'inbox:batch-archived', 'inbox:deleted', 'inbox:snoozed', 'inbox:unsnoozed']
  const task = { type: 'issue:updated', payload: { issue: { id } } }
  const { client } = await socketFixture(t, [
    '{"type":"auth_ack"}', '{"type":"inbox:other"}', '{"type":"inbox:new:fake"}',
    JSON.stringify({ type: 'inbox:new', workspace_id: randomUUID() }),
    JSON.stringify({ type: 'inbox:new', payload: { item: { workspace_id: randomUUID() } } }),
    ...types.map(type => JSON.stringify({ type, payload: { body: '不可信正文' } })),
    JSON.stringify(task),
  ])
  const stop = new AbortController()
  const seen: unknown[] = []
  await client.subscribe(AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]), raw => {
    seen.push(raw)
    if ((raw as { type: string }).type === task.type) stop.abort()
  }, () => {})
  assert.deepEqual(seen, [...types.map(type => ({ type })), task])
})

test('个人通知忽略发给其他成员或代理的提示，同一连接的本人身份漂移时停止读取通知', async t => {
  const me = { id: randomUUID() }
  const { client, server } = await socketFixture(t, [
    '{"type":"auth_ack"}',
    JSON.stringify({ type: 'inbox:read', payload: { recipient_id: me.id } }),
    JSON.stringify({ type: 'inbox:unread', payload: { recipient_id: randomUUID() } }),
    JSON.stringify({ type: 'inbox:new', payload: { item: { recipient_id: randomUUID() } } }),
    JSON.stringify({ type: 'inbox:new', payload: { item: { recipient_type: 'agent' } } }),
    '{"type":"task:completed"}',
  ])
  let reads = 0
  server.on('request', (req, res) => {
    if (req.url === '/api/me') return res.end(JSON.stringify(me))
    reads++
    res.end('[]')
  })
  assert.ok(client.inbox)
  assert.deepEqual(await client.inbox(AbortSignal.timeout(3000)), [])
  const stop = new AbortController()
  const seen: unknown[] = []
  await client.subscribe(AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]), raw => {
    const { type } = raw as { type: string }
    if (type === 'task:completed') stop.abort()
    else seen.push(type)
  }, () => {})
  assert.deepEqual(seen, ['inbox:read'])
  me.id = randomUUID()
  await assert.rejects(client.inbox(AbortSignal.timeout(3000)))
  assert.equal(reads, 1)
})

test('仅从本工作区本人新通知提取规范 ID，旧帧、缺少归属和无效 ID 回落刷新，不采用帧内消息内容', async t => {
  const me = { id: randomUUID() }
  const item = { workspace_id, recipient_type: 'member', recipient_id: me.id, id: randomUUID().toUpperCase(),
    issue_id: id, body: '不得直接投递', title: '测试通知', type: 'mentioned', read: true }
  const event = (override: object) => JSON.stringify({ type: 'inbox:new', payload: { item: { ...item, ...override } } })
  const { client, server } = await socketFixture(t, [
    '{"type":"auth_ack"}', event({}),
    event({ workspace_id: randomUUID() }), event({ recipient_type: 'agent' }), event({ recipient_id: randomUUID() }),
    JSON.stringify({ type: 'inbox:new', workspace_id: randomUUID(), payload: { item } }),
    JSON.stringify({ type: 'inbox:new', payload: { recipient_id: randomUUID(), item } }),
    event({ id: undefined }), event({ id: '00000000-0000-0000-0000-000000000000' }), event({ id: '../bad' }),
    event({ workspace_id: undefined }), event({ recipient_id: undefined }), event({ recipient_type: undefined }),
    JSON.stringify({ type: 'inbox:read', payload: { item } }), '{"type":"task:completed"}',
  ])
  server.on('request', (req, res) => res.end(JSON.stringify(req.url === '/api/me' ? me : [])))
  await client.inbox!(AbortSignal.timeout(3000))
  const stop = new AbortController()
  const seen: unknown[] = []
  await client.subscribe(AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]), raw => {
    if ((raw as { type: string }).type === 'task:completed') stop.abort()
    else seen.push(raw)
  }, () => {})
  assert.deepEqual(seen, [
    { type: 'inbox:new', noticeId: item.id.toLowerCase() },
    ...Array.from({ length: 6 }, () => ({ type: 'inbox:new' })), { type: 'inbox:read' },
  ])
})

test('启动时新帧先于本人核验，仅在核验通过后、列表读取前交付本人的通知 ID', async t => {
  const me = { id: randomUUID() }
  const noticeId = randomUUID()
  const event = (recipient_id: string) => JSON.stringify({ type: 'inbox:new', payload: {
    item: { id: noticeId, workspace_id, recipient_id, recipient_type: 'member' },
  } })
  const { client, server } = await socketFixture(t, [
    '{"type":"auth_ack"}', event(me.id), event(randomUUID()), '{"type":"task:completed"}',
  ])
  const sequence: unknown[] = []
  server.on('request', (req, res) => {
    sequence.push(req.url)
    res.end(JSON.stringify(req.url === '/api/me' ? me : []))
  })
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3000)])
  let proceed!: () => void
  const received = new Promise<void>(resolve => { proceed = resolve })
  signal.addEventListener('abort', () => proceed(), { once: true })
  const subscribed = client.subscribe(signal, raw => {
    if ((raw as { type: string }).type === 'task:completed') proceed()
    else if ((raw as { noticeId?: string }).noticeId) sequence.push(raw)
  }, () => {})
  try {
    await received
    await client.inbox!(signal)
    assert.deepEqual(sequence, ['/api/me', { type: 'inbox:new', noticeId }, '/api/inbox'])
  } finally {
    stop.abort()
    await subscribed
  }
})

test('本人核验前订阅已取消，重新拉取列表不会把暂存 ID 交给旧订阅', async t => {
  const me = { id: randomUUID() }
  const item = { id: randomUUID(), workspace_id, recipient_id: me.id, recipient_type: 'member' }
  const { client, server } = await socketFixture(t, [
    '{"type":"auth_ack"}', JSON.stringify({ type: 'inbox:new', payload: { item } }), '{"type":"task:completed"}',
  ])
  server.on('request', (req, res) => res.end(JSON.stringify(req.url === '/api/me' ? me : [])))
  const stop = new AbortController()
  const seen: unknown[] = []
  await client.subscribe(AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]), raw => {
    seen.push(raw)
    if ((raw as { type: string }).type === 'task:completed') stop.abort()
  }, () => {})
  await client.inbox!(AbortSignal.timeout(3000))
  assert.deepEqual(seen, [{ type: 'task:completed' }])
})
