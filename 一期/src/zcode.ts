import { originMode } from './origin-index.js'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { Host, Operation, Origin, OriginHost, Outcome, Receipt, Target } from './types.js'

type RecordValue = Record<string, unknown>
type Disposable = { dispose(): void }
type MessageCursor = string | number

// Keep the boundary narrow. In particular, there is no method for granting
// permissions to tools or changing the user's current permission mode.
interface Extension {
  extension: { id: string; dataPath: string }
  grants: { request(): Promise<unknown> }
  sessions: {
    readSession(args: { sessionId: string; view: 'summary' } |
      { sessionId: string; view: 'messages'; limit: 12; cursor?: MessageCursor }): Promise<unknown>
    readRows(args: { sessionId: string; limit: 1 }): Promise<unknown>
    onDidChangeInteractions(
      args: { sessionId: string }, listener: (snapshot: unknown) => void,
      onError: (error: unknown) => void
    ): Disposable
    createSession(args: { mode: 'build'; prompt: string }): Promise<unknown>
    sendToSession(args: { session: RecordValue; prompt: string; requestId?: string }): Promise<unknown>
    waitSessions(args: { operations: Operation[]; mode: 'all'; timeoutMs: number }): Promise<unknown>
  }
}

type Failure = 'AUTH' | 'OFFLINE' | 'UNSUPPORTED' | 'STALE'
class HostError extends Error {
  constructor(readonly code: Failure) { super(code) }
}

function fail(code: Failure): never { throw new HostError(code) }

function record(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    value.trim() === value && !/[\x00-\x1f\x7f]/u.test(value)
}
function sessionId(value: unknown): value is string {
  return id(value) && value.length <= 200 && /^(?:sess|session)_[a-zA-Z0-9._-]+$/.test(value)
}

// Only export stable error codes. ZCode errors and reason strings may include
// model output, message bodies, local paths or other host data.
function errorCode(error: unknown): Failure {
  if (error instanceof HostError) return error.code
  switch (record(error) && error.code) {
    case 'not-granted': case 'cancelled': return 'AUTH'
    case 'invalid-input': case 'conflict': return 'STALE'
    case 'not-declared': case 'incompatible': case 'forbidden': return 'UNSUPPORTED'
    default: return 'OFFLINE'
  }
}

async function bounded<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HostError('OFFLINE')), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

const unknown = (): Receipt => ({ admission: 'unknown', delivery: 'unknown' })
const rejected = (reason: string): Receipt => ({ admission: 'rejected', delivery: 'none', reason })

function validPrompt(prompt: string): boolean {
  return typeof prompt === 'string' && !!prompt.trim() && prompt.length <= 1_000_000 && !prompt.includes('\0')
}

/** ZCode 4.2.1 适配器。专用项目和按事项绑定的原会话使用独立入口。 */
export class ZCode implements Host {
  readonly #ctx: Extension
  readonly #host: string
  readonly #workspace: string
  #authorized = false

