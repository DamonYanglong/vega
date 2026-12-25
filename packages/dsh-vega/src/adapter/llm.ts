/**
 * The `LlmPort` of this host behind `HarnessPorts.llm`: one tool-free text
 * completion on the model route of a session.
 *
 * The kernel names the fast model the way the host picks it: the same
 * provider as the anchor session, a flash model, low reasoning effort. The
 * primary model of the session is the fallback. Nothing of a session's
 * history, its tools or its provider failover takes part in the request.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

const MAX_RESPONSE = 32 * 1024
/** Upper bound of one request when the kernel names none. */
export const REQUEST_LIMIT = 60_000
const FAST_REQUEST_LIMIT = 25_000

export function pickFlashModel(models: readonly { id: string }[]): string | undefined {
  for (const pat of [/5\.3[-_.]?flash/i, /\bglm[-_./\w]*flash/i, /flash/i]) {
    const hit = models.find(m => typeof m?.id === 'string' && pat.test(m.id))
    if (hit) return hit.id
  }
  return undefined
}

function pickLowEffort<E extends string>(info: { reasoning?: { efforts: readonly { id: E }[] } } | undefined): E | undefined {
  const efforts = info?.reasoning?.efforts
  if (!efforts?.length) return undefined
  for (const preferred of ['low', 'minimal']) {
    const hit = efforts.find(e => String(e.id) === preferred)
    if (hit) return hit.id
  }
  return efforts[0]?.id
}

export class ModelError extends Error {
  constructor(readonly code: 'MODEL_UNAVAILABLE' | 'MODEL_FAILED' | 'MODEL_TIMEOUT') { super(code) }
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new ModelError('MODEL_FAILED')
}

/** Reads a text stream to its end; anything but a regular stop is a failure. */
async function readText(stream: AsyncIterable<StreamChunk>, signal: AbortSignal): Promise<string> {
  const blocks = new Map<number, string>()
  let length = 0
  let complete = false
  for await (const chunk of stream) {
    signal.throwIfAborted()
    check(!complete)
    if (chunk.type === 'finish') {
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') throw new ModelError('MODEL_FAILED')
      check(chunk.reason.kind === 'stop')
      complete = true
    } else if (chunk.type === 'block-start') {
      check(chunk.blockType === 'text' || chunk.blockType === 'reasoning')
      if (chunk.blockType === 'text') {
        check(!blocks.has(chunk.index))
        blocks.set(chunk.index, '')
      }
    } else if (chunk.type === 'text-delta' || chunk.type === 'block-end') {
      if (chunk.type === 'block-end' && chunk.block.type === 'reasoning') continue
      const previous = blocks.get(chunk.index) ?? ''
      let next: string
      if (chunk.type === 'text-delta') next = previous + chunk.text
      else {
        check(chunk.block.type === 'text')
        next = chunk.block.text
      }
      length += next.length - previous.length
      check(length <= MAX_RESPONSE)
      blocks.set(chunk.index, next)
    } else check(chunk.type === 'reasoning-delta' || chunk.type === 'usage')
  }
  if (!complete) throw new ModelError('MODEL_FAILED')
  return [...blocks.values()].join('')
}

export interface IsolatedModelOptions {
  /** Whether the fast model and the low reasoning effort may be picked (default: yes). */
  preferFast?: boolean
  /** The fast model for this one request. */
  fastModel?: string
}

/** One tool-free text completion, in the shape the kernel sends it. */
export interface IsolatedTextRequest {
  system?: string
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
  /** The model (`model` or `provider:model`); omitted picks it by `options`. */
  model?: string
  /** Upper bound of the whole request; `REQUEST_LIMIT` when omitted. */
  timeoutMs?: number
}

