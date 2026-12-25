/** Personal Multica connection. Events are hints only; business state is verified through read-only APIs isolated per workspace. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { MulticaReceipt } from './receipt.js'

export interface MulticaClient {
  readonly workspaceId: string
  readonly partition: string
  current(): Promise<boolean>
  inbox?(signal: AbortSignal): Promise<unknown>
  issue(id: string, signal: AbortSignal): Promise<unknown>
  runs(id: string, signal: AbortSignal): Promise<unknown>
  comments(id: string, signal: AbortSignal): Promise<unknown>
  mentionHistory?(id: string, signal: AbortSignal): Promise<unknown>
  verifyAssignment?(id: string, assigneeId: string, since: number, until: number, signal: AbortSignal): Promise<MulticaReceipt | undefined>
  verifyOwnIssue?(idOrIdentifier: string, signal: AbortSignal): Promise<MulticaReceipt | undefined>
  /** Id of the signed-in member; rejects with `code === 'MULTICA_UNAUTHENTICATED'` when the token is rejected. */
  me?(signal: AbortSignal): Promise<string>
  subscribe(signal: AbortSignal, onFrame: (raw: unknown) => void, onReady: () => void): Promise<void>
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const validId = (v: unknown): v is string =>
  typeof v === 'string' && uuid.test(v) && v !== '00000000-0000-0000-0000-000000000000'
const activeStatus = (v: unknown): v is string => typeof v === 'string' &&
  /^[a-z0-9][a-z0-9_]{0,31}$/.test(v) && !['done', 'cancelled', 'closed', 'blocked', 'in_review'].includes(v)
const timestamp = (v: unknown) => typeof v === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) ? Date.parse(v) : NaN
const maxResponse = 4 * 1024 * 1024
// The personal inbox returns the full activity list without pagination; its decompressed size is capped separately so the read boundary is not truncated.
const maxInbox = 16 * 1024 * 1024
const inboxEvents = new Set(['inbox:new', 'inbox:read', 'inbox:unread', 'inbox:archived',
  'inbox:unarchived', 'inbox:batch-read', 'inbox:batch-archived', 'inbox:deleted', 'inbox:snoozed', 'inbox:unsnoozed'])
const suffixes = {
  issue: '', runs: '/task-runs', comments: '/comments?recent=3', mentionHistory: '/comments?recent=100',
}
const identityOverrides = [
  'MULTICA_TOKEN', 'MULTICA_SERVER_URL', 'MULTICA_WORKSPACE_ID', 'MULTICA_PROFILE',
  'MULTICA_AGENT_ID', 'MULTICA_TASK_ID', 'MULTICA_TASK_CONFIG_ROOT', 'MULTICA_DAEMON_PORT',
]
export type Resource = keyof typeof suffixes
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** The personal account read from the CLI configuration: server base URL, workspace and token. Never log the token. */
export interface MulticaAccount {
  base: string
  workspaceId: string
  token: string
  /** Stable key of (server, workspace, token); separates data when the account changes. */
  partition: string
}

export type AccountProbe =
  | { ok: true; account: MulticaAccount }
  | { ok: false; reason: 'identity-override' | 'missing' | 'invalid' }

/** Reads only the default personal profile. A missing file, an invalid file and an identity override are told apart for preflight. */
export async function probeAccount(path: string, env: NodeJS.ProcessEnv = process.env): Promise<AccountProbe> {
  // The CLI can be switched to another identity or server through the environment. A dispatch then cannot be attributed to the default account.
  if (identityOverrides.some(key => env[key])) return { ok: false, reason: 'identity-override' }
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > 256 * 1024 || (info.mode & 0o022) || (process.getuid && info.uid !== process.getuid())) return { ok: false, reason: 'invalid' }
      const raw: unknown = JSON.parse(await file.readFile('utf8'))
      if (!object(raw)) return { ok: false, reason: 'invalid' }
      const { server_url, workspace_id: workspaceId, token } = raw
      if (typeof token !== 'string' || !/^mul_[A-Za-z0-9._~-]{1,512}$/.test(token)
          || typeof workspaceId !== 'string' || !uuid.test(workspaceId)
          || typeof server_url !== 'string' || !/^(https?|wss?):\/\//.test(server_url) || /[?#\s\\]/.test(server_url)) return { ok: false, reason: 'invalid' }
      const url = new URL(server_url)
      if (url.username || url.password) return { ok: false, reason: 'invalid' }
      url.protocol = url.protocol.replace(/^ws/, 'http')
      if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return { ok: false, reason: 'invalid' }
      // Same normalization as the CLI NormalizeServerBaseURL: a ws(s)://host/ws personal configuration is accepted.
      if (url.pathname === '/ws') url.pathname = '/'
      const base = url.href.replace(/\/+$/, '')
      const partition = createHash('sha256').update(JSON.stringify(['vega/multica/v1', base, workspaceId, token])).digest('hex')
      return { ok: true, account: { base, workspaceId, token, partition } }
    } finally { await file.close() }
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'invalid' }
  }
}

