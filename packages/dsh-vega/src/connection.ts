/** The DingTalk connection is managed by the owner of the host. The stored record holds a digest of the local account, the authorised scope and a version only: no token and no original text. */
import { createHmac, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { HostPorts, ListenerRow, RouteStore } from './contract.js'
import { IGNORE_SENDER_MAX, MAX_IGNORE_SENDERS, normalizeIgnoreSenders, parseProfileList, resolveDwsCommand, type DwsAccount, type DwsProfile } from '@vega/connectors/dingtalk'

const KEY = 'ding-connection:v1'
export const MAX_WHITELIST_GROUPS = 20
const token = z.string().regex(/^[a-f0-9]{64}$/)
const revision = z.string().min(1).max(64)
const groupCid = z.string().min(1).max(256).refine(s => !/[\s\p{Cc}\p{Cf}]/u.test(s))
/** One entry of the deny-list of direct-chat senders: a display name or an open id; normalized before it is stored. */
const sender = z.string().min(1).max(IGNORE_SENDER_MAX)
export interface GroupOption { id: string; name: string; muted: boolean }

const uniqueGroups = (ids: readonly string[] | undefined): string[] =>
  [...new Set((ids ?? []).filter(Boolean))].slice(0, MAX_WHITELIST_GROUPS)

const choices = {
  o2o: z.boolean(),
  atMe: z.boolean(),
  groupIds: z.array(groupCid).max(MAX_WHITELIST_GROUPS).optional(),
  ignoreSenders: z.array(sender).max(MAX_IGNORE_SENDERS).optional(),
}
const valid = (v: { o2o: boolean; atMe: boolean; groupIds?: string[] }) =>
  v.o2o || v.atMe || (v.groupIds?.length ?? 0) > 0

export const connectionCommand = z.union([
  z.strictObject({ action: z.literal('connect'), revision, account: token, ...choices }).refine(valid),
  z.strictObject({ action: z.enum(['skip', 'pause', 'resume', 'retry', 'disconnect']), revision }),
])

/** Clean persisted binding written by the current build. */
const binding = z.strictObject({
  account: token,
  paused: z.boolean(),
  requireCurrent: z.boolean(),
  o2o: z.boolean(),
  atMe: z.boolean(),
  groupIds: z.array(groupCid).max(MAX_WHITELIST_GROUPS).default([]),
  ignoreSenders: z.array(sender).max(MAX_IGNORE_SENDERS).default([]),
}).refine(valid)

/**
 * Reader for stored `ding-connection:v1` records: accepts both the current
 * shape and older records that still carry `allGroups`, `analyzeGroups`,
 * `groupMode`, `excludeMuted` or `cachedMutedIds`. Only an older `include`
 * selection carries over into the direct group whitelist; an older `all` or
 * `exclude` ambient setting becomes `groupIds: []` so noisy excluded groups are
 * never promoted to direct wake-ups.
 */
const storedBinding = z.object({
  account: token,
  paused: z.boolean(),
  requireCurrent: z.boolean(),
  o2o: z.boolean(),
  atMe: z.boolean(),
  groupIds: z.array(groupCid).max(500).optional(),
  ignoreSenders: z.array(z.unknown()).max(500).optional(),
  allGroups: z.boolean().optional(),
  analyzeGroups: z.boolean().optional(),
  groupMode: z.enum(['all', 'exclude', 'include']).optional(),
  excludeMuted: z.boolean().optional(),
  cachedMutedIds: z.array(groupCid).max(500).optional(),
}).transform(raw => ({
  account: raw.account,
  paused: raw.paused,
  requireCurrent: raw.requireCurrent,
  o2o: raw.o2o,
  atMe: raw.atMe,
  groupIds: raw.allGroups !== undefined
    ? (raw.allGroups && raw.groupMode === 'include' ? uniqueGroups(raw.groupIds) : [])
    : uniqueGroups(raw.groupIds),
  // A record written before the deny-list existed has no entries; anything unreadable is left out.
  ignoreSenders: normalizeIgnoreSenders(raw.ignoreSenders),
})).refine(valid)

const preference = z.strictObject({ revision, binding: binding.optional() })
const storedPreference = z.object({ revision, binding: storedBinding.optional() })
type Selection = z.infer<typeof preference>
type Command = z.infer<typeof connectionCommand>
type Status = 'setup' | 'off' | 'paused' | 'connected' | 'connecting' | 'retrying' | 'failed' | 'missing' | 'login' | 'changed' | 'disabled' | 'configured'
type Channel = { scope: 'base' | 'configured'; state: 'ready' | 'retrying' | 'failed' }
export type ConnectionView = {
  o2o: boolean; atMe: boolean; groupIds: string[]
  /** Direct-chat senders whose messages are dropped at the connector, normalized. */
  ignoreSenders: string[]
  availableGroups?: GroupOption[]
  status: Status; active: boolean; revision: string; needsSetup: boolean; selected?: string
  accounts: Array<{ id: string; label: string; current: boolean }>
  channels: Channel[]
}

interface Options {
  ports: Pick<HostPorts, 'run' | 'secret'>
  meta: RouteStore['meta']
  binary: string
  configuredProfile: string
  timeoutMs: number
  enabled: boolean
  configured?: boolean
  snapshot(): Promise<{ ready: boolean; listeners: ListenerRow[] }>
  reload(): void
}
type Scan = { binary: string; rows: Array<{ id: string; row: DwsProfile }>; reason?: 'missing' | 'login' | 'failed' }
const defaults = {
  o2o: true, atMe: true, groupIds: [] as string[], ignoreSenders: [] as string[],
}
const safeLabel = (s?: string) => s?.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 64)

