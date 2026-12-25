/**
 * Test support of the kernel: an in-memory KV table that behaves like the
 * contract (unique keys; values stored as copies, so a mutation of an
 * argument never leaks into the table).
 */
import type { KvTable } from '../../src/contracts/kv.js'

export function memoryKv<T>(): KvTable<T> & { map: Map<string, T> } {
  const map = new Map<string, T>()
  return {
    map,
    async get(key: string) { return structuredClone(map.get(key)) },
    async put(key: string, value: T) { map.set(key, structuredClone(value)) },
    async delete(key: string) { map.delete(key) },
    async entries() { return [...map.entries()].map(([k, v]) => [k, structuredClone(v)] as [string, T]) },
    async size() { return map.size },
  }
}
