/**
 * `EventConnector`: the single pluggable contract every event source implements.
 *
 * The contract is defined here (in the kernel) and implemented by
 * `@vega/connectors` (built-in sources) or by any third-party package. A
 * connector owns everything channel-specific: the local CLI it depends on,
 * the native stream or poll loop, the normalization into `VegaEvent`
 * (including the `origin` block), optional thread back-fill, and the
 * sniffing of outbound tool receipts into session binding hints.
 *
 * Adding a connector never requires a change in the kernel.
 */
import type { RunOptions, RunResult, SpawnHandle, SpawnSink } from './harnessPorts.js'
import type { EventAck, ThreadContextItem, VegaEvent } from './vegaEvent.js'
import type { PreflightReport } from './preflightReport.js'
import type { SessionBindingInput } from './sessionBinding.js'
import type { BindingKind, BindingState, SessionBinding } from './sessionBinding.js'
import type { LogLevel } from './harnessPorts.js'

/** Local execution environment handed to a connector. */
export interface ConnectorEnv {
  /** Runs the connector's own CLI. Commands execute with `shell: false`. */
  process: {
    run(cmd: string, args: string[], opts?: RunOptions): Promise<RunResult>
    spawn(cmd: string, args: string[], opts: RunOptions, sink: SpawnSink): SpawnHandle
  }
  /** Connector-specific settings, already validated by the host. */
  config: Readonly<Record<string, unknown>>
  /** Wall clock, Unix epoch ms. */
  now(): number
  log(level: LogLevel, message: string, extra?: Record<string, unknown>): void
}

export interface ConnectorCursor {
  cursor?: string
  lastEventAt?: number
}

export interface ConnectorBindingFilter {
  kind?: BindingKind
  /** Omit to read every binding of this connector. */
  sessionId?: string
  key?: string
  states?: BindingState[]
}

export type ConnectorBindingPatch = Partial<Pick<SessionBinding, 'state' | 'expiresAt' | 'summary' | 'peer' | 'threadId' | 'extra'>>

/**
 * Read/update view of the unified `bindings` table, scoped to the calling
 * connector (and its partition). Connectors use it for the state they own:
 * for example a code-hosting connector keeps one `merge_request` binding per
 * tracked merge request and stores its tracking state in `extra`.
 */
export interface ConnectorBindingAccess {
  list(filter?: ConnectorBindingFilter): Promise<SessionBinding[]>
  update(id: string, patch: ConnectorBindingPatch): Promise<SessionBinding | undefined>
}

/** Everything a running connector needs to push events and persist progress. */
export interface ConnectorRuntimeContext extends ConnectorEnv {
  signal: AbortSignal
  /** Pushes a normalized event into the unified pipeline and waits for its acknowledgement. */
  emit(event: VegaEvent): Promise<EventAck>
  /** Persists an incremental cursor so a restart resumes where the connector stopped. */
  checkpoint(cursor: string, lastEventAt?: number): Promise<void>
  cursor(): Promise<ConnectorCursor | undefined>
  /** Reports runtime health of the stream; shown by `vega_status.connectors`. */
  status?(state: 'ready' | 'retrying' | 'failed', error?: string): void
  /** Access to the connector's own session bindings; absent in hosts without persistent storage. */
  bindings?: ConnectorBindingAccess
  /** Registers a binding for a session (outbound records, expectations); returns the stored row. */
  bind?(sessionId: string, input: SessionBindingInput): Promise<SessionBinding>
}

/** A tool execution observed by the host after it finished (`tool/result`). */
export interface ObservedToolExecution {
  sessionId: string
  toolName: string
  /** Raw command text for shell-like tools; empty otherwise. */
  command: string
  exitCode: number | null
  stdout: string
  stderr: string
  /** When the host observed the call, Unix epoch ms. */
  at?: number
  /** Working directory of a shell-like call. */
  cwd?: string
  /**
   * Host-verified: the call ran in a turn the owner started, not in a background wake-up or a subagent. A turn of a
   * delegated task that the host opened on the owner's own instruction counts as started by the owner.
   */
  ownerTurn?: boolean
}

export interface EventConnector {
  /** Unique lowercase id of the connector. */
  readonly id: string
  readonly displayName: { en: string; zh: string }
  /** Original CLI or MCP tool a session would call to verify or act on this connector's events. */
  readonly toolName?: string
  /**
   * Key of the account or dataset the connector is bound to (host + user, workspace, file).
   * Cursors and bindings are kept apart per partition, so switching accounts never mixes data.
   */
  partition?(): string
  /** Detects binary, version and login identity. Must not start long-lived work. */
  preflight(ctx: ConnectorEnv): Promise<PreflightReport>
  /** Starts the stream or poll loop and resolves once resources are bound. */
  start(ctx: ConnectorRuntimeContext): Promise<void>
  /** Idempotently stops every child process, socket and timer. */
  stop(): Promise<void>
  /** Loads earlier messages of the same thread before routing. */
  loadThreadContext?(events: readonly VegaEvent[], ctx: ConnectorEnv): Promise<ThreadContextItem[]>
  /** Extracts outbound actions from a tool receipt and returns binding hints to register for `call.sessionId`. */
  observeOutbound?(call: ObservedToolExecution, ctx: ConnectorEnv): Promise<SessionBindingInput[]>
  /**
   * Told by the runtime once the bindings this connector returned from
   * `observeOutbound()` are stored. A connector that follows what a session
   * dispatched (an issue, a merge request) reads its bindings now, not at
   * its next poll. Nothing is handed over: the connector keeps its own
   * runtime context from `start()`.
   */
  bindingsChanged?(bindings: readonly SessionBinding[]): Promise<void> | void
}
