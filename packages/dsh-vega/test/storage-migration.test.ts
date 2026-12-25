/**
 * Legacy store migration: an existing `vega.json` keeps working after the
 * upgrade. The owner's settings are read from where they were saved, and
 * the waits that are still open become unified bindings, once and only
 * once. All identifiers and names are fictional.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KvTable, SessionBinding, TopicProfile } from '@vega/core'
import type { Artifact, Watch } from '../src/contract.js'
import { MIGRATION_MARKER, migrateLegacyStore, readLegacySettings } from '../src/adapter/migration.js'

const NOW = Date.UTC(2026, 11, 23, 1, 0, 0)
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR

function table<T>(rows: Record<string, T> = {}): KvTable<T> & { rows: Record<string, T> } {
  return {
    rows,
    get: async key => rows[key],
    put: async (key, value) => { rows[key] = value },
    delete: async key => { delete rows[key] },
    entries: async () => Object.entries(rows),
    size: async () => Object.keys(rows).length,
  }
}

const PROFILE = 'corp-demo:user-demo'

/** A `vega.json` written by the previous version: waits in four places and the owner's settings. */
function legacySnapshot() {
  const outbound = (id: string, sessionId: string, extra: Partial<Artifact>): Artifact => ({
    id, ownerProfile: PROFILE, sessionId, source: 'dingtalk', chatType: 'o2o', conversationId: `cid-${id}`,
    peerName: 'Alice', outboundSummary: `演示摘要 ${id}`, sentAt: NOW - 2 * HOUR, expiresAt: NOW + 22 * HOUR, state: 'open', replyCount: 0, ...extra,
  })
  const watch = (id: string, sessionId: string, selector: Watch['selector'], extra: Partial<Watch> = {}): Watch => ({
    id, sessionId, source: 'dingtalk', selector, createdAt: NOW - HOUR, expiresAt: NOW + 6 * HOUR, state: 'open', ...extra,
  })
  return {
    artifacts: table<Artifact>({
      'msg-out-0001': outbound('msg-out-0001', 'sess-checkout', { conversationId: 'cid-o2o-alice', peerId: 'ou-alice-0001', outboundSummary: '演示定在周四' }),
      'msg-out-0002': outbound('msg-out-0002', 'sess-billing', { chatType: 'group', conversationId: 'cid-group-dev', groupId: 'cid-group-dev', outboundSummary: '对账接口什么时候拆完？', paused: true }),
      'msg-out-0003': outbound('msg-out-0003', 'sess-checkout', { expiresAt: NOW - MINUTE }),
      'msg-out-0004': outbound('msg-out-0004', 'sess-checkout', { state: 'closed' }),
      'msg-out-bad': undefined as unknown as Artifact,
    }),
    watches: table<Watch>({
      'watch-0001': watch('watch-0001', 'sess-checkout', { peerId: 'ou-bob-0001', topic: '联调时间' }),
      'watch-0002': watch('watch-0002', 'sess-billing', { groupId: 'cid-group-dev', subject: '结算服务' }, { source: 'custom', partition: 'part-demo' }),
      'watch-0003': watch('watch-0003', 'sess-checkout', { peerId: 'ou-bob-0001' }, { expiresAt: NOW - MINUTE }),
    }),
    meta: table<{ value: string }>({
      'ding-connection:v1': { value: JSON.stringify({ revision: 'r-7', binding: { account: 'a'.repeat(64), paused: false, requireCurrent: true, o2o: true, atMe: true, allGroups: true, analyzeGroups: true, groupMode: 'exclude', excludeMuted: true, groupIds: ['cid-101', 'cid-102'] } }) },
      'vega-settings:v1': { value: JSON.stringify({ revision: 'r-3', fastModel: 'provider-demo:flash-demo', busyDelivery: 'queue', gitlabEnabled: true }) },
      'gitlab:tracks:v1:part-gitlab': { value: JSON.stringify([
        { reference: 'acme/checkout!42', projectPath: 'acme/checkout', iid: 42, sessionId: 'sess-checkout', title: 'Add checkout discount', createdAt: NOW - 3 * HOUR, expiresAt: NOW + 21 * HOUR },
        { reference: 'acme/billing!57', projectPath: 'acme/billing', iid: 57, sessionId: 'sess-billing', title: 'Split reconciliation', pipelineSettled: true, createdAt: NOW - 3 * HOUR, expiresAt: NOW + 21 * HOUR },
        { reference: 'acme/other!9', projectPath: 'acme/other', iid: 9, createdAt: NOW - HOUR, expiresAt: NOW + 23 * HOUR },
      ]) },
      ['topic-expect:v1:' + PROFILE]: { value: JSON.stringify([
        { id: 'exp-0001', sessionId: 'sess-checkout', peer: 'Alice', question: '联调时间定在周五可以吗？', createdAt: NOW - HOUR, expiresAt: NOW + 23 * HOUR, paused: false },
        { id: 'exp-0002', sessionId: 'sess-billing', peer: 'Bob', question: '对账接口什么时候拆完？', createdAt: NOW - 2 * HOUR, expiresAt: NOW + 2 * HOUR, paused: true },
        { id: 'exp-0003', sessionId: 'sess-checkout', peer: 'Alice', question: '过期的问题', createdAt: NOW - 30 * HOUR, expiresAt: NOW - 6 * HOUR, paused: false },
      ]) },
      ['topic-binding:v1:' + PROFILE]: { value: JSON.stringify([{ name: 'Carol', sessionId: 'sess-checkout', at: NOW - HOUR }, { name: 'Dave', sessionId: 'sess-billing', at: NOW - 10 * DAY }]) },
      // Pending decisions are not waits and have no place in the bindings table.
      ['topic-decision:v1:' + PROFILE]: { value: JSON.stringify([{ id: 'dec-0001', sessionId: 'sess-checkout', question: '是否合并上线？', updatedAt: NOW - HOUR }]) },
      ['topic-profile:v2:30131b5c6aaa68ed:sess-checkout']: { value: JSON.stringify({
        sessionId: 'sess-checkout', stamp: 'turn-8', generatedAt: NOW - HOUR, lastActive: NOW - HOUR, closed: false,
        goal: '完成结账页折扣计算', tags: ['折扣计算', 'acme/checkout!42'], anchors: ['acme/checkout!42'],
        peers: ['Alice'], aliases: ['结账折扣'], open: ['联调时间'], done: [],
      }) },
      'unified-bindings-migrated:v1': { value: JSON.stringify({ at: NOW - DAY }) },
      'gitlab:tracks:v1:part-broken': { value: '{not json' },
    }),
    bindings: table<SessionBinding>({}),
    topicProfiles: table<TopicProfile>({}),
  }
}

