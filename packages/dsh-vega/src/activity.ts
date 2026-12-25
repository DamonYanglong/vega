/**
 * The panel RPC of the host: read-only projections of the kernel state and
 * a few bounded actions. Raw tables never reach the client, and the client
 * can pass neither a message nor a command of its own.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { ActivitySnapshot } from './contract.js'
import { createDemoScene, type DemoScene } from './demo.js'
import { DEFAULT_DOT_CONFIG, resolveDotCwd, type DotHostServices } from './dot.js'
import type { PluginState } from './plugin.js'
import { connectionCommand, type ConnectionView } from './connection.js'
import { settingsCommand, type SettingsView } from './settings.js'
import type { ConnectorCard } from './connectors.js'
import type { HandoffLink } from './host.js'

const id = z.string().min(1).max(1024).refine(s => s.trim() === s)
const commandSchema = z.union([
  z.strictObject({ action: z.enum(['pause', 'resume', 'close', 'ignore']), id }),
  z.strictObject({ action: z.literal('deliver'), id, sessionId: id }),
])
const connectorId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)
/** Connector doctor panel: read-only by default; the owner may recheck one connector or turn it on/off. */
const connectorsCommand = z.union([
  z.strictObject({ action: z.literal('recheck'), id: connectorId }),
  z.strictObject({ action: z.literal('toggle'), id: connectorId, enabled: z.boolean() }),
])
const requestSchema = z.union([
  z.strictObject({ mode: z.literal('connection'), command: connectionCommand.optional() }),
  z.strictObject({ mode: z.literal('connectors'), command: connectorsCommand.optional() }),
  z.strictObject({ mode: z.literal('settings'), command: settingsCommand.optional() }),
  z.strictObject({ mode: z.literal('probe') }),
  z.strictObject({ mode: z.literal('home') }),
  z.strictObject({ mode: z.literal('handoffs'), sessionId: z.string().regex(/^session-[A-Za-z0-9_-]{1,128}$/) }),
  z.strictObject({ mode: z.literal('reset') }),
  z.strictObject({ mode: z.literal('demo'), command: z.strictObject({ action: z.literal('demoDecision'), id: z.literal('demo-launch') }) }),
  z.strictObject({ mode: z.enum(['demo', 'live']), command: commandSchema.optional() }),
])

export interface Target { id: string; title: string }
interface Sidebar { taskIds: string[]; workspaceId?: string; extraIds: string[] }
interface Directory {
  list(request: Record<string, never>, signal: AbortSignal): Promise<{ items: readonly {
    sessionId: string; origin?: string; blank: boolean; formatStatus?: string
    projections?: { values?: { title?: string | null } }
  }[] }>
}

type Reply = { ok: true; snapshot: ActivitySnapshot & {
  sessions: Target[]; decisionCount?: number
  sidebar?: Sidebar; needsSetup?: boolean; connection?: ConnectionView; settings?: SettingsView; connectors?: ConnectorCard[]
  handoffs?: Array<HandoffLink & { archived?: boolean }>
} } | { ok: false; error: string }

/** Only the tasks the host registered and the explicit members of the default workspace count; the main session still opens when the lookup fails. */
export async function sidebarFor(source: PluginState['sidebar'], registry: DotHostServices['workspaceRegistry'], dot: string): Promise<Sidebar | undefined> {
  if (!source || !registry) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const lookup = resolveDotCwd(source.cwd) === DEFAULT_DOT_CONFIG.cwd
      ? registry.resolveByPath?.(DEFAULT_DOT_CONFIG.cwd).catch(() => undefined) : undefined
    let timedOut = false
    const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => { timedOut = true; resolve(undefined) }, 150) })
    const rows = await Promise.race([source.tasks(dot), timeout])
    const workspace = await Promise.race([lookup ?? Promise.resolve(undefined), timeout])
    if (rows === undefined) return
    const archived = new Set(registry.archivedSessionIds)
    const taskIds = rows.filter(row => row.id === dot ? false : row.dotSessionId === dot && !archived.has(row.id) && /^session-[A-Za-z0-9_-]{1,128}$/.test(row.id))
      .map(row => row.id)
    if (!workspace || timedOut || typeof workspace.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(workspace.id) ||
        !Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(dot)) {
      return { taskIds, extraIds: [] }
    }
    const registered = new Set(rows.flatMap(row => [row.id]))
    const members = new Set(workspace.sessionIds)
    const extraIds = [...new Set(source.activitySessionIds)].filter(id =>
      /^session-[A-Za-z0-9_-]{1,128}$/.test(id) && id !== dot && members.has(id) && !archived.has(id) && !registered.has(id))
    return { taskIds, workspaceId: workspace.id, extraIds: extraIds.slice(0, 128) }
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

const errors = new Map([
  ['INVALID', '操作参数无效。'], ['STALE', '这条记录已处理或已过期，请刷新。'],
  ['TARGET', '目标会话不可用或已归档，请刷新后重新选择。'],
])
function reason(error: unknown): string {
  return (error instanceof Error && errors.get(error.message)) || '未能确认最新状态，请刷新核对后再操作。'
}

/** The visible directory of the host rather than the live agents: listing wakes no cold session; an action checks its target again. */
export async function listTargets(ctx: Context, signal: AbortSignal): Promise<Target[]> {
  const directory = ctx.get('sessionController') as unknown as Directory
  const { items } = await directory.list({}, signal)
  const workspace = ctx.get('workspaceRegistry') as { archivedSessionIds?: readonly string[] } | undefined
  const archived = new Set(workspace?.archivedSessionIds)
  return items.filter(s => !s.blank && !archived.has(s.sessionId) && s.origin !== 'subagent' &&
    s.origin !== 'side' && s.formatStatus !== 'migration-required')
    .map(s => ({ id: s.sessionId, title: s.projections?.values?.title?.trim() || s.sessionId }))
}

