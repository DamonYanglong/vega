/**
 * Connector catalog of the DSH host: assembles the built-in connectors from
 * the current configuration and runs them through the kernel's
 * `VegaRuntime`: one preflight for all of them, health rows and the
 * "Recheck" action.
 *
 * The streams of the ready connectors are live: every event they emit goes
 * into the unified pipeline through `ingest`. The reminder for new failures
 * is deduplicated by the kernel; this module only delivers it to the main
 * session. GitLab and Multica bind their client when they are built, so a
 * recheck after "install and log in", or switching the channel on, rebuilds
 * the connector with the real account before the runtime starts it.
 *
 * The switch of a connector lives on its card: every card says whether the
 * panel may switch it, and the choice the owner makes there is stored by the
 * kernel and outlives a restart. Only a connector whose account is bound
 * elsewhere (`fixed`) has no switch.
 */
import { errorCodeOf, VegaRuntime } from '@vega/core'
import type { ConnectorView, EventAck, EventConnector, HarnessPorts, ObservedToolExecution, PreflightAlert, SessionBinding, VegaEvent } from '@vega/core'
import { DingTalkConnector } from '@vega/connectors/dingtalk'
import type { DingTalkConnectorOptions } from '@vega/connectors/dingtalk'
import { createGitLabClient, GitLabConnector } from '@vega/connectors/gitlab'
import type { GitLabClient } from '@vega/connectors/gitlab'
import { MulticaConnector, multicaClient } from '@vega/connectors/multica'
import type { MulticaClient } from '@vega/connectors/multica'
import type { HostPorts, OutboundMessage } from './contract.js'

export type ConnectorCommand = { action: 'recheck'; id: string } | { action: 'toggle'; id: string; enabled: boolean }

/**
 * Settings-panel row: the kernel's view, the error code behind the badge,
 * and whether the panel may switch the connector (`false` where its account
 * is bound elsewhere, absent where the host does not say).
 */
export type ConnectorCard = ConnectorView & { code?: string; switchable?: boolean }

export interface ConnectorCatalogOptions {
  ports: HostPorts
  /** Configuration the DingTalk connector runs with. */
  config: DingTalkConnectorOptions['config']
  dwsCommand?: string
  /** The account the DingTalk connector is bound to; omit when none is. */
  profile?: string
  /** The open id of the owner, once it is known. */
  selfOpenId?(): string | undefined
  /**
   * Channels on before the owner used a card: the connection binding, the
   * configuration, a flag an older settings page kept. A switch made on a
   * card is stored and wins over all of these.
   */
  enabled: { dingtalk: boolean; gitlab: boolean; multica: boolean }
  /** Whether the Multica inbox is listened to. */
  multicaInbox?: boolean
  gitlabClient?: typeof createGitLabClient
  multicaClient?: typeof multicaClient
  /** Path of the personal Multica profile the placeholder probe reads; default `~/.multica/config.json`. */
  multicaConfigPath?: string
  commandTimeoutMs: number
  /** Storage, subprocess port, clock and log of the kernel adapter: what the runtime keeps its rows with. */
  runtime: Pick<HarnessPorts, 'storage' | 'process' | 'now' | 'log'>
  /** Where the event of a connector goes: the unified pipeline. */
  ingest(connector: EventConnector, event: VegaEvent): Promise<EventAck>
  /** Delivers the preflight reminder to the main session; resolves `false` when there is none. */
  notify: (message: OutboundMessage) => Promise<boolean>
  /** Further connectors of the host, registered as they are: local streams and test doubles. */
  extra?: readonly EventConnector[]
  /** Connectors the panel may not switch on or off: their account is bound elsewhere (the connection panel). */
  fixed?: readonly string[]
}

export interface ConnectorCatalog {
  /** Preflights every enabled connector, starts the ready ones and suspends the others. */
  start(): Promise<ConnectorCard[]>
  cards(): ConnectorCard[]
  /** `recheck` runs one preflight again; `toggle` stores the owner's choice and re-checks. */
  apply(command: ConnectorCommand): Promise<ConnectorCard[]>
  connector(id: string): EventConnector | undefined
  /** Hands a tool receipt to every running connector and registers the bindings they extract. */
  observe(call: ObservedToolExecution): Promise<SessionBinding[]>
  /** Stops every connector; the catalog can be started again afterwards. */
  stop(): Promise<void>
}

const UNBOUND = 'unbound'

/** Placeholder until the CLI is installed and logged in: every call fails softly, preflight still runs. */
function unboundGitLab(): GitLabClient {
  return {
    identity: { id: 0, username: '', name: '', host: '', partition: `gitlab:${UNBOUND}` },
    partition: `gitlab:${UNBOUND}`,
    current: async () => false,
    pendingTodos: async () => [],
    mergeRequest: async () => undefined,
    pipelinesBySha: async () => [],
    pipelineJobs: async () => [],
  }
}

function unboundMultica(): MulticaClient {
  const unavailable = async (): Promise<never> => { throw new Error('MULTICA_UNBOUND') }
  return {
    workspaceId: '', partition: `multica:${UNBOUND}`, current: async () => false,
    issue: unavailable, runs: unavailable, comments: unavailable, subscribe: unavailable,
  }
}

