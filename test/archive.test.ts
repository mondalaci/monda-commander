import assert from 'node:assert/strict'
import test from 'node:test'
import { canArchive, listArchive, planExtraction } from '../src/main/archive'
import { fixture, have } from './tools/tree'

/** Every test here needs a 7z on PATH — the reader is 7z, not a parser of ours. */
const hasSevenZip = await canArchive()

const archiveTests = { skip: !hasSevenZip || !have('archives/tree.zip') }

test('an archive is listed through 7z, as entries of the pane', archiveTests, async () => {
  const { entries } = await listArchive(fixture('archives/tree.zip'), '')
  const names = entries.map((entry) => entry.name)

  assert.equal(names.includes('tree'), true)
  assert.equal(entries.every((entry) => entry.path.includes('\0')), true)
})

test('a zip with no directory records still has its folders', archiveTests, async () => {
  const top = await listArchive(fixture('archives/deep.zip'), '')
  const folder = top.entries.find((entry) => entry.name === 'a')

  assert.equal(folder?.kind, 'directory')

  const inside = await listArchive(fixture('archives/deep.zip'), 'a/b/c/d/e/f/g/h')
  assert.deepEqual(inside.entries.map((entry) => entry.name).sort(), ['file.txt', 'second.txt'])
})

test('an empty archive is an empty listing, not an error', {
  skip: !hasSevenZip || !have('archives/empty.zip')
}, async () => {
  assert.deepEqual((await listArchive(fixture('archives/empty.zip'), '')).entries, [])
})

test('a single-member wrapper lists the member it names after itself', {
  skip: !hasSevenZip || !have('archives/single-file.txt.bz2')
}, async () => {
  const { entries } = await listArchive(fixture('archives/single-file.txt.bz2'), '')

  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.name, 'single-file.txt')
})

test('a tar behind gzip is followed through to the tar inside', {
  skip: !hasSevenZip || !have('archives/tree.tar.gz')
}, async () => {
  const plan = await planExtraction(fixture('archives/tree.tar.gz'), '', [])

  assert.equal(plan.innerTar, 'tree.tar')
  assert.equal(plan.files > 0, true)
})

test('the whole-archive plan weighs what it would write', archiveTests, async () => {
  const plan = await planExtraction(fixture('archives/tree.zip'), '', [])

  assert.equal(plan.innerTar, null)
  assert.equal(plan.top.length, 1)
  assert.equal(plan.top[0]?.name, 'tree')
  assert.equal(plan.top[0]?.isDir, true)
  assert.equal(plan.files, 5)
  assert.equal(plan.bytes > 0, true)
  assert.deepEqual(plan.missing, [])
})

test('a path that climbs out of the destination is refused, not extracted', {
  skip: !hasSevenZip || !have('archives/hostile.tar.gz')
}, async () => {
  const plan = await planExtraction(fixture('archives/hostile.tar.gz'), '', [])

  // 7z drops the entry that names `../` outright, and keeps the one whose
  // escape sits in the middle of its path — so the refusal has to happen on the
  // listing, which is what `unsafe` is.
  assert.deepEqual(plan.unsafe, ['ok'])
  assert.equal(
    plan.top.some((entry) => entry.name === 'fine.txt'),
    true
  )
  assert.equal(
    plan.top.some((entry) => entry.name === 'ok'),
    false
  )
})

test('a single-file wrapper is listed, so an entry can be selected from it', {
  skip: !hasSevenZip || !have('archives/single-file.txt.gz')
}, async () => {
  const { entries } = await listArchive(fixture('archives/single-file.txt.gz'), '')

  assert.equal(entries.length, 1)
})
