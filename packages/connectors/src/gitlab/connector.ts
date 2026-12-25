/**
 * `GitLabConnector`: the GitLab (glab CLI) implementation of the
 * `EventConnector` contract.
 *
 * - `preflight()` checks that `glab` is installed and an account is logged in.
 * - `start()` polls pending todos and tracked merge requests and pushes every
 *   change into the kernel as a `VegaEvent` whose `origin.coordinates` carry
 *   the host, project path, MR iid and pipeline id.
 * - `observeOutbound()` binds a session to the merge request it created,
 *   merged, approved or pushed (from the tool receipt) so later events on
 *   that MR find the session.
 *
 * Everything GitLab-specific stays here; the kernel only sees the envelope.
 */
import type { ConnectorEnv, ConnectorRuntimeContext, EventAck, EventConnector, ObservedToolExecution, PreflightReport, SessionBinding, SessionBindingInput, VegaEvent } from '@vega/core'
import { defineReport, defineVegaEvent } from '@vega/core'
import type { GitLabClient } from './client.js'
import { createGitLabClient, extractGitLabMrRefs, parseMergeRequest } from './client.js'
import { isShellExecution } from '../dingtalk/connector.js'
import { PROBE_TIMEOUT_MS, locateBinary } from '../shared/probe.js'
import type { GitLabSignal, TrackingOptions, TrackedMergeRequest } from './tracker.js'
import { CONNECTOR_ID, TOOL_HINT, TOOL_NAME, UNBOUND_SESSION, GitLabTracker, trackedOf } from './tracker.js'

/** Known install locations of the glab CLI, tried after PATH for a bare command name. */
export const GLAB_FALLBACKS: readonly string[] = ['/opt/homebrew/bin/glab', '/usr/local/bin/glab']

export const INSTALL_HINT = 'brew install glab'
export const LOGIN_HINT = 'glab auth login'

export interface GitLabConnectorOptions {
  /** Read-only client bound to the logged-in account. */
  client: GitLabClient
  /** Configured executable: a bare name or an absolute path. */
  glabCommand?: string
  tracking?: TrackingOptions
}

const ACK: Record<EventAck, boolean> = { processed: true, duplicate: true, ignored: false, uncertain: true, failed: false }

/** Machine coordinates passed through verbatim to the session model. */
export function coordinatesOf(signal: GitLabSignal): Record<string, unknown> {
  const payload = signal.payload
  const mr = payload.mergeRequest as Record<string, unknown> | undefined
  const pipeline = payload.pipeline as Record<string, unknown> | undefined
  const coordinates: Record<string, unknown> = { host: payload.host }
  if (signal.reference) {
    const bang = signal.reference.lastIndexOf('!')
    coordinates.reference = signal.reference
    coordinates.projectPath = signal.reference.slice(0, bang)
    coordinates.mrIid = Number(signal.reference.slice(bang + 1))
  }
  if (mr?.webUrl) coordinates.webUrl = mr.webUrl
  if (pipeline) {
    coordinates.pipelineId = pipeline.id
    coordinates.pipelineStatus = pipeline.status
  }
  if (payload.kind === 'gitlab_todo') coordinates.todoIds = (payload.todos as Array<{ id: number }>).map(todo => todo.id)
  if (typeof mr?.mergeCommitSha === 'string') coordinates.mergeCommitSha = mr.mergeCommitSha
  return coordinates
}

/** Wraps a tracker signal into the standard envelope. CI and todo state changes pass through without debouncing. */
export function toVegaEvent(signal: GitLabSignal, partition: string, selfUsername?: string): VegaEvent {
  const mr = signal.payload.mergeRequest as Record<string, unknown> | undefined
  const author = signal.author
  return defineVegaEvent({
    id: signal.id,
    partition,
    attention: 'direct',
    timestamp: signal.sentAt,
    ...(author ? { actor: { id: author.username, name: author.name ?? author.username, isSelf: selfUsername !== undefined && author.username.toLowerCase() === selfUsername.toLowerCase() } } : {}),
    thread: {
      id: signal.reference ?? `gitlab:${signal.id}`,
      kind: signal.reference ? 'mr' : 'issue',
      ...(typeof mr?.title === 'string' ? { title: mr.title } : {}),
    },
    debounce: { key: signal.id, windowMs: 0 },
    summary: signal.summary,
    body: JSON.stringify(signal.payload, null, 2),
    origin: {
      connector: CONNECTOR_ID,
      tool: TOOL_NAME,
      eventType: signal.kind,
      coordinates: coordinatesOf(signal),
      toolHint: TOOL_HINT,
    },
  })
}

