/**
 * 测试支撑：假端口、内存 KV、可控时钟与虚构数据构造器。
 *
 * 约定：所有 ID、姓名均为虚构，不得出现真实钉钉 ID、姓名或会话 ID。
 */
import type { Artifact, DeliverOptions, HostPorts, InboundEvent, RouteStore, RoutedEvent } from '../../src/shared/sourceContracts.js'
import type { KvTable, RunOptions, RunResult, SpawnHandle, SpawnSink } from '@vega/core'

/** 测试用 HMAC 密钥（虚构，固定字节）。 */
export const SECRET = new Uint8Array(32).fill(7)

/** 虚构的监听账号。 */
export const CORP = 'corp-demo'
export const ACCOUNT = 'user-me'
export const PROFILE = `${CORP}:${ACCOUNT}`
/** 虚构的本人开放 ID。 */
export const SELF_OPEN = 'ou-self-0001'

/** 可控时钟：`now()` 由测试推进。 */
export class FakeClock {
  #now: number
  constructor(start = Date.UTC(2026, 11, 19, 2, 0, 0)) { this.#now = start }
  now = (): number => this.#now
  advance(ms: number): void { this.#now += ms }
  set(ms: number): void { this.#now = ms }
}

/** 内存 KV 表，行为与契约一致：键唯一、值按引用存放。 */
export function memoryKv<T>(): KvTable<T> & { map: Map<string, T> } {
  const map = new Map<string, T>()
  return {
    map,
    async get(key: string) { return structuredClone(map.get(key)) },
    async put(key: string, value: T) { map.set(key, structuredClone(value)) },
    async delete(key: string) { map.delete(key) },
    async entries() { return [...map.entries()].map(([k, v]) => [k, structuredClone(v)] as [string, T]) },
    async size() { return map.size },
  }
}

/** 全部表都在内存里的假 RouteStore。 */
export function fakeStore(): RouteStore & { artifacts: KvTable<Artifact> & { map: Map<string, Artifact> } } {
  const artifacts = memoryKv<Artifact>()
  return { artifacts, watches: memoryKv(), deliveries: memoryKv(), checkpoints: memoryKv(), tasks: memoryKv(), meta: memoryKv(), bindings: memoryKv() }
}

export const T0 = Date.UTC(2026, 11, 19, 2, 0, 0)
export const DAY = 24 * 3600_000

/** 构造一条开放出站凭据（虚构）。 */
export function artifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: 'mid-out-0001', sessionId: 'sess-demo-a', source: 'dingtalk', chatType: 'o2o',
    conversationId: 'cid-o2o-alice', peerId: 'ou-alice-0001', sentAt: T0, expiresAt: T0 + 24 * 3600_000,
    state: 'open', replyCount: 0, ...overrides,
  }
}

/** 构造一条入站事件（虚构）。 */
export function inbound(overrides: Partial<RoutedEvent> = {}): RoutedEvent {
  return {
    source: 'dingtalk', eventId: 'evt-0001', messageId: 'mid-in-0001', conversationId: 'cid-o2o-alice',
    chatType: 'o2o', senderId: 'ou-alice-0001', senderName: 'Alice', isSelf: false,
    sentAt: T0 + 60_000, text: '演示改到周五可以吗？', ...overrides,
  }
}

export interface RecordedRun { cmd: string; args: string[]; opts?: RunOptions }
export interface RecordedSpawn {
  cmd: string
  args: string[]
  opts?: RunOptions
  sink: SpawnSink
  handle: SpawnHandle & { killed: boolean }
}

export interface FakePortsOptions {
  clock?: FakeClock
  /** `run` 的脚本：按调用顺序返回结果，或按参数匹配。用尽后返回退出码 1。 */
  runScript?: Array<(call: RecordedRun) => RunResult>
  deliver?: (sessionId: string, message: InboundEvent | unknown) => Promise<'accepted' | 'queued' | 'failed'>
  spawn?: (call: RecordedSpawn) => void
}

/** 假宿主端口：记录 run / spawn / deliver 调用，便于断言。 */
export function fakePorts(options: FakePortsOptions = {}) {
  const clock = options.clock ?? new FakeClock()
  const runs: RecordedRun[] = []
  const spawns: RecordedSpawn[] = []
  /** 每次投递：目标会话、消息、以及投递方式（wake=false 表示只注入不唤醒）。 */
  const deliveries: Array<{ sessionId: string; message: unknown; options?: DeliverOptions }> = []
  const logs: Array<{ level: string; message: string }> = []
  // 宿主契约：store() 每次返回同一个句柄；假端口同样只建一次
  const store = fakeStore()
  const ports: HostPorts = {
    store: async () => store,
    run: async (cmd, args, opts) => {
      const call = { cmd, args, opts }
      runs.push(call)
      const next = options.runScript?.shift()
      return next ? next(call) : { code: 1, stdout: '', stderr: 'no script' }
    },
    spawn: (cmd, args, opts, sink) => {
      // 假进程：kill 记录状态并模拟宿主以 SIGTERM 结束进程
      const handle = { killed: false, kill() { handle.killed = true; sink.onExit(null, 'SIGTERM') } }
      const call = { cmd, args, sink, handle }
      spawns.push(call)
      options.spawn?.(call)
      return handle
    },
    deliver: async (sessionId, message, deliverOptions) => {
      deliveries.push({ sessionId, message, options: deliverOptions })
      return options.deliver ? options.deliver(sessionId, message) : 'accepted'
    },
    now: () => clock.now(),
    secret: () => SECRET,
    log: (level, message) => { logs.push({ level, message }) },
  }
  return { ports, clock, runs, spawns, deliveries, logs, store }
}

/** 成功的 dws JSON 回执。 */
export function ok(result: unknown): RunResult {
  return { code: 0, stdout: JSON.stringify({ success: true, result }), stderr: '' }
}
