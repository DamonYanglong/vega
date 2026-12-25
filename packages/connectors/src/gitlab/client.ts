/**
 * Read-only GitLab client: reuses the locally signed-in `glab api` credentials to query the current
 * account, pending todos, Merge Request state, and the terminal Pipeline / Job results after
 * merging to the main branch. Strictly limited to read-only GET requests; never mutates remote
 * todo read state or repository data.
 */
import { createHash } from 'node:crypto'
import type { RunOptions, RunResult } from '@vega/core'

/** Executes a local CLI command with `shell: false`. */
export type RunFn = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>

export interface GitLabIdentity {
  id: number
  username: string
  name: string
  host: string
  partition: string
}

export interface GitLabPipeline {
  id: number
  status: string
  ref: string
  sha: string
  updatedAt?: number
  webUrl?: string
}

export interface GitLabJob {
  id: number
  name: string
  stage: string
  status: string
  duration?: number
  failureReason?: string
  webUrl?: string
}

export interface GitLabMergeRequest {
  id: number
  iid: number
  projectId: number
  projectPath: string
  reference: string
  title: string
  state: string
  sourceBranch: string
  targetBranch: string
  unmergeable: boolean
  mergeStatus: string
  sha?: string
  mergeCommitSha?: string
  mergedAt?: number
  updatedAt?: number
  author?: { username: string; name?: string }
  mergedBy?: { username: string; name?: string }
  headPipeline?: GitLabPipeline
  webUrl?: string
}

export interface GitLabTodo {
  id: number
  actionName: string
  targetType: string
  targetUrl: string
  body: string
  createdAt: number
  updatedAt: number
  author?: { id: number; username: string; name?: string }
  project?: { id: number; pathWithNamespace: string; name: string }
  mergeRequest?: GitLabMergeRequest
}

export interface GitLabMrRef {
  host: string
  projectPath: string
  iid: number
  reference: string
  webUrl: string
}

export interface GitLabClient {
  readonly identity: GitLabIdentity
  readonly partition: string
  current(): Promise<boolean>
  pendingTodos(): Promise<GitLabTodo[]>
  mergeRequest(projectRef: number | string, iid: number): Promise<GitLabMergeRequest | undefined>
  pipelinesBySha(projectRef: number | string, sha: string): Promise<GitLabPipeline[]>
  pipelineJobs(projectRef: number | string, pipelineId: number): Promise<GitLabJob[]>
}

type Row = Record<string, unknown>

const SAFE_ENDPOINT = /^[A-Za-z0-9_./?=&%+-]+$/
const CANDIDATE_BINARIES = ['glab', '/opt/homebrew/bin/glab', '/usr/local/bin/glab']
const UNMERGEABLE_STATES = new Set([
  'cannot_be_merged',
  'cannot_be_merged_recheck',
  'conflict',
  'unmergeable',
])
const TERMINAL_PIPELINE_STATES = new Set(['success', 'failed', 'canceled', 'skipped'])

export function isTerminalPipelineStatus(status: string): boolean {
  return TERMINAL_PIPELINE_STATES.has(status)
}

function isRow(v: unknown): v is Row {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function parseTime(v: unknown): number | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  const ms = Date.parse(v)
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

function parseHost(webUrl: unknown): string | undefined {
  if (typeof webUrl !== 'string' || !webUrl.trim()) return undefined
  try {
    const parsed = new URL(webUrl)
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) return undefined
    return parsed.host.toLowerCase()
  } catch {
    return undefined
  }
}

function projectPathFromUrl(webUrl?: string): string | undefined {
  if (!webUrl) return undefined
  try {
    const parsed = new URL(webUrl)
    const hit = /^\/(.+?)\/-\/merge_requests\/\d+(?:\/.*)?$/i.exec(parsed.pathname)
    return hit?.[1]?.replace(/^\/+|\/+$/g, '') || undefined
  } catch {
    return undefined
  }
}

