import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import type { Feed, Group, Incoming, Profile, Scope, Status } from './types.js'
import { plans, supervise } from './dws/consume.js'
import { dwsEnv } from './dws/environment.js'
import { readMessage, row, validId } from './dws/messages.js'

function exact(p: Profile) {
  return validId(p.corpId) && validId(p.userId) && !p.corpId.includes(':') && !p.userId.includes(':') &&
    p.profile === p.corpId + ':' + p.userId
}

type Payload = Record<string, unknown>

function parseProfiles(data: Payload) {
  if (data.profiles === null) return []
  if (!Array.isArray(data.profiles)) throw new Error('UNSUPPORTED')
  const profiles: Profile[] = []
  for (const value of data.profiles) {
    if (!row(value)) continue
    const { corpId, userId, profile, userName, corpName, status } = value
    if (!validId(corpId) || !validId(userId) || !validId(profile)) continue
    // DWS may refresh an expired access token on the next business command.
    if (status && status !== 'active' && status !== 'expired') continue
    const name = [corpName, userName].filter(n => typeof n === 'string' && n).join(' · ')
    const item = { corpId, userId, profile, name: name || profile }
    if (exact(item)) profiles.push(item)
  }
  return profiles
}

function parseGroups(data: Payload) {
  const payload = row(data.result) ? data.result : data
  const items = payload.groups ?? payload.items ?? payload.chats
  if (!Array.isArray(items) || payload.success === false) throw new Error('UNSUPPORTED')
  const groups: Group[] = []
  for (const item of items) {
    if (!row(item) || !validId(item.openConversationId)) continue
    const name = item.title ?? item.name ?? item.groupName
    groups.push({ id: item.openConversationId, name: typeof name === 'string' && name ? name : item.openConversationId })
  }
  // im/search_groups can publish a continuation without a hasMore flag.
  const next = payload.hasMore === true || payload.hasMore == null
    ? String(payload.nextCursor ?? '') : undefined
  return { groups, next }
}

export class Dws implements Feed {
  private active?: { controller: AbortController; profile: string; authFailed: () => void }
  private queries = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly binary: string) {
    if (!isAbsolute(binary) || binary.includes('\0')) throw new Error('INVALID')
  }

  private invoke(args: string[], signal?: AbortSignal): Promise<Payload> {
    return new Promise((resolve, reject) => {
      // Never expose child stderr, argv, paths, raw output or execFile errors.
      const fail = (code: string) => reject(new Error(code))
      try {
        execFile(this.binary, [...args, '--format', 'json'], {
          encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, shell: false, env: dwsEnv(),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000)
        }, (err, stdout, stderr) => {
          if (err) {
            if (err.code === 'ENOENT' || err.code === 'EACCES') return fail('UNSUPPORTED')
            if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return fail('LIMIT')
            if (/login.required|invalid.token|token.expired|未登录|登录已过期|unauthorized/i.test(stderr)) return fail('AUTH')
            if (/retryable["']?[ :=]+"?true/i.test(stderr) &&
                !/cooldown|terminal_hold|in_flight|retry_after_seconds|next_retry_at/.test(stderr)) return fail('RETRY')
            return fail('OFFLINE')
          }
          try {
            const obj = JSON.parse(stdout)
            if (!row(obj) || obj.success === false || obj.error) return fail('UNVERIFIED')
            resolve(obj)
          } catch { fail('UNVERIFIED') }
        }).stdin?.end()
      } catch { fail('UNSUPPORTED') }
    })
  }

  private async query(args: string[], profile?: Profile, signal?: AbortSignal) {
    if (profile) {
      if (!exact(profile)) throw new Error('AUTH')
      args.push('--profile', profile.profile)
    }
    if (this.queries >= 4) {
      if (this.queue.length >= 100) throw new Error('BUSY')
      await new Promise<void>(resume => this.queue.push(resume))
    } else this.queries++
    try {
      for (let attempt = 0; ; attempt++) {
        if (signal?.aborted) throw new Error('OFFLINE')
        try { return await this.invoke(args, signal) }
        catch (e) {
          if (!(e instanceof Error) || e.message !== 'RETRY') throw e
          if (attempt > 0) throw new Error('OFFLINE')
        }
      }
    } finally {
      const next = this.queue.shift()
      if (next) next()
      else this.queries--
    }
  }

  async profiles() {
    return parseProfiles(await this.query(['profile', 'list']))
  }

  private async check(profile: Profile) {
    if (!exact(profile) || (await this.profiles()).filter(p => p.profile === profile.profile).length !== 1) {
      throw new Error('AUTH')
    }
  }

  async search(profile: Profile, query: string) {
    const term = query.trim()
    if (!term || term.startsWith('-') || term.length > 200 || /[\p{Cc}\p{Cf}]/u.test(term)) throw new Error('INVALID')
    await this.check(profile)
    const groups = new Map<string, Group>()
    const cursors = new Set<string>()
    let cursor = '0'
    while (cursors.size < 5) {
      cursors.add(cursor)
      const result = parseGroups(await this.query(['chat', 'search', '--query', term, '--limit', '20', '--cursor', cursor], profile))
      for (const group of result.groups) if (!groups.has(group.id)) groups.set(group.id, group)
      if (!result.next || !validId(result.next) || cursors.has(result.next)) break
      cursor = result.next
    }
    return [...groups.values()]
  }

  async listen(profile: Profile, scope: Scope, onEvent: (item: Incoming) => void, onStatus: (s: Status) => void) {
    const subscriptions = plans(scope)
    const pinned = { ...profile }
    if (this.active) throw new Error('BUSY')
    const controller = new AbortController()
    const authFailed = () => {
      if (controller.signal.aborted) return
      controller.abort()
      onStatus({ state: 'failed', code: 'AUTH' })
    }
    this.active = { controller, profile: pinned.profile, authFailed }
    try { await this.check(pinned) } catch (e) {
      this.active = undefined
      throw e
    }
    const jobs = subscriptions.map(plan => supervise(plan, {
      binary: this.binary, profile: pinned, signal: controller.signal, onEvent,
      onStatus: s => {
        if (s.code === 'AUTH') authFailed()
        else onStatus(s)
      }
    }))
    return async () => {
      controller.abort()
      const stopped = Promise.all(jobs).then(() => {
        if (this.active?.controller === controller) this.active = undefined
      })
      // Do not start a replacement consumer before this one has actually
      // stopped. A hung CLI must not block the control loop indefinitely.
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([stopped, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('OFFLINE')), 12_000)
        })])
      } finally { clearTimeout(timer) }
    }
  }

  async read(profile: Profile, item: Incoming, history: boolean) {
    const active = this.active
    const pinned = { ...profile }
    if (!exact(pinned) || active && active.profile !== pinned.profile) throw new Error('AUTH')
    try {
      return await readMessage(pinned, item, history, args => this.query(args, pinned, active?.controller.signal))
    } catch (error) {
      if (error instanceof Error && error.message === 'AUTH') active?.authFailed()
      throw error
    }
  }
}