/** A merge request to follow; `reference` defaults to `<projectPath>!<iid>`. */
export interface FollowTarget {
  projectPath: string
  iid: number
  reference?: string
  projectId?: number
  title?: string
  sourceBranch?: string
  webUrl?: string
}

/** Merge request references recovered from a tool receipt. */
interface MrRef {
  projectPath: string
  iid: number
  reference: string
  projectId?: number
  title?: string
  sourceBranch?: string
  webUrl?: string
}

export class GitLabConnector implements EventConnector {
  readonly id = CONNECTOR_ID
  readonly displayName = { en: 'GitLab', zh: 'GitLab' } as const
  readonly toolName = TOOL_NAME

  readonly #options: GitLabConnectorOptions
  readonly client: GitLabClient
  #tracker?: GitLabTracker
  #ctx?: ConnectorRuntimeContext
  #timer?: NodeJS.Timeout
  #running = false
  #failures = 0
  #lastReport?: PreflightReport

  constructor(options: GitLabConnectorOptions) {
    this.#options = options
    this.client = options.client
  }

  partition(): string {
    return this.client.partition
  }

  report(): PreflightReport | undefined {
    return this.#lastReport
  }

  /** Delay before the next poll: back off after failures, poll faster while a merged MR waits for its pipeline. */
  nextDelayMs(): number {
    const options = this.#tracker?.options ?? this.#options.tracking ?? {}
    if (this.#failures > 0) {
      const steps = options.backoffStepsMs ?? [60_000, 120_000, 300_000]
      return steps[Math.min(this.#failures - 1, steps.length - 1)]!
    }
    return this.#tracker?.awaitingMergePipeline ? (options.pipelinePollMs ?? 30_000) : (options.idlePollMs ?? 60_000)
  }

  async preflight(ctx: ConnectorEnv): Promise<PreflightReport> {
    const command = this.#options.glabCommand ?? TOOL_NAME
    const located = await locateBinary(ctx.process.run, command, { fallbacks: GLAB_FALLBACKS })
    if (!located) {
      this.#lastReport = defineReport(this.id, {
        status: 'missing-binary', binary: command, message: `CLI "${command}" is not installed or not on PATH`, installHint: INSTALL_HINT,
      }, ctx.now())
      return this.#lastReport
    }
    const client = await createGitLabClient(ctx.process.run, { glabCommand: located.binary, timeoutMs: PROBE_TIMEOUT_MS })
    if (!client) {
      const probe = await ctx.process.run(located.binary, ['api', 'user'], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => undefined)
      const reason = probe && probe.code !== 0 && probe.stderr.trim() ? probe.stderr.trim().split(/\r?\n/)[0]!.slice(0, 160) : undefined
      this.#lastReport = defineReport(this.id, {
        status: 'unauthenticated', binary: located.binary,
        message: reason ?? 'glab is installed but no logged-in account was found', loginHint: LOGIN_HINT,
      }, ctx.now())
      return this.#lastReport
    }
    const switched = client.partition !== this.client.partition
    // A host that kept the channel off hands over a placeholder without an account: there is nothing to print then.
    const bound = this.client.identity.username ? `${this.client.identity.username}@${this.client.identity.host}` : 'no account'
    this.#lastReport = defineReport(this.id, {
      status: switched ? 'misconfigured' : 'ready', binary: located.binary,
      ...(located.version ? { version: located.version } : {}),
      message: switched
        ? `glab is logged in as ${client.identity.username}@${client.identity.host}, but the connector is bound to ${bound}; restart the plugin to rebind`
        : `logged in as ${client.identity.username}@${client.identity.host}`,
    }, ctx.now())
    return this.#lastReport
  }

  async start(ctx: ConnectorRuntimeContext): Promise<void> {
    if (this.#running) return
    if (ctx.signal.aborted) return
    this.#running = true
    this.#ctx = ctx
    this.#tracker = new GitLabTracker(this.client, this.#options.tracking)
    ctx.signal.addEventListener('abort', () => { void this.stop() }, { once: true })
    ctx.status?.('retrying')
    await this.pollOnce()
    this.#schedule()
  }

  async stop(): Promise<void> {
    this.#running = false
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#ctx = undefined
  }

  /** Runs one poll now and emits what changed. Returns the number of signals the kernel accepted. */
  async pollOnce(): Promise<number> {
    const ctx = this.#ctx
    const tracker = this.#tracker
    if (!ctx || !tracker || ctx.signal.aborted) return 0
    try {
      const signals = await tracker.poll(ctx)
      let accepted = 0
      for (const signal of signals) {
        if (ctx.signal.aborted) break
        const ack = await ctx.emit(toVegaEvent(signal, this.client.partition, this.client.identity.username))
        if (ACK[ack]) accepted++
      }
      this.#failures = 0
      ctx.status?.('ready')
      return accepted
    } catch {
      this.#failures++
      ctx.status?.('retrying', 'GITLAB_POLL_FAILED')
      return 0
    }
  }

  /**
   * The runtime stored a merge request this connector sniffed: it is polled
   * now instead of at the next idle poll. While a poll runs or waits right
   * behind one, that poll reads the new row.
   */
  async bindingsChanged(): Promise<void> {
    if (!this.#running || !this.#ctx || this.#ctx.signal.aborted || this.#timer === undefined) return
    clearTimeout(this.#timer)
    this.#timer = undefined
    await this.pollOnce()
    this.#schedule()
  }

  #schedule(): void {
    if (!this.#running) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.pollOnce().then(() => this.#schedule()) }, this.nextDelayMs())
    this.#timer.unref?.()
  }

  /** Registers or renews a tracked merge request for a session (`vega_forward(bindMr)`, handoff). */
  async followMr(sessionId: string | undefined, target: FollowTarget): Promise<SessionBinding | undefined> {
    const ctx = this.#ctx
    const tracker = this.#tracker ?? new GitLabTracker(this.client, this.#options.tracking)
    if (!ctx?.bindings) return undefined
    return tracker.follow(ctx, target, sessionId ?? UNBOUND_SESSION)
  }

  /** Current tracking state of a merge request, when it is tracked. */
  async tracked(reference: string): Promise<TrackedMergeRequest | undefined> {
    const binding = (await this.#ctx?.bindings?.list({ kind: 'merge_request', key: reference }))?.[0]
    return binding ? trackedOf(binding) : undefined
  }

  /**
   * Sniffs a successful foreground `glab mr ...` or `git push` run in the
   * owner's turn and binds the session to the merge request involved. When
   * the receipt carries no MR reference, the MR is resolved with one
   * read-only `glab mr view`.
   */
  async observeOutbound(call: ObservedToolExecution, ctx: ConnectorEnv): Promise<SessionBindingInput[]> {
    if (call.exitCode !== 0 || call.ownerTurn !== true || !isShellExecution(call)) return []
    if (!/\b(?:glab\s+mr|git\s+push)\b/.test(call.command)) return []
    const found = await this.#resolveMrRefs(call, ctx, this.client.identity.host)
    return found.map(ref => {
      const input: SessionBindingInput = {
        connector: CONNECTOR_ID,
        kind: 'merge_request',
        key: ref.reference,
        partition: this.client.partition,
        threadId: ref.projectPath,
        extra: {
          projectPath: ref.projectPath,
          iid: ref.iid,
          ...(ref.projectId !== undefined ? { projectId: ref.projectId } : {}),
          ...(ref.sourceBranch ? { sourceBranch: ref.sourceBranch } : {}),
          ...(ref.webUrl ? { webUrl: ref.webUrl } : {}),
        },
      }
      if (ref.title) input.summary = ref.title
      return input
    })
  }

  async #resolveMrRefs(call: ObservedToolExecution, ctx: ConnectorEnv, host: string): Promise<MrRef[]> {
    const direct = extractGitLabMrRefs(call.command, `${call.stdout}\n${call.stderr}`, host)
    if (direct.length) {
      return direct.map(ref => ({ projectPath: ref.projectPath, iid: ref.iid, reference: ref.reference, webUrl: ref.webUrl }))
    }
    const sub = /\bglab\s+mr\s+(?:merge|create|update|approve|reopen|note)\b(?:\s+([1-9]\d{0,8})\b)?/.exec(call.command)
    if (!sub) return []
    const binary = this.#lastReport?.binary ?? this.#options.glabCommand ?? TOOL_NAME
    const args = sub[1] ? ['mr', 'view', sub[1], '-F', 'json'] : ['mr', 'view', '-F', 'json']
    const result = await ctx.process.run(binary, args, { ...(call.cwd ? { cwd: call.cwd } : {}), timeoutMs: 10_000 }).catch(() => undefined)
    if (!result || result.code !== 0 || !result.stdout.trim()) return []
    try {
      const mr = parseMergeRequest(JSON.parse(result.stdout))
      if (!mr || !mr.webUrl || !mr.webUrl.toLowerCase().includes(`://${host.toLowerCase()}/`)) return []
      return [{ projectPath: mr.projectPath, iid: mr.iid, reference: mr.reference, projectId: mr.projectId, title: mr.title, sourceBranch: mr.sourceBranch, webUrl: mr.webUrl }]
    } catch {
      return []
    }
  }
}
