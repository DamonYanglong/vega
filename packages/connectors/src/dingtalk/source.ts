import type { RoutedEvent, HostPorts, RouteDecision, RouteStore, SourceAdapter, SourceContext, VegaConfig, VegaStatus } from '../shared/sourceContracts.js'
import { profileId } from './args.js'
import { backfill } from './backfill.js'
import { DwsRecovery } from './recovery.js'
import { DwsListener } from './listener.js'
import { planListeners } from './plan.js'

export interface DwsOptions {
  ports: HostPorts
  store: RouteStore
  config: VegaConfig
  selfOpenId(): string | undefined
  onBackfill(event: RoutedEvent): Promise<RouteDecision>
}

/** DingTalk uses its own per-scope checkpoints. Checkpoint-based backfill for a continuous binding and realtime events go through the same dispatch chain. */
export class DwsSource implements SourceAdapter<RoutedEvent> {
  #listeners: DwsListener[] = []
  #pending = new Set<Promise<void>>()
  #controller?: AbortController
  #recovery?: DwsRecovery
  #starting?: Promise<void>
  #stopping?: Promise<void>

  constructor(private readonly options: DwsOptions) {}

  listeners(): VegaStatus['listeners'] {
    return this.#listeners.map(listener => {
      const { source, scope, ready, restarts, phase, code } = listener.status()
      if (phase === 'partial') return { source, scope, ready: false, restarts, state: 'failed', error: 'PARTIAL' }
      return { source, scope, ready, restarts,
        state: ready ? 'ready' : phase === 'failed' || phase === 'stopped' ? 'failed' : 'retrying',
        ...(code ? { error: code } : {}) }
    })
  }

  start(ctx: SourceContext<RoutedEvent>): Promise<void> {
    if (ctx.signal.aborted) return Promise.resolve()
    if (this.#stopping) return this.#stopping.then(() => this.start(ctx))
    if (this.#starting) return this.#starting
    const controller = this.#controller = new AbortController()
    const cancel = () => { void this.stop() }
    ctx.signal.addEventListener('abort', cancel, { once: true })
    controller.signal.addEventListener('abort', () => ctx.signal.removeEventListener('abort', cancel), { once: true })
    // Only live-only mode does not wait for backfill before the first spawn; register this round's Promise first so stop also runs on a synchronous cancel.
    this.#starting = Promise.resolve().then(() => {
      if (!controller.signal.aborted) return this.#open(ctx, controller.signal)
    }).catch(async error => {
      controller.abort()
      await this.#release()
      this.#starting = undefined
      throw error
    })
    return this.#starting
  }

  async #open(ctx: SourceContext<RoutedEvent>, signal: AbortSignal): Promise<void> {
    const { ports, config, store } = this.options
    const profile = profileId(config.corpId, config.accountId)
    if (!profile) throw new Error('INVALID')
    const plans = planListeners(config.listen)
    if (!config.listen.liveOnly) {
      try {
        const report = await backfill({
          ports, store, config, selfOpenId: this.options.selfOpenId(), staleAfterMs: config.staleAfterMs,
          binary: config.dwsBinary, ingest: event => this.options.onBackfill(event), signal,
        }, ports.now())
        if (report.failed) this.#log('vega.dws: some backfill batches failed; starting the listeners anyway')
      } catch { this.#log('vega.dws: backfill failed; starting the listeners anyway') }
    }
    if (signal.aborted) return

    const revision = config.listen.recoveryRevision
    if (config.listen.liveOnly && revision) {
      try {
        const recovery = new DwsRecovery({
          ...this.options, profile, revision, signal, ctx,
          ready: () => this.#listeners.length > 0 && this.listeners().every(row => row.ready),
        })
        await recovery.restore()
        this.#recovery = recovery
      } catch { this.#log('vega.dws: no backfill checkpoint; realtime listening only') }
    }
    if (signal.aborted) return

    // Wait only briefly for this round of subscriptions to settle; after the timeout the listeners remain responsible for later readiness and recovery.
    let started = false
    const settled: Array<Promise<void>> = []
    this.#listeners = plans.map(plan => {
      let notify!: () => void
      settled.push(new Promise<void>(resolve => { notify = resolve }))
      return new DwsListener(ports, plan, profile, {
        context: () => ({ corpId: config.corpId, selfOpenId: this.options.selfOpenId() }),
        onTransport: connected => this.#recovery?.transport(plan.scope, connected),
        onEvent: event => {
          if (signal.aborted) return
          const pending = (this.#recovery?.emit(event) ?? ctx.emit(event)).then(() => {}, () => this.#log('vega.dws: failed to handle a realtime message'))
          this.#pending.add(pending)
          void pending.finally(() => this.#pending.delete(pending))
        },
      }, {
        binary: config.dwsBinary,
        onSettle: status => {
          notify()
          if (started && !signal.aborted) this.#recovery?.transport(plan.scope, status.phase === 'ready')
          if (started && !signal.aborted) this.#report(ctx)
        },
      })
    })
    for (const listener of this.#listeners) {
      if (signal.aborted) return
      listener.start()
    }
    if (signal.aborted) return
    let finish!: () => void
    const interrupted = new Promise<void>(resolve => { finish = resolve })
    const timeout = setTimeout(finish, 3_000)
    signal.addEventListener('abort', finish, { once: true })
    try { await Promise.race([Promise.all(settled), interrupted]) }
    finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', finish)
    }
    started = true
    if (!signal.aborted) { this.#report(ctx); this.#recovery?.start() }
  }

  #report(ctx: SourceContext<RoutedEvent>): void {
    const rows = this.listeners().filter(row => row.state !== undefined)
    const failed = rows.find(row => row.state === 'failed')
    if (failed) ctx.status('failed', failed.error)
    else ctx.status(rows.every(row => row.ready) ? 'ready' : 'retrying')
  }

  #log(message: string): void {
    try { this.options.ports.log('warn', message) } catch { /* Diagnostic messages do not block other subscriptions. */ }
  }

  async #release(): Promise<void> {
    const listeners = this.#listeners.splice(0)
    await Promise.all(listeners.map(listener => listener.stop().catch(() => this.#log('vega.dws: a listener failed to stop'))))
    await Promise.all(this.#pending)
    await this.#recovery?.stop().catch(() => this.#log('vega.dws: failed to save the backfill checkpoint'))
    this.#recovery = undefined
  }

  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping
    if (!this.#starting) return Promise.resolve()
    this.#controller?.abort()
    this.#stopping = this.#starting.catch(() => {}).then(() => this.#release()).finally(() => {
      this.#controller = undefined
      this.#starting = undefined
      this.#stopping = undefined
    })
    return this.#stopping
  }
}
