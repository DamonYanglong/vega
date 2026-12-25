/**
 * In-memory `ConnectorRuntimeContext` for connector tests: a binding view
 * backed by the kernel's own binding helpers, a configurable sink and a
 * single-slot cursor store.
 */
import type { ConnectorBindingAccess, ConnectorBindingPatch, ConnectorRuntimeContext, EventAck, SessionBinding, VegaEvent } from '@vega/core'
import { listBindings, registerBinding } from '@vega/core'
import { memoryKv } from './helpers.js'

export interface FakeRuntimeOptions {
  clock: { now: number }
  /** Ack returned by the sink; defaults to `processed` for every event. */
  ack?: (event: VegaEvent, index: number) => EventAck | Promise<EventAck>
  /** Cursor slot shared between restarts. */
  persisted?: { cursor?: string }
}

export function fakeRuntime(options: FakeRuntimeOptions) {
  const table = memoryKv<SessionBinding>()
  const emitted: VegaEvent[] = []
  const statuses: string[] = []
  const { clock, persisted } = options
  const access: ConnectorBindingAccess = {
    async list(filter = {}) {
      return listBindings(table, {
        ...(filter.kind ? { kind: filter.kind } : {}),
        ...(filter.key ? { key: filter.key } : {}),
        ...(filter.sessionId ? { sessionId: filter.sessionId } : {}),
        ...(filter.states ? { states: filter.states } : { states: ['open', 'paused'] }),
      }, clock.now)
    },
    async update(id, patch: ConnectorBindingPatch) {
      for (const [key, row] of await table.entries()) {
        if (row.id !== id) continue
        const next = { ...row, ...patch }
        await table.put(key, next)
        return next
      }
      return undefined
    },
  }
  const ctx: ConnectorRuntimeContext = {
    process: { run: async () => ({ code: 1, stdout: '', stderr: '' }), spawn: () => ({ kill() {} }) },
    config: {}, now: () => clock.now, log: () => {},
    signal: new AbortController().signal,
    emit: async event => {
      const ack = await options.ack?.(event, emitted.length) ?? 'processed'
      emitted.push(event)
      return ack
    },
    checkpoint: async cursor => { if (persisted) persisted.cursor = cursor },
    cursor: async () => (persisted?.cursor ? { cursor: persisted.cursor } : undefined),
    status: state => { statuses.push(state) },
    bindings: access,
    bind: (sessionId, input) => registerBinding(table, sessionId, input, clock.now).then(result => result.binding),
  }
  return { ctx, emitted, statuses, table, access }
}
