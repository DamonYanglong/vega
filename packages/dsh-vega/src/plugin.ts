/**
 * The Cordis plugin of the DSH host: `Config`, `inject` and `apply`.
 *
 * What `apply` builds, in order:
 * 1. the host ports: the `vega` storage domain, subprocesses, delivery, the
 *    clock and the secret;
 * 2. the `HarnessPorts` adapter and the unified stack of the kernel: the event
 *    pipeline, the topic router, the handoff service and the portable tools;
 * 3. the portable tools for every session, and the observation of tool
 *    receipts for the outbound bindings;
 * 4. the Vega conversation (the main session) with its persona and its task tools;
 * 5. the connector runtime: the preflight of every enabled connector; the ready
 *    ones are started and push their events into the pipeline.
 *
 * On dispose everything that was built stops, in reverse order, before the
 * storage domain closes. The kernel routes; the host only adapts.
 *
 * @module dsh-vega/plugin
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { detectDwsAccount, fetchSelfOpenDingTalkId, resolveDwsCommand } from '@vega/connectors/dingtalk'
import type { DingTalkConnectorOptions, DwsAccount } from '@vega/connectors/dingtalk'
import { createGitLabClient } from '@vega/connectors/gitlab'
import { JsonlConnector } from '@vega/connectors/jsonl'
import { multicaClient } from '@vega/connectors/multica'
import { TOPIC_PROFILES_TABLE } from '@vega/core'
import type { EventConnector, TopicProfile } from '@vega/core'
import { pickFlashModel } from './adapter/llm.js'
import { migrateLegacyStore } from './adapter/migration.js'
import { createHarnessAdapter } from './adapter/ports.js'
import type { HarnessAdapter } from './adapter/ports.js'
import { bindPortableTools, createUnifiedStack } from './adapter/unified.js'
import type { ToolAgent } from './adapter/unified.js'
import { VegaRemote } from './activity.js'
import { createConnectorCatalog } from './connectors.js'
import type { ConnectorCard, ConnectorCatalog } from './connectors.js'
import { DEFAULT_ARTIFACT_TTL_MS, DEFAULT_LISTEN, DEFAULT_STALE_AFTER_MS } from './contract.js'
import type { ActivityAction, ActivitySnapshot, ListenerRow, OutboundMessage, Task } from './contract.js'
import { DingTalkConnection } from './connection.js'
import { DEFAULT_DOT_CONFIG, DOT_AGENT_KEY, dotServicesOf, ensureDotSession, installDotAgent, type DotHost, type DotPluginConfig } from './dot.js'
import {
  HandoffLinks, TaskJournal, activitySnapshot, changeWaiting, composeTaskResult, currentTurn, readDotSession, writeDotSession,
} from './host.js'
import type { HostStore } from './host.js'
import { observeToolResults } from './observer.js'
import { createHostPorts, type BusyDeliveryMode, type HostLogger, type HostPortsOptions } from './ports.js'
import { VegaSettings, type FastModelOption } from './settings.js'

/**
 * Plugin Config: the knobs of the host plus what the DingTalk connector needs; the account itself comes from `dws` at start.
 * Keys of an older configuration that are no longer read (`topicRouting`, `observation`, `dot.relay`, …) pass validation untouched: the schema is not strict.
 */
export interface PluginConfig {
  /** `managed`: the owner authorises in the interface. `configured`: kept for hosts with an explicit configuration. */
  connectionMode?: 'managed' | 'configured'
  dwsEnabled?: boolean
  multicaEnabled?: boolean
  /** When the Multica connector is on, personal inbox notices are received unless this is explicitly `false`. */
  multicaInboxEnabled?: boolean
  gitlabEnabled?: boolean
  /**
   * Fast model for routing and cards: `''` picks a flash model of the provider
   * of the Vega conversation, `off` keeps the main model, or `provider:model`.
   */
  fastModel?: string
  /** What happens when the target session is busy: follow-dsh follows the DSH setting, steer interjects, wait-idle waits for an idle turn, queue queues in the host. */
  busyDelivery?: BusyDeliveryMode
  jsonlSources?: Array<{ id: string; partition: string; path: string; replay?: boolean }>
  /** How long an outbound record counts, in ms. */
  artifactTtlMs: number
  /** An event older than this before the checkpoint is stale, in ms. */
  staleAfterMs: number
  /** Listening scope for a host with an explicit configuration. */
  listen: {
    o2o: boolean
    atMe: boolean
    groups: string[]
    /** Direct-chat senders (display name or open id) whose messages the connector drops before the ledger. */
    ignoreSenders: string[]
  }
  /** Executable of the DingTalk CLI: a bare name on PATH or an absolute path. */
  dwsCommand: string
  /** Pinned account (`corpId:userId`); empty takes the single current active account. */
  profile: string
  /** Timeout of one CLI query, in ms. */
  commandTimeoutMs: number
  /** Largest output of one CLI query; only the tail is kept. */
  maxOutputBytes: number
  /** The Vega conversation. */
  dot: DotPluginConfig
}

