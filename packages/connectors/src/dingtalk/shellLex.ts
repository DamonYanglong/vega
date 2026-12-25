/**
 * Conservative lexer for Bash command lines. Serves exactly one purpose: safely finding the arguments of
 * `dws chat message send|reply` inside a `command` string, without executing or evaluating anything.
 *
 * Any syntax that would make "what is seen in the string" differ from "what dws actually receives" causes an
 * immediate abort with a reason: command substitution `$()`, variable expansion `$X` / `${X}`, backticks, heredoc,
 * process substitution, subshells, brace groups, unterminated quotes. Under such forms the target arguments cannot
 * be determined from the text (phase-1 retrospective §5: better to miss a registration than deliver wrongly).
 *
 * Allowed and handled literally: single quotes, double quotes (no expansion inside), backslash escapes,
 * backslash line continuations, end-of-line comments, `>` `>>` `&>` `2>` redirections, and command separators
 * such as `|` `&&` `||` `;` `&` and newlines.
 */

export interface LexWord {
  value: string
  /** Not protected by quotes and contains characters the shell would expand, such as glob / tilde / braces: cannot be treated as a definite ID. */
  unsafe: boolean
}

export type LexToken =
  | ({ type: 'word' } & LexWord)
  | { type: 'op'; value: string }

export type LexResult = { ok: true; tokens: LexToken[] } | { ok: false; reason: string }

/** Characters the shell would expand when unquoted. */
const EXPANDABLE = /[*?[\]~{}]/
const REDIRECT_OPS = new Set(['>', '>>', '&>', '1>', '2>', '<'])

export function lex(command: string): LexResult {
  const tokens: LexToken[] = []
  let word = ''
  let hasWord = false
  let unsafe = false
  /** Whether the previous token is a redirect operator: a `&digit` after it is an fd duplication target, not a new command. */
  let afterRedirect = false

  const flush = (): void => {
    if (hasWord) tokens.push({ type: 'word', value: word, unsafe })
    word = ''
    hasWord = false
    unsafe = false
  }
  const op = (value: string): void => {
    flush()
    tokens.push({ type: 'op', value })
    afterRedirect = REDIRECT_OPS.has(value)
  }

  const n = command.length
  let i = 0
  while (i < n) {
    const c = command[i]
    if (c === ' ' || c === '\t') { flush(); i++; continue }
    if (c === '\n') { op('\n'); i++; continue }
    if (c === '\\') {
      if (command[i + 1] === '\n') { i += 2; continue } // Line continuation: drop the backslash and the newline
      if (i + 1 >= n) return { ok: false, reason: 'dangling-backslash' }
      word += command[i + 1]
      hasWord = true
      i += 2
      continue
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1)
      if (end < 0) return { ok: false, reason: 'unterminated-quote' }
      word += command.slice(i + 1, end)
      hasWord = true
      i = end + 1
      continue
    }
    if (c === '"') {
      i++
      while (i < n && command[i] !== '"') {
        const d = command[i]
        if (d === '\\') {
          const e = command[i + 1]
          if (e === '"' || e === '\\' || e === '$' || e === '`') { word += e; i += 2; continue }
          if (e === '\n') { i += 2; continue }
          word += d
          i++
          continue
        }
        if (d === '$' || d === '`') return { ok: false, reason: 'expansion' }
        word += d
        i++
      }
      if (i >= n) return { ok: false, reason: 'unterminated-quote' }
      i++
      hasWord = true
      continue
    }
    if (c === '$' || c === '`') return { ok: false, reason: 'expansion' }
    if (c === '#' && !hasWord) {
      // End-of-line comment: skip up to (not including) the newline; the newline goes to the operator branch
      const end = command.indexOf('\n', i)
      if (end < 0) break
      i = end
      continue
    }
    if (c === '<') {
      if (command.startsWith('<<', i)) return { ok: false, reason: 'heredoc' }
      if (command[i + 1] === '(' || command[i + 1] === '>') return { ok: false, reason: 'process-substitution' }
      op('<')
      i++
      continue
    }
    if (c === '>') {
      if (command[i + 1] === '(') return { ok: false, reason: 'process-substitution' }
      let value = '>'
      // `2>` / `1>`: merge the adjacent pure-digit word into the operator
      if (hasWord && (word === '1' || word === '2')) { value = word + '>'; word = ''; hasWord = false }
      if (command[i + 1] === '>') { value += '>'; i++ }
      op(value)
      i++
      continue
    }
    if (c === '&') {
      if (command[i + 1] === '&') { op('&&'); i += 2; continue }
      if (command[i + 1] === '>') {
        i += 2
        if (command[i] === '>') i++
        op('&>')
        continue
      }
      if (command[i + 1] === '|') { op('|&'); i += 2; continue }
      if (afterRedirect && /\d/.test(command[i + 1] ?? '')) {
        // The `&1` of `2>&1` is a duplication target
        let j = i + 1
        while (j < n && /\d/.test(command[j])) j++
        flush()
        tokens.push({ type: 'word', value: command.slice(i + 1, j), unsafe: false })
        afterRedirect = false
        i = j
        continue
      }
      op('&')
      i++
      continue
    }
    if (c === '|') {
      if (command[i + 1] === '|') { op('||'); i += 2; continue }
      op('|')
      i++
      continue
    }
    if (c === ';') {
      if (command[i + 1] === ';') { op(';;'); i += 2; continue }
      op(';')
      i++
      continue
    }
    if (c === '(' || c === ')') return { ok: false, reason: 'subshell' }
    if (c === '{' && !hasWord) return { ok: false, reason: 'brace-group' }
    // Ordinary character
    if (EXPANDABLE.test(c)) unsafe = true
    word += c
    hasWord = true
    afterRedirect = false
    i++
  }
  flush()
  return { ok: true, tokens }
}
