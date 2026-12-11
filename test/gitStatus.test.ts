import assert from 'node:assert/strict'
import test from 'node:test'
import { parseStatus } from '../src/main/gitStatus'

const PORCELAIN = [
  '# branch.oid 91e11ba889f24b40a9e116f9f1fa3d0085da1d15',
  '# branch.head main',
  '# branch.upstream origin/main',
  '# branch.ab +2 -1',
  '1 .M N... 100644 100644 100644 aaa bbb a.txt',
  '1 MM N... 100644 100644 100644 aaa bbb b.txt',
  '1 .D N... 100644 100644 000000 aaa aaa c.txt',
  '2 R. N... 100644 100644 100644 aaa bbb R100 d-renamed.txt',
  'd.txt',
  'u UU N... 100644 100644 100644 100644 aaa bbb ccc shared.txt',
  '? new.txt',
  '? newdir/',
  '! ignored.log'
].join('\0')

test('the porcelain reader names the branch, its drift and every record', () => {
  const status = parseStatus(PORCELAIN, '/work')

  assert.equal(status.branch, 'main')
  assert.equal(status.detached, false)
  assert.equal(status.upstream, 'origin/main')
  assert.deepEqual([status.ahead, status.behind], [2, 1])
  assert.deepEqual(
    status.files.map((file) => [file.path, file.index, file.worktree, file.from]),
    [
      ['a.txt', '.', 'M', null],
      ['b.txt', 'M', 'M', null],
      ['c.txt', '.', 'D', null],
      ['d-renamed.txt', 'R', '.', 'd.txt'],
      ['shared.txt', 'U', 'U', null],
      ['new.txt', '?', '?', null],
      ['newdir/', '?', '?', null]
    ]
  )
})

test('a detached HEAD says so rather than naming a branch', () => {
  const status = parseStatus('# branch.head (detached)\0# branch.oid 41854f1e', '/work')

  assert.equal(status.detached, true)
  assert.equal(status.branch, null)
  assert.equal(status.oid, '41854f1e')
})

test('a repository with no commits has no oid', () => {
  const status = parseStatus('# branch.oid (initial)', '/work')

  assert.equal(status.oid, null)
  assert.deepEqual(status.files, [])
})

test('an ignored path is not a change', () => {
  const status = parseStatus('! ignore.log\0# branch.head main', '/work')

  assert.deepEqual(status.files, [])
})
