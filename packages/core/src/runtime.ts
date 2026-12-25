/**
 * `VegaRuntime`: owns the lifecycle of every registered `EventConnector` on
 * top of the `HarnessPorts`.
 *
 * - `start()` runs the preflight of all enabled connectors concurrently,
 *   starts the ready ones, suspends the others and delivers one
 *   deduplicated reminder for new failures to the main session.
 * - `recheck()` runs the preflight of one connector again and hot-starts it
 *   when it is ready now (the "Recheck" button of the settings panel).
 * - `setEnabled()` toggles a connector and persists the choice.
 * - `observeToolExecution()` fans a tool receipt out to the running
 *   connectors' `observeOutbound()` and registers the returned bindings.
 *
 * Events emitted by connectors go to the `ingest` sink. The runtime knows
 * nothing about channels: a connector that is suspended never gets a child
 * process, and a failing one never blocks the others.
 */
import { bindingKey, listBindings, registerBinding } from './bindings.js'
import type { PreflightAlert } from './preflight/alert.js'
import { PreflightDoctor } from './preflight/doctor.js'
import type {
  ConnectorBindingAccess, ConnectorBindingPatch, ConnectorEnv, ConnectorRuntimeContext, EventConnector, ObservedToolExecution,
} from './contracts/eventConnector.js'
import type { EventAck, VegaEvent } from './contracts/vegaEvent.js'
import type { ConnectorState, PreflightReport } from './contracts/preflightReport.js'
import type { HarnessPorts, LogLevel } from './contracts/harnessPorts.js'
import type { SessionBinding, SessionBindingInput } from './contracts/sessionBinding.js'
import type { KvTable } from './contracts/kv.js'
import { errorCodeOf } from './contracts/preflightReport.js'

const ENABLED_KEY = 'connector-enabled:v1'
const CURSOR_KEY = 'connector-cursor:v1'

interface Entry {
  connector: EventConnector
  abort?: AbortController
  state: ConnectorState
  report?: PreflightReport
  lastError?: string
  lastEventAt?: number
}

/** Row shown by `vega_status.connectors` and the settings panel. */
export interface ConnectorView {
  id: string
  displayName: { en: string; zh: string }
  toolName?: string
  enabled: boolean
  state: ConnectorState
  /** Account/dataset key, when the connector has one. */
  partition?: string
  report?: PreflightReport
  /** Latest error code reported by the connector itself (`CONNECTOR_*` while suspended). */
  lastError?: string
  lastEventAt?: number
}

export interface VegaRuntimeOptions {
  ports: Pick<HarnessPorts, 'storage' | 'process' | 'now' | 'log'>
  /** Read-only configuration handed to the connectors. */
  config?: ConnectorEnv['config']
  /** Receives every event of every connector; resolves with the kernel's acknowledgement. */
  ingest: (connector: EventConnector, event: VegaEvent) => Promise<EventAck>
  /** Delivers the preflight reminder to the main session; absent in hosts without one. */
  notifyMainSession?: (alert: PreflightAlert) => Promise<boolean>
  /** Preflight timeout per connector (default 5 s). */
  preflightTimeoutMs?: number
  /**
   * `false` only preflights the connectors and reports them ready without
   * starting their streams (a host that still runs them elsewhere). Default `true`.
   */
  startConnectors?: boolean
}

interface Tables {
  meta: KvTable<{ value: string }>
  bindings: KvTable<SessionBinding>
  doctor: PreflightDoctor
}

const ENABLED_BY_DEFAULT = true

export class VegaRuntime {
  readonly #options: VegaRuntimeOptions
  readonly #entries = new Map<string, Entry>()
  readonly #enabled = new Map<string, boolean>()
  /** Enabled choice suggested at registration, used until the owner toggles the connector. */
  readonly #seeded = new Map<string, boolean>()
  #tables?: Promise<Tables>

  constructor(options: VegaRuntimeOptions) {
    this.#options = options
    // Preferences load in the background so the synchronous views see them as soon as possible.
    void this.#open().catch(() => {})
  }

