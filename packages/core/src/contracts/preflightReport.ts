/**
 * Preflight report contract.
 *
 * Every `EventConnector` reports whether its local dependencies are usable
 * before it is started: the CLI binary must be installed and, when the
 * service needs identity, the user must be logged in. A connector that is
 * not ready is suspended in isolation; it never blocks the other connectors
 * or the plugin start-up.
 */

/** Stable error codes surfaced through `vega_status`, the settings panel and RPC. */
export type PreflightErrorCode =
  | 'CONNECTOR_MISSING_BINARY'
  | 'CONNECTOR_UNAUTHENTICATED'
  | 'CONNECTOR_MISCONFIGURED'
  | 'CONNECTOR_CHECK_FAILED'

/** Outcome of one check. Anything other than `ready` suspends the connector. */
export type PreflightStatus = 'ready' | 'missing-binary' | 'unauthenticated' | 'misconfigured' | 'error'

/** Lifecycle of a connector as seen by the runtime and the settings panel. */
/** Lifecycle of a connector: `suspended` waits for its dependency, `failed` started but broke (it may recover on its own). */
export type ConnectorState = 'idle' | 'starting' | 'running' | 'suspended' | 'stopped' | 'failed'

export interface PreflightReport {
  /** Connector id the report belongs to. */
  connector: string
  status: PreflightStatus
  /** The command name that was probed, or the resolved absolute path when the host could resolve it. */
  binary: string
  version?: string
  /** Short English explanation of a non-ready status. Never contains secrets. */
  message?: string
  /** English install command, shown in the settings panel and the main-session reminder. */
  installHint?: string
  /** English login command. */
  loginHint?: string
  /** Unix epoch ms. */
  checkedAt: number
  durationMs: number
}

/** Error code carried by each non-ready status. */
export const ERROR_CODE_BY_STATUS: Record<Exclude<PreflightStatus, 'ready'>, PreflightErrorCode> = {
  'missing-binary': 'CONNECTOR_MISSING_BINARY',
  'unauthenticated': 'CONNECTOR_UNAUTHENTICATED',
  'misconfigured': 'CONNECTOR_MISCONFIGURED',
  'error': 'CONNECTOR_CHECK_FAILED',
}

/** Health row exposed to `vega_status.connectors` and the settings panel. */
export interface ConnectorHealth extends PreflightReport {
  state: ConnectorState
  displayName: { en: string; zh: string }
  toolName?: string
}

export function isReady(report: Pick<PreflightReport, 'status'>): boolean {
  return report.status === 'ready'
}

/** Error code of a report (`undefined` when ready). */
export function errorCodeOf(report: PreflightReport): PreflightErrorCode | undefined {
  return report.status === 'ready' ? undefined : ERROR_CODE_BY_STATUS[report.status]
}

export interface ReportInput {
  status: PreflightStatus
  binary: string
  version?: string
  message?: string
  installHint?: string
  loginHint?: string
}

/** Builds a report with timing fields filled in. */
export function defineReport(connector: string, input: ReportInput, checkedAt: number, durationMs = 0): PreflightReport {
  const report: PreflightReport = { connector, ...input, checkedAt, durationMs }
  // Fix commands only make sense for a suspended connector; an informational message may accompany a ready report.
  if (report.status === 'ready') {
    delete report.installHint
    delete report.loginHint
  }
  return report
}

/**
 * Error thrown by a connector's `preflight()` when a dependency is missing.
 * The doctor converts it into a suspended report instead of propagating it.
 */
export class PreflightError extends Error {
  readonly code: PreflightErrorCode
  readonly hint?: string
  constructor(code: PreflightErrorCode, message: string, hint?: string) {
    super(message)
    this.name = 'PreflightError'
    this.code = code
    this.hint = hint
  }
}

/** Maps an arbitrary failure to a report. Never throws. */
export function reportFromError(connector: string, binary: string, error: unknown, checkedAt: number, durationMs: number): PreflightReport {
  if (error instanceof PreflightError) {
    const status: PreflightStatus = error.code === 'CONNECTOR_MISSING_BINARY' ? 'missing-binary'
      : error.code === 'CONNECTOR_UNAUTHENTICATED' ? 'unauthenticated'
        : error.code === 'CONNECTOR_MISCONFIGURED' ? 'misconfigured' : 'error'
    const input: ReportInput = { status, binary, message: error.message }
    if (status === 'missing-binary') input.installHint = error.hint
    else if (status === 'unauthenticated') input.loginHint = error.hint
    if (error.code === 'CONNECTOR_MISCONFIGURED') input.message = error.message
    return defineReport(connector, input, checkedAt, durationMs)
  }
  const message = error instanceof Error ? error.message : String(error)
  return defineReport(connector, { status: 'error', binary, message: message.split('\n')[0].slice(0, 200) }, checkedAt, durationMs)
}
