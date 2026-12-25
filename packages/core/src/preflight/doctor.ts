/**
 * `PreflightDoctor`: runs every enabled connector's `preflight()` before it
 * is started and turns the outcome into (a) a ready/suspended split the
 * runtime acts on and (b) at most one deduplicated reminder to the Vega main
 * session per distinct failure.
 *
 * Isolation rules:
 * - Checks run concurrently; one check neither waits for nor fails another.
 * - A check that throws or exceeds `timeoutMs` becomes a suspended report,
 *   never an uncaught exception, so a broken connector can neither abort the
 *   plugin `apply()` nor block the healthy ones.
 * - The reminder fingerprint is persisted in `meta["preflight-notified:v1"]`
 *   as `(connector, status, binary)` triples so a restart does not spam the
 *   main session with the same failure.
 */
import type { KvTable } from '../contracts/kv.js'
import type { ConnectorEnv, EventConnector } from '../contracts/eventConnector.js'
import type { LogLevel } from '../contracts/harnessPorts.js'
import {
  defineReport, errorCodeOf, isReady, reportFromError,
  type ConnectorState, type ConnectorHealth, type PreflightReport, type PreflightStatus,
} from '../contracts/preflightReport.js'
import { composePreflightAlert, type PreflightAlert, type PreflightAlertItem } from './alert.js'

export const PREFLIGHT_NOTIFIED_KEY = 'preflight-notified:v1'

/** Upper bound for one connector's CLI probe (performance constraint 3.3). */
export const DEFAULT_PREFLIGHT_TIMEOUT_MS = 5_000

const STATUSES: ReadonlySet<string> = new Set<PreflightStatus>(['ready', 'missing-binary', 'unauthenticated', 'misconfigured', 'error'])

export interface DoctorDeps {
  meta: KvTable<{ value: string }>
  now(): number
  /** Environment handed to each connector's `preflight()`. */
  env(): ConnectorEnv
  timeoutMs?: number
  log?(level: LogLevel, message: string, extra?: Record<string, unknown>): void
}

export interface CheckedConnector {
  connector: EventConnector
  report: PreflightReport
}

export interface PreflightCheck {
  checked: CheckedConnector[]
  /** Reports of connectors that may be started, in input order. */
  ready: PreflightReport[]
  /** Reports of connectors that must be suspended, in input order. */
  suspended: PreflightReport[]
}

export interface ReconcileOptions {
  /** Delivers the reminder to the main session; resolves `false` when there is no main session or delivery failed. */
  notify: (alert: PreflightAlert) => Promise<boolean>
}

export interface ReconcileResult {
  check: PreflightCheck
  alert?: PreflightAlert
  /** `true` when the reminder was delivered and its fingerprint recorded. */
  notified: boolean
}

/** Stable fingerprint of one failure: `(connector, status, binary)`. */
export function fingerprintOf(report: Pick<PreflightReport, 'connector' | 'status' | 'binary'>): string {
  return `${report.connector}:${report.status}:${report.binary}`
}

interface FingerprintRecord {
  version: 1
  fingerprints: string[]
}

function defaultBinary(connector: Pick<EventConnector, 'id' | 'toolName'>): string {
  return connector.toolName ?? connector.id
}

function coerceStatus(status: unknown): PreflightStatus {
  return typeof status === 'string' && STATUSES.has(status) ? status as PreflightStatus : 'error'
}

/** Fills in identity and timing fields the connector may have omitted. */
function normalize(raw: Partial<PreflightReport>, connector: EventConnector, checkedAt: number, durationMs: number): PreflightReport {
  const status = coerceStatus(raw.status)
  return defineReport(connector.id, {
    status,
    binary: typeof raw.binary === 'string' && raw.binary ? raw.binary : defaultBinary(connector),
    ...(raw.version !== undefined ? { version: raw.version } : {}),
    ...(raw.message !== undefined ? { message: raw.message } : {}),
    ...(raw.installHint !== undefined ? { installHint: raw.installHint } : {}),
    ...(raw.loginHint !== undefined ? { loginHint: raw.loginHint } : {}),
  }, checkedAt, typeof raw.durationMs === 'number' ? raw.durationMs : durationMs)
}

export class PreflightDoctor {
  readonly #meta: KvTable<{ value: string }>
  readonly #now: () => number
  readonly #env: () => ConnectorEnv
  readonly #timeoutMs: number
  readonly #log?: DoctorDeps['log']

  constructor(deps: DoctorDeps) {
    this.#meta = deps.meta
    this.#now = deps.now
    this.#env = deps.env
    this.#timeoutMs = deps.timeoutMs ?? DEFAULT_PREFLIGHT_TIMEOUT_MS
    this.#log = deps.log
  }

  /** Fingerprints already announced to the main session. */
  async fingerprints(): Promise<string[]> {
    const row = await this.#meta.get(PREFLIGHT_NOTIFIED_KEY)
    if (!row) return []
    try {
      const parsed = JSON.parse(row.value) as Partial<FingerprintRecord>
      return Array.isArray(parsed.fingerprints) ? parsed.fingerprints.filter((item): item is string => typeof item === 'string') : []
    } catch {
      return []
    }
  }