/** The same values `cordis.patch.yml` writes. */
export const DEFAULT_PLUGIN_CONFIG: PluginConfig = {
  connectionMode: 'managed',
  dwsEnabled: true,
  multicaEnabled: true,
  gitlabEnabled: false,
  fastModel: '',
  busyDelivery: 'follow-dsh',
  jsonlSources: [],
  artifactTtlMs: DEFAULT_ARTIFACT_TTL_MS,
  staleAfterMs: DEFAULT_STALE_AFTER_MS,
  listen: { ...DEFAULT_LISTEN, groups: [...DEFAULT_LISTEN.groups], ignoreSenders: [...DEFAULT_LISTEN.ignoreSenders] },
  dwsCommand: 'dws',
  profile: '',
  commandTimeoutMs: 20_000,
  maxOutputBytes: 4 * 1024 * 1024,
  dot: { ...DEFAULT_DOT_CONFIG },
}

/**
 * The schemastery schema of the plugin Config. DSH validates the `config` of
 * a row with `Config` when it activates; a missing field takes the default
 * here, and a user layer replaces the config as a whole.
 */
export function createConfigSchema(s: Schemastery.Static = z): z<PluginConfig> {
  return s.object({
    connectionMode: s.union([s.const('managed'), s.const('configured')]).default('managed'),
    dwsEnabled: s.boolean().default(true),
    multicaEnabled: s.boolean().default(true),
    // No default: unset follows the connector, and only an explicit false turns the personal inbox off.
    multicaInboxEnabled: s.boolean(),
    gitlabEnabled: s.boolean().default(false),
    fastModel: s.string().default(''),
    busyDelivery: s.union([s.const('follow-dsh'), s.const('steer'), s.const('wait-idle'), s.const('queue')]).default('follow-dsh'),
    jsonlSources: s.array(s.object({
      id: s.string().required(), partition: s.string().required(), path: s.string().required(),
      replay: s.boolean().default(false),
    })).default([]),
    artifactTtlMs: s.number().min(1).default(DEFAULT_PLUGIN_CONFIG.artifactTtlMs),
    staleAfterMs: s.number().min(1).default(DEFAULT_PLUGIN_CONFIG.staleAfterMs),
    listen: s.object({
      o2o: s.boolean().default(DEFAULT_PLUGIN_CONFIG.listen.o2o),
      atMe: s.boolean().default(DEFAULT_PLUGIN_CONFIG.listen.atMe),
      groups: s.array(s.string()).default([...DEFAULT_PLUGIN_CONFIG.listen.groups]),
      ignoreSenders: s.array(s.string()).default([...DEFAULT_PLUGIN_CONFIG.listen.ignoreSenders]),
    }).default({ ...DEFAULT_PLUGIN_CONFIG.listen, groups: [...DEFAULT_PLUGIN_CONFIG.listen.groups], ignoreSenders: [...DEFAULT_PLUGIN_CONFIG.listen.ignoreSenders] }),
    dwsCommand: s.string().default(DEFAULT_PLUGIN_CONFIG.dwsCommand),
    profile: s.string().default(DEFAULT_PLUGIN_CONFIG.profile),
    commandTimeoutMs: s.number().min(1).default(DEFAULT_PLUGIN_CONFIG.commandTimeoutMs),
    maxOutputBytes: s.number().min(1024).default(DEFAULT_PLUGIN_CONFIG.maxOutputBytes),
    dot: s.object({
      enabled: s.boolean().default(DEFAULT_DOT_CONFIG.enabled),
      cwd: s.string().default(DEFAULT_DOT_CONFIG.cwd),
      activitySessionIds: s.array(s.string()).default([]),
      taskRelay: s.union([s.const('wake'), s.const('inject'), s.const('off')]).default(DEFAULT_DOT_CONFIG.taskRelay ?? 'wake'),
    }).default({ ...DEFAULT_DOT_CONFIG }),
  })
}

