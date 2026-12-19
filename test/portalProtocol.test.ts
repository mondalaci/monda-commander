import assert from 'node:assert/strict'
import test from 'node:test'
import {
  filterAccepts,
  filterHidesAnything,
  parseRequest,
  selectionFor
} from '../src/main/portal/protocol'
import {
  filterExtension,
  filterMatchesQuery,
  withExtension
} from '../src/shared/portal'

const filters = [
  ['3D Manufacturing Format (*.3mf)', [[0, '*.3mf']]],
  ['STL Mesh (*.stl *.STL)', [[0, '*.stl'], [0, '*.STL']]],
  ['Pictures', [[1, 'image/*']]]
]

test('a portal request keeps its file-type filters and the one named as current', () => {
  const request = parseRequest('save', 'Export', {
    filters,
    current_filter: ['3D Manufacturing Format (*.3mf)', [[0, '*.3mf']]],
    current_name: 'part.3mf'
  })

  assert.deepEqual(
    request.filters.map((filter) => filter.name),
    ['3D Manufacturing Format (*.3mf)', 'STL Mesh (*.stl *.STL)', 'Pictures']
  )
  assert.equal(request.currentFilter, 0)
  assert.equal(request.filters[1]?.entries.length, 2)
})

test('a filter runs the listing’s own globs, and a MIME-only filter hides nothing', () => {
  const format = { name: 'STL', entries: [{ kind: 0 as const, pattern: '*.stl' }] }
  assert.equal(filterHidesAnything(format), true)
  assert.equal(filterAccepts(format, 'part.stl'), true)
  assert.equal(filterAccepts(format, 'part.STL'), false)
  assert.equal(filterAccepts(format, 'part.step'), false)

  const picture = { name: 'Pictures', entries: [{ kind: 1 as const, pattern: 'image/*' }] }
  assert.equal(filterHidesAnything(picture), false)
  assert.equal(filterAccepts(picture, 'anything.txt'), true)
})

test('file-type search narrows incrementally, term by term and case-insensitively', () => {
  const stl = 'STL Mesh (*.stl *.STL)'
  assert.equal(filterMatchesQuery(stl, ''), true)
  assert.equal(filterMatchesQuery(stl, 'stl'), true)
  assert.equal(filterMatchesQuery(stl, 'mesh stl'), true)
  assert.equal(filterMatchesQuery(stl, 'step'), false)
  assert.equal(filterMatchesQuery('3D Manufacturing Format (*.3mf)', '3mf'), true)
})

test('a filter names the extension a save dialog applies to its filename', () => {
  assert.equal(
    filterExtension({ name: 'STEP', entries: [{ kind: 0, pattern: '*.step' }, { kind: 0, pattern: '*.stp' }] }),
    '.step'
  )
  assert.equal(
    filterExtension({ name: 'Archive', entries: [{ kind: 0, pattern: '*.tar.gz' }] }),
    '.tar.gz'
  )
  assert.equal(
    filterExtension({ name: 'Pictures', entries: [{ kind: 1, pattern: 'image/*' }] }),
    null
  )
  assert.equal(filterExtension({ name: 'All', entries: [{ kind: 0, pattern: '*' }] }), null)

  assert.equal(withExtension('part.3mf', '.step'), 'part.step')
  assert.equal(withExtension('archive.tar.gz', '.zip'), 'archive.tar.zip')
  assert.equal(withExtension('part', '.stl'), 'part.stl')
  assert.equal(withExtension('.bashrc', '.step'), '.bashrc.step')
  assert.equal(withExtension('', '.step'), '')
})

test('the answer returns the chosen filter so the asking app knows the format', () => {
  const request = parseRequest('save', 'Export', {
    filters,
    current_filter: ['3D Manufacturing Format (*.3mf)', [[0, '*.3mf']]],
    current_name: 'part.3mf'
  })

  const chosen = selectionFor(request, {
    paths: ['/home/laci/part.stl'],
    choices: {},
    filter: 1
  })
  assert.equal(chosen.filter?.name, 'STL Mesh (*.stl *.STL)')
  assert.deepEqual(chosen.filter?.entries[1], { kind: 0, pattern: '*.STL' })

  const all = selectionFor(request, {
    paths: ['/home/laci/part.step'],
    choices: {},
    filter: -1
  })
  assert.equal(all.filter, null)
})
