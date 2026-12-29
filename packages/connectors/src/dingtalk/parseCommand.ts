import { isValidId } from './args.js'
import { lex, type LexToken, type LexWord } from './shellLex.js'

/**
 * Conservatively parses a **single** `dws chat message send|reply` occurrence inside a Bash `command` string.
 *
 * The goal is not to "understand the shell", but to confirm: which **target and which account** this command
 * would make dws use to send a message. Any form that cannot be determined from the text is skipped from
 * registration (phase-1 retrospective §3: send registration is the most fragile link in the whole chain).
 *
 * Verified against local dws v1.0.61 (see probe report spike-dws.md):
 * - `--text` and `--content` are equivalent; for send, group targets accept `--group/--chat/--id/--conversation-id`,
 *   while reply only accepts `--group/--chat/--conversation-id` (`--id` is rejected by the CLI);
 * - `--uuid` and `--idempotency-key` are equivalent, and `--file-path` is a compatibility alias for `--file`;
 * - `--flag=value`, `-f json`, `-fjson`, `--format=json` are all valid forms; the default output is already json,
 *   and an explicitly non-json format is not registered (receipts are unreliable);
 * - `--dry-run` / `--mock` are global flags, so the command is never actually sent;
 * - Cobra strictly rejects unknown flags, so any unknown flag is treated as unparseable.
 */

export type TargetType = 'user' | 'open' | 'group'

export interface TargetRef {
  /** `--user` → user (userId); `--open-dingtalk-id` → open; group alias → group. */
  type: TargetType
  value: string
}

export interface SendCommand {
  kind: 'send'
  target: TargetRef
  /** Account `corpId:userId` explicitly given on the command line; omitted means using dws's current default account. */
  profile?: string
}

export interface ReplyCommand {
  kind: 'reply'
  /** Declared as a conversation ID by the flag; whether it is really a one-to-one chat or a group is verified during the confirm phase via conversation-info. */
  target: TargetRef
  refMsgId: string
  refSender: string
  profile?: string
}

export type ParseFailure =
  /** Not a dws chat message send|reply. */
  | { kind: 'not-dws' }
  /** A send, but it will not actually go out: dry-run or mock. */
  | { kind: 'skipped'; reason: 'dry-run' | 'mock' }
  /** A send, but the form is not routable: dual targets, missing required fields, non-json format, multi-account profile, etc. */
  | { kind: 'invalid'; reason: string }
  /** Cannot be parsed safely: heredoc, `$()`, multiple dws calls, unknown flags, variable paths, dws inside a subprocess. */
  | { kind: 'unparsed'; reason: string }

export type ParseOutcome = SendCommand | ReplyCommand | ParseFailure

export function isSendCommand(outcome: ParseOutcome): outcome is SendCommand | ReplyCommand {
  return outcome.kind === 'send' || outcome.kind === 'reply'
}

const SEND_GROUP_FLAGS = new Map<string, TargetType>([
  ['--group', 'group'], ['--chat', 'group'], ['--id', 'group'], ['--conversation-id', 'group'],
  ['--user', 'user'], ['--open-dingtalk-id', 'open'],
])
const REPLY_GROUP_FLAGS = new Map<string, TargetType>([
  ['--group', 'group'], ['--chat', 'group'], ['--conversation-id', 'group'],
])
/** Switches that take no value. */
const SWITCHES = new Set(['--yes', '-y', '--verbose', '-v', '--debug', '--ai-tag', '--at-all'])
/** Flags that take a value but are irrelevant to routing: only validate that "a value is present"; the content does not matter. */
const VALUE_FLAGS = new Set([
  '--format', '-f', '--timeout', '--title', '--text', '--content', '--at-open-dingtalk-ids',
  '--idempotency-key', '--uuid', '--file', '--file-path', '--file-name', '--file-type', '--file-size',
  '--dentry-id', '--space-id', '--contact-id', '--longitude', '--latitude', '--location-name',
  '--map-thumbnail-url', '--msg-type', '--media-id',
])
/** Global flags: their presence means this invocation will not actually send anything. */
const SKIP_FLAGS = new Map<string, 'dry-run' | 'mock'>([['--dry-run', 'dry-run'], ['--mock', 'mock']])

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
/** Prefix commands that do not alter dws arguments. */
const PREFIXES = new Set(['env', 'command', 'exec', 'time'])

