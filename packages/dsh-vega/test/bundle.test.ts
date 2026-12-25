/**
 * The packed form: a bundle has to be self-contained. The build copies the
 * output of `@vega/core` and `@vega/connectors` into `dist/` and rewrites the
 * references of the plugin sources to relative paths, so that an installed
 * host resolves no workspace package.
 *
 * Background: DSH resolves the dependencies of a bundle with pnpm in the
 * workspace of the profile, and the private workspace package `@vega/core`
 * is not on any registry; the ResolutionRouter of `dsh-app-boot` routes only
 * the `@deepseek-ai/*` packages declared as peer dependencies.
 */
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { digestOf as workspaceDigestOf } from '@vega/core'
import { Config, inject, name, createPlugin } from '../src/index.js'

const bundledCoreUrl = new URL('../core/index.js', import.meta.url)
const bundledConnectorsUrl = new URL('../connectors/src/index.js', import.meta.url)

test('the build embeds the kernel and the connectors: importable, self-contained, and of the same behaviour as the workspace output', async () => {
  const core = await import(bundledCoreUrl.href) as Record<string, unknown>
  assert.equal(typeof core.PreflightDoctor, 'function')
  assert.equal(typeof core.digestOf, 'function')
  // With the same key and inputs the embedded kernel and the workspace kernel agree (a stale or different copy would not).
  const secret = new Uint8Array(16).fill(3)
  const parts = ['vega/v2/message', 'corp-demo', 'user-demo', 'cid-demo', 'mid-demo'] as const
  const expected = workspaceDigestOf(secret, ...parts)
  assert.equal((core.digestOf as typeof workspaceDigestOf)(secret, ...parts), expected)
  const connectors = await import(bundledConnectorsUrl.href) as Record<string, unknown>
  assert.equal(typeof connectors.DingTalkConnector, 'function')
  assert.equal(typeof connectors.JsonlConnector, 'function')
  // The embedded connectors reach the embedded kernel through a relative path, not a workspace specifier.
  const connectorSource = await readFile(new URL('../connectors/src/dingtalk/args.js', import.meta.url), 'utf8')
  assert.doesNotMatch(connectorSource, /@vega\//)
  assert.match(connectorSource, /\.\.\/\.\.\/\.\.\/core\/index\.js/)
  const coreNote = await readFile(new URL('../core/BUNDLED.md', bundledCoreUrl), 'utf8')
  assert.match(coreNote, /bundle-core\.mjs/)
  const connectorsNote = await readFile(new URL('../BUNDLED.md', bundledConnectorsUrl), 'utf8')
  assert.match(connectorsNote, /bundle-core\.mjs/)
})

test('the plugin output references no @vega/* workspace specifier (an installed host needs no private package)', async () => {
  const entry = await readFile(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(entry, /@vega\//)
  assert.equal(typeof createPlugin, 'function')
  // Every module of the plugin, the adapter included, reaches the kernel and the connectors only through the embedded copies.
  const root = fileURLToPath(new URL('../src', import.meta.url))
  const files = (await readdir(root, { recursive: true })).map(String).filter(file => file.endsWith('.js'))
  assert.ok(files.length >= 10, `unexpected number of plugin modules: ${files.length}`)
  const offenders: string[] = []
  for (const file of files) {
    const source = await readFile(join(root, file), 'utf8')
    if (/from\s+['"]@vega\/|import\(\s*['"]@vega\//.test(source)) offenders.push(file)
  }
  assert.deepEqual(offenders, [])
})

test('the entry exports the name / inject / Config the Cordis Loader needs', () => {
  assert.equal(name, 'dsh-vega')
  for (const service of ['tools', 'storageDomain', 'subprocess', 'sessionController', 'sessions']) assert.ok(inject.includes(service), `inject lacks ${service}`)
  assert.equal(typeof Config, 'function')
})
