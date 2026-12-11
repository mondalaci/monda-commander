/**
 * The fixture tree, as the tests see it.
 *
 * `npm run testdir` builds it; a checkout without it is still a checkout worth
 * typechecking, so every test that needs a file asks `have()` and skips itself
 * when the answer is no. That is what lets `npm test` run on a CI machine with no
 * ffmpeg, no 7z and no FreeCAD, while the full suite runs where the tree exists.
 */
import fs from 'node:fs'
import path from 'node:path'

export const TREE = path.resolve(import.meta.dirname, '..', '..', 'test-tree')

/** An absolute path inside the tree. */
export function fixture(relative: string): string {
  return path.join(TREE, ...relative.split('/'))
}

/** Whether the tree holds something — the guard for a test that needs a file. */
export function have(relative: string): boolean {
  return fs.existsSync(fixture(relative))
}

/** Whether the tree was generated at all (as opposed to checked out). */
export function haveTree(): boolean {
  return fs.existsSync(path.join(TREE, '.make-test-dir'))
}
