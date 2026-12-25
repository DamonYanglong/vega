/** Parsing of `multica issue create|assign|update` receipts. Pure functions only: the caller verifies the owner turn and reads the issue back. */
import { z } from 'zod'

export interface MulticaReceipt {
  id: string
  workspaceId: string
  assigneeId: string
  assigneeType: string
  identifier: string
  updatedAt: number
  status: string
}

const uuid = z.guid().refine(id => id !== '00000000-0000-0000-0000-000000000000')
const status = z.string().regex(/^[a-z0-9][a-z0-9_]{0,31}$/)
const settled = new Set(['done', 'cancelled', 'closed', 'blocked', 'in_review'])
const issue = z.object({
  id: uuid, workspace_id: uuid, assignee_id: uuid, assignee_type: z.enum(['agent', 'squad']),
  identifier: z.string().regex(/^[a-z][a-z0-9]{0,31}-[1-9][0-9]{0,9}$/i),
  updated_at: z.iso.datetime({ offset: true }), status, status_category: status.optional(),
})
const maxOutput = 4 * 1024 * 1024
const issueFields = ['title', 'description', 'description-file', 'project', 'parent', 'stage',
  'priority', 'status', 'start-date', 'due-date', 'assignee', 'assignee-id', 'output']
const createFlags = new Set([...issueFields, 'attachment', 'attachment-id'])
const updateFlags = new Set([...issueFields, 'position'])
const assignFlags = new Set(['to', 'to-id', 'output'])

/** Accepts only a single literal command. Supports line continuations, quotes, and --flag=value; rejects expansion, redirection, pipes, environment overrides, and nested invocations. */
export function dispatch(command: string) {
  if (command.length > 64 * 1024) return
  const line = command.trim().replace(/\\\n/g, '')
  const start = /^(?:\/(?:opt\/homebrew|usr\/local)\/bin\/)?multica[ \t]+issue[ \t]+(create|assign|update)(?=[ \t])/.exec(line)
  if (!start) return
  const create = start[1] === 'create'
  const assign = start[1] === 'assign'
  const flags = create ? createFlags : assign ? assignFlags : updateFlags
  const args: string[] = []
  const word = /[ \t]+(--[a-z-]+=)?(?:'([^'\n]*)'|"([^"$\x60\\\n]*)"|([^\s'";&|<>\\$\x60(){}*?[\]~#]+))(?=[ \t]|$)/y
  let pos = start[0].length
  while (pos < line.length) {
    word.lastIndex = pos
    const token = word.exec(line)
    if (!token) return
    args.push((token[1] ?? '') + (token[2] ?? token[3] ?? token[4]))
    pos = word.lastIndex
  }
  const fields = new Map<string, string>()
  let target: string | undefined
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    const flag = /^--([a-z-]+)(?:=(.*))?$/.exec(token)
    if (!flag) {
      if (create || target || token.startsWith('-')) return
      target = token
      continue
    }
    const key = flag[1]
    // --no-start only suppresses the immediate start; the assignee in a successful receipt is still a valid dispatch linkage.
    if ((!create && key === 'no-start') || (create && key === 'allow-duplicate') || (!assign && key === 'allow-external-file')) {
      const value = flag[2] ?? 'true'
      if (fields.has(key) || (value !== 'true' && value !== 'false')) return
      fields.set(key, value)
      continue
    }
    if (!flags.has(key) || (fields.has(key) && key !== 'attachment' && key !== 'attachment-id')) return
    const value = flag[2] ?? args[++i]
    if (!value?.trim() || value.startsWith('--')) return
    fields.set(key, value)
  }
  if (create ? !fields.has('title') : !target) return
  if ((fields.get('output') ?? 'json') !== 'json') return
  const key = assign ? 'to' : 'assignee'
  const id = fields.get(key + '-id')
  if (fields.has(key) === fields.has(key + '-id')) return
  if (id && !uuid.safeParse(id).success) return
  return { target, id }
}