/** The command string contains `dws … chat … message … send|reply` (accounts and other args may be interleaved): used only to detect "an indirect send invocation". */
const INDIRECT = /\bdws\b[\s\S]{0,200}?\bchat\b[\s\S]{0,80}?\bmessage\b[\s\S]{0,80}?(?<![-\w])(?:send|reply)(?![\w-])/
/** No `dws` mentioned, only `chat … message … send|reply` appears: on lexing failure, this indicates "probably a send via a variable path". */
const SEND_WORDS = /(?<![-\w])chat(?![\w-])[\s\S]{0,40}?(?<![-\w])message(?![\w-])[\s\S]{0,40}?(?<![-\w])(?:send|reply)(?![\w-])/
/** Interpreters that may launch dws internally: when send wording appears in their arguments, treat as "unparseable" rather than "not a send". */
const INTERPRETER = /^(?:.*\/)?(?:python[\d.]*|node|bash|sh|zsh|eval|xargs|osascript)$/

/** Whether these words are followed by `chat message send|reply` (exact matching only; no case or other leniency). */
function hasSendVerb(values: readonly string[]): boolean {
  for (let i = 0; i + 2 < values.length; i++) {
    if (values[i] === 'chat' && values[i + 1] === 'message' && (values[i + 2] === 'send' || values[i + 2] === 'reply')) return true
  }
  return false
}

/** When there is no direct dws invocation: if an interpreter's arguments embed a send command, it is an indirect invocation and cannot be parsed. */
function indirect(command: string, simples: Simple[]): boolean {
  return simples.some(s => {
    const first = s.words[0]?.value ?? ''
    return INTERPRETER.test(first) && INDIRECT.test(s.words.map(w => w.value).join(' '))
  })
}

interface Simple { words: LexWord[]; redirects: string[] }

/** Splits simple commands on command separators; redirect targets are stored separately and do not participate in argument parsing. */
function splitCommands(tokens: LexToken[]): Simple[] {
  const simples: Simple[] = []
  let current: Simple = { words: [], redirects: [] }
  let expectRedirectTarget = false
  for (const token of tokens) {
    if (token.type === 'op') {
      if (['>', '>>', '&>', '1>', '2>', '<'].includes(token.value)) { expectRedirectTarget = true; continue }
      if (current.words.length) simples.push(current)
      current = { words: [], redirects: [] }
      expectRedirectTarget = false
      continue
    }
    if (expectRedirectTarget) { current.redirects.push(token.value); expectRedirectTarget = false; continue }
    current.words.push(token)
  }
  if (current.words.length) simples.push(current)
  return simples
}

/** Returns the index of the dws command word within words; returns -1 if this is not a dws invocation. */
function dwsIndex(words: LexWord[]): number {
  let i = 0
  let prefixSeen = false
  while (i < words.length) {
    const w = words[i]
    if (ASSIGNMENT.test(w.value)) { i++; continue }
    if (!prefixSeen && (w.value === '!' || PREFIXES.has(w.value))) { i++; prefixSeen = true; continue }
    break
  }
  const candidate = words[i]
  if (!candidate || candidate.unsafe) return -1
  const base = candidate.value.slice(candidate.value.lastIndexOf('/') + 1)
  return base === 'dws' ? i : -1
}

