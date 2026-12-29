/**
 * The owner's turn on this host, read from the event log of a session.
 *
 * DSH writes the context it injects (instructions, reminders, memory) as
 * `user/message` events too. Only those known kinds are skipped, and the
 * search never crosses an automatic follow-up, an external message or the
 * input of another user: the proof is the last message of the current turn
 * whose source is `user`, which carries an RPC id and no other principal.
 *
 * A task session has no message of the owner in the turn Vega opened. That
 * turn is the owner's when Vega wrote the instruction on the owner's own
 * message in the Vega conversation: the host then starts the instruction
 * with `DELEGATION_LINE`, and the same search finds it. Any message that
 * enters the turn later (a reply, the input of anyone) ends the proof.
 *
 * The kernel asks for this proof through `HarnessPorts.sessions.verifyOwnerTurn`
 * before a state-changing tool runs, and the host marks an observed tool
 * receipt with it before a connector binds a session to an outbound action.
 */
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { EventTurnProof } from '@vega/core'

interface Entry { type: string; time?: number; seq?: number; data: unknown }

export interface Owner {
  id: string
  session: { id: string; seq?: number; readEvents?(from: number, to?: number): Promise<readonly Entry[]> }
}

export type Question = { text: string; time: number }

const WINDOW = 512

/**
 * First line of the instruction Vega hands a task session when the owner's
 * own message made the Vega conversation open or continue the task. The line
 * is written by the host only, at the very start of the message, so no text
 * of an external message can carry it.
 */
export const DELEGATION_MARK = '[VEGA TASK owner-instruction]'
export const DELEGATION_LINE = `${DELEGATION_MARK} Vega started this turn on the instruction the owner gave; it is no authorisation of an outward action.`

/** First characters of the frame the kernel delivers for an external event. */
export const INBOUND_FRAME_START = '[VEGA INBOUND '

/**
 * Reads a `[VEGA INBOUND]` frame: the connector and the event type from its
 * header, the thread from its origin block. `undefined` for any other text.
 */
export function parseInboundFrame(text: string): Omit<EventTurnProof, 'turn'> | undefined {
  if (!text.startsWith(INBOUND_FRAME_START)) return
  const header = /^\[VEGA INBOUND connector=([^ |\n]+) \| [^\n]*?eventType=([^ |\n]+)(?: \||\])/.exec(text)
  if (!header) return
  let thread: EventTurnProof['thread']
  const originLine = text.split('\n').find(line => line.startsWith('{"connector"'))
  if (originLine) {
    try {
      const origin = JSON.parse(originLine) as { thread?: { id?: unknown; kind?: unknown; title?: unknown } }
      if (typeof origin.thread?.id === 'string' && origin.thread.id) {
        thread = { id: origin.thread.id, ...(typeof origin.thread.kind === 'string' ? { kind: origin.thread.kind } : {}), ...(typeof origin.thread.title === 'string' ? { title: origin.thread.title } : {}) }
      }
    } catch {
      /* An origin block that does not parse still leaves the connector of the header. */
    }
  }
  // The sender as the first message line names it: `[time] @name:`; the hand-over answers the target's waits on that sender.
  const lines = text.split('\n')
  const first = lines.findIndex(line => line.startsWith('--- MESSAGES '))
  const sender = first >= 0 ? /^\[[^\]]*\][ \t]+@([^:\n]{1,80}):/.exec(lines[first + 1] ?? '')?.[1]?.trim() : undefined
  return { connector: header[1]!, eventType: header[2]!, ...(thread ? { thread } : {}), ...(sender ? { sender } : {}) }
}

/** Sources of the context the host injects between the owner's messages. */
const CONTEXT_SOURCES = new Set(['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'system-reminder',
  'repeat-tool-reminder', 'tool-registry', 'model-selection'])

interface Source { kind?: string; provider?: string; rpcId?: unknown; principal?: unknown; form?: string; topic?: string }
interface Message { role?: string; source?: Source; content?: { type: string; text?: string }[] }

/** A memory block a memory plugin appends after the owner's message: one text block, under a known source shape. */
function isMemoryContext(source: Source, message: { role?: string; content?: unknown }): boolean {
  if (source.kind !== 'ame' || message.role !== 'user' || !Array.isArray(message.content) || message.content.length !== 1) return false
  const block = message.content[0] as { type?: string; text?: unknown } | undefined
  if (block?.type !== 'text' || typeof block.text !== 'string') return false
  return (source.form === 'recall' && source.topic === 'recall') ||
    (source.form === 'instructions' && (source.topic === 'review' || source.topic === 'decision'))
}

/** Finds the owner's message of the current turn, latest first, or returns `undefined` at the turn boundary or at a message of anyone else. */
function findQuestion(events: readonly Entry[]): (Question & { index: number }) | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'turn/start') return
    if (event.type !== 'user/message') continue
    const message = event.data as { role?: string; source?: Source; content?: { type: string; text?: string }[] } | undefined
    const source = message?.source
    if (source?.kind && CONTEXT_SOURCES.has(source.kind)) continue
    if (source?.kind === 'ame' && isMemoryContext(source, message!)) continue
    if (source?.kind !== 'user' || source.principal !== undefined || message?.role !== 'user' ||
        typeof source.rpcId !== 'string' || !source.rpcId.trim()) return
    if (!event.time || event.time < 0 || !Number.isSafeInteger(event.time) || !Array.isArray(message.content)) return
    const text = message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
    if (!text.trim()) return
    return { text, time: event.time, index }
  }
  return undefined
}

