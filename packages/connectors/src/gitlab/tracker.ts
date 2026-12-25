/**
 * Todo and merge-request tracking for the GitLab connector.
 *
 * One poll compares the account's pending todos and the tracked merge
 * requests with the previous state and returns the facts that changed as
 * `GitLabSignal`s. The connector turns each signal into a `VegaEvent`; which
 * session receives it is decided by the kernel.
 *
 * State lives in two places owned by the connector:
 * - the per-connector cursor (`ctx.checkpoint`) keeps the start-of-tracking
 *   water mark and the ids already announced, so a restart neither replays
 *   history nor repeats a notification;
 * - one `merge_request` session binding per tracked merge request keeps the
 *   tracking state in `extra` (last state, conflict flag, pipeline status,
 *   settlement), so `vega_handoff` moves tracked MRs together with the session.
 *
 * The client is read-only: nothing here mutates the remote repository.
 */
import type { ConnectorBindingPatch, ConnectorRuntimeContext, SessionBinding } from '@vega/core'
import { formatBeijing } from '@vega/core'
import type { GitLabClient, GitLabJob, GitLabMergeRequest, GitLabPipeline, GitLabTodo } from './client.js'
import { isTerminalPipelineStatus } from './client.js'

export const CONNECTOR_ID = 'gitlab'
export const TOOL_NAME = 'glab'

/** English hint rendered into every GitLab envelope. */
export const TOOL_HINT = 'Read-only verification: run `glab mr view <iid> -R <projectPath>` or `glab api projects/<projectId>/merge_requests/<iid>` '
  + 'with the coordinates below. Do not change remote state unless the user explicitly asks for it in the current turn.'

/** Owner of merge requests tracked without a work session (own MRs); their events default to the Vega main session. */
export const UNBOUND_SESSION = 'main'

/** Todo actions that are worth a signal even when the author is the account owner. */
export const ACTIONABLE_SELF_TODOS = new Set(['build_failed', 'unmergeable', 'merge_train_removed'])

export const TRACKING_DEFAULTS = {
  idlePollMs: 60_000,
  pipelinePollMs: 30_000,
  backoffStepsMs: [60_000, 120_000, 300_000],
  /** Lifetime of a tracked merge request binding, renewed by every follow. */
  trackTtlMs: 24 * 3_600_000,
  postMergePipelineTtlMs: 2 * 3_600_000,
  noPipelineGraceMs: 3 * 60_000,
  /** Upper bound of announced ids kept in the cursor. */
  maxSeen: 500,
} as const

export type GitLabSignalKind = 'gitlab_todo' | 'merge_conflict' | 'mr_pipeline' | 'post_merge_pipeline' | 'merge_request_merged'

export interface GitLabSignal {
  /** Dedupe id; two signals with the same id describe the same fact. */
  id: string
  kind: GitLabSignalKind
  /** English one-line headline. */
  summary: string
  payload: Record<string, unknown>
  /** Unix epoch ms. */
  sentAt: number
  /** Merge request reference (`group/project!iid`) when the signal is about one. */
  reference?: string
  /** Work session bound to the merge request, when one is. */
  boundSessionId?: string
  author?: { username: string; name?: string }
}

/** Tracking state of one merge request, stored as `SessionBinding.extra`. */
export type TrackedMergeRequest = {
  reference: string
  projectPath: string
  iid: number
  projectId?: number
  title?: string
  sourceBranch?: string
  targetBranch?: string
  webUrl?: string
  lastState?: string
  lastUnmergeable?: boolean
  mergeCommitSha?: string
  lastPipelineId?: number
  lastPipelineStatus?: string
  pipelineSettled?: boolean
}

export interface TrackingOptions {
  idlePollMs?: number
  pipelinePollMs?: number
  backoffStepsMs?: readonly number[]
  postMergePipelineTtlMs?: number
  noPipelineGraceMs?: number
  trackTtlMs?: number
  maxSeen?: number
}

interface Cursor {
  since: number
  seen: string[]
}

const self = (client: GitLabClient): string => client.identity.username.toLowerCase()

function mergeRequestView(mr: GitLabMergeRequest): Record<string, unknown> {
  return {
    reference: mr.reference,
    title: mr.title,
    state: mr.state,
    sourceBranch: mr.sourceBranch,
    targetBranch: mr.targetBranch,
    mergeStatus: mr.mergeStatus,
    unmergeable: mr.unmergeable,
    ...(mr.webUrl ? { webUrl: mr.webUrl } : {}),
  }
}

