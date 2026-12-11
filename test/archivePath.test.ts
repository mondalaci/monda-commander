import assert from 'node:assert/strict'
import test from 'node:test'
import {
  archiveDisplay,
  defaultArchiveName,
  defaultExtractDir,
  formatForName,
  isEnterableArchiveName,
  joinArchivePath,
  splitArchivePath,
  withArchiveExtension
} from '../src/shared/archive'

test('an archive location is one string, and comes back apart', () => {
  const location = joinArchivePath('/home/laci/pkg.zip', '/docs/./notes.md')

  assert.deepEqual(splitArchivePath(location), {
    archive: '/home/laci/pkg.zip',
    inner: 'docs/notes.md'
  })
  assert.equal(location.includes('docs/notes.md'), true)
  assert.equal(splitArchivePath('/home/laci/pkg.zip'), null)
})

test('an archive title names the file, its folder and the entry path', () => {
  const shown = archiveDisplay(joinArchivePath('/a/b/pkg.tar.gz', 'docs/notes.md'))

  assert.equal(shown?.name, 'pkg.tar.gz')
  assert.equal(shown?.dir, '/a/b')
  assert.equal(shown?.inner, 'docs/notes.md')
})

test('what can be entered is the backend’s list, not the icon table’s', () => {
  assert.equal(isEnterableArchiveName('tree.tar.gz'), true)
  assert.equal(isEnterableArchiveName('named-like-an-archive.zip'), true)
  assert.equal(isEnterableArchiveName('README'), false)
  assert.equal(isEnterableArchiveName('photo.jpg'), false)
})

test('an archive extracts beside itself, named after it', () => {
  assert.equal(defaultExtractDir('/a/pkg.zip'), '/a/pkg')
  assert.equal(defaultExtractDir('/a/pkg.tar.gz'), '/a/pkg')
  assert.equal(defaultExtractDir('/a/pkg.tar.bz2'), '/a/pkg')
  assert.equal(defaultExtractDir('/a/no-extension'), '/a/no-extension')
  assert.equal(defaultExtractDir('relative.zip'), 'relative')
})

test('the format follows the name, in both spellings', () => {
  assert.equal(formatForName('download.zip'), 'zip')
  assert.equal(formatForName('download.7z'), '7z')
  assert.equal(formatForName('download.tgz'), 'tar.gz')
  assert.equal(formatForName('download.TAR.XZ'), 'tar.xz')
  assert.equal(formatForName('download.data'), null)
})

test('choosing a format swaps an archive extension rather than appending', () => {
  assert.equal(withArchiveExtension('a.zip', '7z'), 'a.7z')
  assert.equal(withArchiveExtension('a.tar.gz', 'tar'), 'a.tar')
  assert.equal(withArchiveExtension('backup.data', 'zip'), 'backup.data.zip')
})

test('the proposed name is the entry’s, or the folder’s for a set', () => {
  assert.equal(defaultArchiveName('/home/laci', ['/home/laci/report.pdf']), 'report.zip')
  assert.equal(defaultArchiveName('/home/laci/downloads', ['a.txt', 'b.txt']), 'downloads.zip')
  // An archive is never one of the files it would hold.
  assert.equal(defaultArchiveName('/home/laci', ['/home/laci/report.zip']), 'report.zip.zip')
})