/** Registered by Cordis on the fiber of the plugin and released with it. One entry point. */
export class VegaRemote extends TypertRemoteService {
  private readonly examples = new WeakMap<object, DemoScene>()

  constructor(ctx: Context, private readonly state: PluginState) {
    super(ctx, 'vega')
  }

  // The SRC mode of the gateway reads the value by parameter name: keep `input` as the client's `args.input`.
  @Remote
  async activity(input: unknown, signal: AbortSignal): Promise<Reply> {
    const peer = this.ctx.invocation?.peer
    if (peer?.principal.kind !== 'owner') return { ok: false, error: '仅宿主所有者可查看 Vega 活动。' }
    const parsed = requestSchema.safeParse(input)
    if (!parsed.success) return { ok: false, error: '操作参数无效。' }
    const request = parsed.data
    this.state.activityRpcSeen = true
    // The start handshake only checks the connection and the permission: it reads no session and no message.
    if (request.mode === 'probe') return { ok: true, snapshot: { now: Date.now(), sessions: [], waiting: [], tasks: [], inbox: [] } }
    try {
      if (request.mode === 'connection') {
        const source = this.state.connection
        if (!source) return { ok: false, error: '钉钉连接尚未就绪。' }
        const connection = await source.request(request.command, signal)
        return { ok: true, snapshot: { now: Date.now(), waiting: [], tasks: [], inbox: [], sessions: [], connection } }
      }
      if (request.mode === 'settings') {
        const settings = this.state.settings
        if (!settings) return { ok: false, error: '全局设置尚未就绪。' }
        const view = await settings.request(request.command, signal)
        return { ok: true, snapshot: { now: Date.now(), waiting: [], tasks: [], inbox: [], sessions: [], settings: view } }
      }
      if (request.mode === 'connectors') {
        const catalog = this.state.connectors
        if (!catalog) return { ok: false, error: 'Connector status is not available yet.' }
        if (request.command && !catalog.cards().some(card => card.id === request.command!.id)) return { ok: false, error: 'Unknown connector.' }
        const connectors = request.command ? await catalog.apply(request.command) : catalog.cards()
        return { ok: true, snapshot: { now: Date.now(), waiting: [], tasks: [], inbox: [], sessions: [], connectors } }
      }
      if (request.mode === 'handoffs') {
        const rows = (await this.state.handoffs?.forSource(request.sessionId)) ?? []
        const registry = this.ctx.get('workspaceRegistry') as { archivedSessionIds?: readonly string[] } | undefined
        const archived = new Set(registry?.archivedSessionIds ?? [])
        const handoffs = rows.map(row => ({
          ...row,
          ...(archived.has(row.targetSessionId) ? { archived: true } : {}),
        }))
        return { ok: true, snapshot: { now: Date.now(), waiting: [], tasks: [], inbox: [], sessions: [], handoffs } }
      }
      if (request.mode === 'home') {
        this.state.resolvedChat = undefined
        if (this.state.chatEnabled === false) return { ok: false, error: 'Vega 对话已停用。' }
        if (!this.state.running || !this.state.views) return { ok: false, error: 'Vega 尚未就绪，请检查 vega_status。' }
        const dotSessionId = await this.state.views.dotSession()
        if (!dotSessionId && this.state.connection?.needsSetup) {
          return { ok: true, snapshot: { now: Date.now(), needsSetup: true, sessions: [], waiting: [], tasks: [], inbox: [] } }
        }
        const registry = this.ctx.get('workspaceRegistry') as DotHostServices['workspaceRegistry']
        if (!dotSessionId || registry?.archivedSessionIds?.includes(dotSessionId)) {
          return { ok: false, error: '暂时无法打开 Vega 对话，请检查是否已归档或仍在启动。' }
        }
        // The home view returns no session directory, no task title and no reply: those load when the activity drawer opens.
        const sidebar = await sidebarFor(this.state.sidebar, registry, dotSessionId)
        signal.throwIfAborted()
        this.state.resolvedChat = dotSessionId
        return { ok: true, snapshot: { now: Date.now(), dotSessionId, decisionCount: (await this.state.views.taskCounts()).decision ?? 0,
          ...(sidebar ? { sidebar } : {}),
          ...(this.state.connection?.needsSetup ? { needsSetup: true } : {}),
          sessions: [], waiting: [], tasks: [], inbox: [] } }
      }
      let scene: Pick<NonNullable<PluginState['views']>, 'activity' | 'act'>
      let sessions: Target[]
      if (request.mode === 'live') {
        if (!this.state.running || !this.state.views) return { ok: false, error: 'Vega 尚未就绪，请检查 vega_status 或先体验示例。' }
        scene = this.state.views
        sessions = await listTargets(this.ctx, signal)
      } else {
        if (request.mode === 'reset') this.examples.set(peer, createDemoScene())
        const demo = this.examples.get(peer)
        if (!demo) return { ok: false, error: '示例已失效，请退出后重新体验。' }
        scene = demo
        sessions = demo.sessions
        signal.throwIfAborted()
        if (request.mode === 'demo' && request.command?.action === 'demoDecision') await demo.decide()
      }
      signal.throwIfAborted()
      const command = request.mode !== 'reset' && request.command && request.command.action !== 'demoDecision' ? request.command : undefined
      if (command) await scene.act(command)
      return { ok: true, snapshot: { ...(await scene.activity()), sessions } }
    } catch (error) {
      return { ok: false, error: reason(error) }
    }
  }
}
