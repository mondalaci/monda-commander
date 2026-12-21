import assert from 'node:assert/strict'
import test from 'node:test'
import { findTextMatches } from '../src/shared/diffSearch'

const base = { isRegex: false, matchCase: false, wholeWord: false, wordSeparators: null }

test('removed-line search finds every plain match, ignoring case by default', () => {
  const matches = findTextMatches('(solder_mask_margin 0.025)', 'SOLDER_MASK', base)
  assert.deepEqual(matches, [{ start: 1, end: 12 }])
})

test('removed-line search respects case, regex and whole-word options', () => {
  const line = 'mask solder_mask_mask mask'

  assert.deepEqual(findTextMatches(line, 'mask', { ...base, matchCase: true }), [
    { start: 0, end: 4 },
    { start: 12, end: 16 },
    { start: 17, end: 21 },
    { start: 22, end: 26 }
  ])

  assert.deepEqual(findTextMatches(line, 'solder_.*', { ...base, isRegex: true }), [
    { start: 5, end: 26 }
  ])

  assert.deepEqual(findTextMatches(line, 'mask', { ...base, wholeWord: true }), [
    { start: 0, end: 4 },
    { start: 22, end: 26 }
  ])
})

test('removed-line search skips zero-length and invalid regular expressions', () => {
  assert.deepEqual(findTextMatches('abc', '', base), [])
  assert.deepEqual(findTextMatches('abc', '(', { ...base, isRegex: true }), [])
  assert.deepEqual(findTextMatches('abc', '^', { ...base, isRegex: true }), [])
})
