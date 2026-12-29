/**
 * Error codes of the kernel. A tool reports them to the model as
 * `{ ok: false, code, message, hint }`; a host may map them to its own UI.
 */
export type VegaErrorCode =
  /** A state-changing tool, or a search tool, ran outside the turn the owner typed (an event-woken turn or a subagent). */
  | 'OWNER_TURN_REQUIRED'
  /** The owner's turn changed while the tool was preparing its change; nothing was changed. */
  | 'TURN_CHANGED'
  /** The host cannot create sessions that are visible in its session tree. */
  | 'HANDOFF_UNSUPPORTED'
  /** The session does not exist, is hidden or is not a working session. */
  | 'SESSION_NOT_FOUND'
  /** The session exists but is idle for days or closed: an event turn does not wake it. */
  | 'SESSION_INACTIVE'
  | 'INVALID_INPUT'
  /** The text asks for a high-risk action (payment, destructive delete, privilege or security change). */
  | 'UNSAFE_ACTION'
  /** The target session did not take the message. */
  | 'DELIVERY_FAILED'

/** What the model should do next, in English (the model answers the owner in the owner's language). */
export const ERROR_HINTS: Record<VegaErrorCode, string> = {
  OWNER_TURN_REQUIRED: 'Hand-over, handoff, waiting changes and the search tools only run in the turn the owner typed. Tell the owner what should happen and wait for their own message.',
  TURN_CHANGED: 'Tell the owner that nothing was changed and ask them to repeat the request.',
  HANDOFF_UNSUPPORTED: 'This host cannot open visible sessions. Continue the work in the current session.',
  SESSION_NOT_FOUND: 'List the working sessions first and use an id from that list.',
  SESSION_INACTIVE: 'The session is idle or closed. Hand the matter to an active working session, or handle it here and tell the owner.',
  INVALID_INPUT: 'Correct the arguments as described and call the tool again.',
  UNSAFE_ACTION: 'The text was not forwarded. Ask the owner to perform or confirm the high-risk action explicitly.',
  DELIVERY_FAILED: 'Tell the owner that the message was not delivered; do not send it again on your own.',
}

export class VegaError extends Error {
  readonly code: VegaErrorCode

  constructor(code: VegaErrorCode, message: string) {
    super(message)
    this.name = 'VegaError'
    this.code = code
  }

  /** The line shown to the owner. */
  get hint(): string {
    return ERROR_HINTS[this.code]
  }
}