test('migrateLegacyStore_ExistingVegaJson_PreservesSettingsAndOpenBindings', async () => {
  const store = legacySnapshot()
  const untouched = [...await Promise.all([store.artifacts.entries(), store.watches.entries()])]

  // The owner's settings are read from where the previous version saved them; nothing has to be configured again.
  assert.deepEqual(await readLegacySettings(store.meta), {
    fastModel: 'provider-demo:flash-demo', busyDelivery: 'queue', gitlabEnabled: true,
    dingtalk: { paused: false, o2o: true, atMe: true, allGroups: true, analyzeGroups: true, groupMode: 'exclude', groupIds: ['cid-101', 'cid-102'] },
  })

  const result = await migrateLegacyStore(store, NOW)
  assert.deepEqual(result, {
    migrated: true,
    imported: { outboundMessages: 2, watches: 2, mergeRequests: 1, expectations: 2, peers: 1, profiles: 1 },
    // One expired, one closed and one damaged message, one expired watch, a settled merge request, one nobody follows,
    // a damaged list, an expired expectation and a collaborator learned too long ago.
    skipped: 9,
  })
  assert.equal(store.topicProfiles.rows['sess-checkout']?.goal, '完成结账页折扣计算')
  assert.deepEqual(store.topicProfiles.rows['sess-checkout']?.peers, ['Alice'])

  // Every wait that is still open is a binding of its session now, with what the router needs to match a reply.
  const rows = Object.values(store.bindings.rows)
  const row = (sessionId: string, kind: string, key: string) => {
    const found = rows.find(item => item.sessionId === sessionId && item.kind === kind && item.key === key)
    assert.ok(found, `${sessionId} ${kind} ${key}`)
    return found
  }
  assert.equal(rows.length, 8)
  assert.deepEqual(strip(row('sess-checkout', 'outbound_message', 'msg-out-0001')), {
    sessionId: 'sess-checkout', connector: 'dingtalk', partition: PROFILE, kind: 'outbound_message', key: 'msg-out-0001', threadId: 'cid-o2o-alice',
    peer: 'Alice', summary: '演示定在周四', state: 'open', createdAt: NOW - 2 * HOUR, expiresAt: NOW + 22 * HOUR,
  })
  assert.deepEqual([row('sess-billing', 'outbound_message', 'msg-out-0002').state, row('sess-billing', 'outbound_message', 'msg-out-0002').threadId], ['paused', 'cid-group-dev'])
  assert.deepEqual(strip(row('sess-checkout', 'expectation', '联调时间')), {
    sessionId: 'sess-checkout', connector: 'dingtalk', partition: 'legacy', kind: 'expectation', key: '联调时间', peer: 'ou-bob-0001', summary: '联调时间',
    state: 'open', createdAt: NOW - HOUR, expiresAt: NOW + 6 * HOUR,
  })
  assert.deepEqual(strip(row('sess-billing', 'watch', '结算服务')), {
    sessionId: 'sess-billing', connector: 'custom', partition: 'part-demo', kind: 'watch', key: '结算服务', threadId: 'cid-group-dev',
    state: 'open', createdAt: NOW - HOUR, expiresAt: NOW + 6 * HOUR,
  })
  const mergeRequest = row('sess-checkout', 'merge_request', 'acme/checkout!42')
  assert.deepEqual([mergeRequest.partition, mergeRequest.summary, mergeRequest.extra, mergeRequest.expiresAt], ['part-gitlab', 'Add checkout discount', { projectPath: 'acme/checkout', iid: 42 }, NOW + 21 * HOUR])
  assert.deepEqual([row('sess-checkout', 'expectation', 'exp-0001').peer, row('sess-checkout', 'expectation', 'exp-0001').summary, row('sess-checkout', 'expectation', 'exp-0001').partition], ['Alice', '联调时间定在周五可以吗？', PROFILE])
  assert.deepEqual([row('sess-billing', 'expectation', 'exp-0002').state, row('sess-billing', 'expectation', 'exp-0002').expiresAt], ['paused', NOW + 2 * HOUR])
  // A collaborator learned an hour ago stays known for the rest of the week the legacy service granted.
  assert.deepEqual([row('sess-checkout', 'watch', 'peer:Carol').peer, row('sess-checkout', 'watch', 'peer:Carol').expiresAt], ['Carol', NOW - HOUR + 7 * 24 * HOUR])
  assert.equal(rows.some(item => item.kind === 'merge_request' && item.key === 'acme/billing!57'), false, 'a merge request whose pipeline settled is no open wait')

  // Nothing of the legacy store changed, so an older plugin version still reads it.
  assert.deepEqual([...await Promise.all([store.artifacts.entries(), store.watches.entries()])], untouched)
  assert.deepEqual(JSON.parse(store.meta.rows['vega-settings:v1']!.value), { revision: 'r-3', fastModel: 'provider-demo:flash-demo', busyDelivery: 'queue', gitlabEnabled: true })
  assert.deepEqual(JSON.parse(store.meta.rows[MIGRATION_MARKER]!.value), { at: NOW, outboundMessages: 2, watches: 2, mergeRequests: 1, expectations: 2, peers: 1, profiles: 1, skipped: 9 })

  // The next start finds the marker and leaves everything as it is.
  assert.deepEqual(await migrateLegacyStore(store, NOW + HOUR), { migrated: false, imported: { outboundMessages: 0, watches: 0, mergeRequests: 0, expectations: 0, peers: 0 }, skipped: 0 })
  assert.equal(Object.keys(store.bindings.rows).length, 8)
})