  constructor(ctx: unknown, private readonly readMs = 20_000, private readonly writeMs = 30000,
              private readonly modeOf: (pin: Origin) => 'build' | 'yolo' | undefined = originMode) {
    const api = ctx as Partial<Extension> | undefined
    if (!api?.sessions || !api.grants || !id(api.extension?.id) ||
        !id(api.extension.dataPath) || !isAbsolute(api.extension.dataPath)) fail('UNSUPPORTED')
    this.#ctx = api as Extension
    this.#workspace = join(api.extension.dataPath, 'workspace')
    const identity = JSON.stringify([api.extension.id, this.#workspace])
    this.#host = 'zcode:' + createHash('sha256').update(identity).digest('hex')
  }

  async grant(): Promise<boolean> {
    this.#authorized = false
    try {
      const reply = await bounded(this.#ctx.grants.request(), 60_000)
      this.#authorized = record(reply) && Array.isArray(reply.granted) && reply.granted.includes('sessions.write')
      return this.#authorized
    } catch (error) {
      if (errorCode(error) === 'AUTH') return false
      fail(errorCode(error))
    }
  }

  // Avoid reopening the grant dialog on background events. The host still
  // enforces the grant on every API call, including the final write.
  authorized() { return this.#authorized }

  #checkAccess(): void {
    if (!this.#authorized) fail('AUTH')
    const api = this.#ctx.sessions
    if (typeof api.readSession !== 'function' || typeof api.readRows !== 'function' ||
        typeof api.sendToSession !== 'function' || typeof api.waitSessions !== 'function') fail('UNSUPPORTED')
  }

  #check(target?: Target): void {
    this.#checkAccess()
    const api = this.#ctx.sessions
    if (typeof api.onDidChangeInteractions !== 'function' || typeof api.createSession !== 'function') {
      fail('UNSUPPORTED')
    }
    if (target && (target.host !== this.#host || target.workspace !== this.#workspace ||
        (target.sessionId === undefined ? target.projectId !== 'plugin:own' :
          !sessionId(target.sessionId) || !id(target.projectId) || target.projectId === 'plugin:own'))) fail('STALE')
    // ZCode creates this directory on first use. Never follow a replacement link.
    const existing = lstatSync(this.#workspace, { throwIfNoEntry: false })
    if (existing && !existing.isDirectory()) fail('UNSUPPORTED')
  }

  #reference(value: unknown, expectedId?: string, workspace = this.#workspace): Target {
    if (!record(value) || !sessionId(value.sessionId) ||
        (expectedId !== undefined && value.sessionId !== expectedId)) fail('STALE')
    const project = value.project
    if (value.kind !== 'app' || value.sourceServerId !== 'local' || value.workspacePath !== workspace ||
        !record(project) || project.kind !== 'app' || project.sourceServerId !== 'local' ||
        !id(project.projectId) || project.projectId === 'plugin:own') fail('UNSUPPORTED')
    return { host: this.#host, workspace, projectId: project.projectId, sessionId: value.sessionId }
  }

  async #lookup(sid: string, workspace = this.#workspace) {
    if (!sessionId(sid)) fail('STALE')
    const reply = await this.#ctx.sessions.readSession({ sessionId: sid, view: 'summary' })
    if (!record(reply) || reply.view !== 'summary' || !record(reply.summary)) fail('UNSUPPORTED')
    const { session, archived, availableActions } = reply.summary
    if (!record(session) || archived === true) fail('STALE')
    if (!Array.isArray(availableActions) || !availableActions.includes('sendToSession')) fail('UNSUPPORTED')
    return { target: this.#reference(session, sid, workspace), session, summary: reply.summary }
  }

  async target(sid?: string): Promise<Target> {
    try {
      this.#check()
      // Omitting the project at creation selects the extension's own project.
      // Its real project ID is assigned by the host and returned in the receipt.
      if (sid === undefined) return { host: this.#host, workspace: this.#workspace, projectId: 'plugin:own' }
      return (await bounded(this.#lookup(sid), this.readMs)).target
    } catch (error) {
      const code = errorCode(error)
      if (code === 'AUTH') this.#authorized = false
      fail(code)
    }
  }

  async #prepare(target: Target): Promise<RecordValue | undefined> {
    let subscription: Disposable | undefined
    try {
      this.#check(target)
      const sid = target.sessionId
      if (sid === undefined) return undefined
      const deadline = Date.now() + this.readMs
      const current = await bounded(this.#lookup(sid), this.readMs)
      if (current.target.projectId !== target.projectId) fail('STALE')
      // History is readable before the session runtime has been loaded.
      const api = this.#ctx.sessions
      const rows = await bounded(api.readRows({ sessionId: sid, limit: 1 }), deadline - Date.now())
      if (!record(rows) || !Array.isArray(rows.rows) || rows.rows.length > 1) fail('UNSUPPORTED')
      // Only plugin-owned sessions expose this snapshot. "guarded" is
      // autonomous, not ask-before-changes. Never answer an approval here.
      let mode: unknown
      await bounded(new Promise<void>((resolve, reject) => {
        subscription = api.onDidChangeInteractions({ sessionId: sid }, event => {
          if (record(event) && event.sessionId === sid) {
            mode = event.mode
            resolve()
          }
        }, error => {
          mode = undefined
          reject(error)
        })
      }), deadline - Date.now())
      if (mode !== 'build' || !subscription) fail('UNSUPPORTED')
      this.#check(target)
      return current.session
    } catch (error) {
      const code = errorCode(error)
      if (code === 'AUTH') this.#authorized = false
      fail(code)
    } finally {
      try { subscription?.dispose() } catch { fail('OFFLINE') }
    }
  }

  async prepare(target: Target): Promise<void> {
    await this.#prepare({ ...target })
  }

  /** 绑定已核实的本地原会话和预期模式。缺失或失配均不创建会话，也不改变其权限。 */
  origin({ workspace, projectId, sessionId: sid }: Origin, mode: 'build' | 'yolo' = 'build'): OriginHost {
    if ((mode !== 'build' && mode !== 'yolo') || !sessionId(sid) || !id(projectId) || projectId === 'plugin:own' || !id(workspace) ||
        !isAbsolute(workspace) || resolve(workspace) !== workspace || workspace === this.#workspace) fail('STALE')
    const target = { host: this.#host, workspace, projectId, sessionId: sid }
    const check = (deadline = Infinity) => {
      this.#checkAccess()
      if (!lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory() || this.modeOf(target) !== mode) fail('STALE')
      // 同步索引读取也可能用完预算，不能依赖下一轮事件循环上的超时回调。
      if (Date.now() >= deadline) fail('OFFLINE')
    }
    const lookup = async (deadline: number) => {
      check(deadline)
      const current = await bounded(this.#lookup(sid, workspace), deadline - Date.now())
      check(deadline)
      const { status, executionId, archived } = current.summary
      if (current.target.projectId !== projectId || archived !== false) fail('STALE')
      if (status === 'running' || status === 'needs_attention' || executionId !== undefined) return undefined
      if (status !== 'idle') fail('UNSUPPORTED')
      return current.session
    }
    const prepare = async (deadline = Date.now() + this.readMs) => {
      try {
        if (!await lookup(deadline)) return undefined
        // 先辨认目标，再唤醒冷会话。读行可能改变宿主观察到的运行状态。
        const rows = await bounded(this.#ctx.sessions.readRows({ sessionId: sid, limit: 1 }), deadline - Date.now())
        if (!record(rows) || !Array.isArray(rows.rows) || rows.rows.length !== 1) fail('UNSUPPORTED')
        return await lookup(deadline)
      } catch (error) {
        const code = errorCode(error)
        if (code === 'AUTH') this.#authorized = false
        fail(code)
      }
    }
    return {
      ready: async () => !!await prepare(),
      send: async (prompt, requestId, active) => {
        if (!validPrompt(prompt) || !id(requestId)) return rejected('REJECTED')
        try {
          const deadline = Date.now() + this.readMs
          const session = await prepare(deadline)
          if (!session) return rejected('BUSY')
          if (active() !== true) return rejected('STALE')
          check(deadline)
          return this.#dispatch(target, () => this.#ctx.sessions.sendToSession({ session, prompt, requestId }), requestId)
        } catch (error) {
          return rejected(errorCode(error))
        }
      },
      wait: operation => this.#waitFor(target, operation, check)
    }
  }

  #matches(target: Target, operation: unknown): operation is Operation {
    if (!record(operation) || !id(operation.commandId) || operation.sessionId !== target.sessionId ||
        !sessionId(target.sessionId)) return false
    return this.#reference(operation.session, target.sessionId, target.workspace).projectId === target.projectId
  }

  #receipt(raw: unknown, target: Target): Receipt {
    if (!record(raw)) return unknown()
    const creating = target.sessionId === undefined
    const admission = creating ? raw.firstInput : raw.admission
    const delivery = raw.delivery
    if (creating && raw.creation !== 'created') {
      return raw.creation === 'rejected' && admission === 'rejected' && delivery === 'none' &&
        raw.session === undefined ? rejected('REJECTED') : unknown()
    }
    const ref = this.#reference(raw.session, target.sessionId, target.workspace)
    if (!creating && ref.projectId !== target.projectId) return unknown()
    const result: Receipt = {
      ...unknown(), sessionId: ref.sessionId, projectId: ref.projectId, created: creating
    }
    if (id(raw.requestId)) result.requestId = raw.requestId
    if (raw.operation !== undefined) {
      if (!this.#matches(ref, raw.operation)) return unknown()
      result.operation = raw.operation
    }
    if (admission === 'accepted' && (delivery === 'start_now' || delivery === 'queued' || delivery === 'unknown')) {
      return { ...result, admission, delivery }
    }
    if (admission === 'rejected' && delivery === 'none') {
      const reason = raw.reason === 'proto.sessionNotFound' ? raw.reason : 'REJECTED'
      return { ...result, admission, delivery, reason }
    }
    return result
  }

  async send(input: Target, prompt: string, active?: () => boolean): Promise<Receipt> {
    const target = { ...input }
    if (!validPrompt(prompt)) return rejected('REJECTED')
    let session: RecordValue | undefined
    try {
      // Check again at dispatch. A successful preview is not a permission token.
      session = await this.#prepare(target)
      if (active && !active()) return rejected('STALE')
    } catch (error) {
      return rejected(errorCode(error))
    }
    const api = this.#ctx.sessions
    return this.#dispatch(target, () => session
      ? api.sendToSession({ session, prompt })
      : api.createSession({ mode: 'build', prompt }))
  }

  async #dispatch(target: Target, submit: () => Promise<unknown>, requestId?: string): Promise<Receipt> {
    try {
      const receipt = this.#receipt(await bounded(submit(), this.writeMs), target)
      if (requestId !== undefined &&
          (receipt.requestId !== requestId || (receipt.admission === 'accepted' && !receipt.operation))) return unknown()
      return receipt
    } catch (error) {
      // 宿主完成写入后也会复核授权。原会话续接一旦发起，撤权异常无法证明未投递。
      if (record(error) && error.code === 'not-granted') {
        this.#authorized = false
        return requestId === undefined ? rejected('AUTH') : unknown()
      }
      // A failed transport or malformed reply does not establish non-delivery.
      return unknown()
    }
  }

  // 宿主按从旧到新分页。仅保留最近一条用户输入的比较结果，绝不因回读失败重发。
  async matchesInput(input: Target, prompt: string): Promise<boolean> {
    const target = { ...input }
    try {
      this.#check(target)
      const sid = target.sessionId
      if (!sid || !prompt) return false
      const deadline = Date.now() + this.readMs
      const current = await bounded(this.#lookup(sid), this.readMs)
      if (current.target.projectId !== target.projectId) return false
      let matches = false
      let cursor: MessageCursor | undefined
      const visited = new Set<MessageCursor>()
      while (visited.size < 256) {
        this.#check(target)
        const remaining = deadline - Date.now()
        if (remaining <= 0) return false
        const page = await bounded(this.#ctx.sessions.readSession({
          sessionId: sid, view:'messages', limit:12, ...(cursor === undefined ? {} : {cursor})
        }), remaining)
        if (!record(page) || !Array.isArray(page.messages) || page.messages.length > 12 ||
            this.#reference(page.session, sid).projectId !== target.projectId) return false
        for (const message of page.messages) {
          if (!record(message) || !id(message.role)) return false
          if (message.role === 'user') matches = message.text === prompt
        }
        const next = page.nextCursor
        if (next == null || next === '') return page.hasMore !== true && matches
        if (!id(next) && !(typeof next === 'number' && Number.isSafeInteger(next) && next > 0)) return false
        if (visited.has(next)) return false
        visited.add(next)
        cursor = next
      }
      return false
    } catch (error) {
      if (errorCode(error) === 'AUTH') this.#authorized = false
      return false
    }
  }

  async wait(input: Target, operation: Operation): Promise<Outcome> {
    const target = { ...input }
    return this.#waitFor(target, operation, () => this.#check(target))
  }

  async #waitFor(target: Target, operation: Operation, check: () => void): Promise<Outcome> {
    try {
      check()
      if (!this.#matches(target, operation)) return 'unknown'
      const result = await bounded(this.#ctx.sessions.waitSessions({
        operations: [operation], mode: 'all', timeoutMs: this.writeMs
      }), this.writeMs)
      if (!record(result) || !Array.isArray(result.operations) || result.operations.length !== 1) return 'unknown'
      const item: unknown = result.operations[0]
      if (!record(item) || !this.#matches(target, item.operation) ||
          item.operation.commandId !== operation.commandId) return 'unknown'
      if (item.status === 'failed' || item.status === 'interrupted') return 'failed'
      return result.status === 'completed' && item.status === 'completed' ? 'completed' : 'unknown'
    } catch (error) {
      if (errorCode(error) === 'AUTH') this.#authorized = false
      return 'unknown'
    }
  }
}
