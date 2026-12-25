/**
 * Thin wrapper around the dws CLI: parses `profile list` to select an account, and reads my own openDingTalkId.
 * Other dws calls (send, read-back, listening) live in other modules in this directory.
 *
 * Contract basis: dot-research/spike-dws.md (read-only probe against local dws v1.0.61).
 * - `dws profile list --format json` → `{ success, currentProfile, profiles: [{ profile, corpId, userId, userName, corpName, status:'active'|'expired', isCurrent, isOrgCurrent, … }] }`,
 *   with `profile === corpId + ':' + userId` (camelCase).
 * - `dws contact user get-self --format json` → `{ success, result: [{ isAdmin, orgEmployeeModel: { corpId, userId, openDingTalkId, orgUserName, … } }] }`
 *   (field names verified read-only on this machine, values not recorded). `sender_open_dingtalk_id` in events and userId
 *   are not the same system; the core "is this me" check should compare against the openDingTalkId obtained here.
 *
 * @module @vega/connectors/dingtalk/account
 */
import type { RunOptions, RunResult } from '@vega/core'

/** A single dws account record. */
export interface DwsProfile {
  /** Stable identifier, always equal to `corpId:userId`; every dws call passes it as `--profile`. */
  profile: string
  corpId: string
  userId: string
  userName?: string
  corpName?: string
  /** dws only reports active / expired; expired refreshes its token on the next business command and is not treated as unusable. */
  status: string
  isCurrent: boolean
  isOrgCurrent: boolean
}

/** The part filled into VegaConfig once an account is selected. */
export interface DwsAccount {
  profile: string
  accountId: string
  corpId: string
}

/** Minimal shape of `HostPorts.run`, convenient for test injection. */
export type RunFn = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>

/**
 * Fallback locations when a bare name is not found on PATH. The host PATH of a desktop app (launched from Finder)
 * usually contains only `/usr/bin:/bin:/usr/sbin:/sbin`, without Homebrew; verified locally that the DSH Host's PATH lacks `/opt/homebrew/bin`.
 */
export const DWS_FALLBACKS: readonly string[] = ['/opt/homebrew/bin/dws', '/usr/local/bin/dws']

/**
 * Resolves the dws executable: a configured path (containing `/`) is used as-is; a bare name is first probed on PATH (`dws --version`),
 * and on failure falls back to common install locations. If all probes fail, the original configuration is returned so that the
 * subsequent account detection error points at the configuration itself.
 * @param run - The host `run` port.
 * @param configured - The `dwsCommand` from Config.
 * @param options - Probe timeout.
 * @returns A working dws executable (bare name or absolute path).
 */
export async function resolveDwsCommand(
  run: RunFn,
  configured: string,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  const wanted = configured.trim()
  if (wanted === '' || wanted.includes('/')) return wanted || 'dws'
  const timeoutMs = options.timeoutMs
  const probe = async (cmd: string): Promise<boolean> => {
    try {
      return (await run(cmd, ['--version'], { timeoutMs })).code === 0
    } catch {
      return false
    }
  }
  if (await probe(wanted)) return wanted
  for (const candidate of DWS_FALLBACKS) if (await probe(candidate)) return candidate
  return wanted
}

/** ID validity, same as phase 1: non-empty, no whitespace or control characters. */
function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/[\s\p{Cc}]/u.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses the stdout of `dws profile list --format json`.
 * @param stdout - Command standard output.
 * @returns Usable account list (status is active or expired, and profile is self-consistent with corpId/userId).
 * @throws Throws if the output is not JSON, `success !== true`, or `profiles` is not an array.
 */
export function parseProfileList(stdout: string): DwsProfile[] {
  let payload: unknown
  try {
    payload = JSON.parse(stdout)
  } catch {
    throw new Error('dws profile list did not return JSON')
  }
  if (!isRecord(payload) || payload.success !== true) {
    throw new Error('dws profile list did not succeed (success !== true)')
  }
  if (payload.profiles === null) return []
  if (!Array.isArray(payload.profiles)) throw new Error('dws profile list: profiles is not an array')
  const profiles: DwsProfile[] = []
  for (const row of payload.profiles) {
    if (!isRecord(row)) continue
    const { corpId, userId, profile, userName, corpName, status } = row
    if (!validId(corpId) || !validId(userId) || !validId(profile)) continue
    if (profile !== `${corpId}:${userId}`) continue
    if (status !== undefined && status !== 'active' && status !== 'expired') continue
    profiles.push({
      profile,
      corpId,
      userId,
      ...userName !== undefined ? { userName: String(userName) } : {},
      ...corpName !== undefined ? { corpName: String(corpName) } : {},
      status: status ?? 'active',
      isCurrent: row.isCurrent === true,
      isOrgCurrent: row.isOrgCurrent === true,
    })
  }
  return profiles
}