test('a forced import on the switch to the unified pipeline adds only what is new', async () => {
  const store = legacySnapshot()
  await migrateLegacyStore(store, NOW)
  // The legacy path kept working in the meantime and registered one more wait.
  store.artifacts.rows['msg-out-0009'] = { ...store.artifacts.rows['msg-out-0001']!, id: 'msg-out-0009', sessionId: 'sess-billing', sentAt: NOW + HOUR, expiresAt: NOW + 23 * HOUR }
  const result = await migrateLegacyStore(store, NOW + 2 * HOUR, { force: true })
  // Two hours later one more expectation has run out of time; the rows imported before stay where they are.
  assert.deepEqual([result.migrated, result.imported.outboundMessages, result.imported.expectations, result.skipped], [true, 3, 1, 10])
  const rows = Object.values(store.bindings.rows)
  assert.equal(rows.length, 9)
  assert.equal(rows.filter(item => item.key === 'msg-out-0001').length, 1, 'what was imported before is not duplicated')
})

test('a fresh or damaged store never keeps the plugin from starting', async () => {
  const empty = { artifacts: table<Artifact>(), watches: table<Watch>(), meta: table<{ value: string }>(), bindings: table<SessionBinding>() }
  assert.deepEqual(await migrateLegacyStore(empty, NOW), { migrated: true, imported: { outboundMessages: 0, watches: 0, mergeRequests: 0, expectations: 0, peers: 0 }, skipped: 0 })
  assert.equal((await empty.meta.get(MIGRATION_MARKER)) !== undefined, true)
  const broken = legacySnapshot()
  for (const key of Object.keys(broken.meta.rows)) broken.meta.rows[key] = { value: '{' }
  const result = await migrateLegacyStore(broken, NOW)
  assert.equal(result.imported.mergeRequests + result.imported.expectations + result.imported.peers, 0)
  assert.equal(result.imported.outboundMessages, 2)
})

