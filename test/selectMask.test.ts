import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { compileMask } from '../src/shared/selectMask'
import { fixture, have } from './tools/tree'

test('a star spans anything, and a question mark exactly one character', () => {
  const jpg = compileMask('*.jpg', true)
  assert.equal(jpg('photo-01.jpg'), true)
  assert.equal(jpg('photo-01.jpeg'), false)

  const single = compileMask('photo-?.jpg', true)
  assert.equal(single('photo-1.jpg'), true)
  assert.equal(single('photo-01.jpg'), false)
})

test('everything else in a mask is a literal', () => {
  const literal = compileMask('report-2025.txt', true)
  assert.equal(literal('report-2025.txt'), true)
  assert.equal(literal('report-2026.txt'), false)

  const dotted = compileMask('a.b', true)
  assert.equal(dotted('a.b'), true)
  assert.equal(dotted('axb'), false)
})

test('case sensitivity is the filesystem’s question, not the mask’s', () => {
  assert.equal(compileMask('*.txt', true)('NOTES.TXT'), false)
  assert.equal(compileMask('*.txt', false)('NOTES.TXT'), true)
})

test('a bracket is a class', () => {
  const cell = compileMask('[abc].txt', true)
  assert.equal(cell('a.txt'), true)
  assert.equal(cell('c.txt'), true)
  assert.equal(cell('d.txt'), false)
})

test('a mask marks the files of a real listing, not the names it is typed on', {
  skip: !have('odd-names/select')
}, () => {
  const names = fs.readdirSync(fixture('odd-names/select'))
  const reports = names.filter(compileMask('report-*.txt', true)).sort()

  assert.deepEqual(reports, ['report-2025.txt', 'report-2026.txt'])

  // The three names whose characters are mask syntax, matched as literals.
  const literal = names.filter(compileMask('*-literal.txt', true))
  assert.equal(literal.length, 3)
})