async function binding(path: string) {
  const probe = await probeAccount(path)
  return probe.ok ? probe.account : undefined
}

async function readJson(response: Response, limit: number): Promise<unknown> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('Multica response unavailable')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  // Count the actual bytes after automatic decompression; exiting the loop early cancels the underlying read.
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new Error('Multica response too large')
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}

function matches(data: unknown, resource: Resource, id: string, workspaceId: string): boolean {
  if (resource === 'issue') return object(data) && data.id === id && data.workspace_id === workspaceId
  const comment = resource === 'comments' || resource === 'mentionHistory'
  return Array.isArray(data) && data.every(row => object(row) && row.issue_id === id
    && (row.workspace_id === workspaceId || (comment && row.workspace_id === undefined)))
}

/** Reads only the local default personal profile; does not connect when the configuration is missing or the identity mismatches, and never borrows hosted task credentials. */
export async function multicaClient(path = join(homedir(), '.multica', 'config.json')): Promise<MulticaClient | undefined> {
  const account = await binding(path)
  if (!account) return
  const { base, workspaceId, partition, token } = account
  const current = async () => (await binding(path))?.partition === partition
  let memberId: string | undefined
  const awaitingIdentity = new Set<(id: string) => void>()

  async function get(route: string, signal: AbortSignal, limit = maxResponse) {
    try {
      if (signal.aborted || !await current()) throw new Error()
      const response = await fetch(base + route, {
        method: 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        headers: { Authorization: 'Bearer ' + token, 'X-Workspace-ID': workspaceId, 'X-Client-Capabilities': 'stable_attachment_urls' },
      })
      // A rejected token has a definite meaning for preflight; pass only the error code, not the response body.
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel()
        throw Object.assign(new Error('Multica login state invalid'), { code: 'MULTICA_UNAUTHENTICATED' })
      }
      // When the dispatch activity is truncated, uniqueness cannot be proven. Truncating comments only does not affect activity verification.
      if (route.endsWith('/timeline') && response.headers.get('X-Timeline-Truncated')?.includes('activity')) {
        await response.body?.cancel()
        return
      }
      const data = await readJson(response, limit)
      if (!await current() || signal.aborted) throw new Error()
      return data
    } catch (error) {
      // Underlying network errors and JSON parse errors may contain addresses or bodies; they must not leak into host logs.
      if ((error as { code?: string })?.code === 'MULTICA_UNAUTHENTICATED') throw error
      throw new Error('Multica read failed or the configuration changed')
    }
  }

  async function read(resource: Resource, id: string, signal: AbortSignal) {
    if (!uuid.test(id)) throw new Error('Multica issue id invalid')
    const data = await get('/api/issues/' + id + suffixes[resource], signal)
    if (!matches(data, resource, id, workspaceId)) throw new Error('Multica issue belongs to another workspace')
    return data
  }

  async function member(signal: AbortSignal) {
    const me = await get('/api/me', signal)
    if (!object(me) || !validId(me.id) || (memberId && me.id !== memberId)) {
      throw new Error('Multica own identity invalid or changed')
    }
    memberId = me.id
    for (const flush of awaitingIdentity) flush(memberId)
    awaitingIdentity.clear()
    return memberId
  }

  /** Verifies only the issue and assignee explicitly named in the command; multiple reassignments within the time window, or later ownership changes, are never registered automatically. */
  async function verifyAssignment(id: string, assigneeId: string, since: number, until: number, signal: AbortSignal) {
    if (!validId(id) || !validId(assigneeId) || !Number.isSafeInteger(since) || !Number.isSafeInteger(until) ||
        since <= 0 || until < since || until - since > 120_000 || signal.aborted) return
    const me = await member(signal)
    const issue = await read('issue', id, signal).catch(() => undefined)
    if (!object(issue) || issue.assignee_id !== assigneeId ||
        (issue.assignee_type !== 'agent' && issue.assignee_type !== 'squad') ||
        typeof issue.identifier !== 'string' || !/^[a-z][a-z0-9]{0,31}-[1-9][0-9]{0,9}$/i.test(issue.identifier) ||
        !activeStatus(issue.status) || (issue.status_category !== undefined && !activeStatus(issue.status_category))) return
    // The timeline id is an activity ID. The issue is pinned by the personal-workspace read-back above and the same /issues/<id> route.
    const timeline = await get('/api/issues/' + id + '/timeline', signal)
    if (!Array.isArray(timeline)) return
    let updatedAt: number | undefined
    for (const row of timeline) {
      if (!object(row) || (row.issue_id !== undefined && row.issue_id !== id) ||
          (row.workspace_id !== undefined && row.workspace_id !== workspaceId)) return
      if (row.type !== 'activity' || row.action !== 'assignee_changed') continue
      const at = timestamp(row.created_at)
      if (!Number.isFinite(at)) return
      if (at < since) continue
      if (at > until || updatedAt !== undefined || !validId(row.id) || row.actor_type !== 'member' ||
          row.actor_id !== me || !object(row.details) || row.details.to_id !== assigneeId ||
          row.details.to_type !== issue.assignee_type) return
      updatedAt = at
    }
    if (!updatedAt || !(timestamp(issue.updated_at) >= updatedAt)) return
    return { id, workspaceId, assigneeId, assigneeType: issue.assignee_type, identifier: issue.identifier,
      status: issue.status, updatedAt }
  }

  /** Verifies that an existing issue (by UUID or issue number such as TEAM-1828) belongs to the current workspace and was created by the current member or had them join the assignment; used for missed-binding self-healing and explicit re-binding. */
  async function verifyOwnIssue(idOrIdentifier: string, signal: AbortSignal): Promise<MulticaReceipt | undefined> {
    const rawRef = idOrIdentifier.trim()
    if (!rawRef || signal.aborted) return
    const me = await member(signal)
    let targetId: string | undefined = validId(rawRef) ? rawRef : undefined
    if (!targetId) {
      if (!/^[a-z][a-z0-9]{0,31}-[1-9][0-9]{0,9}$/i.test(rawRef)) return
      const upper = rawRef.toUpperCase()
      const searched = await get('/api/issues?search=' + encodeURIComponent(upper), signal).catch(() => undefined)
      const list = Array.isArray(searched) ? searched
        : object(searched) && Array.isArray(searched.items) ? searched.items
        : object(searched) && Array.isArray(searched.issues) ? searched.issues
        : []
      const hit = list.find(item => object(item) && item.workspace_id === workspaceId &&
        typeof item.identifier === 'string' && item.identifier.toUpperCase() === upper && validId(item.id))
      if (object(hit) && validId(hit.id)) targetId = hit.id
      if (!targetId) {
        const notices = await inbox(signal).catch(() => [])
        const fromInbox = Array.isArray(notices)
          ? notices.find(n => object(n) && validId(n.issue_id) &&
              ((typeof n.issue_identifier === 'string' && n.issue_identifier.toUpperCase() === upper) ||
               (object(n.details) && typeof n.details.issue_identifier === 'string' && n.details.issue_identifier.toUpperCase() === upper)))
          : undefined
        if (object(fromInbox) && validId(fromInbox.issue_id)) targetId = fromInbox.issue_id
      }
    }
    if (!targetId) return
    const issue = await read('issue', targetId, signal).catch(() => undefined)
    if (!object(issue) || !validId(issue.assignee_id) ||
        (issue.assignee_type !== 'agent' && issue.assignee_type !== 'squad') ||
        typeof issue.identifier !== 'string' || !/^[a-z][a-z0-9]{0,31}-[1-9][0-9]{0,9}$/i.test(issue.identifier)) return
    const closedSet = new Set(['done', 'cancelled', 'closed'])
    if (closedSet.has(String(issue.status)) || (issue.status_category !== undefined && closedSet.has(String(issue.status_category)))) return
    const createdByMe = issue.creator_type === 'member' && issue.creator_id === me
    const timeline = await get('/api/issues/' + targetId + '/timeline', signal).catch(() => undefined)
    let myAssignAt: number | undefined
    let touchedByMe = createdByMe
    if (Array.isArray(timeline)) {
      for (const row of timeline) {
        if (!object(row)) continue
        if (row.actor_type === 'member' && row.actor_id === me) {
          touchedByMe = true
          if (row.type === 'activity' && row.action === 'assignee_changed' &&
              object(row.details) && row.details.to_id === issue.assignee_id) {
            const at = timestamp(row.created_at)
            if (Number.isFinite(at)) myAssignAt = myAssignAt === undefined ? at : Math.max(myAssignAt, at)
          }
        }
      }
    }
    if (!touchedByMe) return
    const fallbackAt = timestamp(issue.created_at)
    const since = myAssignAt ?? (Number.isFinite(fallbackAt) ? fallbackAt : timestamp(issue.updated_at))
    if (!Number.isFinite(since) || since <= 0) return
    return {
      id: targetId,
      workspaceId,
      assigneeId: issue.assignee_id,
      assigneeType: issue.assignee_type,
      identifier: issue.identifier,
      status: String(issue.status),
      updatedAt: since,
    }
  }

  /** Reads recent discussion threads only for targeted recovery of an already verified dispatch; the caller must still verify ownership by comment ID. */
  async function mentionHistory(id: string, signal: AbortSignal) {
    if (!validId(id)) throw new Error('Multica issue id invalid')
    const me = await member(signal)
    const rows = await read('mentionHistory', id, signal)
    if (!Array.isArray(rows)) throw new Error('Multica comment list invalid')
    const link = '](mention://member/' + me.toLowerCase() + ')'
    return rows.filter(row => object(row) && validId(row.id) && row.deleted_at == null &&
      typeof row.content === 'string' && row.content.toLowerCase().includes(link))
  }

  async function inbox(signal: AbortSignal) {
    const me = await member(signal)
    const rows = await get('/api/inbox', signal, maxInbox)
    if (!Array.isArray(rows)) throw new Error('Multica notification list invalid')
    // Read rows still participate in issue grouping, so old notifications of read issues are not woken up by mistake.
    return rows.filter(item => object(item) && item.workspace_id === workspaceId &&
      item.recipient_type === 'member' && item.recipient_id === me && item.archived === false)
  }

  async function subscribe(signal: AbortSignal, onFrame: (raw: unknown) => void, onReady: () => void) {
    if (!await current()) throw new Error('Multica configuration changed')
    if (signal.aborted) return
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(base.replace(/^http/, 'ws') + '/ws?workspace_id=' + workspaceId)
      let authSent = false, ready = false, closed = false
      // At startup the subscription may be ready before /api/me. Buffer only the recipient and notification ID, capped like the activity list.
      const early: { recipient: string; noticeId: string }[] = []
      const flush = (id: string) => {
        try {
          for (const { recipient, noticeId } of early) {
            if (closed) break
            if (recipient === id) onFrame({ type: 'inbox:new', noticeId })
          }
        } catch { finish(true) }
        early.length = 0
      }
      const timeout = setTimeout(() => finish(true), 10_000)
      const abort = () => finish(false)
      function finish(failed: boolean) {
        if (closed) return
        closed = true
        awaitingIdentity.delete(flush)
        early.length = 0
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        socket.close()
        if (failed) reject(new Error('Multica event connection interrupted'))
        else resolve()
      }
      signal.addEventListener('abort', abort, { once: true })
      socket.onerror = () => finish(true)
      socket.onclose = () => finish(!ready)
      socket.onopen = async () => {
        // The connection upgrade can take seconds. Re-check once before sending the first frame, so stale credentials are not used after an account switch.
        if (!await current()) return finish(true)
        if (closed) return
        try {
          socket.send(JSON.stringify({ type: 'auth', payload: { token } }))
          authSent = true
        } catch { finish(true) }
      }
      socket.onmessage = ({ data }) => {
        if (closed || typeof data !== 'string' || data.length > maxResponse) return
        let frame: unknown
        try { frame = JSON.parse(data) } catch { return }
        if (!object(frame)) return
        try {
          if (!ready) {
            if (!authSent || frame.type !== 'auth_ack') return finish(true)
            ready = true
            clearTimeout(timeout)
            onReady()
          } else if (typeof frame.type === 'string' && /^(issue:updated|task:completed|task:failed|task:cancelled)$/.test(frame.type)) {
            onFrame(frame)
          } else if (typeof frame.type === 'string' && inboxEvents.has(frame.type)) {
            const payload = frame.payload
            const item = object(payload) ? payload.item : undefined
            const recipient = memberId ?? (object(item) ? item.recipient_id : undefined)
            if ([frame, payload, item].some(v => object(v) && (
              (v.workspace_id !== undefined && v.workspace_id !== workspaceId) ||
              (v.recipient_type !== undefined && v.recipient_type !== 'member') ||
              (recipient && v.recipient_id !== undefined && v.recipient_id !== recipient)
            ))) return
            // Only the notification ID identifies the row to read back. Legacy frames can still trigger a refresh; the body and issue number are always verified via the API.
            if (frame.type === 'inbox:new' && object(item) && item.workspace_id === workspaceId &&
                item.recipient_type === 'member' && validId(item.recipient_id) && validId(item.id)) {
              const noticeId = item.id.toLowerCase()
              if (memberId) return onFrame({ type: frame.type, noticeId })
              if (early.length < 2000) {
                early.push({ recipient: item.recipient_id, noticeId })
                awaitingIdentity.add(flush)
                return
              }
            }
            onFrame({ type: frame.type })
          }
        } catch { finish(true) }
      }
    })
  }

  return {
    workspaceId, partition, current, subscribe, inbox, mentionHistory, verifyAssignment, verifyOwnIssue, me: (s) => member(s),
    issue: (id, s) => read('issue', id, s),
    runs: (id, s) => read('runs', id, s),
    comments: (id, s) => read('comments', id, s),
  }
}