/** What `vega_status` reports on this host, next to the counters of the pipeline. */
export interface HostStatus {
  running: boolean
  /** Connector rows: the same the settings panel shows. */
  connectors: ConnectorCard[]
  /** Listener rows of the DingTalk subscription. */
  listeners: ListenerRow[]
  tasks: Record<Task['state'], number>
  dotSessionId?: string
  activityMounted?: boolean
  activityRpcSeen?: boolean
  chatEntryResolved?: boolean
  /** Why the start, or a part of it, failed; absent while everything runs. */
  error?: string
}

/** Read-only projections of the kernel for the panel and the status tool. */
export interface HostViews {
  dotSession(): Promise<string | undefined>
  activity(): Promise<ActivitySnapshot>
  act(command: ActivityAction): Promise<void>
  taskCounts(): Promise<Record<Task['state'], number>>
  status(): Promise<HostStatus>
}

/** State of one plugin instance, read by the panel RPC. */
export interface PluginState {
  connection?: DingTalkConnection
  settings?: VegaSettings
  connectors?: ConnectorCatalog
  handoffs?: HandoffLinks
  views?: HostViews
  running: boolean
  chatEnabled?: boolean
  resolvedChat?: string
  sidebar?: { cwd: string; activitySessionIds?: string[]; tasks(dot: string): Promise<Task[]> }
  activityMounted?: boolean
  activityRpcSeen?: boolean
  readDotInstall?(sessionId: string): Promise<boolean | undefined>
  error?: string
}

/** The plugin object (what a function plugin exports). */
export interface VegaPlugin {
  name: string
  inject: string[]
  Config: z<PluginConfig>
  apply(ctx: Context, config: PluginConfig): Promise<void>
}

/** Replaceable dependencies of `createVegaPlugin`; tests and isolated drills inject theirs. */
export interface VegaPluginDependencies {
  /** Connectors built by the code that runs the plugin (a local stream, a test double). Neither a config file nor a message can name a module. */
  connectors?: readonly EventConnector[]
  multicaClient?: typeof multicaClient
  /** Path of the personal Multica profile the placeholder probe reads; default `~/.multica/config.json`. Tests and isolated drills name a path of their own. */
  multicaConfigPath?: string
  gitlabClient?: typeof createGitLabClient
  /** Factory of the connector catalog, default `createConnectorCatalog`. */
  connectorCatalog?: typeof createConnectorCatalog
  /** Factory of the host ports, default `createHostPorts`. */
  createPorts?: (services: Parameters<typeof createHostPorts>[0], options: HostPortsOptions) => ReturnType<typeof createHostPorts>
  /** Account probe, default `detectDwsAccount`. */
  detectAccount?: typeof detectDwsAccount
  /** Reads the open id of the owner, default `fetchSelfOpenDingTalkId`. */
  fetchSelfOpenId?: typeof fetchSelfOpenDingTalkId
  /** Subscription to tool receipts, default `observeToolResults`. */
  observe?: typeof observeToolResults
  /** The schemastery of the Config schema (a static factory); default `@deepseek-ai/schemastery`. */
  schema?: Schemastery.Static
}

/**
 * Reads an optional service. Cordis throws `cannot get property "x" without
 * inject` for a service that `inject` does not name, and every name there is
 * an activation precondition: a service that is used when present and skipped
 * otherwise is read with `ctx.get(name)`. A fake ctx of a test has no `get`
 * and falls back to the property.
 */
function optionalService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (name: string) => T | undefined }).get
  if (typeof getter === 'function') return getter.call(ctx, name)
  return (ctx as unknown as Record<string, T | undefined>)[name]
}

