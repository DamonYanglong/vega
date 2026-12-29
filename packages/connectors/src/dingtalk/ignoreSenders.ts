/**
 * The deny-list of direct-chat senders. A direct-chat message of a listed sender is dropped by the connector before it
 * reaches the ledger, the pipeline or the main conversation: it is not stored, not indexed and never shown to a model.
 *
 * A sender is listed by display name or by open id. Both are compared exactly after normalization (NFKC, control and
 * format characters dropped, trimmed), so a look-alike name does not match. A message of a group chat is never touched:
 * the same sender may well be welcome in a group, and a group is already opt-in through the whitelist.
 */

export const MAX_IGNORE_SENDERS = 50
/** Longest accepted entry; display names of DingTalk are shorter than this. */
export const IGNORE_SENDER_MAX = 64

/** The key an entry and a sender are compared by. */
export function normalizeSender(value: string): string {
  return value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
}

/**
 * The clean entries of a setting or of a command, in the given order: normalized, without empties and duplicates.
 * An entry longer than `IGNORE_SENDER_MAX` is left out, and at most `max` entries are kept.
 */
export function normalizeIgnoreSenders(values: readonly unknown[] | undefined, max = MAX_IGNORE_SENDERS): string[] {
  const out: string[] = []
  for (const value of values ?? []) {
    if (typeof value !== 'string') continue
    const key = normalizeSender(value)
    if (!key || key.length > IGNORE_SENDER_MAX || out.includes(key)) continue
    out.push(key)
    if (out.length >= max) break
  }
  return out
}

/** The lookup of a deny-list setting; built once when the connector starts. */
export function ignoreList(values: readonly unknown[] | undefined): ReadonlySet<string> {
  return new Set(normalizeIgnoreSenders(values))
}

/** Whether a direct-chat message of this sender is on the deny-list. Complexity O(1) per lookup. */
export function isIgnoredSender(event: { chatType: string; senderId: string; senderName?: string }, ignored: ReadonlySet<string>): boolean {
  if (!ignored.size || event.chatType !== 'o2o') return false
  if (event.senderName !== undefined && ignored.has(normalizeSender(event.senderName))) return true
  return ignored.has(normalizeSender(event.senderId))
}
