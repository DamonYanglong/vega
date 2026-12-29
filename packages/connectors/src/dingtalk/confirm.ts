import { mgetAuthor } from './mget.js'
import { setTimeout as delay } from 'node:timers/promises'
import type { Artifact, HostPorts, VegaConfig } from '../shared/sourceContracts.js'
import { summarize } from '../shared/sourceContracts.js'
import type { RunResult } from '@vega/core'
import { parseInstant } from '@vega/core'
import { conversationInfoArgs, isValidId, messageListArgs, mgetArgs, profileListArgs, RUN_OPTIONS, sendStatusArgs, userSearchArgs } from './args.js'
import type { ReplyCommand, SendCommand } from './parseCommand.js'

/**
 * Outbound confirmation: starting from the success receipt of a send command, verifies "this message was really
 * sent by the listening account to this conversation", then produces the replyable outbound credential (Artifact).
 *
 * Chain (migrated from phase-1 `dws.ts:145-214` and `dws/messages.ts:289-311`, corrected against local dws v1.0.61):
 *   Receipt `openTaskId` → `chat message query-send-status` (up to 3 polls, 250ms·n backoff)
 *   → `openMessageId` → `chat +messages-mget` to verify conversation / author / time
 *   → `chat conversation-info` uses `singleChat` to determine the real conversation type (`--group` in a reply can still deliver to a one-to-one chat)
 *   → Artifact (expiresAt = sentAt + artifactTtlMs)
 *
 * Failures fall into two classes:
 * - ignored: data inconsistency that retrying will not change (account mismatch, not sent by me, conversation type mismatch, send explicitly failed);
 * - deferred: temporarily unverifiable and may succeed later (send still PENDING, details not yet readable, dws execution error).
 *
 * My own open ID: the speaker in flattened events is `sender_open_dingtalk_id` (open-ID system) while accounts are userIds,
 * and the two cannot be compared directly. After account verification passes, `senderOpenDingTalkId` from the outbound message
 * detail is returned here as my open ID for the caller to persist, used to flag `isSelf` during event parsing.
 */

export interface ConfirmInput {
  sessionId: string
  parsed: SendCommand | ReplyCommand
  /** Raw stdout of the send command. */
  stdout: string
  exitCode: number | null
  /** Whether this came from composite-script extraction (allows extracting a receipt ID from filtered output, or reading back my own outbound messages in the target conversation). */
  scripted?: boolean
}

export interface ConfirmDeps {
  ports: Pick<HostPorts, 'run'>
  config: Pick<VegaConfig, 'corpId' | 'accountId' | 'artifactTtlMs'>
  /** Time this tool invocation was observed; the outbound time must fall within `[observedAt - maxSendAgeMs, observedAt + 5s]`. */
  observedAt: number
  sleep?: (ms: number) => Promise<void>
  /** Previously learned open ID of mine; when present it is checked against the outbound author. */
  selfOpenId?: string
  /** Maximum lookback of outbound time relative to the observation moment, default 10 minutes. */
  maxSendAgeMs?: number
  /** dws executable, defaults to `dws`. */
  binary?: string
}

export type ConfirmResult =
  | { kind: 'artifact'; artifact: Artifact; selfOpenId?: string }
  | { kind: 'ignored'; reason: string }
  | { kind: 'deferred'; reason: string }

type Row = Record<string, unknown>
const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)
const ignored = (reason: string): ConfirmResult => ({ kind: 'ignored', reason })
const deferred = (reason: string): ConfirmResult => ({ kind: 'deferred', reason })

function id(x: Row, ...names: string[]): string | undefined {
  const values = names.map(k => x[k]).filter(v => v !== undefined && v !== null && v !== '')
  const value = values[0]
  return isValidId(value) && values.every(v => v === value) ? value : undefined
}
const messageId = (x: Row) => id(x, 'messageId', 'openMessageId', 'message_id')
const conversationId = (x: Row) => id(x, 'conversationId', 'openConversationId', 'conversation_id')