  async #save(fingerprints: string[]): Promise<void> {
    const record: FingerprintRecord = { version: 1, fingerprints: [...new Set(fingerprints)] }
    await this.#meta.put(PREFLIGHT_NOTIFIED_KEY, { value: JSON.stringify(record) })
  }

  /** Drops the recorded failures of one connector (after it recovered or the user re-enabled it). Returns the removed fingerprints. */
  async clear(connectorId: string): Promise<string[]> {
    const stored = await this.fingerprints()
    const removed = stored.filter(item => item.startsWith(`${connectorId}:`))
    if (removed.length) await this.#save(stored.filter(item => !removed.includes(item)))
    return removed
  }

  /**
   * Checks one connector. Never throws: a timeout or an exception becomes a
   * suspended `error` report.
   */
  async checkOne(connector: EventConnector): Promise<PreflightReport> {
    const started = this.#now()
    const binary = defaultBinary(connector)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), this.#timeoutMs)
      timer.unref?.()
    })
    try {
      const outcome = await Promise.race([
        Promise.resolve()
          .then(() => connector.preflight(this.#env()))
          .then(
            report => ({ kind: 'report' as const, report }),
            error => ({ kind: 'error' as const, error }),
          ),
        timeout,
      ])
      const durationMs = this.#now() - started
      if (outcome === 'timeout') {
        this.#log?.('warn', 'preflight: check timed out', { connector: connector.id, timeoutMs: this.#timeoutMs })
        return defineReport(connector.id, { status: 'error', binary, message: `preflight timed out after ${this.#timeoutMs}ms` }, this.#now(), durationMs)
      }
      if (outcome.kind === 'error') {
        this.#log?.('warn', 'preflight: check failed', { connector: connector.id })
        return reportFromError(connector.id, binary, outcome.error, this.#now(), durationMs)
      }
      return normalize(outcome.report ?? {}, connector, this.#now(), durationMs)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** Checks all connectors concurrently and splits them into ready and suspended. */
  async checkAll(connectors: readonly EventConnector[]): Promise<PreflightCheck> {
    const reports = await Promise.all(connectors.map(connector => this.checkOne(connector)))
    const checked: CheckedConnector[] = connectors.map((connector, index) => ({ connector, report: reports[index] }))
    const ready = reports.filter(isReady)
    const suspended = reports.filter(report => !isReady(report))
    return { checked, ready, suspended }
  }

  /**
   * Compares suspended reports with the recorded fingerprints and delivers
   * one reminder for the failures that have not been announced yet.
   */
  async reconcile(check: PreflightCheck, options: ReconcileOptions): Promise<ReconcileResult> {
    const stored = await this.fingerprints()
    const fresh = check.checked.filter(entry => !isReady(entry.report) && !stored.includes(fingerprintOf(entry.report)))
    if (!fresh.length) return { check, notified: false }
    const alert = composePreflightAlert(fresh.map(({ connector, report }) => toAlertItem(connector, report)))
    const notified = await Promise.resolve()
      .then(() => options.notify(alert))
      .catch(() => false)
    if (notified) await this.#save([...stored, ...fresh.map(({ report }) => fingerprintOf(report))])
    return { check, alert, notified: notified === true }
  }

  /**
   * "Recheck" from the settings panel: forgets the connector's recorded
   * failure, runs its preflight again and, when it is ready now, leaves it
   * to the caller to hot-start it.
   */
  async recheck(connectors: readonly EventConnector[], connectorId: string): Promise<PreflightReport | undefined> {
    const connector = connectors.find(item => item.id === connectorId)
    if (!connector) return undefined
    const report = await this.checkOne(connector)
    if (isReady(report)) await this.clear(connectorId)
    return report
  }
}

function toAlertItem(connector: EventConnector, report: PreflightReport): PreflightAlertItem {
  const code = errorCodeOf(report)
  return {
    connector: connector.id,
    displayName: { en: connector.displayName.en, zh: connector.displayName.zh },
    status: report.status,
    binary: report.binary,
    ...(code ? { code } : {}),
    ...(report.message !== undefined ? { message: report.message } : {}),
    ...(report.installHint !== undefined ? { installHint: report.installHint } : {}),
    ...(report.loginHint !== undefined ? { loginHint: report.loginHint } : {}),
  }
}

/** Projects a check onto the rows shown by `vega_status.connectors` and the settings panel. */
export function connectorHealth(
  check: PreflightCheck, stateOf: (connectorId: string) => ConnectorState | undefined,
): ConnectorHealth[] {
  return check.checked.map(({ connector, report }) => {
    const health: ConnectorHealth = {
      ...report,
      state: stateOf(connector.id) ?? (isReady(report) ? 'idle' : 'suspended'),
      displayName: { en: connector.displayName.en, zh: connector.displayName.zh },
    }
    if (connector.toolName !== undefined) health.toolName = connector.toolName
    return health
  })
}