/** Reminder as delivered to the main session: the kernel's English text, with a stable id per failure set. */
export function preflightMessage(alert: PreflightAlert, now: number): OutboundMessage {
  const count = alert.items.length
  return {
    text: alert.text,
    summary: count === 1 ? `Connector check · ${alert.items[0]!.connector} needs attention` : `Connector check · ${count} connectors need attention`,
    meta: {
      source: 'vega-preflight', chatType: 'event', conversationId: 'vega:preflight', sentAt: now,
      messageId: `preflight:${alert.items.map(item => `${item.connector}:${item.status}`).join(',')}`,
    },
  }
}

export async function createConnectorCatalog(options: ConnectorCatalogOptions): Promise<ConnectorCatalog> {
  const { ports } = options
  const runtime = new VegaRuntime({
    ports: options.runtime,
    startConnectors: true,
    ingest: options.ingest,
    notifyMainSession: alert => options.notify(preflightMessage(alert, ports.now())),
  })
  await runtime.whenReady()
  const isOn = (id: 'dingtalk' | 'gitlab' | 'multica'): boolean => options.enabled[id] === true
  const seed = (id: 'dingtalk' | 'gitlab' | 'multica') => ({ enabled: isOn(id) })

  runtime.register(new DingTalkConnector({
    ports: { store: () => ports.store(), now: () => ports.now(), log: (level, message, extra) => ports.log(level, message, extra), secret: () => ports.secret() },
    config: options.config,
    ...(options.dwsCommand ? { dwsCommand: options.dwsCommand } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.selfOpenId ? { selfOpenId: options.selfOpenId } : {}),
  }), seed('dingtalk'))
  // An off channel gets a placeholder: nothing is probed and no local credential is read until it is on.
  const gitlab = isOn('gitlab') ? await (options.gitlabClient ?? createGitLabClient)(ports.run, { timeoutMs: options.commandTimeoutMs }).catch(() => undefined) : undefined
  runtime.register(new GitLabConnector({ client: gitlab ?? unboundGitLab() }), seed('gitlab'))
  const multica = isOn('multica') ? await (options.multicaClient ?? multicaClient)().catch(() => undefined) : undefined
  runtime.register(new MulticaConnector({
    client: multica ?? unboundMultica(),
    inbox: options.multicaInbox === true,
    ...(multica ? {} : { probeProfile: true }),
    ...(options.multicaConfigPath ? { configPath: options.multicaConfigPath } : {}),
  }), seed('multica'))
  for (const connector of options.extra ?? []) runtime.register(connector)

  // Every card that is not bound elsewhere carries the switch: a connector the host registers later gets it the same way.
  const cards = (): ConnectorCard[] => runtime.list().map(view => {
    const code = view.report ? errorCodeOf(view.report) : undefined
    return { ...view, ...(code ? { code } : {}), switchable: !options.fixed?.includes(view.id) }
  })

  /** Reads the account a connector binds to the login of its CLI; `undefined` when it is not installed or not logged in. */
  const clientOf = async (id: string): Promise<GitLabClient | MulticaClient | undefined> => {
    if (id === 'gitlab') return (options.gitlabClient ?? createGitLabClient)(ports.run, { timeoutMs: options.commandTimeoutMs }).catch(() => undefined)
    if (id === 'multica') return (options.multicaClient ?? multicaClient)().catch(() => undefined)
    return undefined
  }

  /**
   * Rebuilds a connector whose account can only be read from its CLI once it
   * is installed and logged in. The login is read for a connector the owner
   * switches on now, or that is on already: whether it was on when the
   * catalog was built does not count, or a channel switched on later would
   * keep its placeholder until a restart.
   */
  const rebind = async (id: string, switchedOn?: boolean): Promise<void> => {
    if ((switchedOn ?? runtime.get(id)?.enabled) !== true) return
    const client = await clientOf(id)
    const current = runtime.get(id)
    if (!client || current?.partition === client.partition) return
    if (id === 'gitlab') runtime.register(new GitLabConnector({ client: client as GitLabClient }), seed('gitlab'))
    else if (id === 'multica') runtime.register(new MulticaConnector({ client: client as MulticaClient, inbox: options.multicaInbox === true,
      ...(options.multicaConfigPath ? { configPath: options.multicaConfigPath } : {}) }), seed('multica'))
  }

  // A switch the owner stored earlier wins over the configuration seed, so the login of such a channel is read
  // when the catalog is built as well. Without this the channel started on its placeholder after every restart
  // and only "Recheck" bound it; meanwhile its preflight reported another account and the inbox was not polled.
  // A channel whose seed was on has read its login above and is left alone: its CLI is not run a second time.
  for (const id of ['gitlab', 'multica'] as const) {
    if (!isOn(id) && runtime.get(id)?.partition === `${id}:unbound`) await rebind(id)
  }

  return {
    start: async () => { await runtime.start(); return cards() },
    cards,
    connector: id => runtime.connector(id),
    observe: call => runtime.observeToolExecution(call),
    async apply(command) {
      if (!runtime.get(command.id)) throw new Error('UNKNOWN_CONNECTOR')
      if (command.action === 'toggle' && options.fixed?.includes(command.id)) throw new Error('UNKNOWN_CONNECTOR')
      await rebind(command.id, command.action === 'toggle' ? command.enabled : undefined)
      if (command.action === 'toggle') await runtime.setEnabled(command.id, command.enabled)
      else await runtime.recheck(command.id)
      return cards()
    },
    stop: () => runtime.stop(),
  }
}
