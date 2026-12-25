/**
 * Local text tools of the router. No natural-language stop list: common
 * terms are down-weighted by the document frequency of the current candidate
 * pool, so the same code works for every language and repository.
 */
import { redactSecrets, truncate } from '../contracts/text.js'

export const equiv = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')

/** Removes URLs, long opaque tokens and credentials from text that is shown to the model. */
export const clean = (s: string): string =>
  redactSecrets(s)
    .replace(/https?:\/\/\S+/gi, url => url.match(/\b\d{6,10}\b/g)?.join(' ') ?? ' ')
    // A bracketed word tag such as "[image]" or a two-to-ten letter placeholder of any language stands for an attachment: drop the rest of its line.
    // The redaction placeholder is not a tag: it stays, so a redacted sentence is sent shortened, not silently dropped.
    .replace(/\[(?!REDACTED\])[\p{Script=Han}A-Za-z]{2,10}\].*|(?:Bearer\s+|(?:password|api[_-]?key|secret|token)\s*[:=]\s*)[^\s，。；：！？、]+|[A-Za-z0-9_/-]{26,}/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 500)

const URL_PROTOCOLS = new Set(['http', 'https', 'www'])

/**
 * Terms used for local recall and evidence checks: 2–3 character sliding
 * windows over Han text, structured identifiers, technical words of 2+
 * characters and mixed script compounds.
 */
export function terms(text: string): Set<string> {
  const result = new Set<string>()
  const lower = text.normalize('NFKC').toLowerCase()
  for (const m of lower.matchAll(/[a-z][a-z0-9_]{1,15}\p{Script=Han}{1,4}|\p{Script=Han}{1,4}[a-z][a-z0-9_]{1,15}/gu)) result.add(m[0])
  for (const m of lower.matchAll(/[a-z]{2,16}-\d{1,10}|\b\d{4,10}\b|[a-z][a-z0-9_]{1,}|\p{Script=Han}{2,}/gu)) {
    const word = m[0]
    if (/^\d{4}$/.test(word) && /^(?:19|20)\d{2}$/.test(word)) continue
    if (/^[a-z0-9]/.test(word)) {
      if (!URL_PROTOCOLS.has(word)) result.add(word)
    } else {
      for (let i = 0; i + 1 < word.length; i++) result.add(word.slice(i, i + 2))
      for (let i = 0; i + 2 < word.length; i++) result.add(word.slice(i, i + 3))
    }
  }
  return result
}

/** Document frequency of every term over the candidate pool. */
export function buildDocFreq(texts: readonly string[]): Map<string, number> {
  const df = new Map<string, number>()
  for (const text of texts) {
    for (const word of terms(text)) df.set(word, (df.get(word) ?? 0) + 1)
  }
  return df
}

/** True for a term that appears in at least half of a pool of two or more candidates and carries no identifier digits. */
export function isCommonTerm(word: string, df: ReadonlyMap<string, number>, totalDocs: number): boolean {
  if (totalDocs < 2) return false
  const freq = df.get(word) ?? 1
  return freq >= Math.max(2, Math.ceil(totalDocs * 0.5)) && !/\d{3}/.test(word)
}

/** Weighted number of terms of `text` that occur in `words`; common terms count less or not at all. */
export function overlap(text: string, words: ReadonlySet<string>, df?: ReadonlyMap<string, number>, totalDocs = 1): number {
  let score = 0
  for (const word of terms(text)) {
    if (!words.has(word)) continue
    if (isCommonTerm(word, df ?? new Map(), totalDocs)) continue
    const freq = df?.get(word) ?? 1
    const base = /\d{3}/.test(word) ? 12 : word.length >= 3 ? 2 : 1
    score += freq > 1 ? base / freq : base
  }
  return score
}

/** Strong anchor: a request, ticket or order number, a camelCase or snake_case code identifier. A plain system or repository name is not. */
export function strongAnchor(evidence: string): boolean {
  const s = evidence.trim()
  return /\d{5,10}/.test(s) || /\b[a-z]{2,16}-\d{1,10}\b/i.test(s) || /\b[a-z]{2,16}!\d{1,10}\b/i.test(s) || /[a-z][a-z0-9]*[A-Z][A-Za-z0-9]{2,}/.test(s) || /\b[a-z0-9]+_[a-z0-9_]{2,}\b/i.test(s)
}

export { isUnsafeText } from '../security/unsafe.js'

/** A short verbatim quote of at most `max` code points without line breaks. */
export function snippet(text: string, max = 240): string {
  return truncate(clean(text).replace(/\s+/gu, ' '), max)
}