const chatListPageSchema = z.object({
  chats: z.array(z.object({
    openConversationId: groupCid,
    name: z.string().optional().default(''),
    conversationType: z.string().optional(),
  })).default([]),
  hasMore: z.boolean().optional(),
  nextCursor: z.number().int().optional(),
})

async function fetchChatPages(
  run: HostPorts['run'],
  binary: string,
  profile: string,
  excludeMuted: boolean,
  timeoutMs: number,
): Promise<Array<{ id: string; name: string }> | undefined> {
  const seen = new Map<string, string>()
  let cursor = 0
  for (let page = 0; page < 5; page++) {
    const args = [
      'chat', '+chat-list', '--page-size', '100',
      ...(cursor > 0 ? ['--cursor', String(cursor)] : []),
      ...(excludeMuted ? ['--exclude-muted'] : []),
      '--profile', profile, '--format', 'json',
    ]
    let res: Awaited<ReturnType<HostPorts['run']>>
    try {
      res = await run(binary, args, { timeoutMs })
    } catch {
      return page === 0 ? undefined : [...seen.entries()].map(([id, name]) => ({ id, name }))
    }
    if (res.code !== 0) return page === 0 ? undefined : [...seen.entries()].map(([id, name]) => ({ id, name }))
    let parsed: z.infer<typeof chatListPageSchema>
    try {
      parsed = chatListPageSchema.parse(JSON.parse(res.stdout))
    } catch {
      return page === 0 ? undefined : [...seen.entries()].map(([id, name]) => ({ id, name }))
    }
    for (const chat of parsed.chats) {
      if (chat.conversationType && chat.conversationType !== 'group') continue
      if (!seen.has(chat.openConversationId)) {
        seen.set(chat.openConversationId, safeLabel(chat.name) || '未命名群聊')
      }
    }
    if (!parsed.hasMore || !parsed.nextCursor || parsed.nextCursor <= cursor || seen.size >= 500) break
    cursor = parsed.nextCursor
  }
  return [...seen.entries()].slice(0, 500).map(([id, name]) => ({ id, name }))
}

async function discoverGroups(
  run: HostPorts['run'],
  binary: string,
  profile: string,
  timeoutMs: number,
): Promise<GroupOption[] | undefined> {
  const all = await fetchChatPages(run, binary, profile, false, timeoutMs)
  if (!all) return undefined
  if (!all.length) return []
  const unmuted = await fetchChatPages(run, binary, profile, true, timeoutMs)
  const unmutedSet = unmuted ? new Set(unmuted.map(g => g.id)) : undefined
  const groups = all.map(g => ({ id: g.id, name: g.name, muted: unmutedSet ? !unmutedSet.has(g.id) : false }))
  groups.sort((a, b) => Number(a.muted) - Number(b.muted) || a.name.localeCompare(b.name, 'zh-CN'))
  return groups
}

/** Building a connection and reading its state are independent. After a save the old instance is revoked first, and the host starts a new one from the same record. */
export class DingTalkConnection {
  private saved?: Selection
  private closed = false
  private changing = false
  private restarting = false
  private started = false
  private timer?: ReturnType<typeof setTimeout>
  private checking?: Promise<Scan>
  private cachedGroups = new Map<string, GroupOption[]>()

