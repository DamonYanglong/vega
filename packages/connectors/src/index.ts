/**
 * `@vega/connectors`: built-in event connectors for the Vega kernel.
 *
 * The root entry exports the connector classes and the catalog. Channel
 * internals (CLI argument builders, parsers, probes) live behind the
 * subpath entries `@vega/connectors/<id>` and are used by the host plugin
 * and the tests. This package depends on the kernel only; it never imports
 * a Harness SDK.
 */
export { DingTalkConnector } from './dingtalk/connector.js'
export type { DingTalkConnectorOptions, DingTalkPorts } from './dingtalk/connector.js'
export { JsonlConnector } from './jsonl/connector.js'
export type { JsonlConnectorOptions, JsonlRecord } from './jsonl/connector.js'
export { GitLabConnector } from './gitlab/connector.js'
export type { GitLabConnectorOptions } from './gitlab/connector.js'
export { MulticaConnector } from './multica/connector.js'
export type { MulticaConnectorOptions, TrackedIssue } from './multica/connector.js'
export { isShellExecution } from './dingtalk/connector.js'
export { locateBinary, versionOf } from './shared/probe.js'
