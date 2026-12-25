/**
 * Time helpers of the kernel. Epoch milliseconds inside. A wall-clock time
 * that a channel CLI prints without a timezone is read as Beijing time
 * (UTC+8), whatever the timezone of the host machine is.
 */

const BEIJING_OFFSET_MS = 8 * 3600_000

/** Accepted epoch millisecond range: 2001-09-09 to 2286-11-20, excluding 0, negatives, and second-resolution timestamps. */
const MIN_INSTANT = 1e12
const MAX_INSTANT = 1e13

/** ISO 8601 with a +08:00 offset, e.g. `2026-12-19T10:01:00.000+08:00`. */
export function formatBeijing(ms: number): string {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().replace('Z', '+08:00')
}

/** Wall clock `yyyy-MM-dd HH:mm:ss` in Beijing time, the shape channel CLIs take in a `--time` argument. */
export function formatWallTime(ms: number): string {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ')
}

const WALL_CLOCK = /^(\d{4})[-/](\d\d)[-/](\d\d)[ T](\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)?$/

/**
 * Parses a time printed by a channel CLI into epoch milliseconds. Accepts:
 * - 10-digit second or 13-digit millisecond timestamps (number or string);
 * - `yyyy-MM-dd HH:mm:ss[.fraction][Z|±HH:MM]`; a missing timezone is read as Beijing time.
 *
 * Returns `undefined` when the value is unrecognized or out of range; callers treat that as "unavailable" and never guess.
 */
export function parseInstant(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const input = String(value).trim()
  let ms: number
  if (/^\d{10}(?:\d{3})?$/.test(input)) {
    ms = Number(input) * (input.length === 10 ? 1000 : 1)
  } else {
    const match = input.match(WALL_CLOCK)
    if (!match) return undefined
    const [, y, m, d, clock, fraction, zone] = match
    const wallTime = `${y}-${m}-${d}T${clock}`
    const utc = Date.parse(wallTime + 'Z')
    // Rejects invalid dates such as 2026-02-30 that Date silently rolls over.
    if (!Number.isFinite(utc) || !new Date(utc).toISOString().startsWith(wallTime)) return undefined
    ms = Date.parse(wallTime + (fraction || '') + (zone || '+08:00'))
  }
  return Number.isSafeInteger(ms) && ms >= MIN_INSTANT && ms < MAX_INSTANT ? ms : undefined
}
