import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { SourceAdapter, SourceContext } from '../shared/sourceContracts.js'

const LINE_BYTES = 64 * 1024
const CHUNK_BYTES = 128 * 1024
const BOUNDARY_BYTES = 64
const LF = 10
const decoder = new TextDecoder('utf-8', { fatal: true })

interface Options { path: string; replay?: boolean; pollMs?: number }

/** A fragment without a newline is kept only in memory; null means the remainder of a stale half-line or an over-long line is discarded. */
interface Position { cursor: string; fragment?: Buffer | null }

async function read(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length)
  let n = 0
  while (n < length) {
    const { bytesRead } = await file.read(data, n, length - n, offset + n)
    if (!bytesRead) throw new Error('SHORT_READ')
    n += bytesRead
  }
  return data
}

/** Records the file identity and a boundary digest before the offset, to detect a replaced file and the case where the same inode is truncated and quickly grown. */
function mark(identity: string, offset: number, data: Buffer, end = data.length): string {
  const tag = createHash('sha256').update(identity).update(':' + offset + ':')
    .update(data.subarray(Math.max(0, end - BOUNDARY_BYTES), end)).digest('hex')
  return 'j1:' + offset + ':' + tag
}

function parse(line: Buffer): unknown {
  try {
    const data: unknown = JSON.parse(decoder.decode(line))
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch { /* Neither the raw text nor the parse error is passed to the status callback. */ }
  return undefined
}

class JsonlReader {
  #position?: Position
  #initialize?: string
  #timer?: NodeJS.Timeout
  #work?: Promise<void>
  #stopped = false
  #warning?: string
  #status?: string
  #error = 'FILE_UNAVAILABLE'

  constructor(private readonly options: Options, private readonly ctx: SourceContext<unknown>) {
    if (options.replay === true && ctx.cursor !== undefined) this.#position = { cursor: ctx.cursor }
  }

  start(): Promise<void> {
    if (this.ctx.signal.aborted) return Promise.resolve()
    if (typeof this.options.path !== 'string' || !isAbsolute(this.options.path) || this.options.path.includes('\0')) {
      this.ctx.status('failed', 'INVALID_PATH')
      return Promise.resolve()
    }
    this.ctx.signal.addEventListener('abort', this.#cancel, { once: true })
    return this.#schedule(true)
  }

  #cancel = (): void => {
    this.#stopped = true
    clearTimeout(this.#timer)
    this.ctx.signal.removeEventListener('abort', this.#cancel)
  }

  async stop(): Promise<void> {
    this.#cancel()
    await this.#work
  }

  #schedule(initial: boolean): Promise<void> {
    this.#work = this.#poll(initial)
    return this.#work
  }

  #report(state: 'retrying' | 'ready', error?: string): void {
    const status = state + ':' + (error ?? '')
    if (this.#stopped || this.#status === status) return
    this.#status = status
    this.ctx.status(state, error)
  }

  #warn(code: string): void {
    this.#warning = code
    this.#report('ready', code)
  }

  async #poll(initial: boolean): Promise<void> {
    let more = false
    this.#error = 'FILE_UNAVAILABLE'
    try {
      // Pre-check that the path is a regular file; opening still rejects symlinks and blocking
      // FIFOs, and re-verifies the descriptor actually opened.
      const { path } = this.options
      if (!(await lstat(path)).isFile()) throw new Error('NOT_REGULAR')
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        if (!this.#stopped) more = await this.#consume(file, initial)
      } finally { await file.close() }
      this.#report('ready', this.#warning)
    } catch {
      // When catch-up (replay) is not explicitly enabled, remount from the tail after the file
      // goes missing. Core write failures still retry at the original position.
      if (this.#error === 'FILE_UNAVAILABLE' && this.options.replay !== true && this.#position) {
        this.#position = undefined
        this.#initialize = undefined
        this.#warning = 'FILE_GAP'
      }
      this.#report('retrying', this.#error)
    }
    if (this.#stopped) return
    const interval = this.options.pollMs ?? 250
    const ms = Number.isSafeInteger(interval) ? Math.max(10, Math.min(60_000, interval)) : 250
    this.#timer = setTimeout(() => { void this.#schedule(false) }, more ? 0 : ms)
    this.#timer.unref()
  }

  async #consume(file: FileHandle, initial: boolean): Promise<boolean> {
    const stat = await file.stat({ bigint: true })
    const size = Number(stat.size)
    if (!stat.isFile() || !Number.isSafeInteger(size)) throw new Error('INVALID_FILE')
    const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':')
    const current = this.#position
    const offset = Number(/^j1:(\d{1,16}):[a-f0-9]{64}$/.exec(current?.cursor ?? '')?.[1])
    const resume = Number.isSafeInteger(offset) && offset <= size
    const end = resume ? offset : size
    let fragment = current?.fragment
    // When new data exists, verify the whole partial line and the line start within the same read
    // block, so a truncate-and-rewrite cannot splice new results onto the stale object.
    // Idle rounds still read only the cursor boundary: at most one block, one partial line, and a
    // leading newline per read.
    const extra = resume && !initial && !this.#initialize ? Math.min(CHUNK_BYTES, size - end) : 0
    const verify = extra && fragment ? fragment.length + 1 : 0
    const base = Math.max(0, end - Math.max(BOUNDARY_BYTES, verify))
    const data = await read(file, base, end - base + extra)
    const prefix = data.subarray(0, end - base)
    const begin = prefix.length - (fragment?.length ?? 0)
    const changed = extra && fragment && (!fragment.equals(prefix.subarray(begin)) ||
      (end > fragment.length && prefix[begin - 1] !== LF))
    if (!resume || current?.cursor !== mark(identity, offset, prefix) || changed) {
      const tail = end === size ? prefix : await read(file, Math.max(0, size - BOUNDARY_BYTES), Math.min(BOUNDARY_BYTES, size))
      const cursor = mark(identity, size, tail)
      if (current || (this.ctx.cursor !== undefined && this.ctx.cursor !== cursor)) this.#warning = 'FILE_GAP'
      this.#position = { cursor }
      this.#initialize = cursor
    }
    if (this.#stopped) return false
    if (this.#initialize) {
      this.#error = 'CHECKPOINT_FAILED'
      await this.ctx.checkpoint(this.#initialize)
      this.#initialize = undefined
      return offset < size && current === this.#position
    }
    if (offset === size || initial) return offset < size
    if (fragment === undefined && offset > 0 && prefix.at(-1) !== LF) fragment = null
    let start = prefix.length
    // Read one fixed-size block at a time and wait for each record's acknowledgement. Yield to the
    // event loop even when bad lines pile up.
    for (let n = 0; start < data.length && n < 256 && !this.#stopped; n++) {
      const newline = data.indexOf(LF, start)
      const bytes = data.subarray(start, newline < 0 ? data.length : newline)
      if (fragment !== null) {
        if ((fragment?.length ?? 0) + bytes.length > LINE_BYTES) {
          this.#warn('LINE_TOO_LONG')
          fragment = null
        } else {
          fragment = fragment ? Buffer.concat([fragment, bytes]) : bytes
        }
      }
      if (newline < 0) {
        this.#position = { cursor: mark(identity, base + data.length, data), fragment }
        return base + data.length < size
      }
      start = newline + 1
      const cursor = mark(identity, base + start, data, start)
      const record = fragment === null ? undefined : parse(fragment)
      if (record === undefined) {
        if (fragment !== null) this.#warn('INVALID_EVENT')
        if (this.#stopped) return false
        this.#error = 'CHECKPOINT_FAILED'
        await this.ctx.checkpoint(cursor)
      } else {
        this.#error = 'EMIT_FAILED'
        const result = await this.ctx.emit(record, cursor)
        if (result === 'stopped') { this.#cancel(); return false }
        if (result === 'invalid') this.#warn('INVALID_EVENT')
      }
      this.#position = { cursor }
      fragment = undefined
    }
    return base + start < size
  }
}

/** Local appended JSONL stream. Starts at the file tail by default; the persisted cursor is used only when replay is explicitly enabled. */
export function jsonlSource(options: Options): SourceAdapter<unknown> {
  const config = { ...options }
  let reader: JsonlReader | undefined
  return {
    async start(ctx) {
      if (reader) throw new Error('SOURCE_ALREADY_STARTED')
      reader = new JsonlReader(config, ctx)
      await reader.start()
    },
    async stop() {
      const active = reader
      await active?.stop()
      if (reader === active) reader = undefined
    },
  }
}