/** Parses only the dispatch command and the complete stdout. The caller must independently verify the owner turn, successful foreground execution, and workspace ownership. */
export function readDispatch(command: string, stdout: string): MulticaReceipt | undefined {
  if (stdout.length > maxOutput) return
  const request = dispatch(command)
  if (!request) return
  // In 0.4.31 the "Uploaded" line usually goes to stderr. Tolerate output merged from both streams; never search for JSON in arbitrary text.
  const text = stdout.replace(/^(?:Uploaded [^\r\n]+\r?\n)+/, '')
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return }
  const checked = issue.safeParse(raw)
  if (!checked.success) return
  const row = checked.data
  if (request.target && request.target !== row.id && request.target !== row.identifier) return
  if (request.id && request.id !== row.assignee_id) return
  if (settled.has(row.status) || (row.status_category && settled.has(row.status_category))) return
  const updatedAt = Date.parse(row.updated_at)
  if (!(updatedAt > 0)) return
  return { id: row.id, workspaceId: row.workspace_id, identifier: row.identifier, assigneeId: row.assignee_id,
    assigneeType: row.assignee_type, updatedAt, status: row.status }
}

// Only leads of server-side activity are looked for here; scripts are not executed and their output is not trusted. Only the common read-only calls for JSON display are allowed.
const summaryCalls = new Set(['print', 'get', 'load', 'loads', 'dumps', 'read', 'isinstance', 'len', 'list', 'str', 'in'])
export function readOnlySummary(body: string, file: string): boolean {
  if (!/^\s*import (?:sys, )?json\b/.test(body) || /__|\b(?:multica|exec|eval|from|file)\b/.test(body)) return false
  const code = body.replace(/\bimport (?:sys, )?json(?=\s*(?:[;\n]|$))/g, '')
    .replace(/\bopen\('([\w.-]+)'(?:, *'r')?(?:, *encoding='utf-8')?\)/g, (match, name) => name === file ? 'input' : match)
  if (/\b(?:import|open)\b/.test(code)) return false
  for (const [, fn] of code.matchAll(/\b(\w+)\s*\(/g)) if (!summaryCalls.has(fn)) return false
  return true
}

export function safeReadPipe(pipe: string, file?: string): boolean {
  const trimmed = pipe.trim()
  if (/^head\s+-(?:n\s*)?\d{1,4}$/.test(trimmed)) return true
  if (/^grep\s+(?:-[EFivn]+\s+)?(?:'[^'\n`$\\]+'|"[^"\n`$\\]+")(?:\s*\|\s*head\s+-(?:n\s*)?\d{1,4})?$/.test(trimmed)) return true
  const py = /^python3\s+-c\s+(?:"([^"$\x60\\]+)"|'([^'\x60]+)')$/.exec(trimmed)
  if (py) return readOnlySummary(py[1] ?? py[2] ?? '', file ?? '')
  return false
}

/** Extracts the single dispatch lead from a compound script or multi-line pipeline. The output body is not trusted; only (issueUuid, assigneeUuid) is extracted and left to the server timeline to verify. */
export function redirected(command: string, stdout = '') {
  if (command.length > 8192) return
  const prefix = /^cd \/tmp\/([\w.-]+) && multica issue assign ([\da-f-]+) --to-id ([\da-f-]+) --output json > ([\w-][\w.-]*)(?: 2>&1)?/.exec(command)
  if (prefix) {
    const [, dir, id, owner, file] = prefix
    if (dir === '.' || dir === '..' || dir === 'multica_workspaces' || !uuid.safeParse(id).success || !uuid.safeParse(owner).success) return
    let rest = command.slice(prefix[0].length).trimEnd()
    const separator = /^; *(?:echo "[\w =?-]*(?:\$\?)?"; *)?/
    const summary = /^python3 -c "([^"$\x60\\]+)"/
    if (rest) {
      if (!separator.test(rest)) return
      const report = summary.exec(rest.replace(separator, ''))
      if (!report || !readOnlySummary(report[1], file)) return
      rest = rest.replace(separator, '').slice(report[0].length)
    }
    if (rest) {
      if (!separator.test(rest)) return
      const get = /^multica issue get ([\da-f-]+) --output json(?: 2>&1)? \| /.exec(rest.replace(separator, ''))
      if (!get || get[1] !== id) return
      const pipe = rest.replace(separator, '').slice(get[0].length)
      const report = summary.exec(pipe)
      if (!report || report[0] !== pipe || !readOnlySummary(report[1], file)) return
    }
    return { id, owner }
  }

  // Multi-line / piped dispatch scripts (e.g. cd /tmp/... \n echo ... \n multica issue assign <uuid> --to-id <uuid> --output json 2>&1 | head -30 \n multica issue get <uuid> ...)
  const joined = command.replace(/\\\r?\n/g, ' ').trim()
  if (!joined.includes('\n') && !/\|\s*(?:head|grep)\b/.test(joined)) return
  const lines = joined.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  let dispatchHit: { id: string; owner: string; file?: string } | undefined
  for (const line of lines) {
    if (/^#/.test(line)) continue
    if (/^cd\s+([^\s;|&`$<>]+)$/.test(line)) {
      const targetDir = line.slice(2).trim()
      if (targetDir.split('/').some(seg => seg === '..' || seg === 'multica_workspaces')) return
      continue
    }
    if (/^echo(?:\s+(?:"[^"$`\\]*"|'[^']*'))?$/.test(line)) continue
    const assignMatch =
      /^(?:\/(?:opt\/homebrew|usr\/local)\/bin\/)?multica\s+issue\s+(assign|update)\s+([\da-f-]+)\s+(?:--no-start(?:=(?:true|false))?\s+)?--(to-id|assignee-id)(?:=|\s+)([\da-f-]+)(?:\s+--no-start(?:=(?:true|false))?)?\s+--output(?:=|\s+)json(?:\s+2>&1)?(?:\s*(?:>\s*([\w-][\w.-]*)(?:\s+2>&1)?|\|\s*(.+)))?$/.exec(line)
    if (assignMatch) {
      if (dispatchHit) return
      const [, verb, rawId, flag, rawOwner, outFile, outPipe] = assignMatch
      if ((verb === 'assign' && flag !== 'to-id') || (verb === 'update' && flag !== 'assignee-id')) return
      if (!uuid.safeParse(rawId).success || !uuid.safeParse(rawOwner).success) return
      if (outPipe !== undefined && !safeReadPipe(outPipe, outFile)) return
      dispatchHit = { id: rawId, owner: rawOwner, file: outFile }
      continue
    }
    const createMatch =
      /^(?:\/(?:opt\/homebrew|usr\/local)\/bin\/)?multica\s+issue\s+create\b([^`$\n|;<>]+?)\s+--output(?:=|\s+)json(?:\s+2>&1)?\s*\|\s*(.+)$/.exec(line)
    if (createMatch) {
      if (dispatchHit) return
      const [, flagsPart, outPipe] = createMatch
      const ownerMatch = /(?:^|\s)--assignee-id(?:=|\s+)([\da-f-]+)(?=\s|$)/.exec(flagsPart)
      if (!ownerMatch || !uuid.safeParse(ownerMatch[1]).success || !safeReadPipe(outPipe)) return
      const idMatches = [...new Set([...stdout.matchAll(/"id"\s*:\s*"([\da-f-]{36})"/gi)].map(m => m[1]!))]
      if (idMatches.length !== 1 || !uuid.safeParse(idMatches[0]).success) return
      dispatchHit = { id: idMatches[0]!, owner: ownerMatch[1]! }
      continue
    }
    const getMatch =
      /^(?:\/(?:opt\/homebrew|usr\/local)\/bin\/)?multica\s+issue\s+get\s+([\da-f-]+)\s+--output(?:=|\s+)json(?:\s+2>&1)?(?:\s*\|\s*(.+))?$/.exec(line)
    if (getMatch) {
      if (!dispatchHit || getMatch[1] !== dispatchHit.id) return
      if (getMatch[2] !== undefined && !safeReadPipe(getMatch[2], dispatchHit.file)) return
      continue
    }
    return
  }
  return dispatchHit ? { id: dispatchHit.id, owner: dispatchHit.owner } : undefined
}