function inactive(x: Row): boolean {
  return x.recalled === true || x.isRecalled === true || x.isDeleted === true || x.deleted === true ||
    x.revoked === true || x.isRevoked === true
}
function robot(x: Row): boolean {
  return x.isRobot === true || x.isBot === true || /^(robot|bot|chatbot|chat_bot)$/i.test(String(x.senderType ?? x.sender_type))
}

type JsonRun = { ok: true; data: Row } | { ok: false; threw: boolean }

/** mget puts the message list at top-level `messages[]`; some shapes put it in `result.messages`, and both are accepted. */
function detailList(data: Row): Row[] {
  const list = Array.isArray(data.messages) ? data.messages : isRow(data.result) && Array.isArray(data.result.messages) ? data.result.messages : []
  return list.filter(isRow)
}

/** Runs a read-only dws command with `shell:false` and parses JSON; never throws on failure. */
async function runJson(ports: Pick<HostPorts, 'run'>, binary: string, args: string[]): Promise<JsonRun> {
  let result: RunResult
  try { result = await ports.run(binary, args, RUN_OPTIONS) } catch { return { ok: false, threw: true } }
  if (result.code !== 0) return { ok: false, threw: false }
  try {
    const data: unknown = JSON.parse(result.stdout)
    return isRow(data) ? { ok: true, data } : { ok: false, threw: false }
  } catch { return { ok: false, threw: false } }
}

/** A dws execution error itself (host threw) is recorded as dws-error; everything else uses each step's own "temporarily unverifiable" reason. */
const runFailure = (run: JsonRun, reason: string): ConfirmResult => ('threw' in run && run.threw ? deferred('dws-error') : deferred(reason))

interface Receipt { taskId?: string; failure?: string; dryRun?: boolean; unreadable?: boolean }

/**
 * Parses the send receipt. Success shape (same RPC for send and reply): `{ok:true,outcome:'success'|'pending',data:{success:true,result:{openTaskId}}}`.
 * There are two error shapes: send `{ok:false,outcome:'failure',error:{type,subtype,exit_code}}`,
 * reply `{error:{category,code,message,reason}}`. Dry-run receipts carry `dry_run:true` / `executed:false`.
 */
function readReceipt(stdout: string): Receipt {
  let data: unknown
  try { data = JSON.parse(stdout.trim()) } catch { return { unreadable: true } }
  if (!isRow(data)) return { unreadable: true }
  const body = isRow(data.data) ? data.data : undefined
  if (data.dry_run === true || body?.dry_run === true || body?.executed === false) return { dryRun: true }
  const error = isRow(data.error) ? data.error : isRow(body?.error) ? body.error : undefined
  if (error || data.ok === false) {
    const type = String(error?.type ?? error?.category ?? 'unknown')
    const code = error?.exit_code ?? error?.code
    return { failure: `send-failed:${type}${code !== undefined ? ':' + String(code) : ''}` }
  }
  const result = isRow(body?.result) ? body.result : isRow(data.result) ? data.result : undefined
  const taskId = result?.openTaskId
  if (data.ok === true && (data.outcome === 'success' || data.outcome === 'pending') && body?.success !== false && isValidId(taskId)) {
    return { taskId }
  }
  return { unreadable: true }
}

export async function confirmOutbound(deps: ConfirmDeps, input: ConfirmInput): Promise<ConfirmResult> {
  try { return await confirm(deps, input) } catch { return deferred('dws-error') }
}

