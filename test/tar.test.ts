import assert from 'node:assert/strict'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createGunzip } from 'node:zlib'
import { TarReader } from '../src/main/tar'
import { fixture, have } from './tools/tree'

interface Read {
  name: string
  mode: number
  size: number
  type: string
  linkname: string
  text: string
}

/** Every entry of a tar (optionally gzipped), with its bytes read out. */
async function readArchive(relative: string, gzipped: boolean): Promise<Read[]> {
  const bytes = fs.readFileSync(fixture(relative))
  const source = Readable.from([bytes])
  const reader = new TarReader(gzipped ? source.pipe(createGunzip()) : source)
  const entries: Read[] = []
  for (;;) {
    const entry = await reader.next()
    if (entry === null) break
    const chunks: Buffer[] = []
    for await (const chunk of reader.data()) chunks.push(chunk)
    entries.push({ ...entry, text: Buffer.concat(chunks).toString('utf8') })
  }
  return entries
}

test('a tar is read entry by entry, with its modes and sizes', {
  skip: !have('archives/tree.tar')
}, async () => {
  const entries = await readArchive('archives/tree.tar', false)
  const byName = new Map(entries.map((entry) => [entry.name, entry]))

  assert.equal(byName.get('tree/')?.type, '5')
  assert.equal(byName.get('tree/notes.md')?.text.startsWith('# Archive contents'), true)
  assert.equal(byName.get('tree/binary.bin')?.size, 256)
  assert.equal(byName.get('tree/binary.bin')?.text.length, 256)
  assert.equal(byName.get('tree/empty-folder/')?.type, '5')
  // The mode travels exactly: the generator packs a tree it chmodded to 0644,
  // so a reader that guessed, or a writer that flattened it, would show up.
  assert.equal((byName.get('tree/notes.md')?.mode ?? 0) & 0o777, 0o644)
})

test('a long path arrives through the GNU L header intact', {
  skip: !have('archives/tree.tar')
}, async () => {
  const entries = await readArchive('archives/tree.tar', false)
  const long = entries.filter((entry) => entry.type === '0' && entry.name.length > 100)

  assert.equal(long.length, 1)
  assert.equal(long[0]?.name.endsWith('nested-directory-with-a-rather-long-name/file.txt'), true)
})

test('a symlink is a symlink, and a broken one is still one', {
  skip: !have('archives/symlinks.tar.gz')
}, async () => {
  const entries = await readArchive('archives/symlinks.tar.gz', true)
  const byName = new Map(entries.map((entry) => [entry.name, entry]))

  assert.equal(byName.get('links/link-to-file')?.type, '2')
  assert.equal(byName.get('links/link-to-file')?.linkname, '../real.txt')
  assert.equal(byName.get('links/link-to-folder')?.linkname, 'folder')
  assert.equal(byName.get('links/link-broken')?.linkname, '../nowhere-at-all')
})

test('a hostile entry keeps its path — the reader does not sanitize it', {
  skip: !have('archives/hostile.tar.gz')
}, async () => {
  const entries = await readArchive('archives/hostile.tar.gz', true)

  assert.equal(
    entries.some((entry) => entry.name === '../escape-one-level.txt'),
    true
  )
  assert.equal(entries.some((entry) => entry.name === 'fine.txt'), true)
})