export function parseDwsSend(command: string): ParseOutcome {
  if (typeof command !== 'string' || !command.trim()) return { kind: 'not-dws' }
  const lexed = lex(command)
  // Lexing failed: if the command does contain a dws send (e.g. inside a heredoc script), it is "unparseable"; otherwise it is just an ordinary command
  if (!lexed.ok) return INDIRECT.test(command) || SEND_WORDS.test(command) ? { kind: 'unparsed', reason: lexed.reason } : { kind: 'not-dws' }
  const simples = splitCommands(lexed.tokens)
  const calls = simples.map(simple => ({ words: simple.words, index: dwsIndex(simple.words) })).filter(s => s.index >= 0)
  if (calls.length === 0) return indirect(command, simples) ? { kind: 'unparsed', reason: 'indirect-invocation' } : { kind: 'not-dws' }
  if (calls.length > 1) return { kind: 'unparsed', reason: 'multiple-dws-calls' }

  const { words, index } = calls[0]
  // Sequence of words that are all literals: used to decide "is this really a send command" when an unknown flag is hit
  const isSendLike = hasSendVerb(words.map(w => w.value))
  const positional: LexWord[] = []
  const refs: Record<string, string> = {}
  let target: TargetRef | undefined
  let targetFlag: string | undefined
  let targetUnsafe = false
  let profile: string | undefined
  let format: string | undefined

  let i = index + 1
  while (i < words.length) {
    const w = words[i++]
    if (w.value === '--') break // Same as phase 1: everything after `--` is ignored
    if (!w.value.startsWith('-') || w.value === '-') { positional.push(w); continue }
    const eq = w.value.indexOf('=')
    const name = eq < 0 ? w.value : w.value.slice(0, eq)
    if (w.value === '-fjson') { format = 'json'; continue }
    const skip = SKIP_FLAGS.get(name)
    if (skip) return isSendLike ? { kind: 'skipped', reason: skip } : { kind: 'not-dws' }
    if (SWITCHES.has(name)) {
      if (eq >= 0 && !/^(?:true|false)?$/.test(w.value.slice(eq + 1))) return { kind: 'unparsed', reason: `bad-switch:${name}` }
      continue
    }
    const isTarget = SEND_GROUP_FLAGS.has(name) || name === '--ref-msg-id' || name === '--ref-sender' || name === '--profile' || VALUE_FLAGS.has(name)
    // Cobra rejects unknown flags; but first check whether this is a send command — if not, treat it as "not a send"
    if (!isTarget) return isSendLike ? { kind: 'unparsed', reason: `unknown-flag:${name}` } : { kind: 'not-dws' }
    let value: string
    let unsafe: boolean
    if (eq >= 0) { value = w.value.slice(eq + 1); unsafe = w.unsafe }
    else {
      const next = words[i]
      if (!next) return { kind: 'unparsed', reason: `missing-value:${name}` }
      value = next.value
      unsafe = next.unsafe
      i++
    }
    const type = SEND_GROUP_FLAGS.get(name)
    if (type) {
      if (target) return { kind: 'invalid', reason: 'duplicate-target' }
      target = { type, value }
      targetFlag = name
      targetUnsafe = unsafe
    } else if (name === '--ref-msg-id' || name === '--ref-sender') {
      if (refs[name]) return { kind: 'unparsed', reason: `duplicate-flag:${name}` }
      refs[name] = value
    } else if (name === '--profile') {
      profile = value
    } else if (name === '--format' || name === '-f') {
      format = value
    }
  }

  const [c0, c1, c2, ...rest] = positional
  if (c0?.value !== 'chat' || c1?.value !== 'message') return { kind: 'not-dws' }
  const verb = c2?.value
  if (verb !== 'send' && verb !== 'reply') return { kind: 'not-dws' }
  if (!target) return { kind: 'invalid', reason: 'missing-target' }
  if (targetUnsafe || !isValidId(target.value)) return { kind: 'invalid', reason: 'invalid-target' }
  if (profile !== undefined && !(profile.split(':').length === 2 && profile.split(':').every(isValidId))) {
    return { kind: 'invalid', reason: 'invalid-profile' }
  }
  if (format !== undefined && format !== 'json') return { kind: 'invalid', reason: 'format-not-json' }
  const profileField = profile !== undefined ? { profile } : {}

  if (verb === 'send') {
    if (rest.length > 1) return { kind: 'invalid', reason: 'too-many-positional' }
    if (refs['--ref-msg-id'] !== undefined || refs['--ref-sender'] !== undefined) return { kind: 'invalid', reason: 'send-with-ref' }
    return { kind: 'send', target, ...profileField }
  }
  if (rest.length) return { kind: 'invalid', reason: 'reply-positional' }
  if (targetFlag === '--id' || target.type !== 'group') return { kind: 'invalid', reason: 'reply-target-flag' }
  const refMsgId = refs['--ref-msg-id']
  const refSender = refs['--ref-sender']
  if (!refMsgId || !refSender) return { kind: 'invalid', reason: 'missing-ref' }
  if (!isValidId(refMsgId) || !isValidId(refSender)) return { kind: 'invalid', reason: 'invalid-ref' }
  return { kind: 'reply', target, refMsgId, refSender, ...profileField }
}