  #log(level: LogLevel, message: string, extra?: Record<string, unknown>): void {
    this.#options.ports.log?.(level, message, extra)
  }

  #partition(connector: EventConnector): string | undefined {
    try {
      const value = connector.partition?.()
      return typeof value === 'string' && value ? value : undefined
    } catch {
      return undefined
    }
  }

  #open(): Promise<Tables> {
    if (!this.#tables) {
      this.#tables = (async () => {
        const storage = this.#options.ports.storage
        const meta = await storage.table<{ value: string }>('meta')
        const bindings = await storage.table<SessionBinding>('bindings')
        const stored = await meta.get(ENABLED_KEY)
        if (stored) {
          try {
            const map = JSON.parse(stored.value) as Record<string, unknown>
            for (const [id, value] of Object.entries(map)) if (typeof value === 'boolean') this.#enabled.set(id, value)
          } catch { /* an unreadable preference falls back to the defaults */ }
        }
        const doctor = new PreflightDoctor({
          meta, now: () => this.#options.ports.now(), env: () => this.#env(),
          ...(this.#options.preflightTimeoutMs !== undefined ? { timeoutMs: this.#options.preflightTimeoutMs } : {}),
          log: (level, message, extra) => this.#log(level, message, extra),
        })
        return { meta, bindings, doctor }
      })().catch(error => {
        this.#tables = undefined
        throw error
      })
    }
    return this.#tables
  }

  #env(): ConnectorEnv {
    const ports = this.#options.ports
    return { process: ports.process, config: this.#options.config ?? {}, now: () => ports.now(), log: (level, message, extra) => this.#log(level, message, extra) }
  }

