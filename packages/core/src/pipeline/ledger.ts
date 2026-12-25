/**
 * Delivery ledger of the unified pipeline: one row per ingested event, keyed
 * by an HMAC of (partition, connector, event id). The same machine state
 * machine as the legacy delivery ledger applies:
 *
 *   reserved → submitting → accepted
 *                    ├─ host refused → ignored (deliver-failed)
 *                    └─ exception / crash → uncertain (never re-sent blindly)
 *
 * Reserved rows left by a crash cannot restore the body: they are dropped
 * and stay deduplicated, because the connector re-reads only events it did
 * not get an acknowledgement for.
 */
import { digestOf } from '../contracts/keys.js'
import type { KvTable } from '../contracts/kv.js'
import type { Delivery, DeliveryState } from '../contracts/pipeline.js'

const RETENTION_MS = 7 * 86_400_000
/** The domain of the phase-1 stream keys: a ledger row written before the cutover still deduplicates. */
const STREAM_DOMAIN = 'vega/v2/stream'

export class EventLedger {
  readonly #table: KvTable<Delivery>
  readonly #secret: () => Uint8Array | Promise<Uint8Array>

  constructor(table: KvTable<Delivery>, secret: () => Uint8Array | Promise<Uint8Array>) {
    this.#table = table
    this.#secret = secret
  }

  async key(partition: string, connector: string, id: string): Promise<string> {
    return digestOf(await this.#secret(), STREAM_DOMAIN, 'vega-event', partition, connector, id)
  }

  /** Reserves the event. Returns `undefined` when the event was already ingested. */
  async reserve(partition: string, connector: string, id: string, threadId: string, now: number): Promise<string | undefined> {
    const key = await this.key(partition, connector, id)
    if (await this.#table.get(key)) return undefined
    await this.#table.put(key, { key, source: connector, messageId: id, conversationId: threadId, partition, state: 'reserved', at: now })
    return key
  }

  async markSubmitting(key: string, now: number, sessionId: string): Promise<void> {
    const row = await this.#table.get(key)
    if (!row || row.state !== 'reserved') throw new Error('STALE')
    await this.#table.put(key, { ...row, state: 'submitting', sessionId, at: now })
  }

  async settle(key: string, state: Extract<DeliveryState, 'accepted' | 'uncertain' | 'ignored'>, now: number, reason?: string): Promise<void> {
    const row = await this.#table.get(key)
    if (!row || (row.state !== 'submitting' && row.state !== 'uncertain')) throw new Error('STALE')
    const next: Delivery = { ...row, state, at: now }
    if (reason === undefined) delete next.reason
    else next.reason = reason
    await this.#table.put(key, next)
  }

  /** Drops rows left behind by a crash and prunes settled rows past the retention. */
  async recover(now: number): Promise<{ dropped: number; uncertain: number; pruned: number }> {
    let dropped = 0
    let uncertain = 0
    let pruned = 0
    for (const [key, row] of await this.#table.entries()) {
      if (row.state === 'reserved') {
        await this.#table.delete(key)
        dropped++
      } else if (row.state === 'submitting') {
        await this.#table.put(key, { ...row, state: 'uncertain', at: now, reason: 'restart' })
        uncertain++
      } else if (now - row.at > RETENTION_MS) {
        await this.#table.delete(key)
        pruned++
      }
    }
    return { dropped, uncertain, pruned }
  }

  async count(): Promise<number> {
    return this.#table.size()
  }
}