/** Quote-aware extraction of `dws chat message send|reply` clauses that sit at valid command boundaries within a composite script (supports multi-line single/double-quoted bodies and `OUT=$(...)` wrapping). */
function extractUnquotedSendClauses(normalized: string): string[] {
  const startRe = /^(?:\/[\w./-]+\/)?dws[ \t]+chat[ \t]+message[ \t]+(?:send|reply)(?![\w-])/
  const clauses: string[] = []
  const n = normalized.length
  let i = 0
  let atBoundary = true
  while (i < n) {
    const c = normalized[i]
    if (c === ' ' || c === '\t') { i++; continue }
    if (c === '\n' || c === ';' || c === '|') { atBoundary = true; i++; continue }
    if (c === '&') {
      atBoundary = true
      i += normalized[i + 1] === '&' ? 2 : 1
      continue
    }
    if (c === '$' && normalized[i + 1] === '(') { atBoundary = true; i += 2; continue }
    if (c === '#' && atBoundary) {
      const nl = normalized.indexOf('\n', i)
      if (nl < 0) break
      i = nl + 1
      atBoundary = true
      continue
    }
    if (c === "'") {
      const end = normalized.indexOf("'", i + 1)
      if (end < 0) return []
      i = end + 1
      atBoundary = false
      continue
    }
    if (c === '"') {
      i++
      while (i < n && normalized[i] !== '"') {
        if (normalized[i] === '\\' && i + 1 < n) { i += 2; continue }
        i++
      }
      if (i >= n) return []
      i++
      atBoundary = false
      continue
    }
    if (atBoundary && startRe.test(normalized.slice(i))) {
      const start = i
      let j = i
      let nestedParen = 0
      while (j < n) {
        const ch = normalized[j]
        if (ch === "'") {
          const end = normalized.indexOf("'", j + 1)
          if (end < 0) return []
          j = end + 1
          continue
        }
        if (ch === '"') {
          j++
          while (j < n && normalized[j] !== '"') {
            if (normalized[j] === '\\' && j + 1 < n) { j += 2; continue }
            j++
          }
          if (j >= n) return []
          j++
          continue
        }
        if (ch === '\\' && j + 1 < n) { j += 2; continue }
        if (ch === '$' && normalized[j + 1] === '(') { nestedParen++; j += 2; continue }
        if (ch === '(') { nestedParen++; j++; continue }
        if (ch === ')') {
          if (nestedParen === 0) break
          nestedParen--
          j++
          continue
        }
        if (nestedParen === 0) {
          if (ch === '\n' || ch === ';' || ch === '|' || ch === '`') break
          if (ch === '&' && normalized[j - 1] !== '>') break
        }
        j++
      }
      clauses.push(normalized.slice(start, j).trim())
      i = j
      atBoundary = false
      continue
    }
    // Skip assignment prefixes (e.g. OUT=$(...)) or ordinary words, keeping recognition of $(
    if (c === '=') { i++; atBoundary = false; continue }
    atBoundary = false
    i++
  }
  return clauses
}

/**
 * Safely strips leading file-preparation heredocs unrelated to dws (e.g. `cat > /tmp/msg.txt <<'EOF'\n...\nEOF`),
 * keeping the remaining script lines. Returns `undefined` if a command line containing `dws` itself carries `<<`,
 * if a here-string (`<<<`) exists, if a heredoc is unclosed, or if `<<` still remains after stripping.
 */
