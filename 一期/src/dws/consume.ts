import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Incoming, Profile, Rule, Scope, Status } from '../types.js'
import { dwsEnv } from './environment.js'
import { eventMessage, validId } from './messages.js'

const defaultKeys: Record<Rule, string> = {
  direct: 'user_im_message_receive_o2o_all',
  mention: 'user_im_message_receive_at',
  group: 'user_im_message_receive_group'
}

interface Plan {
  rules: Rule[]
  groupId?: string
  peerId?: string
}

export function plans(scope: Scope, peerId?: string): Plan[] {
  if (peerId !== undefined) {
    if (!validId(peerId)) throw new Error('INVALID')
    if (scope.directMessages !== true || scope.mentions !== false || scope.selectedGroupIds.length) {
      throw new Error('SCOPE')
    }
    return [{ rules: ['direct'], peerId }]
  }
  const rules: Rule[] = []
  if (scope.mentions) rules.push('mention')
  if (scope.directMessages) rules.push('direct')
  const result: Plan[] = rules.length ? [{ rules }] : []
  for (const groupId of new Set(scope.selectedGroupIds)) {
    if (!validId(groupId)) throw new Error('INVALID')
    result.push({ rules: ['group'], groupId })
  }
  return result
}

// Delimit bytes, not strings. Never retain a partial oversize line, even if
// the producer never sends the next newline.
export function frames(onLine: (line: string) => void, onBad: () => void, max = 1024 * 1024) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let parts: Buffer[] = [], size = 0, skip = false
  return (chunk: Buffer) => {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      if (!skip) {
        size += end - start
        if (size > max) {
          skip = true
          parts = []
          onBad()
        } else if (end !== start) parts.push(chunk.subarray(start, end))
      }
      if (newline < 0) break
      if (!skip && size) {
        let line: string | undefined
        try { line = decoder.decode(Buffer.concat(parts, size)) } catch { onBad() }
        if (line) onLine(line.trimEnd())
      }
      parts = []
      size = 0
      skip = false
      start = end + 1
    }
  }
}

interface Failure {
  code: string
  ready: boolean
  retryable?: boolean
  after: number
}