function parsePipeline(raw: unknown): GitLabPipeline | undefined {
  if (!isRow(raw)) return undefined
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : undefined
  const status = typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim().toLowerCase() : undefined
  const ref = typeof raw.ref === 'string' ? raw.ref.trim() : ''
  const sha = typeof raw.sha === 'string' ? raw.sha.trim() : ''
  if (!id || !status) return undefined
  const updatedAt = parseTime(raw.updated_at) ?? parseTime(raw.created_at)
  const webUrl = typeof raw.web_url === 'string' && raw.web_url.trim() ? raw.web_url.trim() : undefined
  return {
    id,
    status,
    ref,
    sha,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(webUrl ? { webUrl } : {}),
  }
}

function parsePerson(raw: unknown): { username: string; name?: string } | undefined {
  if (!isRow(raw) || typeof raw.username !== 'string' || !raw.username.trim()) return undefined
  const username = raw.username.trim()
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined
  return { username, ...(name ? { name } : {}) }
}

export function parseMergeRequest(raw: unknown, fallbackProjectPath?: string): GitLabMergeRequest | undefined {
  if (!isRow(raw)) return undefined
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : undefined
  const iid = typeof raw.iid === 'number' && Number.isSafeInteger(raw.iid) && raw.iid > 0 ? raw.iid : undefined
  const projectId =
    typeof raw.project_id === 'number' && Number.isSafeInteger(raw.project_id) && raw.project_id > 0
      ? raw.project_id
      : undefined
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  const state = typeof raw.state === 'string' ? raw.state.trim().toLowerCase() : ''
  if (!id || !iid || !projectId || !state) return undefined

  const webUrl = typeof raw.web_url === 'string' && raw.web_url.trim() ? raw.web_url.trim() : undefined
  const refs = isRow(raw.references) && typeof raw.references.full === 'string' ? raw.references.full.trim() : ''
  const refPath = refs.includes('!') ? refs.split('!')[0]!.trim() : ''
  const projectPath = refPath || fallbackProjectPath || projectPathFromUrl(webUrl) || String(projectId)
  const reference = `${projectPath}!${iid}`

  const detailed = typeof raw.detailed_merge_status === 'string' ? raw.detailed_merge_status.trim().toLowerCase() : ''
  const basic = typeof raw.merge_status === 'string' ? raw.merge_status.trim().toLowerCase() : ''
  const mergeStatus = detailed || basic || 'unknown'
  const unmergeable =
    UNMERGEABLE_STATES.has(detailed) || UNMERGEABLE_STATES.has(basic) || raw.has_conflicts === true

  const mergeCommitSha =
    (typeof raw.merge_commit_sha === 'string' && /^[0-9a-f]{7,64}$/i.test(raw.merge_commit_sha.trim())
      ? raw.merge_commit_sha.trim()
      : undefined) ??
    (typeof raw.squash_commit_sha === 'string' && /^[0-9a-f]{7,64}$/i.test(raw.squash_commit_sha.trim())
      ? raw.squash_commit_sha.trim()
      : undefined)
  const sha =
    typeof raw.sha === 'string' && /^[0-9a-f]{7,64}$/i.test(raw.sha.trim()) ? raw.sha.trim() : undefined
  const mergedAt = parseTime(raw.merged_at)
  const updatedAt = parseTime(raw.updated_at) ?? parseTime(raw.created_at)
  const author = parsePerson(raw.author)
  const mergedBy = parsePerson(raw.merged_by) ?? parsePerson(raw.merge_user)
  const headPipeline = parsePipeline(raw.head_pipeline) ?? parsePipeline(raw.pipeline)

  return {
    id,
    iid,
    projectId,
    projectPath,
    reference,
    title,
    state,
    sourceBranch: typeof raw.source_branch === 'string' ? raw.source_branch.trim() : '',
    targetBranch: typeof raw.target_branch === 'string' ? raw.target_branch.trim() : '',
    unmergeable,
    mergeStatus,
    ...(sha ? { sha } : {}),
    ...(mergeCommitSha ? { mergeCommitSha } : {}),
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(author ? { author } : {}),
    ...(mergedBy ? { mergedBy } : {}),
    ...(headPipeline ? { headPipeline } : {}),
    ...(webUrl ? { webUrl } : {}),
  }
}