  constructor(private readonly options: Options) {}
  get needsSetup() { return this.options.enabled && !this.saved }
  get active() { return this.options.enabled && !!this.saved?.binding && !this.saved.binding.paused }
  get allowed() { return this.started && this.active && !this.closed && !this.restarting }
  private get revision() { return this.saved?.revision ?? 'first' }

  private async stored(): Promise<Selection | undefined> {
    const row = await this.options.meta.get(KEY)
    if (!row) return
    try { return storedPreference.parse(JSON.parse(row.value)) }
    catch { return undefined }
  }

  private async discover(): Promise<Scan> {
    const { ports, timeoutMs, configuredProfile } = this.options
    let binary = this.options.binary
    if (!this.options.enabled) return { binary, rows: [] }
    let installed = false
    try {
      binary = await resolveDwsCommand(ports.run, binary, { timeoutMs })
      // resolveDwsCommand has already run --version for PATH and the fallback locations; an explicit path is confirmed on its own.
      installed = binary.includes('/') ? (await ports.run(binary, ['--version'], { timeoutMs })).code === 0 : true
      if (!installed) return { binary, rows: [], reason: 'missing' }
      const result = await ports.run(binary, ['profile', 'list', '--format', 'json'], { timeoutMs })
      if (result.code !== 0) {
        if (!binary.includes('/') && (await ports.run(binary, ['--version'], { timeoutMs })).code !== 0) {
          return { binary, rows: [], reason: 'missing' }
        }
        return { binary, rows: [], reason: 'login' }
      }
      const rows = parseProfileList(result.stdout).filter(row => !configuredProfile || row.profile === configuredProfile)
        .map(row => ({ row, id: createHmac('sha256', ports.secret()).update('dws-binding/v1/' + row.profile).digest('hex') }))
      if (new Set(rows.map(r => r.id)).size !== rows.length || rows.filter(r => r.row.isCurrent).length > 1) {
        return { binary, rows: [], reason: 'failed' }
      }
      return { binary, rows, ...(!rows.length ? { reason: 'login' as const } : {}) }
    } catch { return { binary, rows: [], reason: installed && binary.includes('/') ? 'failed' : 'missing' } }
  }

  private scan() {
    return this.checking ??= this.discover().finally(() => { this.checking = undefined })
  }

  private selected(scan: Scan) {
    const choice = this.saved?.binding
    return choice && scan.rows.find(r => r.id === choice.account && (!choice.requireCurrent || r.row.isCurrent))?.row
  }

  private async groupsFor(binary: string, profile?: string): Promise<GroupOption[] | undefined> {
    if (!profile) return undefined
    const fresh = await discoverGroups(this.options.ports.run, binary, profile, this.options.timeoutMs)
    if (fresh !== undefined) {
      this.cachedGroups.set(profile, fresh)
      return fresh
    }
    return this.cachedGroups.get(profile)
  }

  async start() {
    // While the host owns the source, or the source is off, the account or the scope bound in the interface before is not shown.
    if (!this.options.enabled) return
    this.saved = await this.stored()
    const choice = this.saved?.binding
    if (!this.active || !choice || this.closed) return
    const scan = await this.scan()
    const profile = this.selected(scan)
    if (!profile || this.closed) return
    const account: DwsAccount = { profile: profile.profile, accountId: profile.userId, corpId: profile.corpId }
    this.started = true
    return { binary: scan.binary, account, choice, revision: this.revision }
  }