/**
 * Selects the account to use: an explicit request matches exactly; otherwise the unique `isCurrent` account is taken.
 *
 * `status` of `expired` only means the access token has expired; dws automatically refreshes it with the refresh token
 * on the next business command (if the refresh token is expired, dws asks for re-login, which surfaces as a non-zero exit),
 * so `expired` is not treated as unusable here; otherwise the plugin would fail to start during token expiry, and in real
 * environments the access token lasts only 2 hours.
 * @param profiles - Result of `parseProfileList`.
 * @param requested - The configured `profile` (`corpId:userId`); empty string means automatic.
 * @returns The selected account.
 * @throws Throws with a user-facing message when the account cannot be determined uniquely.
 */
export function selectProfile(profiles: readonly DwsProfile[], requested = ''): DwsProfile {
  const wanted = requested.trim()
  if (wanted !== '') {
    const match = profiles.find((p) => p.profile === wanted)
    if (match === undefined) throw new Error(`Configured dws profile "${wanted}" is not in the dws profile list`)
    return match
  }
  const current = profiles.filter((p) => p.isCurrent)
  if (current.length === 1) return current[0]
  if (current.length === 0) {
    if (profiles.length === 0) throw new Error('dws profile list is empty: run dws login first')
    throw new Error('No dws account is current: set the profile in the configuration')
  }
  throw new Error(`${current.length} dws accounts are current: set the profile in the configuration`)
}

/**
 * Selects an account via `dws profile list --format json`.
 * @param run - The host `run` port.
 * @param options - dws executable name, optional requested profile, timeout.
 * @returns Account info (accountId = userId, corpId).
 * @throws Throws if the command fails or the account cannot be selected uniquely.
 */
export async function detectDwsAccount(
  run: RunFn,
  options: { dwsCommand: string; profile?: string; timeoutMs?: number },
): Promise<DwsAccount> {
  const result = await run(options.dwsCommand, ['profile', 'list', '--format', 'json'], { timeoutMs: options.timeoutMs })
  if (result.code !== 0) {
    throw new Error(`dws profile list failed (exit ${result.code ?? 'null'}): ${result.stderr.trim().slice(0, 500)}`)
  }
  const selected = selectProfile(parseProfileList(result.stdout), options.profile ?? '')
  return { profile: selected.profile, accountId: selected.userId, corpId: selected.corpId }
}

/**
 * Parses `dws contact user get-self --format json` to get my own openDingTalkId.
 * @param stdout - Command standard output.
 * @returns My own openDingTalkId; undefined when it cannot be recognized.
 */
export function parseSelfOpenDingTalkId(stdout: string): { openDingTalkId: string; corpId?: string; userId?: string } | undefined {
  let payload: unknown
  try {
    payload = JSON.parse(stdout)
  } catch {
    return undefined
  }
  if (!isRecord(payload) || payload.success !== true || !Array.isArray(payload.result)) return undefined
  const first = payload.result.find(isRecord)
  const model = first?.orgEmployeeModel
  if (!isRecord(model) || !validId(model.openDingTalkId)) return undefined
  return {
    openDingTalkId: model.openDingTalkId,
    ...validId(model.corpId) ? { corpId: model.corpId } : {},
    ...validId(model.userId) ? { userId: model.userId } : {},
  }
}

/**
 * Reads my own openDingTalkId (so the core can match `sender_open_dingtalk_id` in events against the account).
 * @param run - The host `run` port.
 * @param profile - `corpId:userId`, consistent with other dws calls.
 * @param options - dws executable name and timeout.
 * @returns My own openDingTalkId, or undefined on failure (no throw; the caller degrades on its own).
 */
export async function fetchSelfOpenDingTalkId(
  run: RunFn,
  profile: string,
  options: { dwsCommand: string; timeoutMs?: number },
): Promise<string | undefined> {
  const result = await run(options.dwsCommand, ['contact', 'user', 'get-self', '--profile', profile, '--format', 'json'], { timeoutMs: options.timeoutMs })
  if (result.code !== 0) return undefined
  return parseSelfOpenDingTalkId(result.stdout)?.openDingTalkId
}
