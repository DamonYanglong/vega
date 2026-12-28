/**
 * Handoff: the owner's own turn opens a visible session that inherits the
 * workspace directory and leaves its model to the host, starts with an
 * English frame around the owner's brief and takes over every active
 * binding. Outside the owner's turn nothing is created. All identifiers and
 * names are fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HandoffService, listBindings, PortableToolbox, registerBinding, setBindingState, TopicIndex } from '../src/index.js'
import type { CreateVisibleSessionInput, HandoffRequest, HarnessPorts, SessionBinding, SessionPort } from '../src/index.js'
import { fakeKernel, T0 } from './support/kernel.js'

const WORK = 'sess-work'
const NEW = 'sess-new'

interface SetupOptions {
  /** Turns the owner's proof reports, one per verification; the last one repeats. `undefined` for "not the owner's turn". */
  turns?: Array<number | undefined>
  visible?: boolean
  cwd?: string
  token?: string
}

function setup(options: SetupOptions = {}) {
  const kernel = fakeKernel()
  const created: CreateVisibleSessionInput[] = []
  const turns = [...(options.turns ?? [7, 7])]
  const sessions: SessionPort = {
    ...kernel.ports.sessions,
    list: async () => [{ id: WORK, title: '结账页折扣计算', workspaceTitle: 'checkout', model: 'model-primary', ...(options.cwd === undefined ? { cwd: '/work/checkout' } : options.cwd ? { cwd: options.cwd } : {}), updatedAt: T0 }],
    verifyOwnerTurn: async (token, sessionId) => {
      const turn = turns.length > 1 ? turns.shift() : turns[0]
      return token === 'owner' && sessionId === WORK && turn !== undefined ? { userText: '帮我新开一个会话继续做折扣联调', turn } : undefined
    },
    createVisibleSession: async input => { created.push(input); return { sessionId: NEW, workspaceTitle: 'checkout' } },
  }
  const ports: Pick<HarnessPorts, 'storage' | 'sessions' | 'now' | 'log' | 'capabilities'> = {
    ...kernel.ports, sessions, capabilities: { backgroundWake: true, visibleSessionHandoff: options.visible !== false, turnTailCards: true },
  }
  return { kernel, ports, created, service: new HandoffService({ ports }) }
}

const request: HandoffRequest = { sessionId: WORK, execToken: 'owner', title: '折扣联调跟进', brief: '目标：完成结账页折扣计算。\n已定：演示改到周五。\n下一步：等 Alice 确认联调时间，然后跑 acme/checkout!42 的流水线。' }

