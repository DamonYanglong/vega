/**
 * Identifiers of a transcript: what makes a topic concrete. A session is
 * recalled through them when a message names the same ticket, merge
 * request, repository or code identifier.
 *
 * Besides the identifiers written in the text, a successful call of any
 * `mcp_*` tool contributes the short ids it was given (`mcp:<server> <id>`).
 * No tool name is known here: whatever system the tool belongs to, its
 * ticket numbers become part of the session's material.
 */
import type { SessionTurnRecord } from '../contracts/harnessPorts.js'
import { redactSecrets } from '../contracts/text.js'

/** Ticket (`ABC-123`, `ABC#123`), repository path with an optional object number, long number, camelCase and snake_case code identifiers, and `1100032_1` style sub-numbers. */
const ANCHOR = /\b[A-Za-z][A-Za-z0-9_]{0,15}[-#]\d{1,10}\b|\b[A-Za-z0-9][A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*(?:[!#]\d{1,10})?\b|\b\d{5,10}\b|\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]{2,}\b|\b[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+\b/g

/** Identifiers that occur in the text, in order of appearance, without duplicates. */
export function identifiersOf(text: string): string[] {
  return [...new Set(text.match(ANCHOR) ?? [])]
}

/** Argument names that carry a short identifier: `id`, `issue`, `mr`, `ticket`, `number`, also as `demandId`, `issue_key`. */
const ID_KEY = /^(?:[a-z0-9]+[_\-.])*(?:id|ids|key|keys|number|numbers|num|issue|issues|mr|mrs|ticket|tickets|iid|iids)$/i
const ID_KEY_CAMEL = /^[a-z0-9]+(?:Id|Ids|Key|Keys|Number|Issue|Issues|Mr|Ticket|Iid)$/
/** Argument names that never contribute: credentials and free text. */
const OPAQUE_KEY = /secret|token|passw|pwd|auth|cookie|credential|private|signature|cert|text|body|content|prompt|message|msg|query|description|comment|summary|url|link|path/i

/** At most this many code points; an identifier never contains whitespace. */
const ID_VALUE_MAX = 40
const IDS_PER_CALL = 5

const isIdentifier = (value: unknown): value is string | number => {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= ID_VALUE_MAX && !/\s/u.test(trimmed) && redactSecrets(trimmed) === trimmed
}

/**
 * Short identifiers passed to a successful MCP tool call, as `mcp:<server> <id>`.
 * Anything that looks like a credential or free text is left out.
 */
export function mcpIdentifiers(toolName: string, input: unknown): string[] {
  if (!/^mcp_/i.test(toolName) || typeof input !== 'object' || input === null) return []
  const parts = toolName.split('__')
  const server = (parts.length > 1 ? parts[1] : toolName.replace(/^mcp_/i, '')).slice(0, 24)
  const found: string[] = []
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (OPAQUE_KEY.test(key) || !(ID_KEY.test(key) || ID_KEY_CAMEL.test(key))) continue
    const values = Array.isArray(value) ? value.slice(0, IDS_PER_CALL) : [value]
    for (const item of values) {
      if (isIdentifier(item)) found.push(`mcp:${server} ${String(item).trim()}`)
    }
  }
  return [...new Set(found)]
}

/** Identifiers of the turns of a session: from their text and from the MCP tools they called successfully. */
export function anchorsOfTurns(turns: readonly SessionTurnRecord[]): string[] {
  const found: string[] = []
  for (const turn of turns) {
    found.push(...identifiersOf(turn.text))
    for (const call of turn.toolCalls ?? []) {
      if (call.ok !== false && call.input !== undefined) found.push(...mcpIdentifiers(call.name, call.input))
    }
  }
  return [...new Set(found)]
}