/** The services of the host the ports need; the required ones are named in `inject`. */
function hostServicesOf(ctx: Context): Parameters<typeof createHostPorts>[0] {
  const view = ctx as unknown as Record<string, unknown>
  return {
    storageDomain: view.storageDomain,
    subprocess: view.subprocess,
    sessionController: view.sessionController,
    workspaceRegistry: optionalService(ctx, 'workspaceRegistry'),
    settings: optionalService(ctx, 'settings'),
    sessions: view.sessions,
    credentials: optionalService(ctx, 'credentials'),
    // Read by the kernel ports too: a visible session a handoff opens is named after its title.
    sessionTitle: optionalService(ctx, 'sessionTitle'),
    logger: ctx.logger,
  } as Parameters<typeof createHostPorts>[0]
}

const IDLE_TASKS = (): Record<Task['state'], number> => ({ running: 0, waiting: 0, decision: 0, completed: 0, failed: 0 })

/** Waits for the outbound confirmations of a session that already started, so that a turn is not settled before its records are written. */
class OutboundWaits {
  readonly #pending = new Map<string, Set<Promise<unknown>>>()

  track<T>(sessionId: string, work: Promise<T>): Promise<T> {
    const jobs = this.#pending.get(sessionId) ?? new Set<Promise<unknown>>()
    this.#pending.set(sessionId, jobs)
    jobs.add(work)
    const remove = () => {
      jobs.delete(work)
      if (!jobs.size) this.#pending.delete(sessionId)
    }
    void work.then(remove, remove)
    return work
  }