test('executeHandoff_VisibleSession_KeepsDirectoryAndTransfersAllBindings', async () => {
  const { kernel, service, created } = setup()
  const now = () => kernel.ports.now()
  const table = await kernel.ports.storage.table<SessionBinding>('bindings')
  // Three open waits of the work session and one it already closed; a fifth row belongs to another session.
  await registerBinding(table, WORK, { connector: 'dingtalk', partition: 'part-demo', kind: 'expectation', key: 'expect:1', peer: 'Alice', summary: '联调时间定在周五可以吗？' }, now())
  await registerBinding(table, WORK, { connector: 'gitlab', partition: 'part-gitlab', kind: 'merge_request', key: 'acme/checkout!42', summary: 'Add checkout discount' }, now())
  await registerBinding(table, WORK, { connector: 'dingtalk', partition: 'part-demo', kind: 'outbound_message', key: 'mid-out-0001', peer: 'Alice', summary: '演示定在周四', threadId: 'cid-o2o-alice' }, now())
  const closed = await registerBinding(table, WORK, { connector: 'multica', partition: 'part-multica', kind: 'issue', key: 'TEAM-128', summary: 'Closed wait' }, now())
  await setBindingState(table, closed.binding.id, 'closed')
  await registerBinding(table, 'sess-other', { connector: 'gitlab', partition: 'part-gitlab', kind: 'merge_request', key: 'acme/checkout!57', summary: 'Split reconciliation' }, now())

  const result = await service.executeHandoff(request)

  // Visible in the session tree, same workspace and directory; the model is left to the host, which starts the
  // session on its default model even when the source session records another one; the envelope is its first message.
  assert.equal(created.length, 1)
  assert.deepEqual(created[0], { title: '折扣联调跟进', cwd: '/work/checkout', openingText: result.openingText, parentId: WORK, workspaceTitle: 'checkout' })
  assert.deepEqual(result, { sessionId: NEW, workspaceTitle: 'checkout', title: '折扣联调跟进', cwd: '/work/checkout', transferred: 3, openingText: result.openingText })

  // English frame, the owner's brief verbatim in the owner's language, the language rule and the moved waits.
  const text = result.openingText
  assert.match(text, /^\[VEGA HANDOFF from=sess-work \| at=2026-12-22T09:00:00\.000\+08:00\]\nTask: 折扣联调跟进\nWorkspace: checkout\nPrevious session: "结账页折扣计算" \(sess-work\)\n/)
  assert.match(text, /\nLanguage rule: Respond in the same language the user uses in the conversation\. Preserve all original quotes, identifiers, ticket numbers, file paths, and proper nouns verbatim without translating them\./)
  assert.match(text, /\n--- BRIEF \(written by the owner, verbatim\) ---\n目标：完成结账页折扣计算。\n已定：演示改到周五。\n下一步：等 Alice 确认联调时间，然后跑 acme\/checkout!42 的流水线。\n/)
  assert.match(text, /\n--- OPEN WAITS \(3, moved to this session/)
  assert.match(text, /- \[dingtalk · expectation\] @Alice: 联调时间定在周五可以吗？ \(open\)/)
  assert.match(text, /- \[gitlab · merge request\] Add checkout discount \(open\)/)
  assert.match(text, /- \[dingtalk · outbound message\] @Alice: 演示定在周四 \(open\)/)
  assert.match(text, /--- END \[VEGA HANDOFF\] ---$/)
  assert.doesNotMatch(text, /Closed wait|acme\/checkout!57/)

  // Every active binding of the work session belongs to the new session now; closed rows and other sessions are untouched.
  assert.deepEqual((await listBindings(table, { sessionId: NEW }, now())).map(binding => binding.key).sort(), ['acme/checkout!42', 'expect:1', 'mid-out-0001'])
  assert.deepEqual(await listBindings(table, { sessionId: WORK }, now()), [])
  const rows = (await table.entries()).map(([, binding]) => binding)
  assert.deepEqual(rows.filter(binding => binding.sessionId === WORK).map(binding => [binding.key, binding.state]), [['TEAM-128', 'closed']])
  assert.equal(rows.filter(binding => binding.sessionId === 'sess-other').length, 1)
})

test('outside the owner\'s turn nothing is created', async () => {
  for (const token of [undefined, 'webhook', 'subagent']) {
    const { service, created, kernel } = setup()
    const input = { ...request }
    if (token) input.execToken = token
    else delete input.execToken
    await assert.rejects(service.executeHandoff(input), (error: unknown) => (error as { code?: string }).code === 'OWNER_TURN_REQUIRED')
    assert.equal(created.length, 0, String(token))
    assert.equal((await (await kernel.ports.storage.table<SessionBinding>('bindings')).entries()).length, 0)
  }
})

test('a turn that changed while the handoff was prepared creates nothing', async () => {
  const { service, created } = setup({ turns: [7, 8] })
  await assert.rejects(service.executeHandoff(request), (error: unknown) => (error as { code?: string }).code === 'TURN_CHANGED')
  assert.equal(created.length, 0)
})

test('a host without visible sessions, or a calling session without a directory, refuses before creating anything', async () => {
  const bare = setup({ visible: false })
  await assert.rejects(bare.service.executeHandoff(request), (error: unknown) => (error as { code?: string }).code === 'HANDOFF_UNSUPPORTED')
  assert.equal(bare.created.length, 0)
  const nowhere = setup({ cwd: '' })
  await assert.rejects(nowhere.service.executeHandoff(request), (error: unknown) => (error as { code?: string }).code === 'INVALID_INPUT')
  assert.equal(nowhere.created.length, 0)
  const directed = setup({ cwd: '' })
  const result = await directed.service.executeHandoff({ ...request, cwd: '/work/elsewhere' })
  assert.equal(directed.created[0]?.cwd, '/work/elsewhere')
  assert.equal('model' in (directed.created[0] ?? {}), false, 'no model is imposed even when the directory is given')
  assert.equal(result.transferred, 0)
})

test('vega_handoff reports the new session to the model and names the error code when it refuses', async () => {
  const { kernel, ports } = setup()
  const toolbox = new PortableToolbox({ ports, handoff: new HandoffService({ ports }), topics: new TopicIndex({ ports }) })
  const done = await toolbox.run('vega_handoff', { title: '折扣联调跟进', brief: '继续做折扣联调' }, { sessionId: WORK, execToken: 'owner' })
  assert.equal(done.ok, true)
  assert.equal(done.sessionId, NEW)
  assert.equal(done.transferred, 0)
  assert.equal((done as { model?: unknown }).model, undefined, 'the tool reports no model: the host picks it')
  assert.match(String(done.message), /Created "折扣联调跟进" in workspace "checkout"\./)
  const woken = await toolbox.run('vega_handoff', { title: 'x', brief: 'y' }, { sessionId: WORK })
  assert.deepEqual([woken.ok, woken.code], [false, 'OWNER_TURN_REQUIRED'])
  assert.match(String(woken.hint), /only run in the turn the owner typed/)
  const brief = await toolbox.run('vega_handoff', { title: 'x' }, { sessionId: WORK, execToken: 'owner' })
  assert.deepEqual([brief.ok, brief.code], [false, 'INVALID_INPUT'])
  assert.equal((await (await kernel.ports.storage.table<SessionBinding>('bindings')).entries()).length, 0)
})