  /** Only the identity of the local CLI account is read, never a message. When the account leaves, listening stops: the authorisation is not carried over to another account. */
  monitor() {
    if (!this.active || this.closed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.inspect().finally(() => { if (!this.restarting) this.monitor() })
    }, 60_000)
    this.timer.unref()
  }

  async inspect() {
    if (!this.active || this.changing || this.closed || this.restarting) return
    const scan = await this.scan()
    if (this.closed || this.changing || this.restarting) return
    if (!!this.selected(scan) !== this.started) this.restart()
  }

  private restart() {
    if (this.closed || this.restarting) return
    this.restarting = true
    clearTimeout(this.timer)
    this.options.reload()
  }
  close() { this.closed = true; clearTimeout(this.timer) }

  async request(command?: Command, signal?: AbortSignal): Promise<ConnectionView> {
    signal?.throwIfAborted()
    if (this.closed) throw new Error('STALE')
    if (!command) return this.view(await this.scan())
    if (this.changing || this.restarting || !this.options.enabled || command.revision !== this.revision) throw new Error('STALE')
    this.changing = true
    try {
      const old = this.saved?.binding
      const next: Selection = { revision: randomUUID() }
      let scan: Scan = { binary: this.options.binary, rows: [] }
      switch (command.action) {
        case 'skip':
          if (!this.needsSetup) throw new Error('STALE')
          break
        case 'disconnect':
          if (!old) throw new Error('STALE')
          break
        case 'pause':
          if (!old || old.paused) throw new Error('STALE')
          next.binding = { ...old, paused: true }
          break
        case 'connect': {
          scan = await this.discover()
          const row = scan.rows.find(r => r.id === command.account)?.row
          if (!row || (old && (!this.selected(scan) || command.account !== old.account))) throw new Error('STALE')
          const { account, o2o, atMe, groupIds, ignoreSenders } = command
          next.binding = {
            account, paused: false, requireCurrent: row.isCurrent, o2o, atMe,
            groupIds: uniqueGroups(groupIds),
            ignoreSenders: normalizeIgnoreSenders(ignoreSenders),
          }
          break
        }
        case 'resume':
        case 'retry':
          if (!old || old.paused !== (command.action === 'resume')) throw new Error('STALE')
          scan = await this.discover()
          if (!this.selected(scan)) throw new Error('STALE')
          next.binding = { ...old, paused: false }
          break
      }
      if (((await this.stored())?.revision ?? 'first') !== this.revision || this.closed || this.restarting) throw new Error('STALE')
      signal?.throwIfAborted()
      await this.options.meta.put(KEY, { value: JSON.stringify(preference.parse(next)) })
      this.saved = next
      this.restart()
      return this.view(scan)
    } finally { this.changing = false }
  }

  private async view(scan: Scan): Promise<ConnectionView> {
    const picked = this.saved?.binding
    const o2o = picked?.o2o ?? defaults.o2o
    const atMe = picked?.atMe ?? defaults.atMe
    const groupIds = [...(picked?.groupIds ?? defaults.groupIds)]
    const ignoreSenders = [...(picked?.ignoreSenders ?? defaults.ignoreSenders)]
    const accounts = scan.rows.map(({ row, id }, index) => ({
      id, current: row.isCurrent,
      label: [safeLabel(row.corpName), safeLabel(row.userName)].filter(Boolean).join(' · ') || 'DWS ' + (index + 1),
    }))
    const targetRow = this.selected(scan) ?? (scan.rows.find(r => r.row.isCurrent)?.row ?? (scan.rows.length === 1 ? scan.rows[0].row : undefined))
    const availableGroups = !scan.reason && targetRow ? await this.groupsFor(scan.binary, targetRow.profile) : undefined
    const payload = {
      accounts, active: this.active, needsSetup: this.needsSetup, revision: this.revision,
      ...(picked ? { selected: picked.account } : {}),
      o2o, atMe, groupIds, ignoreSenders,
      ...(availableGroups !== undefined ? { availableGroups } : {}),
    }
    const result = (status: Status): ConnectionView => ({ ...payload, status, channels: [] })
    if (!this.options.enabled) return result(this.options.configured ? 'configured' : 'disabled')
    // After the onboarding was skipped, wait for the main session to be ready, so that the client does not navigate too early. A failed account must stay unbindable at any time.
    if (this.restarting || (!picked && this.saved && !(await this.options.snapshot()).ready)) return result('connecting')
    if (scan.reason) return result(scan.reason)
    if (!picked) return result(this.needsSetup ? 'setup' : 'off')
    if (!this.selected(scan)) return result('changed')
    if (picked.paused) return result('paused')
    if (!this.started) return result('failed')
    const { ready, listeners } = await this.options.snapshot()
    if (!ready) return result('connecting')
    const mine = listeners.filter(row => row.source === 'dingtalk')
    const channels: Channel[] = []
    if (o2o || atMe) {
      const base = mine.find(row => row.scope === 'o2o+at')
      channels.push({ scope: 'base', state: !base || base.state === 'failed' ? 'failed' : base.ready ? 'ready' : 'retrying' })
    }
    if (groupIds.length > 0) {
      const rows = groupIds.map(id => mine.find(row => row.scope === `group:${id}`))
      const failed = rows.some(row => !row || row.state === 'failed')
      const allReady = !failed && rows.every(row => row?.ready)
      channels.push({ scope: 'configured', state: failed ? 'failed' : allReady ? 'ready' : 'retrying' })
    }
    const status = channels.some(c => c.state === 'failed') ? 'failed' : channels.every(c => c.state === 'ready') ? 'connected' : 'retrying'
    return { ...payload, channels, status }
  }
}