function parseTodo(raw: unknown): GitLabTodo | undefined {
  if (!isRow(raw)) return undefined
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : undefined
  const actionName = typeof raw.action_name === 'string' ? raw.action_name.trim().toLowerCase() : ''
  const targetType = typeof raw.target_type === 'string' ? raw.target_type.trim() : ''
  const createdAt = parseTime(raw.created_at)
  if (!id || !actionName || !targetType || createdAt === undefined) return undefined
  const updatedAt = parseTime(raw.updated_at) ?? createdAt
  const targetUrl = typeof raw.target_url === 'string' ? raw.target_url.trim() : ''
  const body = typeof raw.body === 'string' ? raw.body.trim().slice(0, 1600) : ''

  let project: GitLabTodo['project']
  if (isRow(raw.project) && typeof raw.project.id === 'number' && Number.isSafeInteger(raw.project.id)) {
    const pathWithNamespace =
      typeof raw.project.path_with_namespace === 'string' ? raw.project.path_with_namespace.trim() : ''
    const name = typeof raw.project.name === 'string' ? raw.project.name.trim() : pathWithNamespace
    if (pathWithNamespace) project = { id: raw.project.id, pathWithNamespace, name }
  }

  let author: GitLabTodo['author']
  if (
    isRow(raw.author) &&
    typeof raw.author.id === 'number' &&
    Number.isSafeInteger(raw.author.id) &&
    typeof raw.author.username === 'string' &&
    raw.author.username.trim()
  ) {
    author = {
      id: raw.author.id,
      username: raw.author.username.trim(),
      ...(typeof raw.author.name === 'string' && raw.author.name.trim() ? { name: raw.author.name.trim() } : {}),
    }
  }

  const mergeRequest =
    targetType === 'MergeRequest' ? parseMergeRequest(raw.target, project?.pathWithNamespace) : undefined

  return {
    id,
    actionName,
    targetType,
    targetUrl,
    body,
    createdAt,
    updatedAt,
    ...(author ? { author } : {}),
    ...(project ? { project } : {}),
    ...(mergeRequest ? { mergeRequest } : {}),
  }
}

function parseJob(raw: unknown): GitLabJob | undefined {
  if (!isRow(raw)) return undefined
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : undefined
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const stage = typeof raw.stage === 'string' ? raw.stage.trim() : ''
  const status = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : ''
  if (!id || !name || !status) return undefined
  const duration = typeof raw.duration === 'number' && Number.isFinite(raw.duration) ? Math.round(raw.duration) : undefined
  const failureReason =
    typeof raw.failure_reason === 'string' && raw.failure_reason.trim() ? raw.failure_reason.trim() : undefined
  const webUrl = typeof raw.web_url === 'string' && raw.web_url.trim() ? raw.web_url.trim() : undefined
  return {
    id,
    name,
    stage,
    status,
    ...(duration !== undefined ? { duration } : {}),
    ...(failureReason ? { failureReason } : {}),
    ...(webUrl ? { webUrl } : {}),
  }
}

function parseIdentity(raw: unknown): GitLabIdentity | undefined {
  if (!isRow(raw)) return undefined
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : undefined
  const username = typeof raw.username === 'string' ? raw.username.trim() : ''
  const host = parseHost(raw.web_url)
  if (!id || !username || !host) return undefined
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : username
  const partition = createHash('sha256').update(`gitlab:v1:${host}:${id}`).digest('hex').slice(0, 24)
  return { id, username, name, host, partition }
}

/**
 * Extracts same-host Merge Request references from the output of successful foreground `glab mr`
 * or `git push` commands. Only accepts output containing an explicit `/-/merge_requests/<iid>`
 * link; local branches are never guessed.
 */
export function extractGitLabMrRefs(command: string, output: string, expectedHost?: string): GitLabMrRef[] {
  if (!command || !output || command.length > 32_768) return []
  if (!/\b(?:glab\s+mr|git\s+push)\b/.test(command)) return []
  const seen = new Set<string>()
  const refs: GitLabMrRef[] = []
  const urlRe = /https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_./-]+?)\/-\/merge_requests\/([1-9]\d{0,8})\b/gi
  for (const m of output.matchAll(urlRe)) {
    const host = m[1]!.toLowerCase()
    if (expectedHost && host !== expectedHost.toLowerCase()) continue
    const projectPath = m[2]!.replace(/^\/+|\/+$/g, '')
    const iid = Number(m[3])
    if (!projectPath || projectPath.includes('..') || !Number.isSafeInteger(iid) || iid <= 0) continue
    const reference = `${projectPath}!${iid}`
    if (seen.has(reference)) continue
    seen.add(reference)
    refs.push({
      host,
      projectPath,
      iid,
      reference,
      webUrl: m[0]!,
    })
  }
  return refs
}

