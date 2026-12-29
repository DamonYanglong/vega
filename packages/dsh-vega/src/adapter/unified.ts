/**
 * Composition root of the unified stack on this host: the kernel services
 * wired to the `HarnessPorts` adapter.
 *
 *   connectors → UnifiedEventPipeline → VegaFirstRouter → the main session, every event
 *   tools      → PortableToolbox (status, topics, session_read, waiting, forward, handoff)
 *
 * The main session decides where an event goes: the frame names the working
 * sessions the index found on strong signals, the conversation reads the
 * candidates and hands the matter over with `vega_forward`. Registrations and
 * thread routes feed those signals; nothing reaches a working session without
 * that decision.
 *
 * Nothing here starts a connector or registers a tool by itself: `plugin.ts`
 * hands `pipeline.ingest` to the `VegaRuntime`, and binds the portable tools
 * to the tool registry of the host with `bindPortableTools`.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ParameterSchemaSpec, ToolDefinition, ToolRunContext, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  HandoffService, PortableToolbox, TopicIndex, TopicProfileStore, UnifiedEventPipeline, VegaFirstRouter,
} from '@vega/core'
import { TOPIC_PROFILES_TABLE } from '@vega/core'
import type { EventConnector, EventRouter, HarnessPorts, PipelineHooks } from '@vega/core'
import { HOST_DEFAULT_FAST_MODEL } from './ports.js'
import type { HarnessAdapter } from './ports.js'

export { HOST_DEFAULT_FAST_MODEL }

export interface UnifiedStackOptions {
  ports: HarnessPorts
  /** The standing main session (the Vega conversation); it never receives routed events as a working candidate. */
  mainSession(): Promise<string | undefined>
  /** Explicit fast model (`model` or `provider:model`); the host default when omitted. */
  fastModel?: string
  /** Account or workspace partition of a connector, for bindings the tools register. */
  partitionOf?(connectorId: string): string | undefined
  connector?(connectorId: string): EventConnector | undefined
  hooks?: PipelineHooks
  /** Counters for `vega_status`. */
  status?(): Promise<Record<string, unknown>> | Record<string, unknown>
  log?(level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>): void
}

export interface UnifiedStack {
  profiles: TopicProfileStore
  index: TopicIndex
  router: EventRouter
  pipeline: UnifiedEventPipeline
  handoff: HandoffService
  toolbox: PortableToolbox
  /** Starts the background topic profile refresher. */
  start(): Promise<void>
  /** Stops the pipeline and the index: queued events are flushed, timers released. */
  stop(): Promise<void>
}

export async function createUnifiedStack(options: UnifiedStackOptions): Promise<UnifiedStack> {
  const { ports } = options
  // Resolved once up front so the very first routing already leaves the main session out, and again at every delivery.
  let main: string | undefined = await options.mainSession()
  const mainSession = async () => (main = await options.mainSession())
  const exclude = (sessionId: string) => sessionId === main
  const fastModel = options.fastModel?.trim() || HOST_DEFAULT_FAST_MODEL
  const profiles = new TopicProfileStore(await ports.storage.table(TOPIC_PROFILES_TABLE))
  const index = new TopicIndex({ ports, profiles, fastModel, exclude })
  // Every event reaches the main session; the frame names the candidates the index found (see the file header).
  const router = new VegaFirstRouter()

  const pipeline = new UnifiedEventPipeline({
    ports,
    router,
    mainSession,
    candidates: () => index.candidates(),
    ...(options.connector ? { connector: options.connector } : {}),
    ...(options.hooks ? { hooks: options.hooks } : {}),
  })
  const handoff = new HandoffService({ ports })
  const toolbox = new PortableToolbox({
    ports, handoff, topics: index, mainSession,
    ...(options.partitionOf ? { partitionOf: options.partitionOf } : {}),
    ...(options.status
      ? { status: async () => ({ pipeline: pipeline.stats(), ...(await options.status?.()) }) }
      : { status: async () => ({ pipeline: pipeline.stats() }) }),
  })
  return {
    profiles, index, router, pipeline, handoff, toolbox,
    async start() {
      index.start()
    },
    stop: async () => {
      index.stop()
      await pipeline.stop()
    },
  }
}

/** What the host registers for one portable tool: `{ ok, code?, message, data }`; `data` holds everything else. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    code: { type: 'string', description: 'Error code when ok is false.' },
    message: { type: 'string', required: true },
    data: { type: 'json', description: 'Everything else the tool found or changed.' },
  },
} satisfies ValueSchemaSpec

/** Projects a kernel JSON Schema (flat properties) onto the host's parameter schema. */
export function toParameterSpec(schema: Record<string, unknown>): ParameterSchemaSpec {
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const spec: Record<string, unknown> = {}
  for (const [name, property] of Object.entries(properties)) {
    const type = property.type
    const projected: Record<string, unknown> = {}
    if (type === 'string' || type === 'boolean') projected.type = type
    else if (type === 'number' || type === 'integer') projected.type = 'number'
    else if (type === 'array') {
      projected.type = 'array'
      projected.items = (property.items as Record<string, unknown> | undefined)?.type === 'string' ? { type: 'string' } : { type: 'json' }
    } else projected.type = 'json'
    if (Array.isArray(property.enum)) projected.enum = property.enum
    if (typeof property.description === 'string') projected.description = property.description
    if (required.has(name)) projected.required = true
    spec[name] = projected
  }
  return spec as ParameterSchemaSpec
}

/** The session an agent stands for, as the host sees it after a tool ran. */
export interface ToolAgent {
  id: string
  session: { id: string }
}

export interface PortableToolHooks {
  /** Runs after a tool answered `ok`; a failure in it is logged and never changes the answer. */
  afterRun?(name: string, agent: ToolAgent | undefined, result: Record<string, unknown>): Promise<void> | void
}

/**
 * Binds the portable tools to the host's tool registry. Every call gets a
 * token for the owner's turn; the kernel refuses a state-changing call whose
 * token does not prove the owner's current turn.
 */
export function bindPortableTools(toolbox: PortableToolbox, adapter: HarnessAdapter, register: (tool: ToolDefinition) => void, hooks: PortableToolHooks = {}, log?: UnifiedStackOptions['log']): string[] {
  const names: string[] = []
  for (const schema of toolbox.schemas()) {
    register(defineTool({
      name: schema.name,
      description: schema.description,
      parameters: toParameterSpec(schema.inputSchema),
      output: {
        schema: OUTPUT_SCHEMA,
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      async execute(args: Record<string, unknown>, exec: ToolRunContext) {
        const agent = exec.agent as ToolAgent | undefined
        if (!agent?.id) return { ok: false, code: 'OWNER_TURN_REQUIRED', message: 'The call has no session of its own.' }
        const token = adapter.issueOwnerToken(exec.agent as never, exec)
        let result: Awaited<ReturnType<PortableToolbox['run']>>
        try {
          result = await toolbox.run(schema.name, args ?? {}, { sessionId: agent.id, execToken: token })
        } finally {
          adapter.releaseOwnerToken(token)
        }
        if (result.ok) {
          try {
            await hooks.afterRun?.(schema.name, agent, result as Record<string, unknown>)
          } catch {
            log?.('warn', 'tools: the host could not record the result', { tool: schema.name })
          }
        }
        // A tool result is plain JSON by contract; the round trip drops anything that is not.
        const { ok, code, message, hint, ...data } = result
        return { ok, ...(code ? { code } : {}), message, data: JSON.parse(JSON.stringify({ ...(hint ? { hint } : {}), ...data })) }
      },
    }))
    names.push(schema.name)
  }
  return names
}
