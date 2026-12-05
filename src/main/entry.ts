import { promises as fs, type Stats } from 'node:fs'
import * as path from 'node:path'
import { identityOf } from './identity'
import type { DirEntry, EntryKind } from '@shared/types'

/**
 * One entry of a directory, read the way every listing in the app reads it: a
 * symlink follows its target for the kind, the size, the mode, the owner and the
 * timestamps — the row shows the file the link leads to — while the link itself
 * stays marked. It is here rather than in the listing handler because the Find
 * file walk reads entries too, and a second reader with a different idea of a
 * symlink would make a found row mean something else.
 */
export function kindFromStats(stats: Stats): EntryKind {
  if (stats.isDirectory()) return 'directory'
  if (stats.isFile()) return 'file'
  if (stats.isSymbolicLink()) return 'symlink'
  if (stats.isSocket()) return 'socket'
  if (stats.isFIFO()) return 'fifo'
  if (stats.isCharacterDevice() || stats.isBlockDevice()) return 'device'
  return 'unknown'
}

export async function readEntry(dir: string, name: string): Promise<DirEntry> {
  const full = path.join(dir, name)

  let stats: Stats
  let isSymlink = false
  try {
    stats = await fs.lstat(full)
    isSymlink = stats.isSymbolicLink()
    if (isSymlink) stats = await fs.stat(full)
  } catch {
    stats = await fs.lstat(full)
  }

  let symlinkTarget: string | null = null
  if (isSymlink) {
    try {
      symlinkTarget = await fs.readlink(full)
    } catch {
      symlinkTarget = null
    }
  }

  return {
    name,
    path: full,
    kind: kindFromStats(stats),
    isSymlink,
    symlinkTarget,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    atimeMs: stats.atimeMs,
    ctimeMs: stats.ctimeMs,
    links: stats.nlink,
    mode: stats.mode,
    // A symlink is followed above, exactly as its size and mode are, so the two
    // names are the target's — the file the row really shows.
    ...identityOf(stats)
  }
}
