/** Issues and executions are judged separately. One execution of a squad may have finished while subtasks are still awaited. */
import type { DispatchBinding } from '../shared/sourceContracts.js'

type Row = Record<string, unknown>
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x)
const time = (x: unknown) => typeof x === 'string' ? Date.parse(x) : NaN
type Outcome = 'review' | 'blocked' | 'failed'

/** Takes only the identifier of the issue of interest. The body, status, session, and address inside the event do not participate in delivery. */
export function hint(frame: unknown, workspace: string): string | undefined {
  if (!row(frame) || !row(frame.payload)) return
  const { type, payload } = frame
  if (type !== 'issue:updated' && type !== 'task:completed' && type !== 'task:failed' && type !== 'task:cancelled') return
  if (type === 'task:failed' && payload.retry_pending === true) return
  const obj = type === 'issue:updated' ? payload.issue : payload
  if (!row(obj) || [frame, payload, obj].some(v => v.workspace_id !== undefined && v.workspace_id !== workspace)) return
  const id = type === 'issue:updated' ? obj.id : obj.issue_id
  return typeof id === 'string' ? id : undefined
}

export function sameIssue(issue: unknown, id: string, workspace: string, binding: DispatchBinding): issue is Row {
  return row(issue) && issue.id === id && issue.workspace_id === workspace &&
    issue.identifier === binding.label && issue.assignee_type + ':' + issue.assignee_id === binding.owner &&
    time(issue.updated_at) >= binding.since
}

export function latestRun(issue: Row, binding: DispatchBinding, runs: unknown) {
  if (!Array.isArray(runs)) return
  let last: Row | undefined
  let tied = false
  for (const r of runs) {
    if (!row(r) || r.issue_id !== issue.id || r.workspace_id !== issue.workspace_id || !(time(r.created_at) >= binding.since)) continue
    if (!last || time(r.created_at) > time(last.created_at)) {
      last = r
      tied = false
    } else if (time(r.created_at) === time(last.created_at) && r.id !== last.id) tied = true
  }
  // The server sometimes returns only second precision. When parallel executions cannot be ordered, none of them is taken as the basis for a final failure.
  return tied ? undefined : last
}

export function decision(issue: Row, binding: DispatchBinding, runs: unknown): Outcome | undefined {
  if (!sameIssue(issue, String(issue.id), String(issue.workspace_id), binding)) return
  const keys = [issue.status, issue.status_category]
  if (keys.some(k => k === 'blocked' || k === 'cancelled' || k === 'closed')) return 'blocked'
  if (keys.some(k => k === 'in_review' || k === 'done')) return 'review'
  const r = latestRun(issue, binding, runs)
  if (r?.status === 'failed' && r.retry_pending !== true && time(r.completed_at) >= binding.since &&
      typeof r.attempt === 'number' && typeof r.max_attempts === 'number' && r.max_attempts > 0 &&
      r.attempt >= r.max_attempts) return 'failed'
}

const titles = { review: 'Submitted, waiting for acceptance', blocked: 'Blocked or closed', failed: 'Execution failed, retries exhausted' }
const clip = (s: string, max: number) => s.length <= max ? s : s.slice(0, max - 1) + '…'

/** Assembles the issue's terminal state, the latest execution output, and the full comment content since the dispatch. */
export function reviewText(outcome: Outcome, issue: Row, binding: DispatchBinding, runs: unknown, comments: unknown): string {
  const lines = [binding.label + ' · ' + titles[outcome], 'Issue status ' + clip(String(issue.status), 80)]
  const r = latestRun(issue, binding, runs)
  if (r) {
    lines.push('Last execution ' + clip(String(r.id), 64) + ' · ' + clip(String(r.status), 48))
    const evidence = r.status === 'failed' ? r.error : row(r.result) ? r.result.output : r.result
    if (typeof evidence === 'string' && evidence.trim()) lines.push(evidence.trim())
  }
  if (Array.isArray(comments)) {
    const recent = comments.filter(c => row(c) && c.issue_id === issue.id && time(c.created_at) >= binding.since &&
      (!c.workspace_id || c.workspace_id === issue.workspace_id) && typeof c.content === 'string' && c.content.trim())
    for (const c of recent) lines.push('Comment · ' + (typeof c.created_at === 'string' ? c.created_at + '\n' : '') + c.content.trim())
  }
  return lines.join('\n\n')
}
