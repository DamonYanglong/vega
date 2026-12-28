/**
 * Outbound observation: turns the `tools/result` event of DSH into the
 * `ObservedToolExecution` of the kernel and hands it to
 * `VegaRuntime.observeToolExecution`, which lets every running connector
 * extract the outbound actions it knows and register the session bindings.
 *
 * Evidence (DSH 0.4.0-rc.1):
 * - The Bash tool is registered as `bash` (NM/dsh-tool-bash/src/index.ts:478
 *   `name: 'bash'`) with the argument `command` (:487).
 * - A foreground result is `{ kind:'foreground', cwd, exitCode, signal, timedOut, aborted, timeoutMs, stdout:{text,truncated}, stderr:{…} }`
 *   (index.ts:186-201 `canonicalBashResult`, :475 and :628 foreground returns); `run_in_background` gives
 *   `kind:'background'|'promoted'` (:341, :452) and the send has not completed yet.
 * - `ToolExecution.agent` is the agent that made the call (NM/dsh-tools/src/contracts.ts:269); `Agent.id` is the session id
 *   (NM/dsh-agent/src/types.ts:16-19 "Session-backed Agent identity").
 * - `tools/result` is emitted with `(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>)`
 *   (NM/dsh-tools/src/events.ts:49); a failed result has `isError:true`, carries `content` and no `value`
 *   (NM/dsh-tools/src/contracts.ts:470-472).
 *
 * @module dsh-vega/observer
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { ObservedToolExecution } from '@vega/core'
import type { Owner, Question } from './adapter/ownerTurn.js'

/** Registration name of the Bash tool in DSH. */
export const BASH_TOOL_NAME = 'bash'

/** Normalized tool name in the kernel contract: the adapter maps the `bash` of DSH to it. */
export const CORE_BASH_TOOL_NAME = 'Bash'

/** Fields of a foreground Bash result the adapter reads (aligned with `canonicalBashResult`). */
interface ForegroundBashValue {
  kind?: string
  jobId?: string
  exitCode?: number | null
  stdout?: { text?: string }
  stderr?: { text?: string }
}

/** Joins the content blocks into plain text (a failed result has content only). */
export function textOfContent(content: readonly ContentBlock[] | undefined): string {
  if (content === undefined) return ''
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

function readArguments(exec: Readonly<ToolExecution>): Record<string, unknown> {
  const args = exec.arguments
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

/**
 * Turns one tool result into an `ObservedToolExecution`; `undefined` for anything
 * that is not an observable foreground Bash call.
 * @param exec - identity of the call: tool name, arguments, the agent that made it.
 * @param result - normalized result of the tool.
 * @param at - when the host observed the result, Unix epoch ms.
 * @returns the observed call, or `undefined`.
 */
export function toObservedToolCall(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>, at?: number): ObservedToolExecution | undefined {
  if (exec.name !== BASH_TOOL_NAME) return undefined
  const sessionId = exec.agent?.id
  if (sessionId === undefined) return undefined
  const command = readArguments(exec).command
  const commandText = typeof command === 'string' ? command : ''
  if (result.isError) {
    // A failed result has no value: the exit code is unknown and the error text goes to stderr, so a connector reads it as failed.
    return { sessionId, toolName: CORE_BASH_TOOL_NAME, command: commandText, exitCode: null, stdout: '', stderr: textOfContent(result.content), ...(at !== undefined ? { at } : {}) }
  }
  const value = result.value as ForegroundBashValue | undefined
  if (value?.kind !== 'foreground') {
    // background / promoted: the send runs on, there is no receipt yet.
    return undefined
  }
  return {
    sessionId,
    toolName: CORE_BASH_TOOL_NAME,
    command: commandText,
    exitCode: typeof value.exitCode === 'number' ? value.exitCode : null,
    stdout: value.stdout?.text ?? '',
    stderr: value.stderr?.text ?? '',
    ...(at !== undefined ? { at } : {}),
  }
}

/** The least shape of `ctx.on('tools/result', …)`, so that tests can pass a fake ctx. */
export interface ToolResultSource {
  on(name: 'tools/result', listener: (exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) => void): () => boolean
}

export type ObserverLog = (level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>) => void

export interface ObserverOptions {
  /** Tells for a session whether its current turn was started by the owner. */
  ownerTurn(session: Owner['session']): Promise<Question | undefined>
  /** Receives the call with `ownerTurn` filled in and registers what the connectors extract. */
  observe(call: ObservedToolExecution): Promise<unknown>
  now?(): number
}

/**
 * Subscribes to `tools/result` and hands every foreground Bash call to the
 * runtime. The listener never holds back the tool result: the observation
 * runs in the background and a failure is only logged.
 * @param source - event source (the cordis `ctx`).
 * @param options - owner-turn check, the sink and the clock.
 * @param log - logger.
 * @returns the function that cancels the subscription.
 */
export function observeToolResults(source: ToolResultSource, options: ObserverOptions, log: ObserverLog): () => void {
  return source.on('tools/result', (exec, result) => {
    const call = toObservedToolCall(exec, result, options.now?.())
    if (call === undefined) return
    const session = exec.agent?.session
    const owner = session ? options.ownerTurn(session as unknown as Owner['session']).catch(() => undefined) : Promise.resolve(undefined)
    void owner
      .then(question => options.observe({ ...call, ownerTurn: question !== undefined }))
      .then(
        (registered) => {
          log('debug', 'outbound observed', { sessionId: call.sessionId, bound: Array.isArray(registered) ? registered.length : undefined })
        },
        (error: unknown) => {
          log('warn', 'observeOutbound failed', { sessionId: call.sessionId, error: error instanceof Error ? error.message : String(error) })
        },
      )
  })
}