/** The errors carry a code only: an upstream message could echo third-party text and is neither logged nor passed on. */
export async function isolatedText(ctx: Context, anchorSessionId: string, request: IsolatedTextRequest,
  signal: AbortSignal, options: IsolatedModelOptions = {}): Promise<string> {
  if (signal.aborted) throw new ModelError('MODEL_TIMEOUT')
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, request.timeoutMs && request.timeoutMs > 0 ? request.timeoutMs : REQUEST_LIMIT)
  let failure: 'MODEL_UNAVAILABLE' | 'MODEL_FAILED' = 'MODEL_UNAVAILABLE'
  try {
    const agent = anchorSessionId && ctx.get('agents')?.get(anchorSessionId as SessionId)
    const llm = ctx.get('llm') as (Context['llm'] & {
      listModels?: (provider: string) => Promise<readonly { id: string }[]>
      resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<{
        reasoning?: { efforts: readonly { id: NonNullable<typeof route>['reasoningEffort'] & string }[] }
      }>
    }) | undefined
    // The same route the host uses for the next turn: a pending selection, else the last request, else the agent's initial setting.
    const route = agent && agent.id === anchorSessionId ? agent.model.current() : undefined
    if (!llm || !route?.provider.trim() || !route.model.trim()) throw new ModelError('MODEL_UNAVAILABLE')
    failure = 'MODEL_FAILED'

    const runAttempt = async (
      provider: string,
      model: string,
      reasoningEffort: typeof route.reasoningEffort,
      attemptLimitMs?: number
    ): Promise<string> => {
      const attempt = new AbortController()
      const onParentAbort = () => attempt.abort()
      if (controller.signal.aborted) attempt.abort()
      else controller.signal.addEventListener('abort', onParentAbort, { once: true })
      const attemptTimer = attemptLimitMs ? setTimeout(() => attempt.abort(), attemptLimitMs) : undefined
      try {
        failure = 'MODEL_FAILED'
        const stream = llm.stream({
          provider,
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          ...(request.system ? { system: request.system } : {}),
          // The host request takes user messages only: a message of another role is marked with its role and joined verbatim.
          messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: request.messages
            .map(message => message.role === 'user' ? message.content : `[${message.role}]\n${message.content}`).join('\n\n') }] }],
          tools: [],
          signal: attempt.signal,
        })
        attempt.signal.throwIfAborted()
        const timeout = new Promise<never>((_, reject) => {
          attempt.signal.addEventListener('abort', () => reject(new ModelError('MODEL_TIMEOUT')), { once: true })
        })
        return await Promise.race([readText(stream, attempt.signal), timeout])
      } finally {
        if (attemptTimer) clearTimeout(attemptTimer)
        controller.signal.removeEventListener('abort', onParentAbort)
        attempt.abort()
      }
    }

    const preferFast = options.preferFast !== false
    const spec = (options.fastModel ?? request.model ?? '').trim()
    const canList = typeof llm.listModels === 'function'
    const canResolveInfo = typeof llm.resolveModelInfo === 'function'

    // Without a catalog to ask, the request starts synchronously on the route of the session.
    if (!preferFast || (!spec && !canList && !canResolveInfo)) {
      return await runAttempt(route.provider, route.model, route.reasoningEffort)
    }

    let targetProvider = route.provider
    let targetModel = route.model
    const lowerSpec = spec.toLowerCase()
    if (spec && lowerSpec !== 'off' && lowerSpec !== 'none') {
      const colon = spec.indexOf(':')
      if (colon > 0 && colon < spec.length - 1) {
        targetProvider = spec.slice(0, colon).trim()
        targetModel = spec.slice(colon + 1).trim()
      } else if (colon < 0) {
        targetModel = spec
      }
    } else if (!spec && canList) {
      const listed = await llm.listModels!(route.provider).catch(() => [])
      const flashId = pickFlashModel(listed)
      if (flashId) targetModel = flashId
    }

    const resolveEffort = async (provider: string, model: string): Promise<typeof route.reasoningEffort> => {
      if (canResolveInfo) {
        const info = await llm.resolveModelInfo!(provider, model, controller.signal).catch(() => undefined)
        if (info) return pickLowEffort(info)
      }
      return provider === route.provider && model === route.model ? route.reasoningEffort : undefined
    }

    const isSeparateFast = targetProvider !== route.provider || targetModel !== route.model
    const targetEffort = await resolveEffort(targetProvider, targetModel)
    if (!isSeparateFast) {
      return await runAttempt(targetProvider, targetModel, targetEffort)
    }

    try {
      return await runAttempt(targetProvider, targetModel, targetEffort, Math.min(REQUEST_LIMIT, FAST_REQUEST_LIMIT))
    } catch (fastError) {
      if (controller.signal.aborted) throw new ModelError('MODEL_TIMEOUT')
      const fallbackEffort = await resolveEffort(route.provider, route.model)
      return await runAttempt(route.provider, route.model, fallbackEffort)
    }
  } catch (error) {
    // An upstream error, a JSON parse or a schema failure can echo third-party text: it is neither logged nor passed on as a cause.
    if (controller.signal.aborted) throw new ModelError('MODEL_TIMEOUT')
    if (error instanceof ModelError) throw error
    throw new ModelError(failure)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    controller.abort()
  }
}
