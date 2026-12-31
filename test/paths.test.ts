import assert from 'node:assert/strict'
import test from 'node:test'
import { expandHomePath } from '../src/renderer/src/lib/paths'

test('a dialog path expands ~ against the target’s home', () => {
  assert.equal(expandHomePath('~', '/home/laci'), '/home/laci')
  assert.equal(expandHomePath('~/', '/home/laci'), '/home/laci')
  assert.equal(expandHomePath('~/out', '/home/laci'), '/home/laci/out')
  assert.equal(expandHomePath('~/a b', '/home/laci'), '/home/laci/a b')
  assert.equal(expandHomePath('~/out', '/home/laci/'), '/home/laci/out')
})

test('a path without a leading ~, another user’s home or no known home is left as typed', () => {
  assert.equal(expandHomePath('notes', '/home/laci'), 'notes')
  assert.equal(expandHomePath('/tmp/notes', '/home/laci'), '/tmp/notes')
  assert.equal(expandHomePath('~other/notes', '/home/laci'), '~other/notes')
  assert.equal(expandHomePath('~/out', ''), '~/out')
})
