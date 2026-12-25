import { formatWallTime } from '@vega/core'
import type { RunOptions } from '@vega/core'

/**
 * DWS command-line argument construction and ID validation.
 *
 * Principle (phase 1 `dws/messages.ts:9-14`): every identifier that goes into argv is validated
 * first, and arguments are always handed to the host as a separate array executed with
 * `shell:false`; message bodies never enter the argument list. New code always generates commands
 * with the primary names: `--content` / `--conversation-id` / `--file` / `--idempotency-key`
 * (the spelling shown in help and schema).
 */

/** Default options for a single `ports.run`: DWS's HTTP timeout defaults to 30 seconds; this is only a fallback. */
export const RUN_OPTIONS: RunOptions = { timeoutMs: 5000 }

/**
 * An ID must be a single opaque value: non-empty, at most 2048 characters, not starting with `-`,
 * containing no whitespace / commas / double quotes, no control or format characters, and not a
 * placeholder word such as `null` / `none` / `undefined`.
 * Leading zeros are preserved; no trimming or re-encoding is applied.
 */
export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
    !/^(-|null$|none$|undefined$)|[,"\s\p{Cc}\p{Cf}]/iu.test(value)
}

/** Throws `INVALID` on validation failure: better to abandon the call than splice a suspicious value into arguments. */
export function requireId(value: unknown): string {
  if (!isValidId(value)) throw new Error('INVALID')
  return value
}

/** Account identifier `corpId:userId`; returns `undefined` if either segment contains a colon or is invalid. */
export function profileId(corpId: string, accountId: string): string | undefined {
  if (!isValidId(corpId) || !isValidId(accountId) || corpId.includes(':') || accountId.includes(':')) return undefined
  return `${corpId}:${accountId}`
}

function isProfile(value: string): boolean {
  const parts = value.split(':')
  return parts.length === 2 && profileId(parts[0], parts[1]) !== undefined
}

/** Common suffix: `--profile <corpId:userId> --format json`. Multi-account CSV is rejected here. */
function withProfile(args: string[], profile: string): string[] {
  if (!isProfile(profile)) throw new Error('INVALID')
  return [...args, '--profile', profile, '--format', 'json']
}

export function sendStatusArgs(taskId: string, profile: string): string[] {
  return withProfile(['chat', 'message', 'query-send-status', '--open-task-id', requireId(taskId)], profile)
}

export function mgetArgs(messageId: string, profile: string): string[] {
  return withProfile(['chat', '+messages-mget', '--msg-ids', requireId(messageId), '--no-reactions'], profile)
}

export type ConversationTarget =
  | { group: string }
  | { openDingtalkId: string }
  | { user: string }

export function conversationInfoArgs(target: ConversationTarget, profile: string): string[] {
  const head = ['chat', 'conversation-info']
  if ('group' in target) head.push('--conversation-id', requireId(target.group))
  else if ('openDingtalkId' in target) head.push('--open-dingtalk-id', requireId(target.openDingtalkId))
  else head.push('--user', requireId(target.user))
  return withProfile(head, profile)
}

export type ListTarget =
  | { group: string }
  | { openDingtalkId: string }
  | { user: string }

/** History read: `--time` uses the Beijing-time wall clock; `newer` pulls from the given time toward now. */
export function messageListArgs(target: ListTarget, timeMs: number, direction: 'newer' | 'older', limit: number, profile: string): string[] {
  if (!Number.isSafeInteger(timeMs) || timeMs <= 0) throw new Error('INVALID')
  if (direction !== 'newer' && direction !== 'older') throw new Error('INVALID')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('INVALID')
  const head = ['chat', 'message', 'list']
  if ('group' in target) head.push('--conversation-id', requireId(target.group))
  else if ('openDingtalkId' in target) head.push('--open-dingtalk-id', requireId(target.openDingtalkId))
  else head.push('--user', requireId(target.user))
  return withProfile([...head, '--time', formatWallTime(timeMs), '--direction', direction, '--limit', String(limit)], profile)
}

export function profileListArgs(): string[] {
  return ['profile', 'list', '--format', 'json']
}

/** Search contacts by name keyword; the keyword is only used for retrieval — results must be disambiguated precisely by userId. */
export function userSearchArgs(query: string, profile: string): string[] {
  if (typeof query !== 'string' || !query.trim() || query.trim().startsWith('-') || query.length > 200 || /[\p{Cc}\p{Cf}]/u.test(query)) {
    throw new Error('INVALID')
  }
  return withProfile(['contact', 'user', 'search', '--query', query], profile)
}
