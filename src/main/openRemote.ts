import { createHash } from 'node:crypto'
import { rmSync, writeSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { app, shell } from 'electron'
import { hasExecutableBit, isDesktopEntry, isProgramName } from '@shared/program'
import { targetRegistry } from './relay/registry'
import { remoteBaseName, safeTargetSegment, shortenName } from './remotePath'

/**
 * Opening a file on a target that has no local desktop is a copy in main.
 *
 * The relay cannot hand a file to *this* machine's applications, and the target's
 * own desktop is not where the user is looking (an ssh session usually has none
 * at all). So the bytes come back over the same authenticated connection the
 * panes and the shell already use, they are written to a session-local copy, and
 * `shell.openPath` hands that copy to the system's default application.
 *
 * The copy is temporary and read-only: it is not a way to edit a remote file
 * (F4 is), and it must not look like one. It lives under the app's temp root,
 * which is wiped on startup and on quit. The size ceiling keeps one keystroke
 * from pulling gigabytes over a wan link; anything larger is a deliberate copy.
 */

/** The most one open will pull over the link. */
const OPEN_COPY_MAX = 64 * 1024 * 1024

/** The temp tree every open copy lives under, and what a cleanup removes. */
const OPEN_ROOT = 'monda-commander-open'

export type OpenCopyProgress = (loaded: number, total: number) => void

/** Where the copies live. The whole tree is the app's to throw away. */
function openCopyRoot(): string {
  return path.join(app.getPath('temp'), OPEN_ROOT)
}

/** Remove every copy left by this or an earlier run. Called on start and on quit. */
export function clearOpenCopies(): void {
  try {
    rmSync(openCopyRoot(), { recursive: true, force: true })
  } catch {
    // A copy an external application still holds open can refuse to go (on
    // Windows in particular); the next start tries again.
  }
}

/** How often the app is told about a copy's bytes while it runs: once per frame. */
const PROGRESS_REPORT_MS = 1000 / 60

/**
 * Fetch `remotePath` from the target behind `targetId` and open the copy with the
 * system's default application. Answers the same way `fs:open` does: an empty
 * string is success, anything else is what the pane's notice should say.
 */
export async function openRemoteCopy(
  targetId: string,
  remotePath: string,
  onProgress?: OpenCopyProgress
): Promise<string> {
  const name = remoteBaseName(remotePath)

  let stat: Awaited<ReturnType<typeof targetRegistry.request>>
  try {
    stat = await targetRegistry.request(targetId, 'fs:stat', { path: remotePath, follow: true })
  } catch (error) {
    return reasonOf(error)
  }
  if (!stat.ok) return stat.error?.message ?? 'The file could not be read'

  const info = (stat.data ?? {}) as { kind?: unknown; size?: unknown; mode?: unknown }
  if (info.kind !== 'file') return `${name} is not a regular file`

  // A listing follows a link, so this is the target's mode: a symlink to an
  // executable is refused exactly as the executable itself is.
  const mode = typeof info.mode === 'number' ? info.mode : 0
  if (isDesktopEntry(name) || isProgramName(name) || hasExecutableBit(mode)) {
    return `${name} is a program; copy it here first (F5) to open it`
  }

  const size = typeof info.size === 'number' ? info.size : 0
  if (size > OPEN_COPY_MAX) {
    return `${name} is ${sizeLabel(size)}; copy it here first (F5) to open it`
  }

  const root = openCopyRoot()
  const targetDir = path.join(root, safeTargetSegment(targetId))
  const key = createHash('sha1').update(`${targetId}\0${remotePath}`).digest('hex').slice(0, 12)
  let dir: string
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    // The root sits in the system's temp directory, which is writable by
    // everyone: make sure the names are real directories of ours and not
    // symlinks someone planted to have the copy written somewhere else.
    if (!(await isRealDirectory(root))) return 'Could not prepare a place for the copy'
    await chmod(root, 0o700)
    await mkdir(targetDir, { recursive: true, mode: 0o700 })
    if (!(await isRealDirectory(targetDir))) return 'Could not prepare a place for the copy'
    // `recursive` does not fix an existing directory's mode, and a copy from a
    // host must not be readable by another local user.
    await chmod(targetDir, 0o700)
    dir = await mkdtemp(path.join(targetDir, `${key}-`))
  } catch (error) {
    return reasonOf(error)
  }

  const part = path.join(dir, 'open.part')
  const final = path.join(dir, shortenName(name))

  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(part, 'wx', 0o600)
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    return reasonOf(error)
  }

  try {
    // One request and a continuous stream of small frames: the host pushes as it
    // reads, so the bar gets a step per frame rather than one per round trip.
    const copy = { loaded: 0, failure: null as Error | null, lastReport: 0 }
    onProgress?.(0, size)
    copy.lastReport = Date.now()
    const answer = await targetRegistry.requestStream(
      targetId,
      'fs:readStream',
      { path: remotePath, offset: 0, length: OPEN_COPY_MAX },
      (chunk) => {
        if (copy.failure !== null) return
        // The relay refuses a file that was already too large, but it may grow
        // while it streams; never write past what the ceiling promised.
        if (copy.loaded + chunk.length > OPEN_COPY_MAX) {
          copy.failure = new Error(
            `${name} grew past the ${sizeLabel(OPEN_COPY_MAX)} limit; copy it here first (F5) to open it`
          )
          return
        }
        try {
          writeSync(handle.fd, chunk, 0, chunk.length, copy.loaded)
        } catch (error) {
          copy.failure = error instanceof Error ? error : new Error('The copy could not be written')
          return
        }
        copy.loaded += chunk.length
        // The stream reports each read; the UI is told often enough to move,
        // not once per 32 KiB frame. The frame that finishes the file always
        // reports, so the bar can reach its end.
        const now = Date.now()
        if ((size > 0 && copy.loaded >= size) || now - copy.lastReport >= PROGRESS_REPORT_MS) {
          copy.lastReport = now
          onProgress?.(copy.loaded, size > 0 ? size : copy.loaded)
        }
      }
    )
    if (copy.failure !== null) throw copy.failure
    if (!answer.ok) throw new Error(answer.error?.message ?? 'The file could not be read')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
    return reasonOf(error)
  }

  try {
    await handle.close()
    // Read-only, because the copy disappears with the session: an editor that
    // saved into it would lose the work without a trace, while a read-only file
    // says so up front.
    await chmod(part, 0o400)
    await rename(part, final)
    return shell.openPath(final)
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
    return reasonOf(error)
  }
}

/** Whether `target` is a directory and not a link to one. */
async function isRealDirectory(target: string): Promise<boolean> {
  try {
    const info = await lstat(target)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

/** A size the notice can read, without importing the renderer's formatter. */
function sizeLabel(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(decimals)} ${units[unit]}`
}

/** A relay or filesystem failure, in the words the pane can show. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : 'The file could not be opened'
}
