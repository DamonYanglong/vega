import { isValidId } from './args.js'

/**
 * The simplified receipt from +messages-mget may contain only senderId. That field is verified
 * verbatim against a known open identifier; accounts are never learned from it, and identity is
 * not inferred from nicknames. This compatibility rule does not apply to senderId from other commands.
 */
export function mgetAuthor(row: Record<string, unknown>, expected?: string): string | undefined {
  const fields = [row.senderOpenDingTalkId, row.sender_open_dingtalk_id, row.senderId]
    .filter(value => value !== undefined && value !== null && value !== '')
  const author = fields[0]
  if (!isValidId(author) || fields.some(value => value !== author)) return
  if (author !== row.senderOpenDingTalkId && author !== row.sender_open_dingtalk_id && author !== expected) return
  return author
}
