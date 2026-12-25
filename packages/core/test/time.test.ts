/**
 * Time helpers of the kernel: Beijing formatting and wall-clock parsing.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatBeijing, formatWallTime, parseInstant } from '../src/contracts/time.js'

/** 2026-12-19 10:01:02 in Beijing. */
const T = Date.UTC(2026, 11, 19, 2, 1, 2)

test('formatBeijing prints ISO with a +08:00 offset and formatWallTime the wall clock of Beijing', () => {
  assert.equal(formatBeijing(T), '2026-12-19T10:01:02.000+08:00')
  assert.equal(formatWallTime(T), '2026-12-19 10:01:02')
})

test('parseInstant reads second and millisecond timestamps and wall clocks with or without a timezone', () => {
  assert.equal(parseInstant(T), T)
  assert.equal(parseInstant(String(T)), T)
  assert.equal(parseInstant(Math.floor(T / 1000)), T)
  assert.equal(parseInstant(String(Math.floor(T / 1000))), T)
  // A wall clock without a timezone is Beijing time.
  assert.equal(parseInstant('2026-12-19 10:01:02'), T)
  assert.equal(parseInstant('2026-12-19T10:01:02+08:00'), T)
  assert.equal(parseInstant('2026-12-19T02:01:02Z'), T)
  assert.equal(parseInstant('2026/12/19 10:01:02'), T)
  // Whatever the timezone of the machine is.
  const previous = process.env.TZ
  process.env.TZ = 'America/Los_Angeles'
  try {
    assert.equal(parseInstant('2026-12-19 10:01:02'), T)
    assert.equal(formatBeijing(T), '2026-12-19T10:01:02.000+08:00')
  } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
})

test('parseInstant returns undefined for what it cannot recognize, what is out of range and dates that do not exist', () => {
  assert.equal(parseInstant(undefined), undefined)
  assert.equal(parseInstant(''), undefined)
  assert.equal(parseInstant('昨天下午'), undefined)
  assert.equal(parseInstant(0), undefined)
  assert.equal(parseInstant('1700000000000000'), undefined)
  // Dates Date would roll over silently.
  assert.equal(parseInstant('2026-02-30 10:00:00'), undefined)
  assert.equal(parseInstant('2026-13-01 10:00:00'), undefined)
})