test('settings fall back to the legacy key, then to defaults; damaged values are never guessed', async () => {
  const meta = table<{ value: string }>()
  assert.deepEqual(await readLegacySettings(meta), { fastModel: '' })
  meta.rows['fast-model:v1'] = { value: JSON.stringify({ fastModel: 'flash-demo' }) }
  assert.deepEqual(await readLegacySettings(meta), { fastModel: 'flash-demo' })
  meta.rows['vega-settings:v1'] = { value: '{' }
  assert.deepEqual(await readLegacySettings(meta), { fastModel: 'flash-demo' }, 'a damaged settings row falls back to the older key')
  meta.rows['vega-settings:v1'] = { value: JSON.stringify({ revision: 'r-1', fastModel: 'provider-demo:flash-demo', busyDelivery: 'nonsense', gitlabEnabled: 'yes' }) }
  assert.deepEqual(await readLegacySettings(meta), { fastModel: 'provider-demo:flash-demo' })
  meta.rows['ding-connection:v1'] = { value: JSON.stringify({ revision: 'r-1', binding: { o2o: true, atMe: false, allGroups: true, groupMode: 'mystery', groupIds: ['cid-101', 7] } }) }
  assert.deepEqual((await readLegacySettings(meta)).dingtalk, { paused: false, o2o: true, atMe: false, allGroups: true, analyzeGroups: false, groupMode: 'all', groupIds: ['cid-101'] })
})

/** The stored row without the fields the table generates. */
function strip({ id, ...row }: SessionBinding): Omit<SessionBinding, 'id'> {
  void id
  return row
}