/** Read/update view of the `bindings` table, scoped to one connector and its partition. */
  #bindingAccess(connector: EventConnector, table: KvTable<SessionBinding>): ConnectorBindingAccess {
    const connectorId = connector.id
    const partition = this.#partition(connector)
    const now = () => this.#options.ports.now()
    return {
      async list(filter = {}) {
        return listBindings(table, { ...filter, connector: connectorId, ...(partition ? { partition } : {}) }, now())
      },
      async update(id, patch: ConnectorBindingPatch) {
        const key = bindingKey(id)
        const current = await table.get(key)
        if (!current || current.connector !== connectorId || (partition !== undefined && current.partition !== partition)) return undefined
        // The scope is fixed: a connector can neither move a binding to another connector nor to another partition.
        const next: SessionBinding = { ...current, ...patch, connector: current.connector, partition: current.partition }
        await table.put(key, next)
        return next
      },
    }
  }

  /** The runtime context of one connector: its own abort signal, the ingest sink and its slice of the store. */
  async #context(entry: Entry, tables: Tables): Promise<ConnectorRuntimeContext> {
    const connector = entry.connector
    const partition = this.#partition(connector)
    const cursorKey = `${CURSOR_KEY}:${connector.id}${partition ? `:${partition}` : ''}`
    const env = this.#env()
    const abort = entry.abort!
    return {
      ...env,
      signal: abort.signal,
      emit: async event => {
        const ack = await this.#options.ingest(connector, event)
        if (ack === 'processed' || ack === 'duplicate') entry.lastEventAt = this.#options.ports.now()
        return ack
      },
      cursor: async () => {
        const stored = await tables.meta.get(cursorKey)
        if (!stored) return undefined
        try {
          const saved = JSON.parse(stored.value) as { cursor?: unknown; lastEventAt?: unknown }
          return { ...(typeof saved.cursor === 'string' ? { cursor: saved.cursor } : {}), ...(typeof saved.lastEventAt === 'number' ? { lastEventAt: saved.lastEventAt } : {}) }
        } catch {
          return undefined
        }
      },
      checkpoint: async (cursor, lastEventAt) => {
        await tables.meta.put(cursorKey, { value: JSON.stringify({ cursor, ...(lastEventAt !== undefined ? { lastEventAt } : {}) }) })
      },
      status: (state, error) => {
        // Reports of a stopped or restarted connector no longer describe the current run.
        if (abort.signal.aborted || entry.abort !== abort) return
        if (state === 'ready') {
          entry.state = 'running'
          entry.lastError = undefined
        } else if (state === 'failed') {
          entry.state = 'failed'
          entry.lastError = error ?? 'CONNECTOR_CHECK_FAILED'
        } else {
          entry.lastError = error ?? 'CONNECTOR_RETRYING'
        }
      },
      bindings: this.#bindingAccess(connector, tables.bindings),
      bind: async (sessionId, input) => {
        // The connector and its partition are fixed by the runtime; a connector cannot write on behalf of another one.
        const scoped: SessionBindingInput = { ...input, connector: connector.id, ...(partition ? { partition } : {}) }
        return (await registerBinding(tables.bindings, sessionId, scoped, this.#options.ports.now())).binding
      },
    }
  }

  /**
   * Adds a connector. Registering the same id twice replaces the previous
   * instance (after stopping it). `enabled` seeds the choice for a host whose
   * configuration already says whether the owner wants the channel; a stored
   * toggle of the owner always wins.
   */
  /** Resolves once the stored preferences are loaded; views read before that show the registration seeds. */
  async whenReady(): Promise<void> {
    await this.#open()
  }

  register(connector: EventConnector, options: { enabled?: boolean } = {}): void {
    if (options.enabled !== undefined) this.#seeded.set(connector.id, options.enabled)
    const previous = this.#entries.get(connector.id)
    if (previous) {
      previous.abort?.abort()
      void previous.connector.stop().catch(() => {})
    }
    this.#entries.set(connector.id, { connector, state: 'idle' })
  }

  /** The connector registered under `id`. */
  connector(connectorId: string): EventConnector | undefined {
    return this.#entries.get(connectorId)?.connector
  }

  isEnabled(connectorId: string): boolean {
    return this.#enabled.get(connectorId) ?? this.#seeded.get(connectorId) ?? ENABLED_BY_DEFAULT
  }

  get(connectorId: string): ConnectorView | undefined {
    const entry = this.#entries.get(connectorId)
    return entry ? this.#view(entry) : undefined
  }

  list(): ConnectorView[] {
    return [...this.#entries.values()].map(entry => this.#view(entry))
  }

  #view(entry: Entry): ConnectorView {
    const { connector } = entry
    const view: ConnectorView = {
      id: connector.id, displayName: { en: connector.displayName.en, zh: connector.displayName.zh },
      enabled: this.isEnabled(connector.id), state: entry.state,
    }
    if (connector.toolName !== undefined) view.toolName = connector.toolName
    const partition = this.#partition(connector)
    if (partition !== undefined) view.partition = partition
    if (entry.report) view.report = entry.report
    if (entry.lastError) view.lastError = entry.lastError
    if (entry.lastEventAt !== undefined) view.lastEventAt = entry.lastEventAt
    return view
  }

  /**
   * Preflights every enabled connector, starts the ready ones, suspends the
   * others and reminds the main session once about new failures.
   */
  async start(): Promise<ConnectorView[]> {
    const tables = await this.#open()
    const enabled = [...this.#entries.values()].filter(entry => this.isEnabled(entry.connector.id))
    const check = await tables.doctor.checkAll(enabled.map(entry => entry.connector))
    for (const { connector, report } of check.checked) this.#entries.get(connector.id)!.report = report
    // A broken connector never holds back the healthy ones: ready connectors start independently.
    await Promise.all([
      ...check.ready.map(report => (this.#options.startConnectors === false ? this.#idle(this.#entries.get(report.connector)!) : this.#launch(this.#entries.get(report.connector)!))),
      ...check.suspended.map(report => this.#suspend(this.#entries.get(report.connector)!)),
    ])
    const result = await tables.doctor.reconcile(check, { notify: alert => this.#options.notifyMainSession?.(alert) ?? Promise.resolve(false) })
    if (result.notified) this.#log('info', 'runtime: preflight reminder delivered', { connectors: result.alert!.items.map(item => item.connector) })
    return this.list()
  }

  async #launch(entry: Entry): Promise<void> {
    if (entry.abort && (entry.state === 'starting' || entry.state === 'running')) return
    await entry.connector.stop().catch(() => {})
    entry.abort?.abort()
    const abort = new AbortController()
    entry.abort = abort
    entry.state = 'starting'
    entry.lastError = undefined
    const tables = await this.#open()
    try {
      await entry.connector.start(await this.#context(entry, tables))
      if (abort.signal.aborted) {
        await entry.connector.stop().catch(() => {})
        return
      }
      if (entry.state === 'starting') entry.state = 'running'
      this.#log('info', 'runtime: connector started', { connector: entry.connector.id })
    } catch (error) {
      if (entry.abort === abort) {
        entry.state = 'failed'
        entry.lastError = error instanceof Error && /^CONNECTOR_[A-Z_]+$/.test(error.message) ? error.message : 'CONNECTOR_CHECK_FAILED'
      }
      abort.abort()
      await entry.connector.stop().catch(() => {})
      this.#log('warn', 'runtime: connector failed to start', { connector: entry.connector.id })
    }
  }

  /** Ready but deliberately not started: the host runs the stream elsewhere for now. */
  async #idle(entry: Entry): Promise<void> {
    entry.abort?.abort()
    entry.abort = undefined
    await entry.connector.stop().catch(() => {})
    entry.state = 'idle'
    entry.lastError = undefined
  }

  async #suspend(entry: Entry): Promise<void> {
    entry.abort?.abort()
    entry.abort = undefined
    await entry.connector.stop().catch(() => {})
    entry.state = 'suspended'
    entry.lastError = entry.report ? errorCodeOf(entry.report) : 'CONNECTOR_CHECK_FAILED'
  }

  /**
   * "Recheck": runs the preflight of one connector again. When it is ready
   * now, the recorded failure is forgotten and the connector is hot-started.
   */
  async recheck(connectorId: string): Promise<ConnectorView | undefined> {
    const entry = this.#entries.get(connectorId)
    if (!entry) return undefined
    const tables = await this.#open()
    const report = await tables.doctor.recheck([entry.connector], connectorId)
    if (!report) return undefined
    entry.report = report
    if (!this.isEnabled(connectorId)) {
      await this.#halt(entry)
    } else if (report.status === 'ready') {
      await (this.#options.startConnectors === false ? this.#idle(entry) : this.#launch(entry))
    } else {
      await this.#suspend(entry)
    }
    return this.get(connectorId)
  }

  /** Turns a connector on (preflight, then start) or off (stop). The choice survives restarts. */
  async setEnabled(connectorId: string, enabled: boolean): Promise<ConnectorView | undefined> {
    const entry = this.#entries.get(connectorId)
    if (!entry) return undefined
    const tables = await this.#open()
    this.#enabled.set(connectorId, enabled)
    await tables.meta.put(ENABLED_KEY, { value: JSON.stringify(Object.fromEntries(this.#enabled)) })
    if (!enabled) await this.#halt(entry)
    else await this.recheck(connectorId)
    return this.get(connectorId)
  }

  async #halt(entry: Entry): Promise<void> {
    entry.abort?.abort()
    entry.abort = undefined
    await entry.connector.stop().catch(() => {})
    entry.state = 'stopped'
    entry.lastError = undefined
  }

  /** Stops every connector. The instance can be started again afterwards. */
  async stop(): Promise<void> {
    await Promise.all([...this.#entries.values()].map(entry => this.#halt(entry)))
  }

  /**
   * Fans a tool receipt out to every running connector's `observeOutbound()`
   * and registers the bindings they extract for `call.sessionId`, then tells
   * the connector through `bindingsChanged()`. A throwing connector is
   * logged and skipped; the others still register.
   */
  async observeToolExecution(call: ObservedToolExecution): Promise<SessionBinding[]> {
    const tables = await this.#open()
    const env = this.#env()
    const registered: SessionBinding[] = []
    for (const entry of this.#entries.values()) {
      const sniff = entry.connector.observeOutbound
      if (!sniff || entry.state !== 'running' || entry.abort?.signal.aborted) continue
      try {
        const inputs = await sniff.call(entry.connector, call, env)
        const stored: SessionBinding[] = []
        for (const input of inputs) {
          const partition = this.#partition(entry.connector)
          const scoped: SessionBindingInput = { ...input, connector: entry.connector.id, ...(partition ? { partition } : {}) }
          stored.push((await registerBinding(tables.bindings, call.sessionId, scoped, this.#options.ports.now())).binding)
        }
        registered.push(...stored)
        // Only a connector that is still the one registered under its id hears of the rows: a replaced instance follows another stream.
        if (stored.length && this.#entries.get(entry.connector.id) === entry) {
          try {
            await entry.connector.bindingsChanged?.(stored)
          } catch {
            this.#log('warn', 'runtime: bindings changed hook failed', { connector: entry.connector.id })
          }
        }
      } catch {
        this.#log('warn', 'runtime: outbound observation failed', { connector: entry.connector.id })
      }
    }
    return registered
  }
}
