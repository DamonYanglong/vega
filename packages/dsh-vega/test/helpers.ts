/**
 * 测试辅助：用内存实现替换 DSH 的 storageDomain / subprocess / sessionController / sessions / credentials，
 * cordis 风格的假 ctx、假 dws 安装器，以及供整个插件装配使用的假宿主。全部为虚构数据。
 */
import assert from 'node:assert/strict'
import { spawn as nodeSpawn } from 'node:child_process'
import { access, chmod, constants, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { GenerateOptions, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessOutcome, SubprocessOutputRead, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { Domain, DomainSpec, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { CredentialKey, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { MulticaClient } from '@vega/connectors/multica'
import { DELEGATION_LINE } from '../src/adapter/ownerTurn.js'
import type { OutboundMessage, Task, TaskInput } from '../src/contract.js'
import type { DotAgentContext, DotHost } from '../src/dot.js'
import type { HostServices, HostSubprocess } from '../src/ports.js'
import type { VegaPluginDependencies } from '../src/plugin.js'

// ---------------------------------------------------------------------------
// storageDomain 假实现：按 spec 的 zod schema 校验写入，行为对齐 dsh-storage-domain 的同步读 / 异步写。
// ---------------------------------------------------------------------------
export class FakeKvTable implements KvTable<string, unknown> {
  private readonly rows = new Map<string, unknown>()

  constructor(private readonly schema: { safeParse(value: unknown): { success: boolean; data?: unknown; error?: { message: string } } }) {}

  get(key: string): unknown {
    return this.rows.get(key)
  }

  *entries(): IterableIterator<[string, unknown]> {
    yield* this.rows.entries()
  }

  *keys(): IterableIterator<string> {
    yield* this.rows.keys()
  }

  get size(): number {
    return this.rows.size
  }

  async put(key: string, value: unknown): Promise<void> {
    const parsed = this.schema.safeParse(value)
    if (!parsed.success) throw new Error(`invalid record "${key}": ${parsed.error?.message ?? ''}`)
    this.rows.set(key, parsed.data)
  }

  async delete(key: string): Promise<boolean> {
    return this.rows.delete(key)
  }

  async deleteMany(keys: readonly string[]): Promise<number> {
    let removed = 0
    for (const key of keys) if (this.rows.delete(key)) removed += 1
    return removed
  }

  async update(key: string, fn: (current: unknown) => unknown): Promise<unknown> {
    const current = this.rows.get(key)
    if (current === undefined) throw new Error('missing-key')
    const next = fn(current)
    this.rows.set(key, next)
    return next
  }
}

export class FakeDomain implements Domain<DomainSpec> {
  readonly name: string
  closed = false
  private readonly tables = new Map<string, FakeKvTable>()

  constructor(readonly spec: DomainSpec) {
    this.name = spec.name
  }

  /** vega 域没有 global 槽位；类型上为 never，这里只是满足接口。 */
  get global(): never {
    throw new Error('vega domain declares no global slot')
  }

  table(name: string): FakeKvTable {
    let table = this.tables.get(name)
    if (table === undefined) {
      const declared = this.spec.tables[name]
      if (declared === undefined) throw new Error(`table ${name} not declared`)
      table = new FakeKvTable(declared.valueSchema as FakeKvTable['schema'])
      this.tables.set(name, table)
    }
    return table
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

export class FakeStorageDomain {
  readonly opened: FakeDomain[] = []
  /** 同一个域名重复 open 返回同一个域：真实后端按域名持久化，重启后读回同一份数据。 */
  private readonly byName = new Map<string, FakeDomain>()

  async open<S extends DomainSpec>(spec: S): Promise<Domain<S>> {
    const key = `${spec.name}@${spec.version}`
    let domain = this.byName.get(key)
    if (domain !== undefined && !domain.closed) {
      throw new Error(`DomainError: domain '${spec.name}' is already open`)
    }
    if (domain === undefined) {
      domain = new FakeDomain(spec)
      this.byName.set(key, domain)
    } else {
      domain.closed = false
    }
    this.opened.push(domain)
    return domain as unknown as Domain<S>
  }
}

// ---------------------------------------------------------------------------
// subprocess 假实现：真实拉起子进程（shell:false），按 DSH 契约提供 collect / pipe 两种输出模式。
// ---------------------------------------------------------------------------
class FakeReader {
  private buffer: Uint8Array = Buffer.alloc(0)
  private total = 0

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length
    this.buffer = Buffer.concat([this.buffer as Buffer, chunk]) as Uint8Array
    if (this.buffer.length > this.maxBytes) this.buffer = this.buffer.subarray(this.buffer.length - this.maxBytes)
  }

  readFrom(fromByte: number): SubprocessOutputRead {
    const start = this.total - this.buffer.length
    if (fromByte < start) return { text: Buffer.from(this.buffer).toString('utf8'), nextOffset: this.total, lossy: true }
    return { text: Buffer.from(this.buffer.subarray(fromByte - start)).toString('utf8'), nextOffset: this.total, lossy: false }
  }
}

export class FakeHandle implements SubprocessHandle {
  readonly control: undefined
  readonly stdin: Writable | undefined
  readonly stdout: Readable | undefined
  readonly stderr: Readable | undefined
  readonly collected: { stdout?: FakeReader; stderr?: FakeReader } = {}
  readonly done: Promise<SubprocessOutcome>
  terminated = 0
  private readonly child: ReturnType<typeof nodeSpawn>
  private killTimer: ReturnType<typeof setTimeout> | undefined

  constructor(readonly spec: SubprocessSpawnSpec) {
    const { stdio } = spec
    const stdoutReader = typeof stdio.stdout === 'object' ? new FakeReader(stdio.stdout.maxBytes) : undefined
    const stderrReader = typeof stdio.stderr === 'object' ? new FakeReader(stdio.stderr.maxBytes) : undefined
    this.child = nodeSpawn(spec.argv[0]!, [...spec.argv.slice(1)], {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: [stdio.stdin === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      shell: false,
    })
    if (stdio.stdin === 'pipe') this.stdin = this.child.stdin ?? undefined
    else if (typeof stdio.stdin === 'object') this.child.stdin?.end(stdio.stdin.data)
    if (stdoutReader === undefined) this.stdout = this.child.stdout ?? undefined
    else this.collected.stdout = stdoutReader
    if (stderrReader === undefined) this.stderr = this.child.stderr ?? undefined
    else this.collected.stderr = stderrReader
    this.child.stdout?.on('data', (chunk: Buffer) => stdoutReader?.push(chunk))
    this.child.stderr?.on('data', (chunk: Buffer) => stderrReader?.push(chunk))
    this.done = new Promise((resolve, reject) => {
      this.child.once('error', reject)
      this.child.once('exit', (exitCode, signal) => {
        if (this.killTimer !== undefined) clearTimeout(this.killTimer)
        resolve({ exitCode, signal: signal as NodeJS.Signals | null })
      })
    })
    spec.signal?.addEventListener('abort', () => this.terminate(), { once: true })
  }

  /** 与 dsh-subprocess-local 一致：SIGTERM，宽限期后 SIGKILL。 */
  terminate(): void {
    this.terminated += 1
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.child.kill('SIGTERM')
    this.killTimer = setTimeout(() => this.child.kill('SIGKILL'), this.spec.graceMs)
    this.killTimer.unref?.()
  }

  async waitForExit(): Promise<boolean> {
    await this.done
    return true
  }
}

export class FakeSubprocess implements HostSubprocess {
  readonly handles: FakeHandle[] = []

  async resolveExecutable(command: string, env?: Readonly<Record<string, string>>): Promise<string> {
    if (isAbsolute(command)) return command
    const path = env?.PATH ?? process.env.PATH ?? ''
    for (const directory of path.split(delimiter)) {
      const candidate = join(directory, command)
      try {
        await access(candidate, constants.X_OK)
        return candidate
      } catch {
        // 继续找下一个目录
      }
    }
    throw new Error(`fake subprocess: ${command} not found on PATH`)
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const handle = new FakeHandle(spec)
    this.handles.push(handle)
    return handle
  }
}

// ---------------------------------------------------------------------------
// 会话侧假实现：Agent / sessionController / sessions.flush。
// ---------------------------------------------------------------------------
export interface FakeAgent {
  id: string
  session: { id: string }
  status: 'idle' | 'running'
  messages: UserMessage[]
  /** 通过 steer 插话投递的消息。 */
  steered: UserMessage[]
  /** 只注入不唤醒的消息（转达 / 低优先级注入）。 */
  injected: UserMessage[]
  followup(message: UserMessage): void
  steer(message: UserMessage): void
  whenIdle(): Promise<void>
  settleIdle(): void
  inject(message: UserMessage): void
}

export function fakeAgent(id: string, status: FakeAgent['status'] = 'idle'): FakeAgent {
  const waiters: Array<() => void> = []
  const agent: FakeAgent = {
    id,
    session: { id },
    status,
    messages: [],
    steered: [],
    injected: [],
    followup(message) {
      agent.messages.push(message)
      agent.status = 'running'
    },
    steer(message) {
      agent.steered.push(message)
      agent.messages.push(message)
      agent.status = 'running'
    },
    whenIdle() {
      if (agent.status === 'idle') return Promise.resolve()
      return new Promise<void>(resolve => { waiters.push(resolve) })
    },
    settleIdle() {
      agent.status = 'idle'
      while (waiters.length) waiters.shift()?.()
    },
    inject(message) {
      agent.injected.push(message)
    },
  }
  return agent
}

export class FakeSessionController {
  readonly agents = new Map<string, FakeAgent>()
  readonly errors = new Map<string, unknown>()
  readonly created: Array<{ sessionId: string; cwd?: string }> = []
  resolved: string[] = []

  /** 按请求登记一个新会话（假 agent 默认空闲）；记录请求供断言。 */
  async create(request: { sessionId: string; cwd?: string }): Promise<{ sessionId: string }> {
    this.created.push(request)
    if (!this.agents.has(request.sessionId)) this.agents.set(request.sessionId, fakeAgent(request.sessionId))
    return { sessionId: request.sessionId }
  }

  async resolveAgent(sessionId: string): Promise<{ agent: FakeAgent } | { error: unknown }> {
    this.resolved.push(sessionId)
    if (this.errors.has(sessionId)) return { error: this.errors.get(sessionId) }
    const agent = this.agents.get(sessionId)
    if (agent === undefined) return { error: new Error(`session/not-found: ${sessionId}`) }
    return { agent }
  }
}

export function fakeSessions(flushResult = true): { flushes: Array<{ id: string }>; flush(session: { id: string }): Promise<boolean> } {
  const flushes: Array<{ id: string }> = []
  return {
    flushes,
    async flush(session) {
      flushes.push(session)
      return flushResult
    },
  }
}

export interface FakeCredentials {
  records: Map<string, CredentialRecord>
  readonly writes: number
  modifyRecord(key: CredentialKey, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>): Promise<CredentialRecord | undefined>
}

export function fakeCredentials(): FakeCredentials {
  const records = new Map<string, CredentialRecord>()
  let writes = 0
  return {
    records,
    get writes() {
      return writes
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next === undefined) return records.get(key)
      writes += 1
      records.set(key, next)
      return next
    },
  }
}

export interface FakeLogger {
  entries: Array<{ level: string; text: string }>
  debug(format: unknown, ...params: unknown[]): void
  info(format: unknown, ...params: unknown[]): void
  warn(format: unknown, ...params: unknown[]): void
  error(format: unknown, ...params: unknown[]): void
}

export function fakeLogger(): FakeLogger {
  const entries: FakeLogger['entries'] = []
  const record = (level: string) => (format: unknown, ...params: unknown[]) => {
    // 模拟 util.format 的 %s 替换
    let index = 0
    const text = String(format).replace(/%s/g, () => (index < params.length ? String(params[index++]) : '%s'))
    entries.push({ level, text })
  }
  return { entries, debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') }
}

/** 把 host services 组装成 cordis 风格的假 ctx：effect 逆序释放、on/emit、tools.register。 */
export interface FakeCtx extends HostServices {
  effect(execute: () => unknown): unknown
  on(name: string, listener: (...args: never[]) => void): () => boolean
  emit(name: string, ...args: unknown[]): void
  tools: { register(tool: ToolDefinition): () => void }
  dispose(): void
  readonly effects: Array<() => unknown>
  readonly listeners: Map<string, Set<(...args: never[]) => void>>
  readonly registeredTools: ToolDefinition[]
  logger: FakeLogger
}

export function fakeCtx(services: Partial<HostServices> = {}): FakeCtx {
  const effects: Array<() => unknown> = []
  const listeners = new Map<string, Set<(...args: never[]) => void>>()
  const registeredTools: ToolDefinition[] = []
  const ctx: FakeCtx = {
    ...services,
    sessions: services.sessions ?? fakeSessions(),
    logger: (services.logger as FakeLogger | undefined) ?? fakeLogger(),
    effects,
    listeners,
    registeredTools,
    effect(execute) {
      const disposable = execute()
      if (typeof disposable === 'function') effects.push(disposable as () => unknown)
      return disposable
    },
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      listeners.set(name, set)
      set.add(listener)
      return () => set.delete(listener)
    },
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...(args as never[]))
    },
    tools: {
      register(tool) {
        registeredTools.push(tool)
        return () => {
          const index = registeredTools.indexOf(tool)
          if (index >= 0) registeredTools.splice(index, 1)
        }
      },
    },
    dispose() {
      for (const disposable of [...effects].reverse()) disposable()
    },
  }
  return ctx
}

// ---------------------------------------------------------------------------
// 假 dws 安装：把夹具复制进临时目录的 bin/ 下，返回带 PATH 前缀的环境变量。
// ---------------------------------------------------------------------------
export const FAKE_DWS_FIXTURE = fileURLToPath(new URL('../../test/fixtures/fake-dws/dws', import.meta.url))
export const FAKE_DWS_SCENARIO = fileURLToPath(new URL('../../test/fixtures/fake-dws/scenario.json', import.meta.url))

export interface FakeDwsInstall {
  dir: string
  binDir: string
  logPath: string
  scenarioPath: string
  /** 传给 ports.run/spawn 的 env：PATH 前置假 dws，并指向场景与日志文件。 */
  env: Record<string, string>
  /** 读取假 dws 的调用日志（每行一个 argv JSON）。 */
  calls(): Promise<string[][]>
  cleanup(): Promise<void>
}

/** 安装假 dws；scenarioOverride 会深合并到缺省场景上。 */
export async function installFakeDws(scenarioOverride: Record<string, unknown> = {}): Promise<FakeDwsInstall> {
  const dir = await mkdtemp(join(tmpdir(), 'vega-fake-dws-'))
  const binDir = join(dir, 'bin')
  await mkdir(binDir, { recursive: true })
  const target = join(binDir, 'dws')
  await cp(FAKE_DWS_FIXTURE, target)
  await chmod(target, 0o755)
  const base = JSON.parse(await readFile(FAKE_DWS_SCENARIO, 'utf8')) as Record<string, unknown>
  const scenarioPath = join(dir, 'scenario.json')
  await writeFile(scenarioPath, JSON.stringify({ ...base, ...scenarioOverride }, null, 2))
  const logPath = join(dir, 'calls.log')
  await writeFile(logPath, '')
  return {
    dir,
    binDir,
    logPath,
    scenarioPath,
    env: {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      FAKE_DWS_SCENARIO: scenarioPath,
      FAKE_DWS_LOG: logPath,
    },
    async calls() {
      const text = await readFile(logPath, 'utf8')
      return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as string[])
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

// ---------------------------------------------------------------------------
// Vega 对话在 `dot.ts` 眼中的样子（`DotHost`）：内存里的会话 ID、任务登记与每次调用的记录。
// ---------------------------------------------------------------------------
export interface FakeDotHost {
  host: DotHost
  calls: {
    dotSession?: string
    tasks: TaskInput[]
    began: string[]
    reported: Array<{ sessionId: string; state: string; text: string }>
    settled: Array<{ sessionId: string; outcome: 'completed' | 'failed'; lastText?: string }>
  }
}

export function fakeDotHost(): FakeDotHost {
  const calls: FakeDotHost['calls'] = { tasks: [], began: [], reported: [], settled: [] }
  const known = (id: string): boolean => calls.tasks.some(task => task.sessionId === id)
  return {
    calls,
    host: {
      dotSession: async () => calls.dotSession,
      async setDotSession(sessionId) { calls.dotSession = sessionId },
      async registerTask(input) {
        calls.tasks.push(input)
        return { id: input.sessionId, dotSessionId: calls.dotSession ?? '', title: input.title, instruction: input.instruction, createdAt: 0, state: 'running' }
      },
      beginTask: async id => { calls.began.push(id); return known(id) },
      reportTask: async (id, state, text) => { calls.reported.push({ sessionId: id, state, text }); return known(id) },
      settleTask: async (id, outcome, lastText) => { calls.settled.push({ sessionId: id, outcome, lastText }); return true },
    },
  }
}

// ---------------------------------------------------------------------------
// A whole fake host for the plugin: sessions with an event log, a model route
// and an agent scope; the model service with scripted answers; the session
// directory; and the service lookup of cordis (`get`, `inject`, `fiber`).
// ---------------------------------------------------------------------------
export interface HostEvent { type: string; seq?: number; time?: number; data?: unknown }

/** What the plugins of a fake agent may register: prompt sections, prompt contexts and tools. */
export interface FakeScope {
  sections: Array<{ name: string; order: number; text: unknown }>
  contexts: Array<{ name: string; order: number; text: (event: { session?: { id: string } }) => string }>
  tools: Map<string, ToolDefinition>
}

export interface FakeHostAgent {
  id: string
  session: { id: string; seq: number; readEvents(from: number, to?: number): Promise<HostEvent[]> }
  status: 'idle' | 'running'
  model: { current(): { provider: string; model: string } }
  messages: UserMessage[]
  injected: UserMessage[]
  followup(message: UserMessage): void
  steer(message: UserMessage): void
  inject(message: UserMessage): void
  whenIdle(): Promise<void>
  settleIdle(): void
  scope: FakeScope
  ctx: DotAgentContext
}

export interface FakeHostSession {
  id: string
  title?: string
  cwd?: string
  events?: HostEvent[]
  status?: 'idle' | 'running'
  updatedAt?: number
  /** What the directory of the host says of the row besides its title. */
  blank?: boolean
  origin?: string
  formatStatus?: string
}

export interface FakeHostOptions {
  sessions?: FakeHostSession[]
  /** What the model service answers: one text, or a function asked per request (default `none`). */
  answer?: string | ((request: GenerateOptions) => string | Promise<string>)
  /** Model route of every session. */
  model?: { provider: string; model: string }
  /** Models the host lists for the provider; one with `flash` in its id becomes the fast model. */
  models?: string[]
  /** Environment of every child process, on top of the parent environment. */
  env?: Record<string, string>
  /**
   * A fake dws the host may run. Nothing else can be started: the lookup path
   * of a child process holds the fake and `node` only, and a program outside
   * its directory is refused, so a test never reaches a real CLI.
   */
  dws?: FakeDwsInstall
  /** The storage of an earlier host, for what survives a restart of the host. */
  storage?: FakeStorageDomain
  /** Mounts the typert gateway on the panel scope, so the panel RPC of the plugin can be called. */
  gateway?: boolean
}

export interface FakeHostCtx extends FakeCtx {
  agents: { list(): FakeHostAgent[]; get(id: string): FakeHostAgent | undefined }
  llm: { stream(request: GenerateOptions): AsyncIterable<StreamChunk>; listProviders(): Array<{ id: string; name?: string }>; listModels(provider: string): Promise<Array<{ id: string; name?: string }>> }
  get(name: string): unknown
  inject(names: string[], callback: (scope: Context) => void): void
  fiber: { restart(): Promise<void> }
}

export interface FakeHost {
  ctx: FakeHostCtx
  storage: FakeStorageDomain
  /** `argv[0]` of every child process the host tried to start, in order. */
  spawns: string[]
  agents: Map<string, FakeHostAgent>
  events: Record<string, HostEvent[]>
  /** Rows of the session directory. */
  directory: FakeHostSession[]
  /** How often the plugin listed the session directory. */
  directoryReads: number
  workspaces: Array<{ id: string; path: string; title?: string; sessionIds: string[] }>
  archived: string[]
  /** Every message the host handed to a session, and how. */
  delivered: Array<{ sessionId: string; message: UserMessage; how: 'followup' | 'steer' | 'inject' }>
  created: Array<{ id: string; cwd?: string }>
  renamed: Array<{ sessionId: string; title: string }>
  /** Every request to the model service. */
  requests: GenerateOptions[]
  /** Names passed to `ctx.inject`, in order. */
  injected: string[]
  add(session: FakeHostSession): FakeHostAgent
  /** Appends events to the log of a session. */
  push(sessionId: string, ...events: HostEvent[]): void
  /** The sessions the message went to, in order. */
  deliveredTo(): string[]
  textOf(message: UserMessage): string
  tool(name: string): ToolDefinition | undefined
  /** Whether the panel scope of the plugin is mounted. */
  panelMounted(): boolean
  /** Rows of one table of the `vega` domain. */
  rows<T = Record<string, unknown>>(table: string): Array<[string, T]>
  /**
   * Calls the panel RPC (`vega.activity`) as a peer of the host; needs the `gateway` option.
   * Every call of a kind comes from the same peer, as the panel of one client would.
   */
  call<T = { ok: true; snapshot: Record<string, unknown> } | { ok: false; error: string }>(input: unknown, kind?: 'owner' | 'guest'): Promise<T>
  /** Runs what the plugin registered for its disposal, in reverse order, and waits for it. */
  dispose(): Promise<void>
  restarts(): number
}

/** The turn the owner started: the host wrote the question the owner typed. */
export const ownerTurn = (text: string, time: number, turn = 1): HostEvent[] => [
  { type: 'turn/start', seq: 1, time, data: { turn } },
  { type: 'user/message', seq: 2, time, data: { role: 'user', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text }] } },
]

/** A turn an external event woke: not the owner's. */
export const wokenTurn = (text: string, time: number, turn = 1): HostEvent[] => [
  { type: 'turn/start', seq: 1, time, data: { turn } },
  { type: 'user/message', seq: 2, time, data: { role: 'user', source: { kind: 'webhook', provider: 'vega', form: 'notice', summary: 'notice' }, content: [{ type: 'text', text }] } },
]

/** The turn Vega opened in a task session on the instruction of the owner: its first message starts with the mark of the delegation. */
export const delegatedTurn = (instruction: string, time: number, turn = 1): HostEvent[] => [
  { type: 'turn/start', seq: 1, time, data: { turn } },
  { type: 'user/message', seq: 2, time, data: { role: 'user', source: { kind: 'webhook', provider: 'vega', form: 'notice', summary: 'notice' }, content: [{ type: 'text', text: `${DELEGATION_LINE}\n${instruction}` }] } },
]

export function textOf(message: UserMessage | undefined): string {
  if (!Array.isArray(message?.content)) return ''
  return message.content.filter((block): block is { type: 'text'; text: string } => block.type === 'text').map(block => block.text).join('\n')
}

export function fakeHost(options: FakeHostOptions = {}): FakeHost {
  const route = { provider: 'fake', model: 'primary', ...options.model }
  const events: Record<string, HostEvent[]> = {}
  const directory: FakeHostSession[] = []
  let directoryReads = 0
  const agents = new Map<string, FakeHostAgent>()
  const delivered: FakeHost['delivered'] = []
  const created: FakeHost['created'] = []
  const workspaces: FakeHost['workspaces'] = []
  const archived: string[] = []
  const renamed: FakeHost['renamed'] = []
  const requests: GenerateOptions[] = []
  const injected: string[] = []
  const counters = { restarts: 0, flush: true }

  const makeAgent = (id: string, status: 'idle' | 'running' = 'idle'): FakeHostAgent => {
    events[id] ??= []
    const waiters: Array<() => void> = []
    const scope: FakeScope = { sections: [], contexts: [], tools: new Map() }
    const take = (list: unknown[], item: unknown) => () => { const index = list.indexOf(item); if (index >= 0) list.splice(index, 1) }
    const enter = (message: UserMessage) => {
      const log = events[id] ?? (events[id] = [])
      // Like the host: a delivery to an idle session starts a turn of its own; a busy session reads it when its turn ends.
      if (agent.status === 'idle') log.push({ type: 'turn/start', seq: log.length + 1, time: Date.now() })
      const text = (message.content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join('\n')
      log.push({ type: 'user/message', seq: log.length + 1, time: Date.now(), data: { role: 'user', source: { kind: 'webhook', provider: 'vega', form: 'notice', summary: (message.source as { summary?: string } | undefined)?.summary }, content: [{ type: 'text', text }] } })
    }
    const agent: FakeHostAgent = {
      id,
      session: { id, get seq() { return events[id]!.length }, readEvents: async (from, to) => events[id]!.slice(from, to) },
      status,
      model: { current: () => ({ ...route }) },
      messages: [],
      injected: [],
      // Like the host: what Vega delivers also enters the session's log as a webhook message, which is what makes the session's turn an event turn.
      followup(message) { enter(message); agent.messages.push(message); agent.status = 'running'; delivered.push({ sessionId: id, message, how: 'followup' }) },
      steer(message) { enter(message); agent.messages.push(message); delivered.push({ sessionId: id, message, how: 'steer' }) },
      inject(message) { enter(message); agent.injected.push(message); delivered.push({ sessionId: id, message, how: 'inject' }) },
      whenIdle() { return agent.status === 'idle' ? Promise.resolve() : new Promise<void>(resolve => { waiters.push(resolve) }) },
      settleIdle() { agent.status = 'idle'; while (waiters.length) waiters.shift()!() },
      scope,
      ctx: {
        systemPrompt: {
          getSectionOrder: () => 10,
          section: section => { scope.sections.push(section); return take(scope.sections, section) },
          context: context => { scope.contexts.push(context); return take(scope.contexts, context) },
        },
        tools: { register: tool => { scope.tools.set(tool.name, tool); return () => { scope.tools.delete(tool.name) } } },
      },
    }
    return agent
  }

  const add = (session: FakeHostSession): FakeHostAgent => {
    const agent = makeAgent(session.id, session.status)
    agents.set(session.id, agent)
    events[session.id] = session.events ?? []
    directory.push(session)
    return agent
  }
  for (const session of options.sessions ?? []) add(session)

  const subprocess = new FakeSubprocess()
  const storage = options.storage ?? new FakeStorageDomain()
  const spawns: string[] = []
  // Only the fake dws of the test runs: a bare name is looked up in its directory and the directory of `node` alone,
  // and anything else is refused before it starts (a real CLI on this machine is never reached).
  const binDir = options.dws?.binDir
  const childEnv = {
    ...(options.dws ? { FAKE_DWS_SCENARIO: options.dws.scenarioPath, FAKE_DWS_LOG: options.dws.logPath } : {}),
    ...options.env,
    PATH: [binDir, dirname(process.execPath)].filter((dir): dir is string => dir !== undefined).join(delimiter),
  }
  const refused = (program: string): Error => new Error(`fake host refused to start ${program}: only the fake dws of the test may run`)
  const ctx = fakeCtx({
    storageDomain: storage,
    subprocess: {
      resolveExecutable: (command, env) => {
        if (isAbsolute(command) && command !== binDir && !command.startsWith(`${binDir}/`)) throw refused(command)
        return subprocess.resolveExecutable(command, { ...childEnv, ...env })
      },
      spawn: spec => {
        spawns.push(spec.argv[0]!)
        if (spec.argv[0] !== binDir && !spec.argv[0]!.startsWith(`${binDir}/`)) throw refused(spec.argv[0]!)
        return subprocess.spawn({ ...spec, env: { ...childEnv, ...spec.env } })
      },
    },
    sessions: { flush: async () => counters.flush },
  }) as FakeHostCtx
  const agentsService = { list: () => [...agents.values()], get: (id: string) => agents.get(id) }
  // 工作区视图与 DSH 0.4.0-rc.1 的 Workspace 同形：视图上没有 path，主目录由注册表按 defaultEnvironmentId 读出。
  const workspaceView = (workspace: FakeHost['workspaces'][number]) => ({
    id: workspace.id, defaultEnvironmentId: `env-${workspace.id}`, title: workspace.title, get sessionIds() { return [...workspace.sessionIds] },
    async attachSession(sessionId: string) { if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId) },
  })
  const workspaceRegistry = {
    archivedSessionIds: archived,
    // 每个假工作区只有一个默认环境，它的主目录就是创建时给出的目录；未知环境与真实宿主一样抛错。
    environments: {
      mainDirectory(id: string) {
        const workspace = workspaces.find(item => `env-${item.id}` === id)
        if (!workspace) throw new Error(`unknown environment ${id}`)
        return workspace.path
      },
    },
    async resolveByPath(path: string) { return workspaces.find(workspace => workspace.path === path) && workspaceView(workspaces.find(workspace => workspace.path === path)!) },
    async create(path: string, title?: string) {
      const workspace = { id: `ws-${workspaces.length + 1}`, path, title, sessionIds: [] as string[] }
      workspaces.push(workspace)
      return workspaceView(workspace)
    },
  }
  const sessionTitle = {
    // A renamed session shows its new title in the directory at once, as the real host shows it.
    rename: (session: { id: string }, title: string) => {
      renamed.push({ sessionId: session.id, title })
      const row = directory.find(item => item.id === session.id)
      if (row) row.title = title
    },
    get: (session: { id: string }) => ({ title: renamed.findLast(row => row.sessionId === session.id)?.title ?? directory.find(row => row.id === session.id)?.title ?? session.id }),
  }
  ctx.agents = agentsService
  ctx.llm = {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(request)
      const answer = String(await (typeof options.answer === 'function' ? options.answer(request) : options.answer ?? 'none'))
      yield { type: 'block-start', index: 1, blockType: 'text' }
      yield { type: 'text-delta', index: 1, text: answer }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    listProviders: () => [{ id: route.provider, name: 'Fake provider' }],
    listModels: async () => (options.models ?? [route.model]).map(id => ({ id, name: id })),
  }
  Object.assign(ctx, { sessionController: {
    async list() {
      directoryReads++
      return { items: directory.map(row => ({
        sessionId: row.id, blank: row.blank ?? false, origin: row.origin, formatStatus: row.formatStatus,
        projections: { values: { title: row.title } }, ...(row.cwd ? { header: { cwd: row.cwd } } : {}), updatedAt: row.updatedAt,
      })) }
    },
    async observeSession(id: string) {
      return { cursor: events[id]?.length ?? 0, data: { readEvents: async (from: number, to?: number) => events[id]?.slice(from, to) ?? [] }, dispose() {} }
    },
    async resolveAgent(id: string) {
      return agents.has(id) ? { agent: agents.get(id)! } : { error: new Error(`session/not-found: ${id}`) }
    },
    async create(request: { sessionId: string; cwd?: string }) {
      // The real host activates the agent inside create() and fires `agent/created`; the listeners are awaited in order.
      const agent = add({ id: request.sessionId, cwd: request.cwd })
      created.push({ id: request.sessionId, cwd: request.cwd })
      for (const listener of [...(ctx.listeners.get('agent/created') ?? [])]) await listener({ agent } as never)
      return { sessionId: request.sessionId }
    },
  } })
  ;(ctx as unknown as { workspaceRegistry: unknown }).workspaceRegistry = workspaceRegistry
  ;(ctx as unknown as { sessionTitle: unknown }).sessionTitle = sessionTitle
  ctx.get = (name: string) => (ctx as unknown as Record<string, unknown>)[name]
  // The panel scope is a real cordis Context (the remote service needs one); its effects are counted so a test can see whether the panel is mounted.
  const panel = new Context()
  const nativeEffect = (panel.effect as unknown as (register: () => () => unknown) => unknown).bind(panel)
  const mounted = { count: 0 }
  Object.defineProperty(panel, 'effect', {
    configurable: true,
    value: (register: () => unknown) => nativeEffect(() => {
      let active = true
      const dispose = register()
      mounted.count++
      return () => { if (active) { active = false; mounted.count-- }; if (typeof dispose === 'function') (dispose as () => void)() }
    }),
  })
  ctx.inject = (names, callback) => { injected.push(...names); callback(panel) }
  ctx.fiber = { restart: async () => { counters.restarts++ } }
  let gateway: TypertGatewayService | undefined
  const peers: Partial<Record<'owner' | 'guest', PeerScope>> = {}
  if (options.gateway) {
    // The services the panel looks up by name are provided to its scope as the real host provides them.
    panel.provide('sessionController', (ctx as unknown as { sessionController: unknown }).sessionController)
    panel.provide('workspaceRegistry', workspaceRegistry)
    // The upstream policy lets a guest through; what a guest may read is for the remote of the plugin to decide.
    panel.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
    new TypertRegistry(panel)
    gateway = new TypertGatewayService(panel, {})
  }

  return {
    ctx, storage, spawns, agents, events, directory, workspaces, archived, delivered, created, renamed, requests, injected,
    get directoryReads() { return directoryReads },
    add,
    rows<T>(name: string): Array<[string, T]> {
      const domain = storage.opened[0]
      return domain ? [...domain.table(name).entries()] as Array<[string, T]> : []
    },
    push(sessionId, ...rows) {
      const log = (events[sessionId] ??= [])
      for (const row of rows) log.push({ seq: log.length, ...row })
    },
    deliveredTo: () => delivered.map(item => item.sessionId),
    textOf,
    tool: name => ctx.registeredTools.find(tool => tool.name === name),
    panelMounted: () => mounted.count > 0,
    async call<T>(input: unknown, kind: 'owner' | 'guest' = 'owner'): Promise<T> {
      assert(gateway, 'fakeHost needs the gateway option')
      const peer = peers[kind] ??= { ctx: panel, principal: { kind }, signal: new AbortController().signal, interactions: 'none', id: kind } as unknown as PeerScope
      return await gateway.invoke({ namespace: 'vega', method: 'activity', args: { input }, peer }) as T
    },
    async dispose() {
      const results: Array<unknown> = []
      for (const disposable of [...ctx.effects].reverse()) results.push(disposable())
      await Promise.all(results)
      await panel.fiber.dispose()
    },
    restarts: () => counters.restarts,
  }
}

/** 构造一条 tools/result 用的前台 Bash 结果。 */
export function bashForegroundResult(value: Record<string, unknown>): ToolExecutionResult {
  return { isError: false, value: { kind: 'foreground', cwd: '/tmp', exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1000, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false }, ...value }, content: [] }
}

/** 构造一条 tools/result 用的失败结果。 */
export function bashFailureResult(text: string): ToolExecutionResult {
  return { isError: true, error: { name: 'ToolError', message: text, code: 'internal_error' } as ToolExecutionResult extends { isError: true; error: infer E } ? E : never, content: [{ type: 'text', text }] }
}

/** 构造一次 Bash 工具执行身份。 */
export function bashExec(command: string, sessionId?: string, name = 'bash'): ToolExecution {
  return {
    callId: 'call-1',
    rootCallId: 'call-1',
    name,
    arguments: { command, description: 'demo' },
    agent: sessionId === undefined ? undefined : fakeAgent(sessionId),
    signal: new AbortController().signal,
    token: Symbol('token'),
  } as unknown as ToolExecution
}

/** The smallest message the adapter delivers: a frame the kernel composed, marked as a Vega notice unless another source is named. */
export function outboundMessage(text = '收到，稍后回复', source = 'vega'): OutboundMessage {
  return {
    text,
    summary: text,
    meta: { source, conversationId: 'cid-1', messageId: 'msg-in-1', chatType: 'group', senderName: '测试用户乙', sentAt: 4102491900000 },
  }
}

/**
 * Multica 默认开启，应用真实插件的测试默认都会经过它。这份依赖给出一个已绑定的 Multica 替身和一个本机不存在的配置路径，
 * 测试既不读本机的 Multica 登录，也不读它的配置。要表现「没装 CLI」等其他状态的用例，再显式覆盖其中一项。
 */
export function hermeticMultica(): VegaPluginDependencies {
  return {
    multicaClient: async () => ({
      workspaceId: '11111111-2222-4333-8444-555555555555', partition: 'multica:fixture', current: async () => true, me: async () => 'member-fixture',
      issue: async () => undefined, runs: async () => [], comments: async () => [], subscribe: async () => {},
    } as unknown as MulticaClient),
    multicaConfigPath: join(tmpdir(), 'vega-no-such-profile', 'config.json'),
  }
}
