/**
 * One-time import of the legacy store into the unified `bindings` table,
 * run when the adapter initialises.
 *
 * The legacy store kept "a session waits for something" in four places:
 * outbound messages (`artifacts`), declared watches (`watches`), tracked
 * merge requests (`gitlab:tracks:v1:<partition>`) and topic expectations
 * (`topic-expect:v1:<partition>`), plus the collaborators a session learned
 * (`topic-binding:v1:<partition>`). The unified table holds all of them as
 * `SessionBinding` rows.
 *
 * Only rows that are still open (or paused) and have not expired move. The
 * legacy rows stay where they are, so nothing is lost and an older plugin
 * version still reads them. A marker in `meta` makes the import idempotent;
 * a damaged legacy row is skipped and counted, never thrown: a migration
 * must not keep the plugin from starting.
 *
 * Settings are not copied. `vega-settings:v1` and `ding-connection:v1` stay
 * the source of truth and are read through `readLegacySettings`.
 */
import { registerBinding } from '@vega/core'
import type { BindingKind, KvTable, SessionBinding, TopicProfile } from '@vega/core'
import type { Artifact, Watch } from '../contract.js'

export const MIGRATION_MARKER = 'unified-bindings-migrated:v2'
const SETTINGS_KEY = 'vega-settings:v1'
const LEGACY_FAST_MODEL_KEY = 'fast-model:v1'
const DINGTALK_CONNECTION_KEY = 'ding-connection:v1'
const MR_TRACKS_PREFIX = 'gitlab:tracks:v1:'
const TOPIC_EXPECT_PREFIX = 'topic-expect:v1:'
const TOPIC_PEERS_PREFIX = 'topic-binding:v1:'
const TOPIC_PROFILE_V2_PREFIX = 'topic-profile:v2:'
/** Learned collaborators count for a week, as they did in the legacy topic service. */
const PEER_TTL_MS = 7 * 24 * 3_600_000
/** Partition of rows written before partitions existed. */
const LEGACY_PARTITION = 'legacy'

export interface LegacyMetaRow {
  value: string
}

export interface LegacyStore {
  artifacts: KvTable<Artifact>
  watches: KvTable<Watch>
  meta: KvTable<LegacyMetaRow>
  bindings: KvTable<SessionBinding>
  topicProfiles?: KvTable<TopicProfile>
}

