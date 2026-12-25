/**
 * Text hygiene for untrusted external material.
 *
 * These helpers are deliberately structural: they strip control characters,
 * fold whitespace, truncate and redact credentials. They never interpret
 * meaning (no stop-word lists, no intent regexes); semantic decisions belong
 * to the fast model.
 */

// C0/C1 controls except tab, newline and carriage return, plus Unicode bidi
// overrides and zero-width marks that can visually reorder or hide text.
const UNSAFE_CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g

const REDACTED = '[REDACTED]'

// Ordered on purpose: multi-line blocks first, then named fields, then well-known token shapes.
const REDACTIONS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'],
  [/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, `Bearer ${REDACTED}`],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|pwd|token)\s*["']?\s*[:=]\s*["']?[^\s"',;}\]]{4,}["']?/gi, `$1=${REDACTED}`],
  [/\b(?:set-)?cookie\s*[:=]\s*[^\r\n]+/gi, `Cookie: ${REDACTED}`],
  [/^(\s*(?:password|passwd|pwd|secret|token|api[_-]?key)\s+)(\S{12,})/gim, `$1${REDACTED}`],
  [/\bsk-[A-Za-z0-9]{16,}\b/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\bglpat-[A-Za-z0-9\-_]{16,}\b/g, REDACTED],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, REDACTED],
]

/** Removes control characters that can hide or reorder text. Keeps tab, newline and carriage return. */
export function stripUnsafeControls(text: string): string {
  return text.replace(UNSAFE_CONTROLS, '')
}

/**
 * Replaces control characters that can hide or reorder text (bidi overrides,
 * zero-width marks) by their visible escape. The event text stays intact and
 * an attempt to disguise it stays visible to the model.
 */
export function escapeControls(text: string): string {
  return text.replace(UNSAFE_CONTROLS, char => `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`)
}

/** Strips unsafe controls and collapses all whitespace into a single trimmed line. */
export function oneLine(text: string): string {
  return stripUnsafeControls(text).replace(/\s+/g, ' ').trim()
}

/** Trims and truncates to at most `max` code points, marking the cut with an ellipsis. */
export function truncate(text: string, max: number): string {
  const clean = text.trim()
  const points = Array.from(clean)
  if (points.length <= max) return clean
  return points.slice(0, Math.max(0, max - 1)).join('') + '…'
}

/** Redacts API keys, bearer tokens, private key blocks, cookies and password lines. */
export function redactSecrets(text: string): string {
  let out = text
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement)
  return out
}

/** Escapes text so it can be embedded in a structured data block without breaking delimiters. */
export function escapeStructured(text: string): string {
  return redactSecrets(stripUnsafeControls(text))
}

/** The language rule every kernel prompt carries: the owner's language for the prose, the original wording for everything that identifies something. */
export const LANGUAGE_RULE = 'Respond in the same language the user uses in the conversation. Preserve all original quotes, identifiers, ticket numbers, file paths, and proper nouns verbatim without translating them.'
