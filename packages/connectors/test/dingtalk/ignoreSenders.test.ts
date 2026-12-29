/** The deny-list of direct-chat senders: normalization, the clean list, and the lookup. All names are fictional. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { IGNORE_SENDER_MAX, MAX_IGNORE_SENDERS, ignoreList, isIgnoredSender, normalizeIgnoreSenders, normalizeSender } from '../../src/dingtalk/ignoreSenders.js'

test('normalizeSender applies NFKC, drops control and format characters and trims; an entry is compared exactly', () => {
  assert.equal(normalizeSender(' 课代表泡泡\u3000'), '课代表泡泡', 'an ideographic space is normalized to a space and trimmed')
  assert.equal(normalizeSender('Ａｌｉｃｅ'), 'Alice', 'fullwidth letters are folded')
  assert.equal(normalizeSender('Bob\u202e'), 'Bob', 'a right-to-left override is dropped')
  assert.equal(normalizeSender('课代表 泡泡'), '课代表 泡泡', 'an inner space is part of the name: a look-alike does not match')
  assert.equal(normalizeSender('   '), '')
})

test('normalizeIgnoreSenders keeps the order, drops empties, duplicates, non-strings and entries that are too long, and caps the list', () => {
  const tooLong = 'x'.repeat(IGNORE_SENDER_MAX + 1)
  const exact = 'y'.repeat(IGNORE_SENDER_MAX)
  assert.deepEqual(normalizeIgnoreSenders([' 课代表泡泡 ', '课代表泡泡', '', 'Ａｌｉｃｅ', tooLong, exact, 42, null, undefined]), ['课代表泡泡', 'Alice', exact])
  const many = Array.from({ length: MAX_IGNORE_SENDERS + 5 }, (_, i) => `sender-${i}`)
  assert.equal(normalizeIgnoreSenders(many).length, MAX_IGNORE_SENDERS)
  assert.deepEqual(normalizeIgnoreSenders(many).slice(0, 2), ['sender-0', 'sender-1'], 'the first entries are kept')
  assert.deepEqual(normalizeIgnoreSenders(many, 3).length, 3)
  assert.deepEqual(normalizeIgnoreSenders(undefined), [])
})

test('isIgnoredSender matches a direct-chat message by name or by id only; a group chat and an empty list never match', () => {
  const ignored = ignoreList(['课代表泡泡', 'ou-bot-0002'])
  const direct = { chatType: 'o2o', senderId: 'ou-x', senderName: 'nobody' }
  assert.equal(isIgnoredSender({ ...direct, senderName: '课代表泡泡' }, ignored), true)
  assert.equal(isIgnoredSender({ ...direct, senderName: ' 课代表泡泡\u3000' }, ignored), true, 'the name is normalized before the lookup')
  assert.equal(isIgnoredSender({ ...direct, senderName: '课代表 泡泡' }, ignored), false, 'a look-alike name is another sender')
  assert.equal(isIgnoredSender({ ...direct, senderId: 'ou-bot-0002' }, ignored), true, 'listed by id')
  assert.equal(isIgnoredSender({ chatType: 'o2o', senderId: 'ou-bot-0002' }, ignored), true, 'an event without a display name is matched by id')
  assert.equal(isIgnoredSender({ ...direct, senderId: 'ou-bot-0002', senderName: '课代表泡泡', chatType: 'group' }, ignored), false, 'a group message is never dropped here')
  assert.equal(isIgnoredSender({ ...direct, senderName: '课代表泡泡' }, ignoreList([])), false)
  assert.equal(isIgnoredSender({ ...direct, senderName: '' }, ignoreList(['', '  '])), false, 'an empty name never matches an empty entry')
})
