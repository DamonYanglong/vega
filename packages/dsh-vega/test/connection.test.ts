/** 首次连接与授权生命周期。仅使用本地虚构 DWS、会话和内存存储。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DingTalkConnection, MAX_WHITELIST_GROUPS, connectionCommand } from '../src/connection.js'
import type { ListenerRow, RouteStore } from '../src/contract.js'

function controller() {
  const table = new Map<string, { value: string }>()
  const meta: RouteStore['meta'] = {
    async get(k) { return table.get(k) }, async put(k, v) { table.set(k, v) },
    async delete(k) { table.delete(k) }, async entries() { return [...table] }, async size() { return table.size },
  }
  const info = {
    current: 'a', present: true, ready: true, installed: true, restarts: 0, missingGroup: false, chatsFailed: false,
    chats: [
      { openConversationId: 'cid-work', name: '业务协同群', muted: false },
      { openConversationId: 'cid-ops', name: '研发排期群', muted: false },
      { openConversationId: 'cid-alert-1', name: '青鸟告警', muted: true },
      { openConversationId: 'cid-alert-2', name: '网关监控报警', muted: true },
    ],
  }
  const listeners: ListenerRow[] = [
    { source: 'dingtalk', scope: 'o2o+at', restarts: 0, ready: true },
    { source: 'dingtalk', scope: 'group:cid-work', restarts: 0, ready: true },
  ]
  function make(mode: 'managed' | 'configured' | 'disabled') {
    return new DingTalkConnection({
      ...{ enabled: mode === 'managed', configured: mode === 'configured' }, configuredProfile: '', binary: '/demo/dws', timeoutMs: 100, meta,
      ports: {
        secret: () => Buffer.alloc(32, 8),
        async run(_file, args) {
          assert.ok(['--version', 'profile', 'chat'].includes(args[0]))
          if (args[0] === 'chat') {
            if (info.chatsFailed) return { code: 1, stderr: 'chat-list-failed', stdout: '' }
            const excludeMuted = args.includes('--exclude-muted')
            const chats = info.chats
              .filter(c => !excludeMuted || !c.muted)
              .map(({ openConversationId, name }) => ({ openConversationId, name, conversationType: 'group' }))
            return { code: 0, stderr: '', stdout: JSON.stringify({ chats, hasMore: false }) }
          }
          const profiles = (info.present ? ['a', 'b'] : []).map(userId => ({
            profile: 'corp:' + userId, corpId: 'corp', userId, userName: '测试' + userId, corpName: '模拟',
            isCurrent: info.current === userId, status: 'active',
          }))
          return { code: info.installed ? 0 : 1, stderr: 'not-for-client', stdout: JSON.stringify({ success: true, profiles }) }
        },
      },
      async snapshot() { return { ready: info.ready, listeners: info.missingGroup ? listeners.slice(0, 1) : listeners } },
      reload() { info.restarts++ },
    })
  }
  async function boot(mode: 'managed' | 'configured' | 'disabled' = 'managed') {
    const source = make(mode)
    const active = await source.start()
    return { source, active }
  }
  return { info, table, boot }
}

const scope = { o2o: true, atMe: true, groupIds: ['cid-work'] }
async function grant(source: DingTalkConnection) {
  const before = await source.request()
  return source.request({ action: 'connect', revision: before.revision, account: before.accounts[0].id, ...scope })
}

test('本人选择单聊、@我与白名单群，跨重启恢复，暂停和断开均保留；重复提交不续订', async () => {
  const { boot, table, info } = controller()
  const { source } = await boot()
  const before = await source.request()
  assert.equal(before.status, 'setup')
  assert.deepEqual(before.groupIds, [])
  assert.ok(!JSON.stringify(before).includes('corp:a'))
  const outgoing = { action: 'connect' as const, revision: before.revision, account: before.accounts[0].id, ...scope }
  const accepted = await Promise.allSettled([source.request(outgoing), source.request(outgoing)])
  assert.equal(accepted.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(info.restarts, 1)
  assert.ok(!JSON.stringify([...table]).includes('corp:a'))
  const linked = await boot()
  assert.equal(linked.active?.account.accountId, 'a')
  assert.deepEqual(linked.active?.choice.groupIds, ['cid-work'])
  const live = await linked.source.request()
  assert.equal(linked.active?.revision, live.revision)
  assert.equal(live.status, 'connected')
  assert.deepEqual(live.channels, [{ scope: 'base', state: 'ready' }, { scope: 'configured', state: 'ready' }])
  await assert.rejects(linked.source.request(outgoing), /STALE/)
  await linked.source.request({ action: 'pause', revision: live.revision })
  assert.equal(linked.source.allowed, false)
  const paused = await boot()
  assert.equal(paused.active, undefined)
  const v = await paused.source.request()
  assert.equal(v.status, 'paused')
  await paused.source.request({ action: 'resume', revision: v.revision })
  const recovered = await boot()
  assert.deepEqual(recovered.active?.choice.groupIds, ['cid-work'])
  info.present = false
  await recovered.source.request({ action: 'disconnect', revision: (await recovered.source.request()).revision })
  info.present = true
  const off = await boot()
  assert.equal(off.active, undefined)
  assert.equal((await off.source.request()).status, 'off')
  assert.deepEqual((await off.source.request()).groupIds, [])
})

test('授权无法迁移到变更后的默认账号；离线时能撤销，原账号回来后自动恢复已有绑定', async () => {
  const { boot, info } = controller()
  const { source } = await boot()
  await grant(source)
  const live = await boot()
  info.current = 'b'
  await live.source.inspect()
  assert.equal(live.source.allowed, false)
  const other = await boot()
  assert.equal(other.active, undefined)
  const state = await other.source.request()
  assert.equal(state.status, 'changed')
  await assert.rejects(other.source.request({ action: 'retry', revision: state.revision }), /STALE/)
  await assert.rejects(other.source.request({ action: 'connect', account: state.accounts[1].id, revision: state.revision, ...scope }), /STALE/)
  info.current = 'a'
  await other.source.inspect()
  assert.equal(info.restarts, 3)
  assert.equal((await boot()).active?.account.accountId, 'a')
})

test('宿主正在重载时显示连接中，指定白名单群订阅缺失时报告失败', async () => {
  const { boot, info } = controller()
  await grant((await boot()).source)
  const { source } = await boot()
  info.ready = false
  assert.equal((await source.request()).status, 'connecting')
  info.ready = true
  info.missingGroup = true
  assert.equal((await source.request()).status, 'failed')
})

test('未安装、未登录和未选择均可跳过，永久关闭不自动跟随登录会话', async () => {
  const { boot, info } = controller()
  const { source } = await boot()
  info.installed = false
  assert.equal((await source.request()).status, 'missing')
  info.installed = true
  info.present = false
  const view = await source.request()
  assert.equal(view.status, 'login')
  await source.request({ action: 'skip', revision: view.revision })
  info.present = true
  const later = await boot()
  assert.equal(later.active, undefined)
  assert.equal((await later.source.request()).status, 'off')
})

test('拒绝关闭所有范围、超出白名单上限、旧版旁听字段、越权参数和畸形输入', () => {
  const ok = { action: 'connect', revision: 'r', account: 'b'.repeat(64), ...scope }
  assert.ok(connectionCommand.safeParse(ok).success)
  assert.ok(connectionCommand.safeParse({ action: 'connect', revision: 'r', account: 'b'.repeat(64), o2o: false, atMe: false, groupIds: ['cid-work'] }).success)
  assert.ok(connectionCommand.safeParse({ action: 'connect', revision: 'r', account: 'b'.repeat(64), o2o: true, atMe: false }).success)
  assert.ok(connectionCommand.safeParse({ action: 'connect', revision: 'r', account: 'b'.repeat(64), ...scope, ignoreSenders: ['课代表泡泡', 'ou-bot-0002'] }).success)
  for (const arg of [
    { o2o: false, atMe: false, groupIds: [] },
    { ignoreSenders: [''] },
    { ignoreSenders: ['x'.repeat(65)] },
    { ignoreSenders: Array.from({ length: 51 }, (_, index) => `sender-${index}`) },
    { groupIds: ['bad id'] },
    { groupIds: Array.from({ length: MAX_WHITELIST_GROUPS + 1 }, (_, index) => `cid-${index}`) },
    { allGroups: true },
    { analyzeGroups: true },
    { groupMode: 'exclude' },
    { profile: 'untrusted' },
    { account: 'corp:a' },
    { action: 'unknown' },
  ]) {
    assert.equal(connectionCommand.safeParse({ ...ok, ...arg }).success, false, JSON.stringify(arg))
  }
})

test('群列表发现识别免打扰群标记，去重保存白名单，并无损兼容旧版 ding-connection:v1 持久记录', async () => {
  const { boot, table } = controller()
  const { source } = await boot()
  const initial = await source.request()
  assert.equal(initial.availableGroups?.length, 4)
  assert.deepEqual(initial.availableGroups?.filter(g => g.muted).map(g => g.id).sort(), ['cid-alert-1', 'cid-alert-2'])

  // 1. 白名单模式：去重保存勾选的群
  await source.request({
    action: 'connect', revision: initial.revision, account: initial.accounts[0].id,
    o2o: true, atMe: true, groupIds: ['cid-work', 'cid-work'],
  })
  const linked = await boot()
  assert.deepEqual(linked.active?.choice.groupIds, ['cid-work'])
  const accountDigest = JSON.parse(table.get('ding-connection:v1')!.value).binding.account as string

  // 2. 兼容旧版未开启全部群的记录（allGroups: false, analyzeGroups: false）
  table.set('ding-connection:v1', {
    value: JSON.stringify({
      revision: 'legacy-rev-1',
      binding: { account: accountDigest, paused: false, requireCurrent: true, o2o: true, atMe: true, allGroups: false, analyzeGroups: false },
    }),
  })
  const legacyDirect = await boot()
  assert.deepEqual([legacyDirect.active?.choice.o2o, legacyDirect.active?.choice.atMe, legacyDirect.active?.choice.groupIds], [true, true, []])

  // 3. 兼容旧版排除群模式（exclude）：绝不把旧排除列表误当作直达白名单
  table.set('ding-connection:v1', {
    value: JSON.stringify({
      revision: 'legacy-rev-2',
      binding: {
        account: accountDigest, paused: false, requireCurrent: true, o2o: true, atMe: true,
        allGroups: true, analyzeGroups: true, groupMode: 'exclude', excludeMuted: true,
        groupIds: ['cid-ops'], cachedMutedIds: ['cid-alert-1', 'cid-alert-2'],
      },
    }),
  })
  const legacyExclude = await boot()
  assert.deepEqual(legacyExclude.active?.choice.groupIds, [])

  // 4. 兼容旧版选择群模式（include）：平滑继承为白名单直达群
  table.set('ding-connection:v1', {
    value: JSON.stringify({
      revision: 'legacy-rev-3',
      binding: {
        account: accountDigest, paused: false, requireCurrent: true, o2o: true, atMe: true,
        allGroups: true, analyzeGroups: false, groupMode: 'include', excludeMuted: false,
        groupIds: ['cid-work'],
      },
    }),
  })
  const legacyInclude = await boot()
  assert.deepEqual(legacyInclude.active?.choice.groupIds, ['cid-work'])
})

test('单聊发送人黑名单随监听范围保存：归一化去重后写入并回到视图，旧记录没有该字段时为空，脏记录读出时同样清洗', async () => {
  const { boot, table } = controller()
  const { source } = await boot()
  const initial = await source.request()
  assert.deepEqual(initial.ignoreSenders, [], 'nothing is ignored before the owner names anyone')

  // 1. Names and ids are normalized (NFKC, trimmed) and deduplicated before they are stored; the view returns the clean list.
  const saved = await source.request({
    action: 'connect', revision: initial.revision, account: initial.accounts[0].id, o2o: true, atMe: true,
    ignoreSenders: [' 课代表泡泡 ', '课代表泡泡', 'Ａｌｉｃｅ', 'ou-bot-0002'],
  })
  assert.deepEqual(saved.ignoreSenders, ['课代表泡泡', 'Alice', 'ou-bot-0002'])
  const linked = await boot()
  assert.deepEqual(linked.active?.choice.ignoreSenders, ['课代表泡泡', 'Alice', 'ou-bot-0002'])

  // 2. A record written before the deny-list existed has no entries and is otherwise unchanged.
  const stored = JSON.parse(table.get('ding-connection:v1')!.value) as { revision: string; binding: Record<string, unknown> & { ignoreSenders?: string[] } }
  const { ignoreSenders: _dropped, ...older } = stored.binding
  table.set('ding-connection:v1', { value: JSON.stringify({ ...stored, binding: older }) })
  const legacy = await boot()
  assert.deepEqual([legacy.active?.choice.ignoreSenders, legacy.active?.choice.groupIds, legacy.active?.choice.o2o], [[], [], true])

  // 3. Whatever an older or foreign build left in the field is cleaned the same way on the way out.
  table.set('ding-connection:v1', { value: JSON.stringify({ ...stored, binding: { ...older, ignoreSenders: [' 课代表泡泡 ', 'x'.repeat(200), 7, ''] } }) })
  const messy = await boot()
  assert.deepEqual(messy.active?.choice.ignoreSenders, ['课代表泡泡'])
})

test('显式宿主管理不误报停用，也不展示或修改保存的个人选择', async () => {
  const { boot } = controller()
  await grant((await boot()).source)
  for (const mode of ['configured', 'disabled'] as const) {
    const { source, active } = await boot(mode)
    const view = await source.request()
    assert.equal(view.status, mode)
    assert.equal(active, undefined)
    assert.equal(view.selected, undefined)
    assert.equal(view.needsSetup, false)
    await assert.rejects(source.request({ action: 'disconnect', revision: view.revision }), /STALE/)
  }
  assert.deepEqual((await boot()).active?.choice.groupIds, ['cid-work'])
})

test('跳过连接后的冷启动先等主会话，DWS 登录状态不影响等待', async () => {
  const { boot, info } = controller()
  const { source } = await boot()
  await source.request({ action: 'skip', revision: (await source.request()).revision })
  info.ready = false
  const after = await boot()
  assert.equal((await after.source.request()).status, 'connecting')
  info.present = false
  assert.equal((await after.source.request()).status, 'connecting')
  info.ready = true
  assert.equal((await after.source.request()).status, 'login')
})
