/**
 * Main-session reminder composed by the preflight doctor.
 *
 * The text is English framework text (internal prompts and envelopes are
 * English; the settings panel shows the bilingual display names). It only
 * ever describes missing dependencies and their fix commands; it never
 * carries event content and never authorizes any action.
 */
import { errorCodeOf, type PreflightReport } from '../contracts/preflightReport.js'

export interface PreflightAlertItem {
  connector: string
  displayName: { en: string; zh: string }
  status: PreflightReport['status']
  binary: string
  code?: ReturnType<typeof errorCodeOf>
  message?: string
  installHint?: string
  loginHint?: string
}

export interface PreflightAlert {
  /** Stable digest of the included items; equal digests mean the same reminder. */
  fingerprint: string
  text: string
  items: PreflightAlertItem[]
}

function itemLine(item: PreflightAlertItem): string {
  const zh = item.displayName.zh && item.displayName.zh !== item.displayName.en ? ` / ${item.displayName.zh}` : ''
  const head = `- ${item.connector} (${item.displayName.en}${zh}): ${item.message ?? item.status}`
  const fixes: string[] = []
  if (item.installHint) fixes.push(`Install: ${item.installHint}`)
  if (item.loginHint) fixes.push(`Login: ${item.loginHint}`)
  return fixes.length ? `${head}. ${fixes.join('. ')}.` : `${head}.`
}

/** Builds one deduplicated reminder from the items that have not been notified before. */
export function composePreflightAlert(items: readonly PreflightAlertItem[]): PreflightAlert {
  const byId = (a: PreflightAlertItem, b: PreflightAlertItem) => (a.connector < b.connector ? -1 : a.connector > b.connector ? 1 : 0)
  const sorted = [...items].sort(byId)
  const text = [
    '[VEGA PREFLIGHT]',
    'These connectors are suspended and receive no events until their local dependencies are fixed:',
    ...sorted.map(itemLine),
    'Ready connectors are not affected. After fixing a dependency, open Settings > Connectors and click "Recheck".',
    'This notice is informational only: it does not authorize any action.',
  ].join('\n')
  return { fingerprint: sorted.map(item => `${item.connector}:${item.status}:${item.binary}`).join('\n'), text, items: sorted }
}
