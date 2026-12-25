/**
 * Keyed digests of event identities.
 *
 * The kernel never stores a raw message id, thread id or session id next to
 * what it derived from an event. It stores the HMAC-SHA256 of the identity
 * under the host secret, so a stored digest cannot be turned back into an
 * id, while the same event still produces the same digest after a restart.
 * A JSON array is the canonical encoding, so segment boundaries are explicit
 * and `("ab", "c")` can never collide with `("a", "bc")`.
 */
import { createHmac } from 'node:crypto'

/** Minimum HMAC key length (bytes). A shorter key is rejected rather than used weakly. */
export const MIN_SECRET_BYTES = 16

/**
 * HMAC-SHA256 of `domain` and `parts` under `secret`, 64 lower-case hex characters.
 *
 * @param secret host secret, at least 16 bytes
 * @param domain separates this use from every other use of the same secret
 * @param parts the identity fields, in a fixed order; an absent field is encoded as `null` in its position
 * @throws `INVALID_SECRET` when the key is too short
 */
export function digestOf(secret: Uint8Array, domain: string, ...parts: Array<string | undefined>): string {
  if (!(secret instanceof Uint8Array) || secret.byteLength < MIN_SECRET_BYTES) throw new Error('INVALID_SECRET')
  return createHmac('sha256', secret).update(JSON.stringify([domain, ...parts]), 'utf8').digest('hex')
}