async function confirm(deps: ConfirmDeps, input: ConfirmInput): Promise<ConfirmResult> {
  const { ports, config, observedAt } = deps
  const binary = deps.binary ?? 'dws'
  // Send confirmation is the result the current call must wait for; keep the event loop alive during backoff, waiting at most 250 + 500 ms.
  const sleep = deps.sleep ?? delay
  const maxSendAgeMs = deps.maxSendAgeMs ?? 10 * 60_000
  const profile = `${config.corpId}:${config.accountId}`
  const { parsed } = input

  // 1. Receipt
  const receipt = readReceipt(input.stdout)
  if (receipt.dryRun) return ignored('dry-run-receipt')
  if (receipt.failure) return ignored(receipt.failure)
  if (input.exitCode !== null && input.exitCode !== 0) return ignored(`send-failed:exit-${input.exitCode}`)
  if (!receipt.taskId && !input.scripted) return ignored('receipt-unreadable')

  // 2. Account check: an explicit --profile must equal the listening account; when unspecified, dws uses its current account, which must be queried and verified
  if (parsed.profile !== undefined) {
    if (parsed.profile !== profile) return ignored('profile-mismatch')
  } else {
    const listed = await runJson(ports, binary, profileListArgs())
    if (!listed.ok) return runFailure(listed, 'profile-unknown')
    if (listed.data.currentProfile !== profile) return ignored('profile-mismatch')
  }

  let outboundId: string | undefined
  let cid: string | undefined
  const taskIds = !receipt.taskId && input.scripted
    ? [...new Set([...input.stdout.matchAll(/(?:^|[\s,{|])"?openTaskId"?\s*[:=]\s*"?([^\s"',}|]+)"?/g)].map(m => m[1]!).filter(isValidId))]
    : []
  const effectiveTaskId = receipt.taskId ?? (taskIds.length === 1 ? taskIds[0] : undefined)

  if (effectiveTaskId) {
    // 3a. Send status: re-check PENDING a limited number of times, never re-send
    let status: Row | undefined
    let terminal = false
    for (let attempt = 0; attempt < 3 && !status; attempt++) {
      if (attempt) await sleep(250 * attempt)
      const run = await runJson(ports, binary, sendStatusArgs(effectiveTaskId, profile))
      if (!run.ok) return runFailure(run, 'send-status-error')
      const current = run.data.result
      if (run.data.success !== true || !isRow(current)) return deferred('send-status-error')
      if (current.openTaskId !== undefined && current.openTaskId !== effectiveTaskId) return deferred('send-status-error')
      if (current.sendStatus === 'SUCCESS' && isValidId(current.openMessageId) && current.openMessageId !== effectiveTaskId &&
          isValidId(current.openConversationId)) { status = current; break }
      if (current.sendStatus !== 'PENDING' || current.retryable === false) { terminal = true; break }
    }
    if (!status) return terminal ? ignored('send-not-successful') : deferred('send-status-pending')
    outboundId = status.openMessageId as string
    cid = status.openConversationId as string
  } else {
    // 3b. The composite script filtered out openTaskId: first resolve the authoritative conversation from the literal target,
    // then locate the message via the single openMessageId in the output or my own messages sent within the last 90 seconds
    const convArg = parsed.target.type === 'group' ? { group: parsed.target.value }
      : parsed.target.type === 'open' ? { openDingtalkId: parsed.target.value }
      : { user: parsed.target.value }
    const convRun = await runJson(ports, binary, conversationInfoArgs(convArg, profile))
    if (!convRun.ok) return runFailure(convRun, 'conversation-unknown')
    const convObj = isRow(convRun.data.result) && isRow(convRun.data.result.conversationInfo)
      ? convRun.data.result.conversationInfo : undefined
    const resolvedCid = convObj && isValidId(convObj.openConversationId) ? convObj.openConversationId : undefined
    if (!resolvedCid) return deferred('conversation-unknown')
    cid = resolvedCid
    const msgIds = [...new Set([...input.stdout.matchAll(/(?:^|[\s,{|])"?openMessageId"?\s*[:=]\s*"?([^\s"',}|]+)"?/g)].map(m => m[1]!).filter(isValidId))]
    if (msgIds.length === 1) {
      outboundId = msgIds[0]
    } else if (msgIds.length === 0) {
      const recentWindowMs = Math.min(maxSendAgeMs, 90_000)
      const floor = Math.floor((observedAt - recentWindowMs) / 1000) * 1000
      const listRun = await runJson(ports, binary, messageListArgs({ group: cid }, observedAt + 5000, 'older', 5, profile))
      if (!listRun.ok) return runFailure(listRun, 'detail-unverified')
      const recentOwn = detailList(listRun.data)
        .filter(m => {
          if (inactive(m) || robot(m)) return false
          const mCid = conversationId(m)
          if (mCid && mCid !== cid) return false
          const t = parseInstant(m.createTime)
          if (t === undefined || t < floor || t > observedAt + 5000) return false
          const u = m.senderUserId ?? m.sender_user_id
          if (m.isSelf === false || m.is_self === false || (u !== undefined && u !== config.accountId)) return false
          if (deps.selfOpenId !== undefined) {
            const author = mgetAuthor(m, deps.selfOpenId)
            return author === deps.selfOpenId
          }
          return m.isSelf === true || m.is_self === true || u === config.accountId
        })
        .sort((a, b) => (parseInstant(b.createTime) ?? 0) - (parseInstant(a.createTime) ?? 0))
      outboundId = recentOwn.length ? messageId(recentOwn[0]!) : undefined
    }
    if (!outboundId) return ignored('receipt-unreadable')
  }

  // 4. Outbound detail: must be exactly one message, with a matching conversation, not recalled, and not a bot
  const read = await runJson(ports, binary, mgetArgs(outboundId, profile))
  if (!read.ok) return runFailure(read, 'detail-unverified')
  const messages = detailList(read.data)
  const matches = messages.filter(m => messageId(m) === outboundId)
  if (matches.length === 0 || read.data.success === false) return deferred('detail-unverified')
  const detail = matches[0]
  if (matches.length !== 1 || read.data.complete === false) return deferred('detail-unverified')
  if (inactive(detail) || robot(detail) || conversationId(detail) !== cid) return ignored('detail-mismatch')
  const sender = mgetAuthor(detail, deps.selfOpenId)
  if (!sender) return deferred('detail-unverified')

  // 5. Self check: the account has been verified, so the outbound author is me; an explicit contradiction or a mismatch with the learned open ID is rejected
  const userId = detail.senderUserId ?? detail.sender_user_id
  const explicitlyOther = detail.isSelf === false || detail.is_self === false || (userId !== undefined && userId !== config.accountId)
  if (explicitlyOther) return ignored('sender-mismatch')
  if (deps.selfOpenId !== undefined && deps.selfOpenId !== sender) return ignored('sender-mismatch')

  // 6. Time: the outbound send must have happened near the observation moment (DWS createTime is second-precision)
  const sentAt = parseInstant(detail.createTime)
  if (sentAt === undefined || sentAt > observedAt + 5000 ||
      sentAt < Math.floor((observedAt - maxSendAgeMs) / 1000) * 1000) return ignored('send-time-mismatch')
  const expiresAt = sentAt + config.artifactTtlMs
  if (expiresAt <= observedAt) return ignored('artifact-expired')

  // 7. Quoted reply: the quoted message must be the one declared in the command, and its original author must be ref-sender
  if (parsed.kind === 'reply') {
    const quoted = isRow(detail.quotedMessage) ? detail.quotedMessage : isRow(detail.quoted_message) ? detail.quoted_message : undefined
    if (!quoted || messageId(quoted) !== parsed.refMsgId || conversationId(quoted) !== cid) return ignored('ref-unverified')
    const original = await runJson(ports, binary, mgetArgs(parsed.refMsgId, profile))
    if (!original.ok) return runFailure(original, 'detail-unverified')
    const found = detailList(original.data).filter(m => messageId(m) === parsed.refMsgId)
    if (original.data.success === false || original.data.complete === false || found.length !== 1 || inactive(found[0]) ||
        conversationId(found[0]) !== cid || mgetAuthor(found[0], parsed.refSender) !== parsed.refSender) return ignored('ref-unverified')
  }

  // 8. Conversation type: determined by conversation-info's singleChat, not by the flag
  const info = await runJson(ports, binary, conversationInfoArgs({ group: cid }, profile))
  if (!info.ok) return runFailure(info, 'conversation-unknown')
  const conversation = isRow(info.data.result) && isRow(info.data.result.conversationInfo) ? info.data.result.conversationInfo : undefined
  if (!conversation || typeof conversation.singleChat !== 'boolean' ||
      (conversation.openConversationId !== undefined && conversation.openConversationId !== cid)) return deferred('conversation-unknown')

  // Only save display summaries of verified read-back data; never guess from the command line, and never mix in topics meant for relaying.
  const peerName = typeof conversation.title === 'string' ? summarize(conversation.title) : ''
  const outboundSummary = typeof detail.text === 'string' ? summarize(detail.text) : ''
  const base = {
    id: outboundId, ownerProfile: profile, sessionId: input.sessionId, source: 'dingtalk' as const, conversationId: cid,
    sentAt, expiresAt, state: 'open' as const, replyCount: 0,
    ...(peerName ? { peerName } : {}), ...(outboundSummary ? { outboundSummary } : {}),
  }
  if (!conversation.singleChat) {
    if (parsed.target.type !== 'group') return ignored('conversation-type-mismatch')
    return { kind: 'artifact', artifact: { ...base, chatType: 'group', groupId: cid }, selfOpenId: sender }
  }

  // One-to-one chat: determine the peer's open ID
  let peerId: string | undefined
  if (parsed.kind === 'reply') {
    if (parsed.refSender === sender) return ignored('ref-unverified')
    const peer = await runJson(ports, binary, conversationInfoArgs({ openDingtalkId: parsed.refSender }, profile))
    const peerInfo = peer.ok && isRow(peer.data.result) && isRow(peer.data.result.conversationInfo) ? peer.data.result.conversationInfo : undefined
    if (!peer.ok) return runFailure(peer, 'conversation-unknown')
    if (!peerInfo || peerInfo.singleChat !== true) return ignored('conversation-type-mismatch')
    peerId = parsed.refSender
  } else if (parsed.target.type === 'open') {
    peerId = parsed.target.value
  } else if (parsed.target.type === 'user') {
    // Only a userId: first use it to look up the conversation and verify ownership, then search the contacts by the conversation title and disambiguate precisely by userId
    const target = await runJson(ports, binary, conversationInfoArgs({ user: parsed.target.value }, profile))
    if (!target.ok) return runFailure(target, 'conversation-unknown')
    const targetInfo = target.ok && isRow(target.data.result) && isRow(target.data.result.conversationInfo) ? target.data.result.conversationInfo : undefined
    if (!targetInfo || targetInfo.openConversationId !== cid) return ignored('conversation-type-mismatch')
    const title = targetInfo.title
    if (typeof title === 'string' && title.trim()) {
      const fallback = summarize(title)
      if (!base.peerName && fallback) base.peerName = fallback
      const search = await runJson(ports, binary, userSearchArgs(title, profile))
      if (search.ok) {
        const hits = (Array.isArray(search.data.result) ? search.data.result.filter(isRow) : []).filter(u => u.userId === parsed.target!.value)
        const open = hits.length === 1 ? id(hits[0], 'openDingTalkId') : undefined
        if (open && open !== sender) peerId = open
      }
    }
    // When the peer's open ID cannot be resolved, keep the credential but only accept reference matches
  } else {
    // The conversation was named by its id (`--conversation-id`, `--group`, …) and turns out to be a one-to-one chat: the
    // conversation itself is the evidence and its title names the peer. The open ID stays unknown; what comes back is
    // routed by the conversation, so nothing is guessed here.
  }
  if (peerId === sender) return ignored('sender-mismatch')
  return { kind: 'artifact', artifact: { ...base, chatType: 'o2o', ...(peerId !== undefined ? { peerId } : {}) }, selfOpenId: sender }
}