function failureInfo(line: string, state: Failure) {
  if (/terminal_hold|in_flight|retryable["']?[ :=]+"?false/i.test(line)) state.retryable = false
  if (/retryable["']?[ :=]+"?true/i.test(line)) state.retryable ??= true
  if (/unauthorized|login.required|invalid.token|not.logged.in|token.expired|未登录|登录已过期/i.test(line)) {
    state.retryable = false
    state.code = 'AUTH'
  }
  const seconds = line.match(/retry_after_seconds["']?[ :=]+"?(\d+(?:\.\d+)?)/i)
  const next = line.match(/next_retry_at["']?[ :=]+"?([\dTZ:.+-]+)/i)
  if (seconds) state.after = Math.max(state.after, Date.now() + Number(seconds[1]) * 1000)
  if (next) {
    const value = next[1]
    const ms = /^\d+$/.test(value)
      ? Number(value) * (value.length <= 10 ? 1000 : 1) : Date.parse(value)
    if (Number.isFinite(ms)) state.after = Math.max(state.after, ms)
    else state.retryable = false
  }
  if (!state.after && /cooldown|next_retry_at|retry_after_seconds/.test(line)) state.retryable = false
}

export interface StreamOptions {
  binary: string
  profile: Profile
  signal: AbortSignal
  onEvent: (message: Incoming) => void
  onStatus: (status: Status) => void
}

function consume(plan: Plan, opts: StreamOptions): Promise<Failure> {
  const { binary, profile, signal, onEvent, onStatus } = opts
  const { groupId, rules, peerId } = plan
  const keys = peerId ? { ...defaultKeys, direct:'user_im_message_receive_o2o' } : defaultKeys
  const args = ['event', 'consume', ...rules.map(r => keys[r])]
  if (groupId) args.push('--group', groupId)
  if (peerId) args.push('--open-dingtalk-id', peerId)
  args.push('--flatten', '--profile', profile.profile, '--format', 'ndjson')
  const status = (state: string, code?: string) => onStatus({ state, code, groupId })
  return new Promise((resolve) => {
    const child = spawn(binary, args, { shell: false, stdio: 'pipe', env: dwsEnv() })
    const result: Failure = { code: 'OFFLINE', ready: false, after: 0 }
    const subscriptions = new Map<string, string>()
    const pending: string[] = []
    let pendingBytes = 0
    let stopping = false
    function stop() {
      if (stopping) return
      stopping = true
      // DWS owns its personal subscription. Never stop a shared bus.
      child.stdin.end()
      child.kill('SIGTERM')
    }
    const startup = setTimeout(stop, 45_000)
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    const skip = () => { if (!stopping) status('skipped', 'INVALID') }
    const dispatch = (line: string) => {
      if (stopping || signal.aborted) return
      let row
      try { row = JSON.parse(line) } catch { return skip() }
      const rule = rules.find(r => keys[r] === row?.type)
      if (!rule || !subscriptions.has(row.type) || groupId && row.conversation_id !== groupId ||
          row.subscribe_id && row.subscribe_id !== subscriptions.get(row.type)) {
        return status('skipped', 'SCOPE')
      }
      const item = eventMessage(profile, row, rule)
      if (item && (!peerId || item.peerId === peerId)) onEvent(item)
      else status('skipped', 'SCOPE')
    }
    child.stdout.on('data', frames(line => {
      if (stopping) return
      if (result.ready) return dispatch(line)
      // stdout and stderr are independent pipes; data may beat its ready line.
      const bytes = Buffer.byteLength(line)
      if (pending.length >= 100 || pendingBytes + bytes > 8 * 1024 * 1024) return status('skipped', 'LIMIT')
      pending.push(line)
      pendingBytes += bytes
    }, skip))
    child.stderr.on('data', frames(line => {
      failureInfo(line, result)
      if (stopping) return
      const marker = line.match(/^\[event\]\s+(ready|subscription stopped|subscription)\s+/)
      if (!marker) return
      const key = line.match(/(?:^|\s)event_key=(\S+)/)?.[1]
      const sub = line.match(/(?:^|\s)subscribe_id=(\S+)/)?.[1]
      // RunMany keeps the other channel alive when a subscription is stopped
      // externally. Never re-create a stopped subscription on reconnect.
      if (marker[1] === 'subscription stopped') {
        if (result.ready && key && sub && subscriptions.get(key) === sub) {
          subscriptions.delete(key)
          result.retryable = false
          if (subscriptions.size) status('partial')
          else stop()
        }
        return
      }
      if (result.ready) return
      if (key && sub && rules.some(rule => keys[rule] === key)) subscriptions.set(key, sub)
      if (marker[1] !== 'ready') return
      const ok = rules.length === 1
        ? key === keys[rules[0]]
        : Number(line.match(/\bevent_count=(\d+)\b/)?.[1]) === rules.length
      if (!ok || subscriptions.size !== rules.length) {
        result.code = 'UNSUPPORTED'
        result.retryable = false
        return stop()
      }
      clearTimeout(startup)
      result.ready = true
      status('ready')
      for (const line of pending.splice(0)) dispatch(line)
    }, () => { result.retryable = false }, 64 * 1024))
    child.stdin.on('error', () => {})
    child.stdout.on('error', stop)
    child.stderr.on('error', stop)
    child.on('error', () => {
      result.retryable = false
      result.code = 'UNSUPPORTED'
    })
    child.on('close', () => {
      clearTimeout(startup)
      signal.removeEventListener('abort', stop)
      resolve(result)
    })
  })
}

export async function supervise(plan: Plan, opts: StreamOptions) {
  const { signal, onStatus } = opts
  let starts = 0, exits = 0, maxRetries = 2
  const emit = (state: string, code?: string) => onStatus({ state, groupId: plan.groupId, code })
  while (!signal.aborted) {
    emit('starting')
    let failure: Failure
    try { failure = await consume(plan, opts) }
    catch { return emit('failed', 'UNSUPPORTED') }
    if (signal.aborted) break
    if (failure.ready) exits++
    else {
      starts++
      // An unknown failure reduces the same logical subscription's budget;
      // replacing the process must not reset it on the following attempt.
      if (failure.retryable === undefined) maxRetries = 1
    }
    const retry = failure.ready
      ? failure.retryable === true && exits < 5
      : failure.retryable !== false && starts <= maxRetries
    const delay = Math.max(failure.after - Date.now(), 1000 * 2 ** (starts + exits - 1))
    if (!retry || delay > 2_147_483_647) return emit('failed', failure.code)
    emit('retrying', failure.code)
    await sleep(delay, undefined, { signal }).catch(() => {})
  }
  emit('stopped')
}

/** 本轮新增的群单独持有终止信号。固定范围只读，关闭整个监听时二者一起退出。 */
export class TemporaryGroups {
  private jobs = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private pending = Promise.resolve()

  constructor(private opts: StreamOptions, private fixed: ReadonlySet<string>) {}

  async sync(ids: string[]) {
    if (!Array.isArray(ids) || !ids.every(validId)) throw new Error('INVALID')
    const next = new Set(ids.filter(id => !this.fixed.has(id)))
    // 并发的移除和加回必须串行，不能让新旧进程同时占用一个订阅。
    const change = this.pending.then(async () => {
      const closing: Promise<void>[] = []
      for (const [id, job] of this.jobs) {
        if (next.has(id)) continue
        job.controller.abort()
        this.jobs.delete(id)
        closing.push(job.done)
      }
      await Promise.all(closing)
      if (this.opts.signal.aborted) return
      for (const groupId of next) {
        if (this.jobs.has(groupId)) continue
        const controller = new AbortController()
        const signal = AbortSignal.any([this.opts.signal, controller.signal])
        const done = supervise({ rules:['group'], groupId }, { ...this.opts, signal })
        this.jobs.set(groupId, { controller, done })
      }
    })
    this.pending = change.catch(() => {})
    await change
  }

  async stopped() {
    await this.pending
    await Promise.all([...this.jobs.values()].map(job => job.done))
  }
}
