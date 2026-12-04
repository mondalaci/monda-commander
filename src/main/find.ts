import { constants as fsConstants, promises as fs } from 'node:fs'
import * as path from 'node:path'
import { FIND_RESULT_LIMIT } from '@shared/find'
import { compileMask } from '@shared/selectMask'
import type { FindHit, FindOptions, FindOutcome, FindProgress } from '@shared/types'
import { readEntry } from './entry'

/**
 * The host-side Find file walk for a local target: the same algorithm the relay
 * runs on a remote host, so a search is one answer from the machine the tree is
 * on rather than a listing per directory over the bridge.
 *
 * The walk reads entries through `readEntry`, so a found row means what a listed
 * row means — a symlink follows its target for the kind and size, while the link
 * itself stays marked — and a symlinked directory is matched but never descended.
 * The hide mode is deliberately not applied: a search asks what exists, not what
 * a listing leaves out.
 */

/** How many matches travel to the renderer in one batch. */
const BATCH_HITS = 200

/** How long a batch may wait for more hits before it is sent anyway. */
const BATCH_MS = 100

/**
 * How often a running walk tells the window how far it has got. A search is an
 * open-ended walk — there is no total to divide by — so the report is a rate and
 * a place, and about once a frame keeps the counters and the folder being walked
 * moving as smoothly as anything else on screen. A report is a few numbers and a
 * path; the walk pays a clock read per entry to decide whether this one is due.
 * Main and the relay use the same interval (see `findProgressMS` in
 * relay/find.go).
 */
export const FIND_PROGRESS_MS = 16

/** The viewer's ceiling, so a content search reads what a file can be viewed as. */
const MAX_FIND_BYTES = 8 * 1024 * 1024

export interface FindRun {
  /** Settles when the walk ends, or is stopped. */
  done: Promise<FindOutcome>
  /** Ask the walk to stop at its next entry. */
  cancel(): void
}

function looksBinary(data: Buffer): boolean {
  const limit = Math.min(data.length, 8000)
  for (let i = 0; i < limit; i += 1) {
    if (data[i] === 0) return true
  }
  return false
}

/** A regular text file's contents, or null for a binary/non-regular/unreadable one. */
async function readText(target: string): Promise<string | null> {
  let handle
  try {
    // O_NONBLOCK keeps a FIFO from blocking the walk before the stat below can
    // refuse it; a regular file reads as it always does.
    handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile()) return null
    const length = Math.min(info.size, MAX_FIND_BYTES)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    const data = buffer.subarray(0, bytesRead)
    if (looksBinary(data)) return null
    return data.toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * The matcher a search runs over every name: the pane's own `compileMask` when
 * the name is a shell pattern, a plain substring otherwise, and no filter at all
 * for an empty mask.
 */
function nameMatcher(options: FindOptions): (name: string) => boolean {
  if (options.patterns) {
    return compileMask(options.mask === '' ? '*' : options.mask, options.caseSensitive)
  }
  if (options.mask === '') return () => true
  const wanted = options.caseSensitive ? options.mask : options.mask.toLowerCase()
  return (name) => (options.caseSensitive ? name : name.toLowerCase()).includes(wanted)
}

export function startFind(
  options: FindOptions,
  onHits: (hits: FindHit[], found: number) => void,
  onProgress: (progress: Omit<FindProgress, 'id'>) => void
): FindRun {
  let cancelled = false
  const matches = nameMatcher(options)
  const searchingContent = options.content !== ''
  const needle = options.caseSensitive ? options.content : options.content.toLowerCase()

  let batch: FindHit[] = []
  let lastFlush = performance.now()
  let found = 0
  let dirs = 0
  let files = 0
  let limitReached = false
  let current = ''
  let lastReport = 0

  function flush(force = false): void {
    if (batch.length === 0) return
    const now = performance.now()
    if (!force && batch.length < BATCH_HITS && now - lastFlush < BATCH_MS) return
    const sent = batch
    batch = []
    lastFlush = now
    onHits(sent, found)
  }

  /**
   * Say where the walk is, at most once per `FIND_PROGRESS_MS`. The counters are
   * exact at the moment of the report; a report is forced at the start so a
   * reader has a place to show before the first directory has been listed.
   */
  function report(force = false): void {
    const now = performance.now()
    if (!force && now - lastReport < FIND_PROGRESS_MS) return
    lastReport = now
    onProgress({ dirs, files, found, current })
  }

  const done = (async (): Promise<FindOutcome> => {
    const start = path.resolve(options.start)
    if (options.start === '') {
      throw Object.assign(new Error('No directory to search in'), { code: 'EINVAL' })
    }

    const stack: string[] = [start]
    let root = true
    current = start
    report(true)

    while (stack.length > 0 && !limitReached) {
      if (cancelled) break
      const dir = stack.pop() as string
      current = dir

      let dirents
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (root) throw error
        continue
      }
      root = false
      dirs += 1
      report()

      dirents.sort((a, b) => a.name.localeCompare(b.name))
      // A directory's entries are stat'd together, as a listing's are: one
      // lstat after another leaves the fs thread pool idle while each one waits.
      // Each one counts itself as its metadata arrives and asks for a report,
      // so a directory of many entries shows the counters climbing while the
      // batch is still settling instead of standing still until the last stat.
      const settled = await Promise.allSettled(
        dirents.map((dirent) =>
          readEntry(dir, dirent.name).then((entry) => {
            if (entry.kind !== 'directory') files += 1
            report()
            return entry
          })
        )
      )
      const children: string[] = []
      for (const item of settled) {
        if (cancelled || limitReached) break
        if (item.status !== 'fulfilled') continue
        const entry = item.value
        // A content search reads one file after another here, so the clock is
        // asked again between them; with name-only matches the reports above are
        // already carrying the counters.
        report()

        if (entry.kind === 'directory') {
          // A symlinked directory is a match like any other, but not a road the
          // walk takes: it may lead back into the tree it just came from.
          if (options.recursive && !entry.isSymlink) children.push(entry.path)
          if (!searchingContent && matches(entry.name)) {
            found += 1
            batch.push({ entry, dir })
            if (found >= FIND_RESULT_LIMIT) limitReached = true
            flush()
          }
          continue
        }

        if (!matches(entry.name)) continue

        if (searchingContent) {
          // Only a regular file has text to hold; a FIFO, a socket or a broken
          // link is skipped rather than opened.
          if (entry.kind !== 'file') continue
          const text = await readText(entry.path)
          if (cancelled) break
          if (text === null) continue
          const haystack = options.caseSensitive ? text : text.toLowerCase()
          if (!haystack.includes(needle)) continue
        }

        found += 1
        batch.push({ entry, dir })
        if (found >= FIND_RESULT_LIMIT) limitReached = true
        flush()
      }

      // Pushed in reverse so the stack (which pops from the end) visits the
      // directory's children in name order.
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i]
        if (child !== undefined) stack.push(child)
      }
      flush()
    }

    flush(true)
    report(true)
    return {
      found,
      dirs,
      files,
      stopped: cancelled,
      limit: limitReached
    }
  })()

  return {
    done,
    cancel(): void {
      cancelled = true
    }
  }
}
