import assert from 'node:assert/strict'
import test from 'node:test'
import { dateColor, formatRelativeDate } from '../src/renderer/src/lib/format'

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

test('anything younger than a minute reads as one constant word, never ticking seconds', () => {
  const now = 1_800_000_000_000
  const word = relative.format(0, 'second')

  assert.equal(formatRelativeDate(now, now), word)
  assert.equal(formatRelativeDate(now - 1_000, now), word)
  assert.equal(formatRelativeDate(now - 59_000, now), word)
  assert.equal(formatRelativeDate(now + 5_000, now), word)
})

test('a minute and older keeps the relative units, minutes through years', () => {
  const now = 1_800_000_000_000
  const ago = (seconds: number): string => formatRelativeDate(now - seconds * 1000, now)

  assert.equal(ago(60), relative.format(-1, 'minute'))
  assert.equal(ago(5 * 60), relative.format(-5, 'minute'))
  assert.equal(ago(2 * 3600), relative.format(-2, 'hour'))
  assert.equal(ago(3 * 86400), relative.format(-3, 'day'))
  assert.equal(ago(14 * 86400), relative.format(-2, 'week'))
  assert.equal(ago(60 * 86400), relative.format(-2, 'month'))
  assert.equal(ago(3 * 365 * 86400), relative.format(-3, 'year'))
})

test('the date heat colours the freshest entries and settles to plain after a month', () => {
  const now = 1_800_000_000_000

  assert.equal(dateColor(now, now), 'hsl(145 65% 55%)')
  assert.equal(dateColor(now + 10_000, now), 'hsl(145 65% 55%)')
  assert.equal(dateColor(now - 5 * 60_000, now), 'hsl(90 60% 52%)')
  assert.equal(dateColor(now - 2 * 3600_000, now), 'hsl(48 85% 58%)')
  assert.equal(dateColor(now - 3 * 86400_000, now), 'hsl(28 88% 58%)')
  assert.equal(dateColor(now - 14 * 86400_000, now), 'hsl(10 78% 58%)')
  assert.equal(dateColor(now - 31 * 86400_000, now), null)
})