function pipelineView(pipeline: GitLabPipeline): Record<string, unknown> {
  return {
    id: pipeline.id,
    status: pipeline.status,
    ref: pipeline.ref,
    sha: pipeline.sha,
    ...(pipeline.webUrl ? { webUrl: pipeline.webUrl } : {}),
  }
}

function jobsView(jobs: readonly GitLabJob[]): Record<string, unknown>[] {
  return jobs.map(job => ({
    name: job.name,
    stage: job.stage,
    status: job.status,
    ...(job.duration !== undefined ? { durationSeconds: job.duration } : {}),
    ...(job.failureReason ? { failureReason: job.failureReason } : {}),
    ...(job.webUrl ? { webUrl: job.webUrl } : {}),
  }))
}

/** Tracking state of a binding row. */
export function trackedOf(binding: SessionBinding): TrackedMergeRequest {
  const extra = (binding.extra ?? {}) as Partial<TrackedMergeRequest>
  const projectPath = typeof extra.projectPath === 'string' ? extra.projectPath : binding.key.split('!')[0]
  const iid = Number(binding.key.split('!')[1])
  return { ...extra, reference: binding.key, projectPath, iid }
}

/** Extra fields of a binding for a (possibly new) merge request. */
export function trackingExtra(input: {
  projectPath: string
  iid: number
  reference?: string
  projectId?: number
  title?: string
  sourceBranch?: string
  targetBranch?: string
  webUrl?: string
}, previous?: TrackedMergeRequest): TrackedMergeRequest {
  const title = input.title ?? previous?.title
  const sourceBranch = input.sourceBranch ?? previous?.sourceBranch
  const targetBranch = input.targetBranch ?? previous?.targetBranch
  const webUrl = input.webUrl ?? previous?.webUrl
  const projectId = input.projectId ?? previous?.projectId
  return {
    reference: input.reference ?? `${input.projectPath}!${input.iid}`,
    projectPath: input.projectPath,
    iid: input.iid,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(title ? { title: title.slice(0, 300) } : {}),
    ...(sourceBranch ? { sourceBranch: sourceBranch.slice(0, 240) } : {}),
    ...(targetBranch ? { targetBranch: targetBranch.slice(0, 240) } : {}),
    ...(webUrl ? { webUrl: webUrl.slice(0, 512) } : {}),
    ...(previous?.lastState ? { lastState: previous.lastState } : {}),
    ...(previous?.lastUnmergeable !== undefined ? { lastUnmergeable: previous.lastUnmergeable } : {}),
    ...(previous?.mergeCommitSha ? { mergeCommitSha: previous.mergeCommitSha } : {}),
    ...(previous?.lastPipelineId !== undefined ? { lastPipelineId: previous.lastPipelineId } : {}),
    ...(previous?.lastPipelineStatus ? { lastPipelineStatus: previous.lastPipelineStatus } : {}),
    ...(previous?.pipelineSettled !== undefined ? { pipelineSettled: previous.pipelineSettled } : {}),
  }
}

export class GitLabTracker {
  /** Ids already announced; mirrors the persisted cursor. */
  readonly seen = new Set<string>()
  failures = 0
  lastSync = 0
  /** `true` while a merged MR still waits for its main-branch pipeline. */
  awaitingMergePipeline = false

  readonly client: GitLabClient
  readonly options: TrackingOptions
  #since?: number
  #loaded = false

  constructor(client: GitLabClient, options: TrackingOptions = {}) {
    this.client = client
    this.options = options
  }