export interface GitLabClientOptions {
  glabCommand?: string
  timeoutMs?: number
}

/**
 * Probes the local `glab` login state and returns a read-only client bound to the current
 * (host, userId) partition. Returns `undefined` when `glab` is not installed or not signed in.
 */
export async function createGitLabClient(
  run: RunFn,
  options: GitLabClientOptions = {},
): Promise<GitLabClient | undefined> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const candidates = options.glabCommand?.trim()
    ? [options.glabCommand.trim()]
    : CANDIDATE_BINARIES

  let binary: string | undefined
  let initialIdentity: GitLabIdentity | undefined
  for (const cmd of candidates) {
    const res = await run(cmd, ['api', 'user'], { timeoutMs }).catch((): RunResult => ({ code: 1, stdout: '', stderr: '' }))
    if (res.code !== 0 || !res.stdout.trim()) continue
    try {
      const id = parseIdentity(JSON.parse(res.stdout))
      if (id) {
        binary = cmd
        initialIdentity = id
        break
      }
    } catch {
      // Keep trying the next candidate, or return as not ready
    }
  }
  if (!binary || !initialIdentity) return undefined

  const resolvedBinary = binary
  const bound = initialIdentity

  async function apiGet(endpoint: string): Promise<unknown> {
    if (!endpoint || endpoint.length > 512 || endpoint.includes('..') || !SAFE_ENDPOINT.test(endpoint)) {
      throw new Error('GITLAB_INVALID_ENDPOINT')
    }
    const res = await run(resolvedBinary, ['api', endpoint], { timeoutMs })
    if (res.code !== 0) throw new Error('GITLAB_API_FAILED')
    return JSON.parse(res.stdout)
  }

  return {
    identity: bound,
    partition: bound.partition,

    async current(): Promise<boolean> {
      try {
        const latest = parseIdentity(await apiGet('user'))
        return !!latest && latest.partition === bound.partition
      } catch {
        return false
      }
    },

    async pendingTodos(): Promise<GitLabTodo[]> {
      const raw = await apiGet('todos?state=pending&per_page=50')
      if (!Array.isArray(raw)) throw new Error('GITLAB_INVALID_TODOS')
      return raw.map(parseTodo).filter((x): x is GitLabTodo => x !== undefined)
    },

    async mergeRequest(projectRef: number | string, iid: number): Promise<GitLabMergeRequest | undefined> {
      if (!Number.isSafeInteger(iid) || iid <= 0) return undefined
      const encoded = encodeURIComponent(String(projectRef))
      const raw = await apiGet(`projects/${encoded}/merge_requests/${iid}`)
      const fallback = typeof projectRef === 'string' && projectRef.includes('/') ? projectRef : undefined
      return parseMergeRequest(raw, fallback)
    },

    async pipelinesBySha(projectRef: number | string, sha: string): Promise<GitLabPipeline[]> {
      if (!/^[0-9a-f]{7,64}$/i.test(sha.trim())) return []
      const encoded = encodeURIComponent(String(projectRef))
      const raw = await apiGet(`projects/${encoded}/pipelines?sha=${encodeURIComponent(sha.trim())}&per_page=5`)
      if (!Array.isArray(raw)) return []
      return raw.map(parsePipeline).filter((x): x is GitLabPipeline => x !== undefined)
    },

    async pipelineJobs(projectRef: number | string, pipelineId: number): Promise<GitLabJob[]> {
      if (!Number.isSafeInteger(pipelineId) || pipelineId <= 0) return []
      const encoded = encodeURIComponent(String(projectRef))
      const raw = await apiGet(`projects/${encoded}/pipelines/${pipelineId}/jobs?per_page=50`)
      if (!Array.isArray(raw)) return []
      return raw.map(parseJob).filter((x): x is GitLabJob => x !== undefined)
    },
  }
}
