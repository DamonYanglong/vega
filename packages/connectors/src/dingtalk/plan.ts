import type { Rule, VegaConfig } from '../shared/sourceContracts.js'
import { BASE_SCOPE } from '../shared/sourceContracts.js'
import { isValidId } from './args.js'
import { EVENT_KEYS } from './parseEvent.js'

/**
 * Listener process planning:
 * - All one-to-one chats (`user_im_message_receive_o2o_all`) and in-group @me
 *   (`user_im_message_receive_at`) share one process without a group parameter;
 * - Each whitelisted group gets its own process with `--group`, subscribing per
 *   group without requiring all-groups authorization.
 */

/** Pending limits: count and total bytes of stdout events before readiness. */
export const PENDING_MAX = 100
export const PENDING_BYTES = 8 * 1024 * 1024
/** Per-line limit, same as phase 1. */
export const MAX_LINE_BYTES = 1024 * 1024

export interface ListenerPlan {
  /** Listen scope key: `o2o+at` or `group:<group ID>`. */
  scope: string
  /** Rules carried by this process. */
  rules: Rule[]
  /** Group ID bound to the group process. */
  group?: string
  liveOnly?: boolean
}

export function planListeners(listen: VegaConfig['listen']): ListenerPlan[] {
  if (listen.liveOnly !== undefined && typeof listen.liveOnly !== 'boolean') throw new Error('INVALID')
  const rules: Rule[] = []
  if (listen.atMe) rules.push('at')
  if (listen.o2o) rules.push('o2o')
  const plans: ListenerPlan[] = rules.length ? [{ scope: BASE_SCOPE, rules }] : []
  for (const group of new Set(listen.groups ?? [])) {
    // Configuration errors throw directly: better to fail at startup than subscribe with a group ID that cannot be verified.
    if (!isValidId(group)) throw new Error('INVALID')
    plans.push({ scope: `group:${group}`, rules: ['group'], group })
  }
  if (listen.liveOnly) for (const plan of plans) plan.liveOnly = true
  return plans
}

/** argv for `dws event consume`. A resident listener passes neither `--duration` nor `--max-events`. */
export function consumeArgs(plan: ListenerPlan, profile: string): string[] {
  const parts = profile.split(':')
  if (parts.length !== 2 || !parts.every(isValidId)) throw new Error('INVALID')
  return [
    'event', 'consume', ...plan.rules.map(rule => EVENT_KEYS[rule]),
    ...(plan.group ? ['--group', plan.group] : []),
    '--flatten', '--profile', profile, '--format', 'ndjson',
  ]
}

