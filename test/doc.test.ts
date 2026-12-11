import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { fixture, have } from './tools/tree'
import { docFormatFor, isDocName, resolveDocRef, splitFrontMatter } from '../src/shared/doc'

const read = (relative: string) => fs.readFileSync(fixture(relative), 'utf8')

test('a document is markdown, mermaid, or neither', () => {
  assert.equal(docFormatFor('notes.md'), 'markdown')
  assert.equal(docFormatFor('notes.markdown'), 'markdown')
  assert.equal(docFormatFor('diagram.mmd'), 'mermaid')
  assert.equal(docFormatFor('notes.txt'), null)
  assert.equal(isDocName('notes.md'), true)
  assert.equal(isDocName('code/example.js'), false)
})

test('YAML front matter is split off, and the date stays a string', {
  skip: !have('docs/front-matter.md')
}, () => {
  const front = splitFrontMatter(read('docs/front-matter.md'))

  assert.equal(front?.format, 'yaml')
  assert.equal(front?.source.includes('title: Front matter'), true)
  assert.equal(front?.source.includes('date: 2026-01-02'), true)
  assert.equal(front?.body.trimStart().startsWith('# The prose starts here'), true)
})

test('a TOML block is its own kind, and is not parsed as YAML', {
  skip: !have('docs/front-matter-toml.md')
}, () => {
  const front = splitFrontMatter(read('docs/front-matter-toml.md'))

  assert.equal(front?.format, 'toml')
  assert.equal(front?.source.includes('title = "TOML front matter"'), true)
})

test('a document that starts with a heading has no front matter', {
  skip: !have('docs/kitchen-sink.md')
}, () => {
  assert.equal(splitFrontMatter(read('docs/kitchen-sink.md')), null)
})

test('an unterminated block is not a block', () => {
  assert.equal(splitFrontMatter('---\ntitle: x\n'), null)
  assert.equal(splitFrontMatter('no fences at all'), null)
})

test('a relative reference resolves against the document it is written in', {
  skip: !have('docs/links-and-images.md')
}, () => {
  const document = fixture('docs/links-and-images.md')

  assert.equal(resolveDocRef(document, './sibling.md'), fixture('docs/sibling.md'))
  assert.equal(resolveDocRef(document, '../README.md'), fixture('README.md'))
  assert.equal(resolveDocRef(document, 'img/relative.png'), fixture('docs/img/relative.png'))
  assert.equal(resolveDocRef(document, '#links-and-pictures'), null)
  assert.equal(resolveDocRef(document, 'https://example.com/'), null)
  assert.equal(resolveDocRef(document, 'mailto:a@example.com'), null)
})

test('a link the document writes is a file the tree really has', {
  skip: !have('docs/links-and-images.md')
}, () => {
  const document = fixture('docs/links-and-images.md')
  const target = resolveDocRef(document, './sibling.md')

  assert.notEqual(target, null)
  assert.equal(fs.existsSync(target ?? ''), true)
  // And the picture beside it, which the display reads through the target.
  assert.equal(fs.existsSync(fixture('docs/img/relative.png')), true)
})