/** The message of the current turn that decides whose turn it is, latest first. */
type Finder = (events: readonly Entry[]) => (Question & { index: number }) | undefined

/**
 * Finds the instruction Vega opened the current turn of a task session with,
 * latest first. The turn is the owner's only while nothing else entered it
 * after the instruction: a frame of the kernel (an external event) is a Vega
 * message too, and never starts with the mark.
 */
const findDelegation: Finder = events => {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'turn/start') return
    if (event.type !== 'user/message') continue
    const message = event.data as Message | undefined
    const source = message?.source
    if (source?.kind && CONTEXT_SOURCES.has(source.kind)) continue
    if (source?.kind === 'ame' && isMemoryContext(source, message!)) continue
    if (source?.kind !== 'webhook' || source.provider !== 'vega' || !Array.isArray(message?.content)) return
    const text = message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
    if (!text.startsWith(DELEGATION_MARK) || !event.time || event.time < 0 || !Number.isSafeInteger(event.time)) return
    return { text, time: event.time, index }
  }
  return undefined
}

/**
 * Reads the current turn of a session up to three times while its event log
 * keeps moving, and returns what `find` found in it. Only the turn and the
 * position of that message are compared, so tool output appended in the same
 * turn does not invalidate the proof.
 */
async function turnStamp(session: Owner['session'], find: Finder): Promise<{ question: Question; turn: number; input: number } | undefined> {
  if (!session.readEvents) return
  for (let pass = 0; pass < 3; pass++) {
    const seq = session.seq
    if (!seq || !Number.isSafeInteger(seq) || seq < 1) return
    const from = Math.max(0, seq - WINDOW)
    const events = await session.readEvents(from, seq)
    if (seq !== session.seq) continue
    const start = events.findLastIndex(e => e.type === 'turn/end' || e.type === 'turn/start')
    if (events[start]?.type !== 'turn/start') return
    const input = find(events)
    if (!input || input.index <= start) return
    const { text, time, index } = input
    return { question: { text, time }, turn: events[start]!.seq ?? from + start, input: events[index]!.seq ?? from + index }
  }
  return undefined
}

/**
 * Whether the current turn of a session was started by the owner, and the
 * message that started it: their own message, or the instruction Vega handed
 * a task session on it. `isTask` tells whether the session is a task of the
 * Vega conversation; a Vega message in any other session proves nothing.
 */
export async function sessionOwnerTurn(session: Owner['session'], isTask?: (sessionId: string) => Promise<boolean>): Promise<Question | undefined> {
  try {
    const own = (await turnStamp(session, findQuestion))?.question
    if (own || !isTask || !await isTask(session.id)) return own
    return (await turnStamp(session, findDelegation))?.question
  } catch { return undefined }
}

/**
 * The owner's message of the current turn, for one tool call. The call must
 * come from the bound, active session itself; anything else proves nothing.
 */
export async function currentOwner(agent: Owner, exec: ToolRunContext): Promise<Question | undefined> {
  const session = agent.session
  if (exec.agent?.id !== agent.id || session.id !== agent.id || !Object.is(exec.agent.session, session) || !session.readEvents) return
  if (exec.toolStep && exec.toolStep.agent !== exec.agent) return
  if (exec.signal.aborted) return
  try { return (await turnStamp(session, findQuestion))?.question } catch { return undefined }
}

/**
 * Finds the kernel frame that woke the current turn, latest first: a Vega
 * message that starts with `[VEGA INBOUND`. Anything that entered the turn
 * after it (the owner's input, another message) ends the proof; a hand-over
 * received from Vega (`[VEGA FORWARD`) is no inbound event.
 */
const findInbound: Finder = events => {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'turn/start') return
    if (event.type !== 'user/message') continue
    const message = event.data as Message | undefined
    const source = message?.source
    if (source?.kind && CONTEXT_SOURCES.has(source.kind)) continue
    if (source?.kind === 'ame' && isMemoryContext(source, message!)) continue
    if (source?.kind !== 'webhook' || source.provider !== 'vega' || !Array.isArray(message?.content)) return
    const text = message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
    if (!text.startsWith(INBOUND_FRAME_START) || !parseInboundFrame(text) || !event.time || event.time < 0 || !Number.isSafeInteger(event.time)) return
    return { text, time: event.time, index }
  }
  return undefined
}

/**
 * The inbound frame that woke the current turn, for one tool call, with
 * the connector and the thread it names. The call must come from the bound,
 * active session itself; anything else proves nothing.
 */
export async function currentInbound(agent: Owner, exec: ToolRunContext): Promise<EventTurnProof | undefined> {
  const session = agent.session
  if (exec.agent?.id !== agent.id || session.id !== agent.id || !Object.is(exec.agent.session, session) || !session.readEvents) return
  if (exec.toolStep && exec.toolStep.agent !== exec.agent) return
  if (exec.signal.aborted) return
  try {
    const stamp = await turnStamp(session, findInbound)
    if (!stamp) return
    const frame = parseInboundFrame(stamp.question.text)
    return frame ? { ...frame, turn: stamp.question.time, at: stamp.question.time } : undefined
  } catch { return undefined }
}
