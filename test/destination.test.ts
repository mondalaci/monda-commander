import assert from 'node:assert/strict'
import test from 'node:test'
import { destinationPattern, patternedName } from '../src/shared/destination'

test('a destination is a plain name unless it holds a star', () => {
  assert.equal(destinationPattern('report.pdf'), null)
  assert.equal(destinationPattern('*.backup'), '*.backup')
  assert.equal(destinationPattern('*'), '*')
})

test('a star takes the source’s own name, extension and all', () => {
  assert.equal(patternedName('*.backup', 'report.pdf'), 'report.pdf.backup')
  assert.equal(patternedName('*', 'report.pdf'), 'report.pdf')
  assert.equal(patternedName('copy-*', 'a b.txt'), 'copy-a b.txt')
})