  #opt<K extends keyof typeof TRACKING_DEFAULTS>(key: K): number {
    return (this.options[key] as number | undefined) ?? (TRACKING_DEFAULTS[key] as number)
  }

  async #loadCursor(ctx: ConnectorRuntimeContext): Promise<void> {
    if (this.#loaded) return
    this.#loaded = true
    const raw = (await ctx.cursor()?.catch(() => undefined))?.cursor
    if (!raw) return
    try {
      const cursor = JSON.parse(raw) as Partial<Cursor>
      const since = cursor.since
      if (typeof since === 'number' && Number.isSafeInteger(since) && since > 0) this.#since = since
      if (Array.isArray(cursor.seen)) for (const id of cursor.seen.slice(-this.#opt('maxSeen'))) if (typeof id === 'string') this.seen.add(id)
    } catch { /* An unreadable cursor starts fresh; the water mark then skips history. */ }
  }

  async #saveCursor(ctx: ConnectorRuntimeContext): Promise<void> {
    const seen = [...this.seen].slice(-this.#opt('maxSeen'))
    this.seen.clear()
    for (const id of seen) this.seen.add(id)
    await ctx.checkpoint(JSON.stringify({ since: this.#since ?? ctx.now(), seen } satisfies Cursor))
  }

  /**
   * Registers or renews a tracked merge request.
   *
   * @returns the binding row, or `undefined` when the runtime offers no binding storage
   */
  async follow(ctx: ConnectorRuntimeContext, input: Parameters<typeof trackingExtra>[0], sessionId: string = UNBOUND_SESSION, now = ctx.now()): Promise<SessionBinding | undefined> {
    if (!ctx.bindings) return undefined
    const reference = input.reference ?? `${input.projectPath}!${input.iid}`
    const existing = (await ctx.bindings.list({ kind: 'merge_request', key: reference, states: ['open', 'paused', 'closed'] }))[0]
    const ttl = this.#opt('trackTtlMs')
    if (existing) {
      return ctx.bindings.update(existing.id, {
        state: existing.state === 'closed' ? 'open' : existing.state,
        expiresAt: Math.max(existing.expiresAt, now + ttl),
        extra: trackingExtra(input, trackedOf(existing)),
      })
    }
    return ctx.bind?.(sessionId, {
      connector: CONNECTOR_ID,
      kind: 'merge_request',
      key: reference,
      partition: this.client.partition,
      threadId: input.projectPath,
      summary: input.title,
      expiresAt: now + ttl,
      extra: trackingExtra(input),
    })
  }

  /**
   * Runs one poll and returns the facts that changed since the previous one.
   *
   * Complexity: O(t + m) remote calls where t is the number of todo groups
   * and m the number of tracked merge requests.
   */
  async poll(ctx: ConnectorRuntimeContext): Promise<GitLabSignal[]> {
    await this.#loadCursor(ctx)
    const now = ctx.now()
    if (this.#since === undefined) {
      // Water mark: everything that existed before tracking started is history.
      this.#since = now
      await this.#saveCursor(ctx)
    }
    const since = this.#since ?? now
    const signals: GitLabSignal[] = []
    const todos = await this.client.pendingTodos()
    signals.push(...await this.#processTodos(ctx, todos, since))
    signals.push(...await this.#processTracked(ctx))
    this.failures = 0
    this.lastSync = ctx.now()
    await this.#saveCursor(ctx)
    return signals
  }

  async #processTodos(ctx: ConnectorRuntimeContext, todos: readonly GitLabTodo[], since: number): Promise<GitLabSignal[]> {
    const me = self(this.client)
    const fresh = todos.filter(todo => {
      if (Math.max(todo.updatedAt, todo.createdAt) < since || this.seen.has(`todo:${todo.id}`)) return false
      const author = todo.author?.username
      return !(author && author.toLowerCase() === me && !ACTIONABLE_SELF_TODOS.has(todo.actionName))
    })
    if (!fresh.length) return []
    // Merge the todos of one merge request so a single action interrupts once.
    const groups = new Map<string, GitLabTodo[]>()
    for (const todo of fresh) {
      const key = todo.mergeRequest ? `mr:${todo.mergeRequest.reference}` : `todo:${todo.id}`
      groups.set(key, [...(groups.get(key) ?? []), todo])
    }
    const tracked = new Map((await (ctx.bindings?.list({ kind: 'merge_request' }) ?? [])).map(binding => [binding.key, binding]))
    const signals: GitLabSignal[] = []
    for (const items of groups.values()) {
      const first = items[0]!
      const mr = first.mergeRequest
      let bound = mr ? tracked.get(mr.reference) : undefined
      // An MR owned by the account is tracked even without a work session, so its merge and main-branch pipeline are followed.
      if (mr && (!bound || bound.state === 'expired')) {
        if (mr.author?.username?.toLowerCase() === me) bound = await this.follow(ctx, mr) ?? undefined
      }
      // A todo that reports a conflict or a failed pipeline is the same fact the tracker reports on its own: share the id.
      let id = items.map(item => `todo:${item.id}`).join('+')
      if (mr && items.some(item => item.actionName === 'unmergeable')) id = `conflict:${mr.reference}:${mr.sha ?? 'open'}`
      else if (mr && items.some(item => item.actionName === 'build_failed') && mr.headPipeline) id = `pipeline:${mr.projectId}:${mr.headPipeline.id}:${mr.headPipeline.status}`
      if (this.seen.has(id)) continue
      // Remember both the signal id and the todo ids: a later group must not announce either again.
      this.seen.add(id)
      for (const item of items) this.seen.add(`todo:${item.id}`)
      const actions = [...new Set(items.map(item => item.actionName))].join(', ')
      signals.push({
        id,
        kind: 'gitlab_todo',
        summary: `GitLab todo · ${mr?.reference ?? first.targetType} (${actions})`,
        payload: {
          host: this.client.identity.host,
          kind: 'gitlab_todo',
          ...(mr ? { mergeRequest: mergeRequestView(mr) } : {}),
          todos: items.map(item => ({
            id: item.id,
            action: item.actionName,
            targetType: item.targetType,
            ...(item.author ? { author: item.author.name ? `${item.author.name} (@${item.author.username})` : `@${item.author.username}` } : {}),
            at: formatBeijing(item.updatedAt),
            body: item.body,
            ...(item.targetUrl ? { url: item.targetUrl } : {}),
          })),
        },
        sentAt: Math.max(...items.map(item => item.updatedAt)),
        ...(mr ? { reference: mr.reference } : {}),
        ...(bound && bound.sessionId !== UNBOUND_SESSION ? { boundSessionId: bound.sessionId } : {}),
        ...(first.author ? { author: { username: first.author.username, ...(first.author.name ? { name: first.author.name } : {}) } } : {}),
      })
    }
    return signals
  }

  async #processTracked(ctx: ConnectorRuntimeContext): Promise<GitLabSignal[]> {
    const access = ctx.bindings
    if (!access) return []
    const now = ctx.now()
    const me = self(this.client)
    const signals: GitLabSignal[] = []
    this.awaitingMergePipeline = false
    for (const binding of await access.list({ kind: 'merge_request', states: ['open', 'paused'] })) {
      const track = trackedOf(binding)
      if (binding.expiresAt <= now) {
        await access.update(binding.id, { state: 'expired' })
        continue
      }
      if (track.pipelineSettled && (track.lastState === 'merged' || track.lastState === 'closed')) continue
      const mr = await this.client.mergeRequest(track.projectId ?? track.projectPath, track.iid)
      if (!mr) continue
      const owner = binding.sessionId !== UNBOUND_SESSION ? binding.sessionId : undefined
      const emit = (signal: Omit<GitLabSignal, 'reference'> & { reference?: string }) => {
        if (this.seen.has(signal.id)) return
        this.seen.add(signal.id)
        signals.push({ reference: mr.reference, ...signal, ...(owner ? { boundSessionId: owner } : {}) })
      }
      const extra: TrackedMergeRequest = { reference: mr.reference, projectPath: mr.projectPath, iid: mr.iid, projectId: mr.projectId, title: mr.title.slice(0, 300), lastState: mr.state, lastUnmergeable: mr.unmergeable,
          ...(mr.sourceBranch ? { sourceBranch: mr.sourceBranch.slice(0, 240) } : {}),
          ...(mr.webUrl ? { webUrl: mr.webUrl.slice(0, 512) } : {}),
          ...(mr.mergeCommitSha ? { mergeCommitSha: mr.mergeCommitSha } : {}) }
      const patch: ConnectorBindingPatch = { extra }
      if (mr.state === 'closed') {
        await access.update(binding.id, { extra: { ...extra, pipelineSettled: true }, state: 'closed' })
        continue
      }

      // 1) An open MR just became unmergeable.
      if (mr.state === 'opened' && mr.unmergeable && track.lastUnmergeable !== true) {
        emit({
          id: `conflict:${mr.reference}:${mr.sha ?? 'open'}`,
          kind: 'merge_conflict',
          summary: `GitLab conflict · ${mr.reference} has a merge conflict and cannot be merged`,
          payload: { host: this.client.identity.host, kind: 'merge_conflict', mergeRequest: mergeRequestView(mr) },
          sentAt: mr.updatedAt ?? now,
        })
      }

      // 2) A terminal pipeline on the MR's own branch.
      const pipe = mr.headPipeline
      if (mr.state === 'opened' && pipe && isTerminalPipelineStatus(pipe.status)) {
        const recovered = pipe.status === 'success' && track.lastPipelineStatus === 'failed'
        extra.lastPipelineId = pipe.id
        extra.lastPipelineStatus = pipe.status
        if (pipe.status === 'failed' || pipe.status === 'canceled' || recovered) {
          const jobs = await this.client.pipelineJobs(mr.projectId, pipe.id).catch(() => [] as GitLabJob[])
          emit(this.#pipelineSignal('mr_pipeline', mr, pipe, jobs, now))
        }
      }

      // 3) A merged MR: follow the main-branch pipeline to its terminal state.
      if (mr.state === 'merged' && !track.pipelineSettled) {
        this.awaitingMergePipeline = true
        patch.expiresAt = Math.max(binding.expiresAt, now + this.#opt('postMergePipelineTtlMs'))
        const sha = mr.mergeCommitSha ?? mr.sha
        const latest = (sha ? await this.client.pipelinesBySha(mr.projectId, sha) : [])[0]
        if (latest) {
          extra.lastPipelineId = latest.id
          extra.lastPipelineStatus = latest.status
          if (isTerminalPipelineStatus(latest.status)) {
            const jobs = await this.client.pipelineJobs(mr.projectId, latest.id).catch(() => [] as GitLabJob[])
            emit(this.#pipelineSignal('post_merge_pipeline', mr, latest, jobs, now))
            extra.pipelineSettled = true
          }
        } else if (now - (mr.mergedAt ?? 0) >= this.#opt('noPipelineGraceMs')) {
          // The main branch has no pipeline: settle instead of polling forever.
          const mergedBy = mr.mergedBy?.username
          if (mergedBy && mergedBy.toLowerCase() !== me) {
            emit({
              id: `merged:${mr.reference}`,
              kind: 'merge_request_merged',
              summary: `GitLab merged · ${mr.reference}`,
              payload: {
                host: this.client.identity.host,
                kind: 'merge_request_merged',
                mergeRequest: {
                  reference: mr.reference,
                  title: mr.title,
                  targetBranch: mr.targetBranch,
                  ...(mr.mergeCommitSha ? { mergeCommitSha: mr.mergeCommitSha } : {}),
                  mergedBy: mr.mergedBy!.name ? `${mr.mergedBy!.name} (@${mr.mergedBy!.username})` : `@${mr.mergedBy!.username}`,
                  ...(mr.webUrl ? { webUrl: mr.webUrl } : {}),
                },
              },
              sentAt: mr.mergedAt ?? now,
            })
          }
          extra.pipelineSettled = true
        }
      }
      await access.update(binding.id, patch)
    }
    return signals
  }

  #pipelineSignal(kind: 'mr_pipeline' | 'post_merge_pipeline', mr: GitLabMergeRequest, pipeline: GitLabPipeline, jobs: readonly GitLabJob[], now: number): GitLabSignal {
    const green = pipeline.status === 'success'
    const headline = kind === 'post_merge_pipeline'
      ? (green ? `GitLab main-branch pipeline passed · ${mr.reference} is ready for a release tag` : `GitLab main-branch pipeline failed · ${mr.reference} (${pipeline.status})`)
      : (green ? `GitLab MR pipeline recovered · ${mr.reference}` : `GitLab MR pipeline failed · ${mr.reference} (${pipeline.status})`)
    const failedJobs = jobs.filter(job => job.status === 'failed' || job.status === 'canceled')
    return {
      id: `pipeline:${mr.projectId}:${pipeline.id}:${pipeline.status}`,
      kind,
      summary: headline,
      payload: {
        host: this.client.identity.host,
        kind,
        status: pipeline.status,
        readyForReleaseTag: kind === 'post_merge_pipeline' && green,
        mergeRequest: { ...mergeRequestView(mr), ...(mr.mergeCommitSha ? { mergeCommitSha: mr.mergeCommitSha } : {}) },
        pipeline: pipelineView(pipeline),
        jobs: jobsView(jobs),
        ...(failedJobs.length ? { failedJobNames: failedJobs.map(job => job.name) } : {}),
      },
      sentAt: pipeline.updatedAt ?? now,
      reference: mr.reference,
    }
  }
}
