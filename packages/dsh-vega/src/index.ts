/**
 * Package entry of the host plugin: the cordis loader reads `name`, `inject`,
 * `Config` and `apply` from here.
 *
 * The kernel and the built-in connectors are bundled into `dist/` with it
 * (see `scripts/bundle-core.mjs`) and loaded by relative path at run time, so
 * an installed host resolves no workspace package that a registry does not
 * have; inside the repository the workspace links are resolved directly.
 *
 * @module dsh-vega
 */
import { createVegaPlugin } from './plugin.js'
import type { PluginConfig, VegaPlugin, VegaPluginDependencies } from './plugin.js'

/**
 * The real plugin: the kernel and the connectors are bundled into `dist/` with it
 * (see `scripts/bundle-core.mjs`), so an installed host resolves no workspace package from a registry.
 * @param dependencies - replaceable dependencies (stubs for an isolated integration).
 */
export function createPlugin(dependencies: VegaPluginDependencies = {}): VegaPlugin {
  return createVegaPlugin(dependencies)
}

const plugin = createPlugin()

export const name = plugin.name
export const inject = plugin.inject
export const Config = plugin.Config
export const apply = plugin.apply

export { createVegaPlugin, createConfigSchema, DEFAULT_PLUGIN_CONFIG, type HostStatus, type HostViews, type PluginConfig, type PluginState, type VegaPlugin, type VegaPluginDependencies } from './plugin.js'
export { createHostPorts, noticeSummary, type HostServices, type HostPortsOptions } from './ports.js'
export { detectDwsAccount, selectProfile, parseProfileList, parseSelfOpenDingTalkId, fetchSelfOpenDingTalkId, resolveDwsCommand, DWS_FALLBACKS, type DwsProfile, type DwsAccount } from '@vega/connectors/dingtalk'
export { toObservedToolCall, observeToolResults, BASH_TOOL_NAME, CORE_BASH_TOOL_NAME } from './observer.js'
