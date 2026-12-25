/**
 * Dependency probe for the DingTalk connector.
 *
 * Two questions must be answered before the listener is started:
 * 1. Is the `dws` binary reachable? A bare command name is probed on PATH and
 *    then in the common install locations, because desktop hosts often start
 *    with a minimal PATH.
 * 2. Is the user logged in? `dws profile list` must succeed and yield exactly
 *    one usable account.
 *
 * Every outcome maps to a structured `PreflightReport`; nothing here throws to
 * the caller.
 */
import { PreflightError, defineReport, reportFromError } from '@vega/core'
import type { PreflightReport } from '@vega/core'
import { DWS_FALLBACKS, detectDwsAccount } from './account.js'
import { CONNECTOR_ID, TOOL_NAME } from './envelope.js'
import { PROBE_TIMEOUT_MS, locateBinary, type ProbeRun } from '../shared/probe.js'

export { PROBE_TIMEOUT_MS, type ProbeRun }

export const INSTALL_HINT = 'Install the DingTalk Workbench CLI (dws) on this machine and make sure `dws` is on PATH'
export const LOGIN_HINT = 'dws login'

/** Finds a runnable `dws`: the configured command, then the common install locations for a bare name. */
export function locateDws(run: ProbeRun, configured: string, timeoutMs = PROBE_TIMEOUT_MS) {
  return locateBinary(run, configured, { fallbacks: DWS_FALLBACKS, timeoutMs })
}

/** Account selection failure → structured preflight error. */
function accountError(error: unknown): PreflightError {
  const message = error instanceof Error ? error.message : String(error)
  if (/dws accounts are current|several current/i.test(message)) return new PreflightError('CONNECTOR_MISCONFIGURED', 'Several dws accounts are current; set the `profile` option to choose one')
  return new PreflightError('CONNECTOR_UNAUTHENTICATED', message.startsWith('dws ') ? message : `dws profile list failed: ${message.split('\n')[0].slice(0, 160)}`, LOGIN_HINT)
}

/** Runs both probes and returns the report for the DingTalk connector. */
export async function preflightDingTalk(run: ProbeRun, options: { dwsCommand: string; profile?: string; timeoutMs?: number }): Promise<PreflightReport> {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  const located = await locateDws(run, options.dwsCommand, timeoutMs)
  if (!located) {
    return defineReport(CONNECTOR_ID, {
      status: 'missing-binary', binary: options.dwsCommand.trim() || TOOL_NAME,
      message: `CLI "${options.dwsCommand.trim() || TOOL_NAME}" is not installed or not on PATH`, installHint: INSTALL_HINT,
    }, Date.now())
  }
  try {
    await detectDwsAccount(run, { dwsCommand: located.binary, profile: options.profile, timeoutMs })
  } catch (error) {
    return reportFromError(CONNECTOR_ID, located.binary, accountError(error), Date.now(), 0)
  }
  return defineReport(CONNECTOR_ID, { status: 'ready', binary: located.binary, ...(located.version ? { version: located.version } : {}) }, Date.now())
}
