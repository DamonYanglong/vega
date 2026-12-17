import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Feed, Group, Incoming, MessageKey, Outgoing, Profile, Reading, Rule, Scope, Sent, Status } from './types.js'
import { plans, supervise, TemporaryGroups, type StreamOptions } from './dws/consume.js'
import { dwsEnv } from './dws/environment.js'
import { outbound, readContext, readMessage, recentGroup, recoverMessage, row, sentMessage, validId } from './dws/messages.js'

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
  private active?: {
    controller: AbortController; profile: string; peerId?: string; authFailed: () => void
    directMessages: boolean; mentions: boolean
    fixed: ReadonlySet<string>; temporary?: TemporaryGroups
  }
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

  private async query(args: string[], profile?: Profile, signal?: AbortSignal, retries = 1) {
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
          if (attempt >= retries) throw new Error('OFFLINE')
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

  // 姓名只用于检索，必须按同一组织的用户 ID 精确消歧。
  private async openId(profile: Profile, userId: string, name: unknown, signal?: AbortSignal) {
    if (typeof name !== 'string' || !name.trim() || name.startsWith('-') ||
        name.length > 200 || /[\p{Cc}\p{Cf}]/u.test(name)) return
    const users = (await this.query(['contact','user','search','--query',name],profile,signal)).result
    const matches = Array.isArray(users) ? users.filter(u => row(u) && u.userId === userId) : []
    if (matches.length === 1 && validId(matches[0].openDingTalkId)) return matches[0].openDingTalkId as string
  }

  private async author(account: string, signal?: AbortSignal) {
    const accounts=(await this.query(['profile','list'],undefined,signal)).profiles
    if (!Array.isArray(accounts)) throw new Error('AUTH')
    const matches=accounts.filter(p=>row(p) && p.profile===account)
    const profile=parseProfiles({profiles:matches})[0]
    if (!profile || matches.length!==1) throw new Error('AUTH')
    const selfId=await this.openId(profile,profile.userId,matches[0].userName,signal)
    if (!selfId) throw new Error('AUTH')
    return { profile, selfId }
  }

  // 从本人账号和指定对端的最近消息验证出站锚点，不接受异步发送任务号。
  async confirmOutbound(account: string, peerId: string, messageId: string, topics: string[]) {
    if (!validId(account) || !validId(peerId) || !validId(messageId)) throw new Error('INVALID')
    const {profile,selfId} = await this.author(account)
    const page=await this.query(['chat','message','list','--open-dingtalk-id',peerId,
      '--direction','older','--limit','1'],profile,undefined,0)
    return {corpId:profile.corpId,userId:profile.userId,peerId,topics,
      ...outbound(page,peerId,selfId,messageId,topics)}
  }

  private async sentStatus(profile: Profile, taskId: string, signal?: AbortSignal) {
    for (let attempt=0; attempt<3; attempt++) {
      if (attempt) await sleep(250 * attempt, undefined, {signal})
      const response=await this.query(['chat','message','query-send-status','--open-task-id',taskId],profile,signal,0)
      const status=response.result
      if (response.success !== true || !row(status) ||
          status.openTaskId !== undefined && status.openTaskId !== taskId) break
      if (status.sendStatus === 'SUCCESS' && validId(status.openMessageId) && status.openMessageId !== taskId &&
          validId(status.openConversationId)) return status
      if (status.sendStatus !== 'PENDING' || status.retryable === false) break
    }
    throw new Error('UNVERIFIED')
  }

  async confirmSent(account: Profile, notice: Outgoing): Promise<Sent> {
    const {kind, destination, taskId, startedAt, reply, refSender, refMessageId} = notice
    if (!validId(destination) || !validId(taskId) || !['group','open','user'].includes(kind) ||
        !Number.isSafeInteger(startedAt) || startedAt < 1e12 || startedAt > Date.now()+5000) throw new Error('INVALID')
    let reference
    if (reply === true) {
      if (kind !== 'group' || !validId(refSender) || !validId(refMessageId)) throw new Error('INVALID')
      reference = {messageId:refMessageId, senderId:refSender}
    } else if (refSender !== undefined || refMessageId !== undefined) throw new Error('INVALID')
    const active = this.active
    if (!exact(account) || notice.profile !== undefined && notice.profile !== account.profile ||
        active && active.profile !== account.profile) throw new Error('AUTH')
    if (active?.peerId) throw new Error('SCOPE')
    const signal = active?.controller.signal
    const {profile,selfId} = await this.author(account.profile,signal)
    if (kind === 'user' && destination === profile.userId ||
        kind === 'open' && destination === selfId) throw new Error('MISMATCH')
    const status = await this.sentStatus(profile,taskId,signal)
    if (kind === 'group' && destination !== status.openConversationId) throw new Error('MISMATCH')
    const query = (args:string[]) => this.query(args,profile,signal)
    const conversation = async (flag:string,id:string) => {
      const response = await query(['chat','conversation-info',flag,id])
      const info = row(response.result) && response.result.conversationInfo
      if (response.success !== true || !row(info) || typeof info.singleChat !== 'boolean' ||
          info.openConversationId !== status.openConversationId ||
          info.conversationId !== undefined && info.conversationId !== status.openConversationId) {
        throw new Error('MISMATCH')
      }
      return info
    }
    const sent = await sentMessage(profile,status,selfId,startedAt,query,reference)
    if (kind === 'group') {
      // reply --group 接受单聊会话。只有确认为群时才允许扩展群订阅。
      const info = await conversation('--group',destination)
      if (!info.singleChat) return { ...sent, kind:'group' }
      if (!reference || reference.senderId === selfId ||
          !(await conversation('--open-dingtalk-id',reference.senderId)).singleChat) throw new Error('MISMATCH')
      return { ...sent, kind:'direct', peerId:reference.senderId }
    }
    const flag = kind === 'user' ? '--user' : '--open-dingtalk-id'
    const info = await conversation(flag,destination)
    if (!info.singleChat) throw new Error('MISMATCH')
    const peerId = kind === 'open' ? destination : await this.openId(profile,destination,info.title,signal)
    if (peerId === selfId) throw new Error('MISMATCH')
    // 通讯录不可见时，仍保留已由指定用户 ID 验证的单聊归属，禁止拿姓名代替开放 ID。
    return { ...sent, kind:'direct', ...(peerId ? {peerId} : {peerUserId:destination}) }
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

  async listen(profile: Profile, scope: Scope, onEvent: (item: Incoming) => void,
               onStatus: (s: Status) => void, peerId?: string) {
    const subscriptions = plans(scope, peerId)
    const pinned = { ...profile }
    if (this.active) throw new Error('BUSY')
    const controller = new AbortController()
    const authFailed = () => {
      if (controller.signal.aborted) return
      controller.abort()
      onStatus({ state: 'failed', code: 'AUTH' })
    }
    const fixed = new Set(scope.selectedGroupIds)
    this.active = { controller, profile: pinned.profile, peerId, authFailed, fixed,
      directMessages:scope.directMessages, mentions:scope.mentions }
    try { await this.check(pinned) } catch (e) {
      this.active = undefined
      throw e
    }
    const options: StreamOptions = {
      binary: this.binary, profile: pinned, signal: controller.signal, onEvent,
      onStatus: s => {
        if (s.code === 'AUTH') authFailed()
        else onStatus(s)
      }
    }
    const temporary = this.active.temporary = new TemporaryGroups(options, fixed)
    const jobs = subscriptions.map(plan => supervise(plan, options))
    return async () => {
      controller.abort()
      const stopped = Promise.all([...jobs, temporary.stopped()]).then(() => {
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

  async watchGroups(ids: string[]) {
    const active = this.active
    if (!active?.temporary || active.controller.signal.aborted) throw new Error('NOT_READY')
    if (active.peerId) throw new Error('SCOPE')
    await active.temporary.sync(ids)
  }

  async recent(profile: Profile, group: string) {
    const active = this.active
    if (!active || !active.fixed.has(group) || active.profile !== profile.profile || !validId(group)) throw new Error('SCOPE')
    await this.check(profile)
    const page = await this.query(['chat', 'message', 'list', '--conversation-id', group,
      '--direction', 'older', '--limit', '3'], profile, active.controller.signal)
    return recentGroup(profile,group,page)
  }

  private async lookup<T>(profile: Profile, peerId: string | undefined,
    run: (pinned: Profile, query: (args: string[]) => Promise<Payload>) => Promise<T>, retries = 1) {
    const active = this.active
    const pinned = { ...profile }
    if (!exact(pinned) || active && active.profile !== pinned.profile) throw new Error('AUTH')
    if (active?.peerId && active.peerId !== peerId) throw new Error('SCOPE')
    try {
      return await run(pinned, args => this.query(args, pinned, active?.controller.signal, retries))
    } catch (error) {
      if (error instanceof Error && error.message === 'AUTH') active?.authFailed()
      throw error
    }
  }

  async read(profile: Profile, item: Incoming, history: boolean, reply = false) {
    if (this.active?.peerId && (history || item.rule !== 'direct')) throw new Error('SCOPE')
    if (this.active && history && item.rule === 'group' && !this.active.fixed.has(item.conversationId)) {
      throw new Error('SCOPE')
    }
    return this.lookup(profile, item.peerId, (pinned, query) => readMessage(pinned, item, history, query, reply))
  }

  async context(profile: Profile, item: Incoming): Promise<Reading> {
    const active = this.active
    if (active?.peerId || item.fromRecent || !['direct','mention','group'].includes(item.rule) ||
        item.rule === 'direct' && active && !active.directMessages ||
        item.rule === 'mention' && (!item.quoteId || active && !active.mentions) ||
        item.rule === 'group' && !item.quoteId && !active?.fixed.has(item.conversationId)) throw new Error('SCOPE')
    const anchor = {...item}
    return this.lookup(profile,anchor.peerId,(pinned,query) => readContext(pinned,anchor,query),0)
  }

  async recover(profile: Profile, key: MessageKey, peerId: string, rule: Rule = 'direct') {
    if (this.active?.peerId && rule !== 'direct') throw new Error('SCOPE')
    return this.lookup(profile, peerId, (pinned, query) => recoverMessage(pinned, key, peerId, query, rule), 0)
  }
}
