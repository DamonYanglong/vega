/**
 * Local CLI probing shared by every connector's `preflight()`.
 *
 * Desktop hosts often start with a minimal PATH, so a bare command name is
 * probed on PATH first and then in the connector's known install locations.
 * Nothing here knows which CLI it probes: callers pass the candidates.
 */
import type { RunOptions, RunResult } from '@vega/core'

export type ProbeRun = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>

/** Upper bound for one CLI probe (performance constraint 3.3). */
export const PROBE_TIMEOUT_MS = 5_000

export interface LocatedBinary {
  binary: string
  version?: string
}

/** First non-empty line of a version output, without control characters. */
export function versionOf(...outputs: string[]): string | undefined {
  for (const output of outputs) {
    const line = output.split(/\r?\n/).find(item => item.trim() !== '')?.replace(/[\u0000-\u001f\u007f]/g, '').trim()
    if (line) return line.slice(0, 80)
  }
  return undefined
}

/**
 * Finds a runnable binary. An absolute path is tried as configured; a bare
 * name is tried on PATH and then in every fallback location.
 *
 * @returns `undefined` when no candidate runs `versionArgs` successfully
 */
export async function locateBinary(
  run: ProbeRun, configured: string, options: { fallbacks?: readonly string[]; versionArgs?: string[]; timeoutMs?: number } = {},
): Promise<LocatedBinary | undefined> {
  const wanted = configured.trim()
  const bare = wanted !== '' && !wanted.includes('/')
  const candidates = bare && wanted !== options.fallbacks?.[0] ? [wanted, ...(options.fallbacks ?? [])] : [wanted || options.fallbacks?.[0] || '']
  const args = options.versionArgs ?? ['--version']
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      const result = await run(candidate, args, { timeoutMs })
      if (result.code === 0) {
        const version = versionOf(result.stdout, result.stderr)
        return { binary: candidate, ...(version ? { version } : {}) }
      }
    } catch {
      // Not installed at this location; try the next candidate.
    }
  }
  return undefined
}

/** `true` when the executable exists but rejects the call (installed, not usable yet). */
export function notFound(result: RunResult | undefined): boolean {
  return !!result && (result.code === 127 || result.code === null) && /not found|ENOENT|no such file/i.test(result.stderr)
}