export interface MigrationResult {
  /** `false` when there was nothing to do (already imported). */
  migrated: boolean
  imported: { outboundMessages: number; watches: number; mergeRequests: number; expectations: number; peers: number; profiles?: number }
  /** Expired or closed rows, rows without a session, and rows that could not be read. */
  skipped: number
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

function parseList(value: string | undefined): unknown[] | undefined {
  if (value === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Rows of one legacy list in `meta`, for every partition; a damaged row counts as skipped. */
async function metaLists(meta: KvTable<LegacyMetaRow>, prefix: string, count: (skip: number) => void): Promise<Array<{ partition: string; rows: unknown[] }>> {
  const found: Array<{ partition: string; rows: unknown[] }> = []
  for (const [key, row] of await meta.entries()) {
    if (!key.startsWith(prefix)) continue
    const rows = parseList(row?.value)
    if (rows === undefined) {
      count(1)
      continue
    }
    found.push({ partition: key.slice(prefix.length) || LEGACY_PARTITION, rows })
  }
  return found
}

export interface MigrationOptions {
  /**
   * Import again even though the marker exists: call it once on the start
   * that switches routing to the unified pipeline, so the waits the legacy
   * path registered in the meantime move as well. Rows already imported are
   * not duplicated.
   */
  force?: boolean
}

/**
 * Moves the open legacy waits into `bindings`. Safe to call at every start:
 * once the marker exists the function returns immediately.
 */
export async function migrateLegacyStore(store: LegacyStore, now: number, options: MigrationOptions = {}): Promise<MigrationResult> {
  const result: MigrationResult = {
    migrated: false,
    imported: { outboundMessages: 0, watches: 0, mergeRequests: 0, expectations: 0, peers: 0 },
    skipped: 0,
  }
  if (options.force !== true && await store.meta.get(MIGRATION_MARKER) !== undefined) return result
  result.migrated = true
  const put = async (sessionId: string, input: Parameters<typeof registerBinding>[2], ttlMs?: number) => {
    await registerBinding(store.bindings, sessionId, input, now, ttlMs)
  }

  for (const [, artifact] of await store.artifacts.entries()) {
    if (!artifact || typeof artifact !== 'object') { result.skipped++; continue }
    if (artifact.state !== 'open' || artifact.expiresAt <= now || !nonEmpty(artifact.sessionId)) { result.skipped++; continue }
    await put(artifact.sessionId, {
      connector: artifact.source, partition: artifact.ownerProfile || LEGACY_PARTITION, kind: 'outbound_message', key: artifact.id,
      threadId: artifact.conversationId, peer: artifact.peerName ?? artifact.peerId, summary: artifact.outboundSummary,
      state: artifact.paused === true ? 'paused' : 'open', createdAt: artifact.sentAt, expiresAt: artifact.expiresAt,
    })
    result.imported.outboundMessages++
  }

  for (const [, watch] of await store.watches.entries()) {
    if (!watch || typeof watch !== 'object' || typeof watch.selector !== 'object' || watch.selector === null) { result.skipped++; continue }
    const selector = watch.selector
    const subject = selector.subject
    // The legacy watch names its counterpart by at least one of these.
    const key = subject ?? selector.topic ?? selector.peerId ?? selector.groupId ?? watch.id
    const live = watch.state === 'open' && watch.expiresAt > now && nonEmpty(watch.sessionId) && nonEmpty(key)
    if (!live) { result.skipped++; continue }
    // A watch on a person or a topic is a wait for an answer; a watch on a group or an event is a subscription.
    const kind: BindingKind = selector.peerId !== undefined || selector.topic !== undefined ? 'expectation' : 'watch'
    const extra = selector.eventType ? { eventType: selector.eventType } : {}
    await put(watch.sessionId, {
      connector: watch.source, partition: watch.partition || LEGACY_PARTITION, kind, key,
      threadId: selector.groupId, peer: selector.peerId, summary: selector.topic,
      state: watch.paused === true ? 'paused' : 'open', createdAt: watch.createdAt, expiresAt: watch.expiresAt,
      ...(Object.keys(extra).length ? { extra } : {}),
    })
    result.imported.watches++
  }

  for (const list of await metaLists(store.meta, MR_TRACKS_PREFIX, skip => { result.skipped += skip })) {
    for (const row of list.rows) {
      const track = record(row)
      // A merge request nobody's session follows is the main session's business; it is not a binding.
      if (!track || !nonEmpty(track.reference) || !nonEmpty(track.sessionId)) { result.skipped++; continue }
      if (track.pipelineSettled === true || !(typeof track.expiresAt === 'number' && track.expiresAt > now)) { result.skipped++; continue }
      await put(track.sessionId, {
        connector: 'gitlab', partition: list.partition, kind: 'merge_request', key: track.reference, summary: nonEmpty(track.title) ? track.title : undefined,
        createdAt: typeof track.createdAt === 'number' ? track.createdAt : now, expiresAt: track.expiresAt,
        extra: Object.fromEntries(['projectPath', 'iid', 'sourceBranch', 'webUrl', 'mergeCommitSha', 'lastPipelineId'].filter(name => track[name] !== undefined).map(name => [name, track[name]])),
      })
      result.imported.mergeRequests++
    }
  }

  for (const list of await metaLists(store.meta, TOPIC_EXPECT_PREFIX, skip => { result.skipped += skip })) {
    for (const row of list.rows) {
      const expectation = record(row)
      if (!expectation || !nonEmpty(expectation.id) || !nonEmpty(expectation.sessionId) || !nonEmpty(expectation.peer) || !nonEmpty(expectation.question)) { result.skipped++; continue }
      if (!(typeof expectation.expiresAt === 'number' && expectation.expiresAt > now)) { result.skipped++; continue }
      await put(expectation.sessionId, {
        connector: 'dingtalk', partition: list.partition, kind: 'expectation', key: expectation.id, peer: expectation.peer, summary: expectation.question,
        state: expectation.paused === true ? 'paused' : 'open',
        createdAt: typeof expectation.createdAt === 'number' ? expectation.createdAt : now, expiresAt: expectation.expiresAt,
      })
      result.imported.expectations++
    }
  }

  for (const list of await metaLists(store.meta, TOPIC_PEERS_PREFIX, skip => { result.skipped += skip })) {
    for (const row of list.rows) {
      const peer = record(row)
      const at = typeof peer?.at === 'number' ? peer.at : now
      if (!peer || !nonEmpty(peer.name) || !nonEmpty(peer.sessionId) || now - at >= PEER_TTL_MS) { result.skipped++; continue }
      await put(peer.sessionId, {
        connector: 'dingtalk', partition: list.partition, kind: 'watch', key: `peer:${peer.name}`, peer: peer.name,
        summary: 'Collaborator the session worked with before the migration', createdAt: at, expiresAt: at + PEER_TTL_MS,
      })
      result.imported.peers++
    }
  }

  if (store.topicProfiles) {
    let importedProfiles = 0
    const strList = (val: unknown): string[] => Array.isArray(val) ? val.filter(nonEmpty) : []
    for (const [key, row] of await store.meta.entries()) {
      if (!key.startsWith(TOPIC_PROFILE_V2_PREFIX)) continue
      let parsed: Record<string, unknown> | undefined
      try { parsed = record(JSON.parse(row.value)) } catch { result.skipped++; continue }
      if (!parsed || !nonEmpty(parsed.sessionId)) { result.skipped++; continue }
      if (await store.topicProfiles.get(parsed.sessionId)) continue
      const updatedAt = typeof parsed.generatedAt === 'number' ? parsed.generatedAt : typeof parsed.lastActive === 'number' ? parsed.lastActive : now
      await store.topicProfiles.put(parsed.sessionId, {
        sessionId: parsed.sessionId,
        stamp: typeof parsed.stamp === 'string' ? parsed.stamp : '',
        goal: typeof parsed.goal === 'string' ? parsed.goal : '',
        tags: strList(parsed.tags),
        peers: strList(parsed.peers),
        open: strList(parsed.open),
        aliases: strList(parsed.aliases),
        anchors: strList(parsed.anchors),
        ...(parsed.closed === true ? { closed: true } : {}),
        updatedAt,
      })
      importedProfiles++
    }
    if (importedProfiles > 0) result.imported.profiles = importedProfiles
  }

  await store.meta.put(MIGRATION_MARKER, { value: JSON.stringify({ at: now, ...result.imported, skipped: result.skipped }) })
  return result
}

export interface LegacySettings {
  fastModel: string
  busyDelivery?: 'follow-dsh' | 'steer' | 'wait-idle' | 'queue'
  gitlabEnabled?: boolean
  /** The DingTalk connection as the owner chose it; `undefined` when never set up. */
  dingtalk?: {
    paused: boolean
    o2o: boolean
    atMe: boolean
    allGroups: boolean
    analyzeGroups: boolean
    groupMode: GroupMode
    groupIds: string[]
  }
}

type GroupMode = 'all' | 'exclude' | 'include'

const BUSY_MODES = new Set(['follow-dsh', 'steer', 'wait-idle', 'queue'])
const GROUP_MODES = new Set(['all', 'exclude', 'include'])

const optionalBoolean = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined

/**
 * The owner's settings from the legacy keys, which remain the source of
 * truth. Unknown or damaged values are left out, never guessed.
 */
export async function readLegacySettings(meta: KvTable<LegacyMetaRow>): Promise<LegacySettings> {
  const settings: LegacySettings = { fastModel: '' }
  const read = async (key: string): Promise<Record<string, unknown> | undefined> => {
    const raw = (await meta.get(key))?.value
    if (raw === undefined) return undefined
    try {
      return record(JSON.parse(raw))
    } catch {
      return undefined
    }
  }
  const current = await read(SETTINGS_KEY)
  if (nonEmpty(current?.fastModel)) settings.fastModel = current.fastModel
  if (typeof current?.busyDelivery === 'string' && BUSY_MODES.has(current.busyDelivery)) settings.busyDelivery = current.busyDelivery as LegacySettings['busyDelivery']
  const gitlab = optionalBoolean(current?.gitlabEnabled)
  if (gitlab !== undefined) settings.gitlabEnabled = gitlab
  // Before the shared settings existed, the auxiliary model had a key of its own.
  if (!settings.fastModel && nonEmpty((await read(LEGACY_FAST_MODEL_KEY))?.fastModel)) {
    settings.fastModel = (await read(LEGACY_FAST_MODEL_KEY))!.fastModel as string
  }
  const connection = record((await read(DINGTALK_CONNECTION_KEY))?.binding)
  if (connection) {
    const mode = connection.groupMode
    settings.dingtalk = {
      paused: connection.paused === true,
      o2o: connection.o2o === true,
      atMe: connection.atMe === true,
      allGroups: connection.allGroups === true,
      analyzeGroups: connection.analyzeGroups === true,
      groupMode: typeof mode === 'string' && GROUP_MODES.has(mode) ? mode as GroupMode : 'all',
      groupIds: Array.isArray(connection.groupIds) ? connection.groupIds.filter(nonEmpty) : [],
    }
  }
  return settings
}
