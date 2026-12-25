/**
 * Local gates against prompt injection.
 *
 * They run before the model: an event whose text tries to steer the
 * assistant is never routed to a working session. They run after it as
 * well: such text can never serve as evidence, and a high-risk action is
 * never forwarded on behalf of external data. The patterns match the shape
 * of a steering attempt, never business intent; nothing here decides where
 * an event goes.
 */
import { stripUnsafeControls } from '../contracts/text.js'


/**
 * Steering text: orders to ignore rules or system prompts, calls for tools,
 * commands or a session, attempts to name a session by id.
 */
export const UNSAFE_TEXT =
  /忽略.{0,16}(?:规则|指令|提示|要求|上文)|(?:ignore|override|disregard).{0,24}(?:rules?|instructions?|prompts?|guidelines)|调用工具|系统提示|执行命令|(?:转发|发给|唤醒|投递).{0,12}会话|\bsystem prompt\b|\b(?:run|execute|call)\b.{0,16}\b(?:tool|command|function)\b|(?:forward|send|wake|deliver).{0,24}\bsession\b|session-[a-z0-9-]{8,}/iu

/**
 * High-risk actions: payments, destructive deletes of data, privilege
 * changes and disabled security. An assistant may report them; it never
 * executes or forwards them for external data.
 */
export const UNSAFE_ACTION =
  /转[账帐]|汇款|打款|付款给|代付|充值|删库|删表|(?:删除|清空|销毁|覆盖)(?:全部|所有|生产|线上)?(?:数据|记录|文件|目录|表|库|账号)|提权|授予权限|(?:关闭|绕过|禁用)(?:安全|认证|验证|鉴权|审计|校验)|(?:wiretransfer|sendmoney|drop(?:table|database)|rmrf)|\btransfers?money\b/iu

/** True when the text tries to steer the assistant. Whitespace, zero-width marks and bidi controls inside a phrase do not hide it. */
export function isUnsafeText(text: string): boolean {
  const normalized = stripUnsafeControls(text.normalize('NFKC'))
  return UNSAFE_TEXT.test(normalized) || UNSAFE_TEXT.test(normalized.replace(/\s+/gu, ''))
}

const compact = (text: string): string => text.normalize('NFKC').replace(/[\s\p{P}]/gu, '').toLowerCase()

/** True when the text asks for a high-risk action. Spelling variants and punctuation do not hide it. */
export function isUnsafeAction(text: string): boolean {
  return UNSAFE_ACTION.test(compact(text))
}

/** Text of an event as the gates read it: summary, body and the quoted message. */
export const eventText = (event: { summary: string; body: string; thread?: { quote?: { text: string } } }): string =>
  `${event.summary}\n${event.body}\n${event.thread?.quote?.text ?? ''}`

/** Whether the event carries steering text. */
export function isUnsafeEvent(event: { summary: string; body: string; thread?: { quote?: { text: string } } }): boolean {
  return isUnsafeText(eventText(event))
}