function stripNonDwsHeredocs(command: string): string | undefined {
  if (!command.includes('<<')) return command
  const lines = command.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.includes('<<')) {
      out.push(line)
      continue
    }
    if (/\bdws\b/.test(line)) return undefined
    const m = /^(.*?)(<<(?![<])(-?)[ \t]*(?:'([A-Za-z0-9_-]+)'|"([A-Za-z0-9_-]+)"|\\?([A-Za-z0-9_-]+))([ \t]*(?:[>|;&].*)?))$/.exec(line)
    if (!m || m[1]!.includes('<<') || m[7]!.includes('<<')) return undefined
    const allowTab = m[3] === '-'
    const tag = m[4] ?? m[5] ?? m[6]
    if (!tag) return undefined
    let closed = false
    for (i = i + 1; i < lines.length; i++) {
      const bodyLine = lines[i]!
      if (allowTab ? bodyLine.replace(/^\t+/, '') === tag : bodyLine === tag) {
        closed = true
        break
      }
    }
    if (!closed) return undefined
    out.push(`${m[1]}__HEREDOC__${m[7]}`)
  }
  const stripped = out.join('\n')
  return stripped.includes('<<') ? undefined : stripped
}

/**
 * Safely extracts the single literal-target send command from a composite Bash script (e.g. a leading
 * `cat > /tmp/msg.txt <<'EOF'` plus `OUT=$(dws chat message send --user 226713 --content "$(cat /tmp/msg.txt)" --format json 2>&1)`,
 * or a multi-line single-quoted `--content '...'` followed by `python3 -c` / `query-send-status` / `grep`).
 *
 * Constraints:
 * - A leading closed heredoc unrelated to `dws` may prepare the message file, but heredoc / here-string (`<<` / `<<<`) on the `dws`
 *   line itself, and sends wrapped inside interpreters (`python -c "... dws chat message send ..."`), are rejected;
 * - `dws chat message send|reply` must occur exactly once in the whole script (after stripping the leading file-heredoc body);
 * - Only the `$(cat ...)` argument of `--content` / `--text` / `--title` is replaced with a placeholder literal; target arguments
 *   (`--user` / `--conversation-id`, etc.) must not contain any command substitution;
 * - The extracted single command must still pass the full strict validation of `parseDwsSend` (unknown flags, `--dry-run`,
 *   and invalid targets are all rejected).
 */
export function parseScriptedDwsSend(command: string): SendCommand | ReplyCommand | undefined {
  if (typeof command !== 'string' || !command.trim() || command.length > 32_768) return undefined
  const withoutHeredocs = stripNonDwsHeredocs(command)
  const normalized = (withoutHeredocs ?? '').replace(/\\\r?\n/g, ' ')
  // `MSG=$(cat <<'EOF' … EOF)` leaves `MSG=$(cat __HEREDOC__)`: the variable holds a literal text, so `$MSG` may stand for a body.
  const assigned = assignedHeredocVariables(normalized)
  const totalVerbs = [...normalized.matchAll(/\bdws\b[\s\S]{0,120}?\bchat\b[\s\S]{0,40}?\bmessage\b[\s\S]{0,40}?(?<![-\w])(?:send|reply)(?![\w-])/g)]
  // Nothing survives the stripping: the send may sit inside an interpreter's heredoc, which the wrapped path reads from the raw text.
  if (totalVerbs.length === 0) return parseWrappedDwsSend(command)
  if (!withoutHeredocs || withoutHeredocs.includes('<<')) return undefined
  if (totalVerbs.length !== 1) return undefined
  const clauses = extractUnquotedSendClauses(assigned.text)
  if (clauses.length !== 1) return undefined
  let clause = clauses[0]!
  // Replace safe command substitutions in body arguments (e.g. --content "$(cat /tmp/msg.txt)"); never replace target arguments such as --user / --open-dingtalk-id / --conversation-id
  clause = clause.replace(
    /(--(?:content|text|title))(?:=|[ \t]+)(?:"\$\([^"\n`]+\)"|\$\([^)\n`]+\))/g,
    '$1 "__SCRIPT_BODY__"'
  )
  // Replace the variables a literal heredoc was assigned to, in body arguments only: a variable in a target keeps its `$` and is rejected below.
  for (const name of assigned.names) {
    clause = clause.replace(new RegExp(`(--(?:content|text|title))(?:=|[ \\t]+)"?\\$\\{?${name}\\}?"?`, 'g'), '$1 "__SCRIPT_BODY__"')
  }
  // If it comes from OUT=$(dws ... 2>&1), strip the trailing stream redirection
  clause = clause.replace(/[ \t]+(?:[12]>&[12]|2>\/dev\/null)[ \t]*$/, '').trim()
  const parsed = parseDwsSend(clause)
  return isSendCommand(parsed) ? parsed : undefined
}

