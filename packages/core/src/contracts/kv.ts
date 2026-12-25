/**
 * KV table abstraction of the host storage: keys are strings, values are
 * JSON, and `entries` lists everything. The data volume of one machine stays
 * within a few hundred rows per table, so the kernel traverses tables
 * directly instead of caching them.
 */
export interface KvTable<T> {
  get(key: string): Promise<T | undefined>
  put(key: string, value: T): Promise<void>
  delete(key: string): Promise<void>
  entries(): Promise<Array<[string, T]>>
  size(): Promise<number>
}