  async settle(sessionId: string): Promise<void> {
    await Promise.allSettled([...(this.#pending.get(sessionId) ?? [])])
  }
}

/**
 * Assembles the plugin of this host around the kernel.
 * @param dependencies - replaceable dependencies (tests, isolated drills).
 * @returns the plugin object.
 */
export function createVegaPlugin(dependencies: VegaPluginDependencies = {}): VegaPlugin {
  const createPorts = dependencies.createPorts ?? createHostPorts
  const detectAccount = dependencies.detectAccount ?? detectDwsAccount
  const fetchSelf = dependencies.fetchSelfOpenId ?? fetchSelfOpenDingTalkId
  const observe = dependencies.observe ?? observeToolResults
  const schema = dependencies.schema ?? z

  return {
    name: 'dsh-vega',
    // credentials is optional: without it the deduplication secret falls back to the `secrets` table of the `vega` domain (ports.ts).
    inject: ['tools', 'storageDomain', 'subprocess', 'sessionController', 'sessions'],
    Config: createConfigSchema(schema),

    async apply(ctx, config) {
      const state: PluginState = { running: false, chatEnabled: config.dot.enabled }
      let liveBusyDelivery: BusyDeliveryMode | undefined
      let liveFastModel: string | undefined
      const ports = createPorts(hostServicesOf(ctx), {
        defaultTimeoutMs: config.commandTimeoutMs,
        maxOutputBytes: config.maxOutputBytes,
        busyDelivery: () =>
          liveBusyDelivery ??
          ((ctx as unknown as { fiber?: { effectiveConfig?: PluginConfig } }).fiber?.effectiveConfig?.busyDelivery ??
            config.busyDelivery ??
            'follow-dsh'),
      })
      const log: HostLogger = ctx.logger
      /** Stops what was built, in reverse order; the storage domain closes after all of them. */
      const teardown: Array<() => Promise<void> | void> = []
      const onDispose = (run: () => Promise<void> | void) => { teardown.push(run) }
      ctx.effect(() => async () => {
        state.running = false
        for (const run of teardown.reverse()) {
          try { await run() } catch (error) { log.warn('%s', `vega: a part did not stop cleanly: ${String(error)}`) }
        }
        teardown.length = 0
        await ports.dispose()
      })
      await ports.init()
      const { meta, tasks, bindings } = await ports.store()
      const hostStore: HostStore = { meta, tasks, bindings }
      const services = hostServicesOf(ctx)
      const dotServices = dotServicesOf(ctx)

      // 1. The Vega conversation: the main session of the kernel. An upgrade keeps the conversation an older build recorded.
      const journal = new TaskJournal(() => Promise.resolve(hostStore), ports.now)
      let dotSessionId = await readDotSession(meta).catch(() => undefined)
      /** Tells the Vega conversation what a task reported; the report is only data to it. */
      const notifyTask = async (task: Task, kind: Parameters<typeof composeTaskResult>[1]): Promise<boolean> => {
        const mode = config.dot.taskRelay ?? 'wake'
        if (!mode || mode === 'off' || !dotSessionId || dotSessionId !== task.dotSessionId || dotSessionId === task.id) return false
        return (await ports.deliver(dotSessionId, composeTaskResult(task, kind), { wake: mode === 'wake' }).catch(() => 'failed' as const)) !== 'failed'
      }
      const dotHost: DotHost = {
        dotSession: async () => dotSessionId,
        async setDotSession(sessionId) {
          await writeDotSession(meta, sessionId)
          dotSessionId = sessionId
        },
        registerTask: input => journal.register(input, dotSessionId ?? ''),
        beginTask: id => journal.begin(id),
        async reportTask(id, state, text) {
          const task = await journal.report(id, state, text)
          return task ? notifyTask(task, state) : false
        },
        async settleTask(id, outcome, lastText) {
          const task = await journal.settle(id, outcome, lastText)
          return task ? notifyTask(task, task.state === 'waiting' ? 'waiting' : outcome) : false
        },
      }

      // 2. Settings and the connection of the owner.
      const settings = new VegaSettings({
        meta,
        defaults: {
          fastModel: config.fastModel ?? '',
          busyDelivery: config.busyDelivery ?? 'follow-dsh',
          gitlabEnabled: config.gitlabEnabled === true,
        },
        async onChange(next) {
          liveBusyDelivery = next.busyDelivery
          liveFastModel = next.fastModel
          // NOTE: a connector is switched on its card only, so a saved setting never opens or closes one.
        },
        async listModels() {
          const llm = optionalService<{
            listProviders?: () => ReadonlyArray<{ id: string; name?: string }>
            listModels?: (provider: string) => Promise<ReadonlyArray<{ id: string; name?: string }>>
          }>(ctx, 'llm')
          const availableModels: FastModelOption[] = []
          if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
            const providers = llm.listProviders()
            const rows = await Promise.all(providers.map(async p => ({
              providerId: p.id,
              providerName: p.name?.trim() || p.id,
              models: await llm.listModels!(p.id).catch(() => []),
            })))
            for (const { providerId, providerName, models } of rows) {
              for (const m of models) {
                if (!m?.id) continue
                availableModels.push({
                  value: `${providerId}:${m.id}`,
                  providerId,
                  provider: providerName,
                  name: m.name?.trim() || m.id,
                  ...(/flash/i.test(m.id) ? { flash: true } : {}),
                })
              }
            }
          }
          const agents = optionalService<{
            get?: (id: string) => { id: string; model?: { current?: () => { provider: string; model: string } | undefined } } | undefined
          }>(ctx, 'agents')
          const route = dotSessionId ? agents?.get?.(dotSessionId)?.model?.current?.() : undefined
          const primaryProvider = route?.provider?.trim() || undefined
          const primaryHit = route ? availableModels.find(m => m.value === `${route.provider}:${route.model}`) : undefined
          const primaryModel = route?.provider && route?.model
            ? `${primaryHit?.provider ?? route.provider} / ${primaryHit?.name ?? route.model}`
            : undefined
          let autoResolvedModel: string | undefined
          if (primaryProvider) {
            const sameProvider = availableModels
              .filter(m => m.providerId === primaryProvider)
              .map(m => ({ id: m.value.slice(primaryProvider.length + 1), label: `${m.provider} / ${m.name}` }))
            const flashId = pickFlashModel(sameProvider)
            autoResolvedModel = sameProvider.find(m => m.id === flashId)?.label ?? primaryModel
          }
          return {
            availableModels,
            ...(primaryProvider ? { primaryProvider } : {}),
            ...(primaryModel ? { primaryModel } : {}),
            ...(autoResolvedModel ? { autoResolvedModel } : {}),
          }
        },
      })
      await settings.init()
      state.settings = settings
      liveFastModel = settings.fastModel
      liveBusyDelivery = settings.busyDelivery
      // The sidebar navigates to every task of the conversation; the window of the drawer is for the drawer.
      if (config.dot.enabled) state.sidebar = { cwd: config.dot.cwd, activitySessionIds: config.dot.activitySessionIds, tasks: dot => journal.rows(dot) }

      const managed = config.connectionMode !== 'configured'
      let ready = false
      let reloading = false
      let disposed = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let dingtalk: EventConnector & { listeners?(): ListenerRow[] } | undefined
      const connection = new DingTalkConnection({
        ports, meta, binary: config.dwsCommand, timeoutMs: config.commandTimeoutMs,
        enabled: managed && config.dwsEnabled !== false, configured: !managed && config.dwsEnabled !== false,
        configuredProfile: config.profile.trim(),
        async snapshot() {
          return { ready, listeners: dingtalk?.listeners?.() ?? [] }
        },
        reload() {
          // The old callbacks are closed first, then the host is asked to restart this plugin only: the confirmed scope is read back from the domain.
          if (disposed || reloading) return
          reloading = true
          state.running = false
          // The gateway first hands the receipt of the command to the owner, so a disconnect is not taken for a failure and repeated.
          timer = setTimeout(() => {
            if (!disposed) void ctx.fiber.restart().catch(() => {
              log.warn('%s', 'vega: applying the connection settings failed; reload the plugin')
            })
          }, 120)
          timer.unref()
        },
      })
      state.connection = connection
      onDispose(() => { disposed = true; clearTimeout(timer); connection.close() })
      const linked = await connection.start()

      // 3. The account of the DingTalk connector: the one the owner bound, or the current account of the CLI.
      let dwsCommand = config.dwsCommand
      let account: DwsAccount | undefined
      let selfOpenId: string | undefined
      if (linked) {
        dwsCommand = linked.binary
        account = linked.account
        try { selfOpenId = await fetchSelf(ports.run, account.profile, { dwsCommand, timeoutMs: config.commandTimeoutMs }) }
        catch { /* Without the id of the owner the sender of a recovered record is not guessed. */ }
      } else if (managed) {
        // The owner has not bound an account yet: nothing is listened to until the connection panel is done.
      } else if (config.dwsEnabled !== false) {
        try {
          dwsCommand = await resolveDwsCommand(ports.run, dwsCommand, { timeoutMs: config.commandTimeoutMs })
          account = await detectAccount(ports.run, { dwsCommand, profile: config.profile, timeoutMs: config.commandTimeoutMs })
        } catch {
          // The original error can carry an account, a path or the output of the CLI. Only an actionable classification reaches the status.
          state.error = '无法确定 dws 账号，请检查配置。尚未登录时请先 dws login。'
          log.error('%s', `vega: ${state.error}`)
        }
        if (account) {
          try {
            selfOpenId = await fetchSelf(ports.run, account.profile, { dwsCommand, timeoutMs: config.commandTimeoutMs })
          } catch { /* The connector completes the identity after the first outbound read-back. */ }
          if (!selfOpenId) ports.log('warn', 'vega: the open id of the owner was not read; own messages are filtered once the first outbound message is confirmed')
        }
      }
      const dingtalkConfig: DingTalkConnectorOptions['config'] = {
        accountId: account?.accountId ?? '',
        corpId: account?.corpId ?? '',
        ...(account ? { dwsBinary: dwsCommand } : {}),
        artifactTtlMs: config.artifactTtlMs,
        listen: linked
          ? {
            liveOnly: true,
            recoveryRevision: linked.revision,
            o2o: linked.choice.o2o,
            atMe: linked.choice.atMe,
            groups: [...linked.choice.groupIds],
            ignoreSenders: [...linked.choice.ignoreSenders],
          }
          : account
            ? { o2o: config.listen.o2o, atMe: config.listen.atMe, groups: [...config.listen.groups], ignoreSenders: [...config.listen.ignoreSenders] }
            : { o2o: false, atMe: false, groups: [], ignoreSenders: [] },
        staleAfterMs: config.staleAfterMs,
      }

      // 4. The kernel behind the adapter of this host.
      const adapter: HarnessAdapter = createHarnessAdapter({
        ctx,
        services,
        host: { run: ports.run, spawn: ports.spawn, deliver: ports.deliver, now: ports.now, secret: ports.secret, log: ports.log },
        ...('domain' in ports && typeof ports.domain === 'function' ? { domain: () => ports.domain() } : {}),
        anchorSession: async () => dotSessionId,
        fastModel: () => liveFastModel,
        // A task of the Vega conversation may run a turn Vega opened on the instruction of the owner; any other session has no such turn.
        taskOf: async sessionId => { const task = await tasks.get(sessionId); return task?.id === sessionId && task.dotSessionId !== sessionId },
      })
      // Imports the open waits and v2 recall cards of an older build into the unified tables, once: idempotent and never blocks the start.
      await Promise.all([ports.store(), adapter.ports.storage.table<TopicProfile>(TOPIC_PROFILES_TABLE)])
        .then(([store, topicProfiles]) => migrateLegacyStore({ ...store, topicProfiles }, ports.now()))
        .then(
          result => { if (result.migrated) ports.log('info', 'legacy waits imported into the unified bindings table', { ...result.imported, skipped: result.skipped }) },
          error => ports.log('warn', 'legacy waits could not be imported into the unified bindings table', { error: String(error) }),
        )
      const handoffs = new HandoffLinks(() => Promise.resolve(meta), ports.now)
      state.handoffs = handoffs
      const outbound = new OutboundWaits()
      let catalog: ConnectorCatalog | undefined
      const stack = await createUnifiedStack({
        ports: adapter.ports,
        mainSession: async () => dotSessionId,
        connector: id => catalog?.connector(id),
        partitionOf: id => catalog?.connector(id)?.partition?.(),
        status: async () => ({ ...(await status()) }),
        log: (level, message, extra) => ports.log(level, message, extra),
      })
      onDispose(() => stack.stop())

      // Every session gets the portable tools. The card of a handoff is keyed by the turn of the source session.
      const afterRun = async (name: string, agent: ToolAgent | undefined, result: Record<string, unknown>): Promise<void> => {
        if (name !== 'vega_handoff' || !agent) return
        const session = agent.session as { seq?: number; readEvents?(from: number, to?: number): Promise<readonly { type: string; seq: number; data: unknown }[]> }
        const turn = await currentTurn(session).catch(() => undefined)
        if (turn === undefined) return
        await handoffs.record({
          id: `handoff:${String(result.sessionId)}`, sourceSessionId: agent.id, sourceTurn: turn.turn,
          targetSessionId: String(result.sessionId), title: String(result.title), cwd: String(result.cwd), workspaceTitle: String(result.workspaceTitle),
          autoStarted: true, transferredTotal: Number(result.transferred) || 0, createdAt: ports.now(),
        })
      }
      const toolNames = bindPortableTools(stack.toolbox, adapter, tool => {
        const off = ctx.tools.register(tool)
        onDispose(off)
      }, { afterRun }, (level, message, extra) => ports.log(level, message, extra))
      ports.log('info', 'vega tools registered', { tools: toolNames })

      /** The status of the host, as `vega_status` and the panel read it. */
      async function status(): Promise<HostStatus> {
        const cards = catalog?.cards() ?? []
        const dot = dotSessionId
        return {
          running: state.running,
          connectors: cards,
          listeners: dingtalk?.listeners?.() ?? [],
          tasks: dot ? await journal.counts(dot).catch(() => IDLE_TASKS()) : IDLE_TASKS(),
          ...(dot ? { dotSessionId: dot } : {}),
          ...(state.activityMounted ? { activityMounted: true } : {}),
          ...(state.activityRpcSeen ? { activityRpcSeen: true } : {}),
          ...(dot && state.resolvedChat === dot ? { chatEntryResolved: true } : {}),
          ...(state.error ? { error: state.error } : {}),
        }
      }

      const views: HostViews = {
        dotSession: async () => dotSessionId,
        activity: async () => activitySnapshot(hostStore, ports.now(), dotSessionId),
        async act(command) {
          // Unmatched events go to the main session, so a wait is only paused, resumed or closed here.
          if (typeof command.id !== 'string' || !command.id.trim() || !await changeWaiting(hostStore, command, ports.now())) throw new Error('STALE')
        },
        taskCounts: () => journal.counts(dotSessionId ?? '').catch(() => IDLE_TASKS()),
        status,
      }
      state.views = views
      ctx.inject?.(['typertGateway'], scope => {
        new VegaRemote(scope, state)
        scope.effect(() => {
          state.activityMounted = true
          return () => { state.activityMounted = false; state.activityRpcSeen = false; state.resolvedChat = undefined }
        })
      })

      // 5. The Vega conversation: the agent hooks first, then the session is found or created (its creation fires `agent/created`).
      // A fresh install shows the connection choice first; the install itself makes no model call. An upgrade keeps the conversation.
      if (config.dot.enabled && (!connection.needsSetup || dotSessionId)) {
        const startedAt = Date.now()
        state.readDotInstall = async sessionId => {
          try {
            const row = await meta.get(DOT_AGENT_KEY)
            if (!row) return undefined
            const result = JSON.parse(row.value) as { agent?: string; at?: number; installed?: boolean; tool?: boolean; sections?: boolean }
            if (result?.agent !== sessionId || !(result.at! >= startedAt)) return undefined
            return result.installed === true && result.tool === true && result.sections === true
          } catch { return undefined }
        }
        const dotDeps = {
          services: dotServices, vega: dotHost, config: config.dot, log,
          awaitOutbound: (id: string) => outbound.settle(id),
          ports: { store: () => Promise.resolve(hostStore) },
        }
        onDispose(installDotAgent(dotDeps))
        try {
          const dot = await ensureDotSession(dotDeps)
          if (dot !== undefined) ports.log('info', 'vega dot conversation ready', { sessionId: dot.sessionId, created: dot.created })
        } catch (error) {
          // Replies still reach their sessions without the Vega conversation; vega_status shows that there is no main session.
          state.error = `Vega 对话未能就绪：${error instanceof Error ? error.message : String(error)}`
          log.warn('%s', `vega: ${state.error}`)
        }
      }

      // 6. The connectors: preflight all, start the ready ones, suspend the others; their events go into the pipeline.
      const notifyMain = async (message: OutboundMessage): Promise<boolean> => {
        const target = state.running && config.dot.enabled ? dotSessionId : undefined
        if (!target) return false
        return (await ports.deliver(target, message).catch(() => 'failed' as const)) !== 'failed'
      }
      const extra: EventConnector[] = [...dependencies.connectors ?? []]
      for (const { id, partition, path, replay } of config.jsonlSources ?? []) {
        extra.push(new JsonlConnector({ id, path, partition, replay: replay === true }))
      }
      catalog = await (dependencies.connectorCatalog ?? createConnectorCatalog)({
        ports,
        config: dingtalkConfig,
        dwsCommand,
        ...(account ? { profile: account.profile } : {}),
        selfOpenId: () => selfOpenId,
        // Seeds only: a channel is on before the owner used its card; the switch stored there wins over all of these.
        // The flag the settings kept for GitLab is still read, so an owner who turned it on there keeps the channel.
        enabled: { dingtalk: account !== undefined, gitlab: settings.gitlabEnabled === true, multica: config.multicaEnabled === true },
        multicaInbox: config.multicaInboxEnabled !== false,
        gitlabClient: dependencies.gitlabClient,
        multicaClient: dependencies.multicaClient,
        multicaConfigPath: dependencies.multicaConfigPath,
        commandTimeoutMs: config.commandTimeoutMs,
        runtime: adapter.ports,
        ingest: (_connector, event) => stack.pipeline.ingest(event),
        notify: notifyMain,
        extra,
        fixed: ['dingtalk'],
      })
      state.connectors = catalog
      onDispose(() => catalog!.stop())
      dingtalk = catalog.connector('dingtalk')

      await stack.start()
      const cards = await catalog.start()
      state.running = true
      ready = true
      connection.monitor()
      if (cards.some(card => card.enabled)) {
        const off = observe(ctx, {
          ownerTurn: session => adapter.ownerTurn(session as never),
          observe: call => outbound.track(call.sessionId, catalog!.observe(call)),
          now: ports.now,
        }, (level, message, extra) => ports.log(level, message, extra))
        onDispose(off)
      }
      ports.log('info', 'vega started', {
        connectors: cards.map(card => ({ connector: card.id, enabled: card.enabled, state: card.state, ...(card.lastError ? { error: card.lastError } : {}) })),
        dotSessionId,
      })
    },
  }
}