/**
 * The assignments a stripped heredoc left behind, `NAME=$(cat __HEREDOC__)` (the closing parenthesis may sit on the next line).
 * The body is never read: what matters is that `$NAME` is a literal text and not the result of a command. The assignments
 * are removed from the script so that the send clause is extracted from what remains.
 */
function assignedHeredocVariables(normalized: string): { names: string[]; text: string } {
  const names: string[] = []
  const text = normalized.replace(
    /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*"?\$\(cat __HEREDOC__[ \t]*(?:\n[ \t]*)?\)"?[ \t]*(?:#.*)?$/gm,
    (_match, name: string) => {
      names.push(name)
      return ''
    },
  )
  return { names, text }
}

/** An interpreter the send is wrapped in: its arguments cannot be read from the text. */
const WRAPPER = /\b(?:python[0-9.]*|node|os\.system|subprocess\.)\b/
const SEND_VERB = /\bdws\b[\s\S]{0,120}?\bchat\b[\s\S]{0,40}?\bmessage\b[\s\S]{0,40}?(?<![-\w])send(?![\w-])/g
/** `--conversation-id cid`, `--conversation-id=cid`, `--conversation-id 'cid'` as a shell word, or `"--conversation-id","cid"` as list items. */
const CONVERSATION_ID = /(?:--conversation-id[ \t]*(?:=|[ \t]+)[ \t]*["']?|--conversation-id["']?[ \t]*,[ \t]*["'])([^\s"'\[\](),;]+)/g
const PROFILE_LITERAL = /(?:--profile[ \t]*(?:=|[ \t]+)[ \t]*["']?|--profile["']?[ \t]*,[ \t]*["'])([^\s"'\[\](),;]+)/

/**
 * A `dws chat message send` wrapped in an interpreter (a python heredoc, `python -c`, …). Nothing of the arguments is
 * parsed: the read-back after the send verifies the message in its conversation, so the only thing taken from the text
 * is the literal `--conversation-id` next to the single send verb (and a literal `--profile`, when there is one).
 * A dry run, two sends, a conversation id that is not a literal, or a `--profile` that is not a literal are rejected.
 */
export function parseWrappedDwsSend(command: string): SendCommand | undefined {
  if (typeof command !== 'string' || !command.trim() || command.length > 32_768) return undefined
  if (!WRAPPER.test(command)) return undefined
  const verbs = [...command.matchAll(SEND_VERB)]
  if (verbs.length !== 1) return undefined
  const verb = verbs[0]!
  const rest = command.slice((verb.index ?? 0) + verb[0].length)
  const nextDws = rest.search(/\bdws\b/)
  // Only what belongs to this send: up to the next dws call, at most 600 characters.
  const window = rest.slice(0, Math.min(nextDws >= 0 ? nextDws : rest.length, 600))
  if (/--dry[-_]?run\b/.test(window)) return undefined
  const conversations = [...new Set([...window.matchAll(CONVERSATION_ID)].map(match => match[1]!))].filter(isValidId)
  if (conversations.length !== 1) return undefined
  const profile = PROFILE_LITERAL.exec(window)?.[1]
  if (profile !== undefined && !(profile.split(':').length === 2 && profile.split(':').every(isValidId))) return undefined
  return { kind: 'send', target: { type: 'group', value: conversations[0]! }, ...(profile !== undefined ? { profile } : {}) }
}
