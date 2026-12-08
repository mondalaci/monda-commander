import { constants as fsConstants, createReadStream, createWriteStream, promises as fs, type Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import * as os from 'node:os'
import * as path from 'node:path'
import { ipcMain, nativeImage, shell, type WebContents } from 'electron'
import {
  archiveExtension,
  COMPRESS_FORMATS,
  isArchivePath,
  splitArchivePath,
  withArchiveExtension
} from '@shared/archive'
import { destinationPattern, patternedName } from '@shared/destination'
import { HIDE_MARKER } from '@shared/hide'
import { MEASURE_FOUND_MAX } from '@shared/transfer'
import { imageMimeFor } from '@shared/image'
import { readEntry } from '../entry'
import { IS_MAC, IS_WINDOWS, READ_OPEN_FLAGS } from '../platform'
import {
  copyCrossTree,
  createLimiter,
  CROSS_CONCURRENCY,
  crossError,
  endpointFor,
  extractTarStream,
  targetIsRelay,
  type AskCrossConflict,
  type CrossHooks,
  type EndpointStats,
  type TransferEndpoint
} from '../crossTransfer'
import { planLocalCopy, streamLocalTree } from '../localPack'
import { compressArchive, type CompressHooks } from '../compress'
import { targetRegistry } from '../relay/registry'
import { TarReader } from '../tar'
import { startFind, type FindRun } from '../find'
import { readImageSize } from '../imageSize'
import { statusFor as gitStatusFor } from './git'
import {
  archiveDirSize,
  canArchive,
  extractArchive,
  listArchive,
  planExtraction,
  readArchiveEntry,
  type ExtractHooks
} from '../archive'
import type {
  ConflictChoice,
  ConflictKind,
  CopyFailure,
  CopyOutcome,
  DeleteFailure,
  DeleteOutcome,
  DirEntry,
  DirListing,
  ListingEntries,
  DirSize,
  DiskUsage,
  FileContent,
  FsError,
  FindOptions,
  FindOutcome,
  HideOutcome,
  ImagePreview,
  MountUsage,
  PixelSize,
  MoveFailure,
  MoveOutcome,
  MeasureFound,
  MeasureTally,
  Result,
  TransferFileProgress,
  TransferFileStart
} from '@shared/types'

function toFsError(error: unknown): { code: string; message: string } {
  const err = error as NodeJS.ErrnoException
  return {
    code: err.code ?? 'EUNKNOWN',
    message: err.message || 'Unknown filesystem error'
  }
}

/**
 * A copy or move this window is running, so a stop can reach it: `cancelled` is
 * what the copy loop reads between entries, and the controller is what interrupts
 * the file being streamed mid-chunk. A collision is held here too — main cannot
 * go on until the renderer has said what to do — and `decisions` remembers an
 * "overwrite all"/"skip all" for the rest of the transfer.
 */
interface TransferControl {
  cancelled: boolean
  controller: AbortController
  /** The entry being written, for the dialog's label. */
  current: string | null
  /** What to do with every later collision of a kind, from an "… all" answer. */
  decisions: { file: 'overwrite' | 'skip' | null; directory: 'overwrite' | 'skip' | null }
  /** Collisions waiting on the renderer, keyed by the request id its answer names. */
  conflicts: Map<string, { kind: ConflictKind; resolve: (choice: ConflictChoice) => void }>
}

function newTransferControl(): TransferControl {
  return {
    cancelled: false,
    controller: new AbortController(),
    current: null,
    decisions: { file: null, directory: null },
    conflicts: new Map()
  }
}

/** Active transfers per webContents, keyed by the id the caller named. */
const transfers = new Map<number, Map<string, TransferControl>>()

function registerTransfer(owner: number, id: string, control: TransferControl): void {
  let map = transfers.get(owner)
  if (!map) {
    map = new Map()
    transfers.set(owner, map)
  }
  map.set(id, control)
}

function releaseTransfer(owner: number, id: string): void {
  const map = transfers.get(owner)
  if (!map) return
  map.delete(id)
  if (map.size === 0) transfers.delete(owner)
}

/**
 * How often a running transfer reports its byte count: once per frame. The dialog
 * draws a report on the next paint, so a slower throttle reads as stepping; the
 * first and the last are always sent, and the row fills paint at this rate rather
 * than smoothing behind it.
 */
const TRANSFER_REPORT_MS = 1000 / 60

/**
 * How many file starts one report carries. A report is throttled, and a fast walk
 * starts far more files between two of them than a log can show; the newest are
 * the ones worth showing, so the oldest are dropped.
 */
const TRANSFER_STARTED_MAX = 200

/** Record a file a transfer has just started, for the report's per-file log. */
function noteFileStart(queue: TransferFileStart[], name: string, total: number): void {
  queue.push({ name, total })
  if (queue.length > TRANSFER_STARTED_MAX) {
    queue.splice(0, queue.length - TRANSFER_STARTED_MAX)
  }
}

function abortError(): NodeJS.ErrnoException {
  const error = new Error('Transfer cancelled') as NodeJS.ErrnoException
  error.code = 'EABORTED'
  return error
}

/**
 * What a running copy reports back as it goes: the bytes read, the file about to
 * be written (so the dialog can name what is on screen now), and a file finished
 * (so it can count how many of the whole job are done).
 */
interface CopyHooks {
  bytes(count: number): void
  file(path: string, size: number): void
  fileDone(): void
  /** An entry was left alone at a collision. */
  skipped(): void
}

/** The size of a copy: the bytes it will write and the regular files it holds. */
interface CopyMeasure {
  bytes: number
  files: number
}

/**
 * What copying `target` will write: a file's size, a tree's sum, and nothing for a
 * link (copied as the link it is) or a special file. `files` counts the regular
 * files, so a transfer can say "12 of 340". Read before the copy so the bar is
 * determinate; an entry that cannot be read contributes nothing and is left to
 * fail, or be skipped, in the copy itself. `tally`, `onCounted` and `found` are the
 * walk's own running count and the files it has found since the last report, which
 * a transfer sends while it waits for the total.
 */
async function measureCopy(
  target: string,
  control?: TransferControl,
  tally?: MeasureTally,
  onCounted?: () => void,
  found?: MeasureFound[],
  root = target
): Promise<CopyMeasure> {
  if (control?.cancelled) throw abortError()

  let stats: Stats
  try {
    stats = await fs.lstat(target)
  } catch {
    return { bytes: 0, files: 0 }
  }
  if (stats.isSymbolicLink()) return { bytes: 0, files: 0 }
  if (stats.isFile()) {
    if (tally) {
      tally.files += 1
      tally.bytes += stats.size
      if (found) {
        found.push({ name: copyCurrent(root, target), size: stats.size })
        if (found.length > MEASURE_FOUND_MAX) {
          found.splice(0, found.length - MEASURE_FOUND_MAX)
        }
      }
      onCounted?.()
    }
    return { bytes: stats.size, files: 1 }
  }
  if (!stats.isDirectory()) return { bytes: 0, files: 0 }

  if (tally) {
    tally.directories += 1
    onCounted?.()
  }

  let bytes = 0
  let files = 0
  let names: string[]
  try {
    names = await fs.readdir(target)
  } catch {
    return { bytes, files }
  }
  for (const name of names) {
    const measured = await measureCopy(
      path.join(target, name),
      control,
      tally,
      onCounted,
      found,
      root
    )
    bytes += measured.bytes
    files += measured.files
  }
  return { bytes, files }
}

/**
 * A transfer's weighing walk as main reports it. One tally accumulates across the
 * transfer's sources; `count` throttles the event the dialog's Measuring design
 * reads, and is the callback `measureCopy` calls as it finds things.
 */
function measureReporter(
  sender: WebContents,
  transferId: string
): { tally: MeasureTally; found: MeasureFound[]; count: () => void } {
  const tally: MeasureTally = { directories: 0, files: 0, bytes: 0 }
  const found: MeasureFound[] = []
  let last = 0
  const count = (): void => {
    if (!transferId || sender.isDestroyed()) return
    const now = Date.now()
    if (now - last < TRANSFER_REPORT_MS) return
    last = now
    sender.send('fs:measure-progress', { id: transferId, ...tally, found: found.splice(0) })
  }
  return { tally, found, count }
}

/** Whether a path is taken, without saying what by. */
async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target)
    return true
  } catch {
    return false
  }
}

/** The filesystem a path sits on — the `dev` of its stat — or null if unreadable. */
async function deviceOf(target: string): Promise<number | null> {
  try {
    return (await fs.lstat(target)).dev
  } catch {
    return null
  }
}

/** The name a report shows for a file being written: the entry being copied, and
 * the path under it, so a folder names the file inside rather than only itself —
 * `photos/img_0421.jpg`, not `photos`.
 */
function copyCurrent(root: string, file: string): string {
  if (file === root) return path.basename(root)
  return `${path.basename(root)}/${path.relative(root, file)}`
}

/**
 * Where a relative destination in the extract dialog lands. The pane's own place
 * is the archive, and its `..` row at the root leaves to the folder holding it —
 * so a relative path is read the same way: `..` is that folder, `../x` a sibling
 * of the archive, and a name that would land on or inside the archive *file*
 * (which is not a folder) is taken to mean a folder beside it.
 */
function resolveExtractDestination(archive: string, field: string): string {
  const direct = path.resolve(archive, field)
  if (direct === archive || direct.startsWith(archive + path.sep)) {
    return path.resolve(path.dirname(archive), field)
  }
  return direct
}

/** The next collision's id, named on the wire so its answer can be routed back. */
let conflictSeq = 0

/** The two sides of a collision, for the dialog that asks about it. */
async function conflictDetails(
  kind: ConflictKind,
  from: string,
  to: string
): Promise<{
  source: string
  target: string
  sourceSize: number | null
  sourceMtime: number | null
  targetSize: number | null
  targetMtime: number | null
}> {
  const sourceStats = await fs.lstat(from).catch(() => null)
  const targetStats = await fs.lstat(to).catch(() => null)
  const file = kind === 'file'
  return {
    source: from,
    target: to,
    sourceSize: file ? (sourceStats?.size ?? null) : null,
    sourceMtime: sourceStats?.mtimeMs ?? null,
    targetSize: file ? (targetStats?.size ?? null) : null,
    targetMtime: targetStats?.mtimeMs ?? null
  }
}

/** What to do about a collision: the choice the renderer answers with. */
type AskConflict = (kind: ConflictKind, from: string, to: string) => Promise<ConflictChoice>

/**
 * Ask the renderer what to do about a collision the copy has hit, and hold the
 * transfer there until it answers — the dialog in front is the only way past it.
 * A kind an "… all" answer has already decided is not asked again. A transfer
 * with no id, or a window that is gone, cannot be asked, so it skips rather than
 * clobber.
 */
async function askConflict(
  sender: WebContents,
  transferId: string,
  control: TransferControl,
  kind: ConflictKind,
  from: string,
  to: string
): Promise<ConflictChoice> {
  return askConflictWith(sender, transferId, control, kind, await conflictDetails(kind, from, to))
}

/**
 * The same question with the two sides already read — a cross-target transfer
 * asks its endpoints for the sizes and times rather than this machine's `fs`.
 */
async function askConflictWith(
  sender: WebContents,
  transferId: string,
  control: TransferControl,
  kind: ConflictKind,
  details: {
    source: string
    target: string
    sourceSize: number | null
    sourceMtime: number | null
    targetSize: number | null
    targetMtime: number | null
  }
): Promise<ConflictChoice> {
  if (control.cancelled) return 'cancel'
  const decided = control.decisions[kind]
  if (decided) return decided

  const requestId = `c${++conflictSeq}`
  return new Promise<ConflictChoice>((resolve) => {
    control.conflicts.set(requestId, { kind, resolve })
    if (!transferId || sender.isDestroyed()) {
      control.conflicts.delete(requestId)
      resolve('skip')
      return
    }
    sender.send('fs:transfer-conflict', { id: transferId, requestId, kind, ...details })
  })
}

/**
 * Copy one entry — file, directory or link — the way `fs.cp` with `recursive`
 * does, but reporting as it goes, because `fs.cp` cannot. A link is recreated
 * rather than followed; a file is streamed; a directory is made, filled and only
 * then given the source's mode, so a read-only folder does not refuse its own
 * contents.
 *
 * A name that is already taken is not a failure but a question: `ask` puts it to
 * the user, and the answer replaces the entry (`overwrite`), merges into a folder,
 * or leaves it (`skip`). Nothing is overwritten without being asked, exactly as
 * the app never clobbered silently — the difference is that now the user can say
 * yes.
 */
async function copyTree(
  from: string,
  to: string,
  hooks: CopyHooks,
  control: TransferControl,
  ask: AskConflict
): Promise<void> {
  if (control.cancelled) throw abortError()

  const stats = await fs.lstat(from)

  if (stats.isSymbolicLink()) {
    const link = await fs.readlink(from)
    try {
      await fs.symlink(link, to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const choice = await ask('file', from, to)
      if (choice === 'skip') {
        hooks.skipped()
        return
      }
      if (choice === 'cancel') throw abortError()
      await fs.rm(to, { recursive: true, force: true })
      await fs.symlink(link, to)
    }
    return
  }

  if (stats.isDirectory()) {
    try {
      await fs.mkdir(to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const choice = await ask('directory', from, to)
      if (choice === 'skip') {
        hooks.skipped()
        return
      }
      if (choice === 'cancel') throw abortError()
      // Overwrite of a folder is a merge: the one that is there stays, and the
      // source's contents are filled into it.
    }
    const names = await fs.readdir(from)
    for (const name of names) {
      await copyTree(path.join(from, name), path.join(to, name), hooks, control, ask)
    }
    await fs.chmod(to, stats.mode & 0o7777)
    return
  }

  if (stats.isFile()) {
    const write = async (): Promise<void> => {
      const source = createReadStream(from)
      // `wx` refuses to overwrite, which is what turns a taken name into the
      // question below rather than a silent clobber.
      const destination = createWriteStream(to, { flags: 'wx' })
      source.on('data', (chunk: Buffer) => hooks.bytes(chunk.length))
      await pipeline(source, destination, { signal: control.controller.signal })
    }

    hooks.file(from, stats.size)
    try {
      await write()
    } catch (error) {
      if (control.cancelled) throw abortError()
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error

      const choice = await ask('file', from, to)
      if (choice === 'skip') {
        hooks.skipped()
        return
      }
      if (choice === 'cancel') throw abortError()
      await fs.rm(to, { recursive: true, force: true })
      try {
        await write()
      } catch (retry) {
        if (control.cancelled) throw abortError()
        throw retry
      }
    }
    await fs.chmod(to, stats.mode & 0o7777)
    hooks.fileDone()
    return
  }

  const error = new Error(`"${path.basename(from)}" is not a regular file`) as NodeJS.ErrnoException
  error.code = 'ENOTSUP'
  throw error
}

/**
 * Move one entry. A rename where the two are on one filesystem; a collision is put
 * to the user first — `overwrite` clears the way, a folder's overwrite *merges*
 * into the one that is there (its own children then move in one at a time), and
 * `skip` leaves it. Where a rename cannot cross filesystems the entry is copied
 * with the same `copyTree` a copy uses, and only then is the source removed.
 */
async function moveEntry(
  from: string,
  to: string,
  hooks: CopyHooks,
  control: TransferControl,
  ask: AskConflict
): Promise<void> {
  if (control.cancelled) throw abortError()

  let target: Stats | null = null
  try {
    target = await fs.lstat(to)
  } catch {
    target = null
  }

  if (target) {
    const source = await fs.lstat(from)
    const kind: ConflictKind =
      source.isDirectory() && target.isDirectory() ? 'directory' : 'file'
    const choice = await ask(kind, from, to)
    if (choice === 'skip') {
      hooks.skipped()
      return
    }
    if (choice === 'cancel') throw abortError()
    if (kind === 'file') {
      await fs.rm(to, { recursive: true, force: true })
    } else {
      // A folder moved onto a folder merges: each child is moved into the one
      // that is there, and the emptied source folder is taken away.
      const names = await fs.readdir(from)
      for (const name of names) {
        await moveEntry(path.join(from, name), path.join(to, name), hooks, control, ask)
      }
      await fs.rmdir(from).catch(() => {})
      return
    }
  }

  try {
    await fs.rename(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
      await copyTree(from, to, hooks, control, ask)
      await fs.rm(from, { recursive: true, force: false })
    } else {
      throw error
    }
  }
}

/**
 * Remove one entry — file, directory or link — the way `fs.rm` with `recursive`
 * does, but reporting as it goes so a long delete is watchable and can be stopped.
 * A directory is emptied child by child and only then removed; a link is unlinked
 * as the link it is. Cancelling throws, so the entry is left half removed: unlike
 * a copy there is nothing to take back, and the caller reports where it stopped.
 */
async function deleteTree(
  target: string,
  hooks: CopyHooks,
  control: TransferControl
): Promise<void> {
  if (control.cancelled) throw abortError()

  const stats = await fs.lstat(target)

  if (stats.isDirectory()) {
    const names = await fs.readdir(target)
    for (const name of names) {
      await deleteTree(path.join(target, name), hooks, control)
    }
    await fs.rmdir(target)
    return
  }

  // A link (or a special file) is removed as it is: no bytes, and not one of the
  // files the transfer counted — exactly as `measureCopy` counted it.
  hooks.file(target, stats.isFile() ? stats.size : 0)
  if (control.cancelled) throw abortError()
  await fs.unlink(target)
  if (stats.isFile()) {
    hooks.bytes(stats.size)
    hooks.fileDone()
  }
}

/**
 * Copy one source through the pack stream.
/**
 * Copy one source through the pack stream. The source's host tars and gzips the
 * tree and streams it as one answer; the entries meet the destination here,
 * which is where a taken name is still a question. Only used when the source is
 * reached through a relay and the destination is this machine (`runCrossTransfer`
 * decides): a local destination writes the stream straight down, so no file is
 * a round trip.
 */
async function packInto(
  transferId: string,
  sourceTargetId: string,
  sourcePath: string,
  root: string,
  base: string,
  toEp: TransferEndpoint,
  hooks: CrossHooks,
  control: TransferControl,
  ask: AskCrossConflict
): Promise<CopyFailure[]> {
  const packId = transferId || `pack-${Date.now()}`
  const pass = new PassThrough()
  const gunzip = createGunzip()
  pass.pipe(gunzip)

  const answering = targetRegistry
    .requestStream(sourceTargetId, 'fs:pack', { path: sourcePath, root, id: packId }, (chunk) => {
      pass.write(chunk)
    })
    .then((answer) => {
      pass.end()
      if (!answer.ok) {
        const error = answer.error ?? { code: 'EUNKNOWN', message: 'The pack failed' }
        throw Object.assign(new Error(error.message), { code: error.code })
      }
      return answer
    })
    .catch((error: unknown) => {
      pass.destroy(error instanceof Error ? error : new Error(String(error)))
      throw error
    })
  void answering.catch(() => undefined)

  try {
    await extractTarStream(
      new TarReader(gunzip),
      base,
      toEp,
      hooks,
      control,
      ask,
      // The dialog names the file as it is on the source: the archive is rooted
      // at the name the tree takes at the destination, and the rest of the name
      // is the same path under the source.
      (archiveName) => {
        if (archiveName === root) return sourcePath
        const inner = archiveName.startsWith(`${root}/`)
          ? archiveName.slice(root.length + 1)
          : archiveName
        return path.posix.join(sourcePath, inner)
      }
    )

    // The response that closes the stream names the entries the host could not
    // read; they are this transfer's failures, reported like any other.
    const answer = await answering
    const data = (answer.data ?? {}) as { failed?: { path?: unknown; error?: unknown }[] }
    const failures: CopyFailure[] = []
    for (const entry of data.failed ?? []) {
      if (typeof entry.path !== 'string' || entry.path === '') continue
      const detail = (entry.error ?? {}) as { code?: unknown; message?: unknown }
      failures.push({
        path: entry.path,
        error: {
          code: typeof detail.code === 'string' ? detail.code : 'EUNKNOWN',
          message: typeof detail.message === 'string' ? detail.message : 'Could not be read'
        }
      })
    }
    return failures
  } finally {
    // A stopped copy must not leave the host reading a stream nobody wants: the
    // pipe is destroyed here and the pack is told to stop where it is.
    if (control.cancelled) {
      void targetRegistry
        .request(sourceTargetId, 'fs:packCancel', { id: packId })
        .catch(() => undefined)
    }
    pass.destroy()
  }
}

/**
 * A copy or move between two targets: a local pane and one on a host, or two
 * hosts. Neither end sees the other's filesystem, so the app is the bridge — it
 * reads the source in chunks through its own endpoint and writes them to the
 * destination's, and the transfer's progress, collisions and take-backs are the
 * same the same-host copy reports (`fs:transfer-progress`,
 * `fs:transfer-conflict`, `fs:transfer-cancel`).
 *
 * A move here is a copy that then removes what it copied. It is the only
 * meaning a move can have across two filesystems that have no rename between
 * them, and the source is left alone for any entry that was skipped at a
 * collision or failed — so nothing is lost to a question that was answered
 * "skip" or to a link that broke.
 */
async function runCrossTransfer(
  sender: WebContents,
  transferId: string,
  sourceTargetId: string,
  sources: string[],
  destTargetId: string,
  destination: string,
  baseDir: string,
  move: boolean
): Promise<Result<CopyOutcome | MoveOutcome>> {
  if (typeof destination !== 'string' || destination.length === 0) {
    return { ok: false, error: { code: 'EINVAL', message: 'No destination directory' } }
  }
  if (!Array.isArray(sources)) {
    return { ok: false, error: { code: 'EINVAL', message: 'Invalid transfer arguments' } }
  }
  if (sources.some((source) => isArchivePath(source)) || isArchivePath(destination)) {
    return {
      ok: false,
      error: {
        code: 'ENOTSUP',
        message: `${move ? 'Moving' : 'Copying'} into or out of an archive is not supported yet`
      }
    }
  }

  const valid = sources.filter(
    (source): source is string => typeof source === 'string' && source.length > 0
  )
  if (valid.length === 0) {
    return { ok: false, error: { code: 'EINVAL', message: 'Nothing to transfer' } }
  }

  const fromEp = endpointFor(sourceTargetId)
  const toEp = endpointFor(destTargetId)

  // The destination belongs to the destination pane, so a relative name is
  // resolved there — the box is prefilled with that pane's path, and a typed
  // `sub` means `<that pane>/sub`, not a path on the source's machine.
  const base = typeof baseDir === 'string' && baseDir.length > 0 ? baseDir : '/'
  const dest = toEp.resolve(base, destination)
  const forceDirectory = /[/\\]$/.test(destination)

  // A `*` in the last component names each entry rather than being a name:
  // `*.backup` copies `a.txt` to `a.txt.backup`. The destination is then the
  // folder that mask sits in, and every entry lands there under its own name.
  const pattern = forceDirectory ? null : destinationPattern(toEp.basename(destination))

  let destStats: EndpointStats | null = null
  if (pattern === null) {
    try {
      destStats = await toEp.lstat(dest)
    } catch (error) {
      return { ok: false, error: toFsError(error) }
    }
  }

  const intoDirectory =
    pattern !== null ||
    destStats?.kind === 'directory' ||
    (destStats === null && (forceDirectory || valid.length > 1))

  if (intoDirectory && destStats !== null && destStats.kind !== 'directory') {
    return {
      ok: false,
      error: { code: 'ENOTDIR', message: `"${toEp.basename(dest)}" is not a directory` }
    }
  }
  if (!intoDirectory && valid.length > 1) {
    return {
      ok: false,
      error: {
        code: 'ENOTDIR',
        message: `${move ? 'Moving' : 'Copying'} several entries needs an existing destination directory`
      }
    }
  }

  // A folder the dialog named but that does not exist yet is made, so typing a
  // fresh folder works instead of failing on a missing chain of parents. A
  // mask's folder is its parent; the mask itself is never a path to make.
  const destDir = intoDirectory && pattern === null ? dest : toEp.dirname(dest)
  if (intoDirectory && destStats === null) {
    try {
      await toEp.mkdir(destDir, true)
    } catch (error) {
      return { ok: false, error: toFsError(error) }
    }
  }
  const control = newTransferControl()
  if (transferId) registerTransfer(sender.id, transferId, control)

  let copiedBytes = 0
  let totalBytes = 0
  let filesDone = 0
  let totalFiles = 0
  let skippedCount = 0
  let lastReport = 0
  let sourceRoot = ''
  const started: TransferFileStart[] = []

  /**
   * The files being written now, oldest first. Several are in flight at once, so
   * each is a bar of its own in the dialog's log; the Total bar still counts every
   * byte of every one. The display name is taken when the file starts, because the
   * root it is relative to moves on with the next source.
   */
  const inFlight = new Map<string, { name: string; written: number; size: number }>()

  const report = (force: boolean): void => {
    if (!transferId || sender.isDestroyed()) return
    const now = Date.now()
    if (!force && now - lastReport < TRANSFER_REPORT_MS) return
    lastReport = now
    sender.send('fs:transfer-progress', {
      id: transferId,
      copied: copiedBytes,
      total: totalBytes,
      started: started.splice(0),
      inFlight: [...inFlight.values()].map((entry) => ({
        name: entry.name,
        copied: entry.written,
        total: entry.size
      })),
      files: filesDone,
      totalFiles
    })
  }

  const hooks: CrossHooks = {
    bytes: (target, count) => {
      copiedBytes += count
      const entry = inFlight.get(target)
      if (entry) entry.written += count
      report(false)
    },
    file: (target, size) => {
      const name = copyCurrent(sourceRoot, target)
      inFlight.set(target, { name, written: 0, size })
      noteFileStart(started, name, size)
      report(false)
    },
    fileDone: (target, copied) => {
      inFlight.delete(target)
      if (copied) filesDone += 1
    },
    skipped: () => {
      skippedCount += 1
    }
  }

  // A collision is a question only the dialog can answer, and it holds the one
  // question slot a transfer has; several files in flight may all hit a taken
  // name at once, so the asks go one after another rather than racing.
  //
  // `askConflictWith` checks the "…All" decisions, but the two `lstat`s below
  // are the expensive half — one of them is a round trip when that end is a
  // relay — so a decision already made is taken before any of that.
  let askQueue: Promise<unknown> = Promise.resolve()
  const ask: AskCrossConflict = (kind, from, to) => {
    const decided = control.decisions[kind]
    if (decided) return Promise.resolve(decided)
    const question = askQueue.then(async () => {
      const [source, target] = await Promise.all([
        fromEp.lstat(from).catch(() => null),
        toEp.lstat(to).catch(() => null)
      ])
      return askConflictWith(sender, transferId, control, kind, {
        source: from,
        target: to,
        sourceSize: kind === 'file' ? (source?.size ?? null) : null,
        sourceMtime: source?.mtimeMs ?? null,
        targetSize: kind === 'file' ? (target?.size ?? null) : null,
        targetMtime: target?.mtimeMs ?? null
      })
    })
    askQueue = question.catch(() => undefined)
    return question
  }

  const limiter = createLimiter(CROSS_CONCURRENCY)
  /**
   * A relayed source and a local destination is the case the pack stream exists
   * for: the host can hand the tree over as one gzipped tar, and this machine
   * writes it straight down, so no file costs a round trip. A remote destination
   * keeps the walked copy, whose writes are what it pays for either way.
   */
  const usePack = targetIsRelay(sourceTargetId) && !targetIsRelay(destTargetId)
  /**
   * The mirror, for a tree going *to* a host: the local side is packed here and
   * the host extracts it. Only a copy into a directory takes it — a single entry
   * renamed needs an archive rooted at a name the source does not have, and the
   * walked copy keeps that case. Without a tar on this machine, the walk is the
   * fallback; nothing is lost but the speed.
   */
  const useUnpack =
    !targetIsRelay(sourceTargetId) && targetIsRelay(destTargetId) && intoDirectory

  /**
   * The weighing walk's own reading. A local source fills it as it counts; a relay
   * weighs the tree on the host in one request and has nothing to stream back, so
   * its tally stays empty and the dialog shows the plain band.
   */
  const measureTally: MeasureTally = {
    directories: 0,
    files: 0,
    bytes: 0
  }
  const measureFound: MeasureFound[] = []
  let lastMeasureReport = 0
  const reportMeasure = (): void => {
    if (!transferId || sender.isDestroyed()) return
    const now = Date.now()
    if (now - lastMeasureReport < TRANSFER_REPORT_MS) return
    lastMeasureReport = now
    sender.send('fs:measure-progress', {
      id: transferId,
      ...measureTally,
      found: measureFound.splice(0)
    })
  }

  try {
    // The bar is determinate from the first chunk: the source is weighed on its
    // own side before a byte is written.
    for (const source of valid) {
      if (control.cancelled) break
      // The source's own side weighs the transfer: a local pane walks the tree
      // here, a host's relay walks it there — one request, because a directory
      // at a time over the link is a round trip at a time and a folder like
      // `.vscode-server` holds tens of thousands of them.
      const measured = await fromEp.measure(
        source,
        control,
        measureTally,
        reportMeasure,
        measureFound
      )
      totalBytes += measured.bytes
      totalFiles += measured.files
    }
    report(true)

    const done: string[] = []
    const failed: CopyFailure[] = []
    let archiveSeq = 0

    for (const source of valid) {
      if (control.cancelled) break
      const name =
        pattern !== null ? patternedName(pattern, fromEp.basename(source)) : fromEp.basename(source)
      const to = intoDirectory ? toEp.join(destDir, name) : dest
      control.current = fromEp.basename(source)
      // The bar's names are relative to the copy's own root, which is the source
      // for a walk and the destination entry for a packed tree.
      sourceRoot = usePack || useUnpack ? to : source

      const takenStats = await toEp.lstat(to).catch(() => null)
      const existed = takenStats !== null
      const beforeSkips = skippedCount
      let copied = false
      try {
        if (useUnpack) {
          // The tree is planned here, made as a tar as it is sent, and extracted
          // there chunk by chunk: one stream, paced end to end. Every collision
          // was answered before a byte left (`planLocalCopy`), because the
          // stream cannot stop half way through a file to ask.
          const root = name
          const plan = await planLocalCopy(source, root, destDir, toEp, ask, control, () => {
            hooks.skipped()
          })
          let unpacked: FsError[] = []
          if (plan.include.length > 0) {
            const sessionId = `${transferId || 'transfer'}:${archiveSeq++}`
            await toEp.unpackBegin(sessionId, destDir)
            let ended = false
            try {
              await streamLocalTree(source, plan.include, toEp, destDir, sessionId, control, hooks)
              if (control.cancelled) throw abortError()
              unpacked = await toEp.unpackEnd(sessionId)
              ended = true
            } finally {
              // The host's extractor must not be left holding a pipe, whichever
              // way this ended.
              if (!ended) await toEp.unpackCancel(sessionId).catch(() => undefined)
            }
          }

          for (const error of unpacked) failed.push({ path: source, error })
          copied = plan.include.length > 0 && skippedCount === beforeSkips && unpacked.length === 0
          if (copied) {
            if (move) await fromEp.remove(source)
            done.push(to)
          }
        } else if (usePack) {
          // The archive roots the tree at the name it takes at the destination:
          // its own name for a copy into a directory, the new name for a single
          // entry copied to one, and the mask's answer for a patterned one.
          const root = intoDirectory ? name : toEp.basename(dest)
          const base = destDir
          const unpacked = await packInto(
            transferId,
            sourceTargetId,
            source,
            root,
            base,
            toEp,
            hooks,
            control,
            ask
          )
          copied = skippedCount === beforeSkips && unpacked.length === 0
          if (copied) {
            if (move) await fromEp.remove(source)
            done.push(to)
          } else {
            failed.push(...unpacked)
          }
        } else {
          await copyCrossTree(fromEp, source, toEp, to, hooks, control, ask, limiter, undefined, takenStats)
          // An entry that took part in a collision is not wholly copied — a folder
          // that merged and skipped a child, say — so a move leaves it where it
          // is rather than deleting what the other side does not have.
          copied = skippedCount === beforeSkips
          if (copied) {
            // A move's source leaves only once its copy has landed whole; a
            // failure here reports the entry as failed and leaves the copy in
            // place, rather than pretending either half did not happen.
            if (move) await fromEp.remove(source)
            done.push(to)
          }
        }
      } catch (error) {
        if (control.cancelled || (error as NodeJS.ErrnoException).code === 'EABORTED') {
          // A half-written destination is taken back unless it was already
          // there — a merge is not ours to remove.
          if (!existed && !copied) await toEp.remove(to).catch(() => {})
          break
        }
        failed.push({ path: source, error: crossError(error) })
      }
    }

    if (control.cancelled) {
      return {
        ok: false,
        error: { code: 'EABORTED', message: move ? 'Move cancelled' : 'Copy cancelled' }
      }
    }
    report(true)

    if (move) {
      return {
        ok: true,
        data: {
          moved: done,
          failed: failed as MoveFailure[],
          destination: destDir,
          skipped: skippedCount
        }
      }
    }
    return {
      ok: true,
      data: { copied: done, failed, destination: destDir, skipped: skippedCount }
    }
  } catch (error) {
    return { ok: false, error: toFsError(error) }
  } finally {
    if (transferId) releaseTransfer(sender.id, transferId)
  }
}

/** A mount point as `/proc` writes it: `\040` for a space, and so on. */
function decodeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(parseInt(octal, 8))
  )
}

/** Whether `target` sits at or under `mount`, on a path boundary. */
function isWithinMount(target: string, mount: string): boolean {
  if (target === mount) return true
  const prefix = /[/\\]$/.test(mount) ? mount : `${mount}${path.sep}`
  return target.startsWith(prefix)
}

/** A mount as the platform names it: `/proc/self/mountinfo`, `mount`, or a drive. */
interface MountRecord {
  mount: string
  fsType: string
  source: string
}

/** A spawned tool is asked at most this often; the answer changes slowly. */
const MOUNTS_TTL_MS = 5000

let mountsAt = 0
let mountsRead: MountRecord[] = []

/**
 * Every mount this platform can name, deduplicated by mount point: a later line
 * overmounts an earlier one at the same place, so the last one is what is
 * actually there. Empty when the platform cannot be asked — which is what the
 * occupancy chip's dropdown and its mount tooltip then go without, since the
 * chip's own meter is a `statfs` of the pane's path and needs none of this.
 */
async function readMounts(): Promise<MountRecord[]> {
  const now = Date.now()
  if (now - mountsAt < MOUNTS_TTL_MS && mountsRead.length > 0) return mountsRead
  const mounts = IS_WINDOWS
    ? await readDrives()
    : IS_MAC
      ? await readMacMounts()
      : await readLinuxMounts()
  mountsAt = now
  mountsRead = mounts
  return mounts
}

async function readLinuxMounts(): Promise<MountRecord[]> {
  let text: string
  try {
    text = await fs.readFile('/proc/self/mountinfo', 'utf8')
  } catch {
    return []
  }
  const mounts = new Map<string, MountRecord>()
  for (const line of text.split('\n')) {
    if (!line) continue
    const fields = line.split(' ')
    const mountField = fields[4]
    const separator = fields.indexOf('-')
    if (!mountField || separator < 0) continue
    const mount = decodeMountPath(mountField)
    const fsType = fields[separator + 1]
    const source = fields[separator + 2]
    if (!fsType || !source) continue
    mounts.set(mount, { mount, fsType, source })
  }
  return [...mounts.values()]
}

/**
 * macOS's mounts, as `mount` prints them:
 *
 *     /dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)
 *
 * The first ` on ` separates the source from the rest, and the type is the first
 * comma-separated word in the parentheses — the mount point itself may hold an
 * ` on ` or a space, which is why the split is done by hand rather than by one
 * greedy pattern.
 */
async function readMacMounts(): Promise<MountRecord[]> {
  // Absolute: `mount` is part of the OS, and the app's PATH is the user's shell's.
  const text = await runTool('/sbin/mount', [])
  const mounts = new Map<string, MountRecord>()
  for (const line of text.split('\n')) {
    const at = line.indexOf(' on ')
    const open = line.lastIndexOf(' (')
    if (at < 0 || open < at) continue
    const source = line.slice(0, at)
    const mount = line.slice(at + 4, open)
    const fsType = line.slice(open + 2).replaceAll(')', '').split(',')[0]?.trim() ?? ''
    if (!mount.startsWith('/') || fsType === '') continue
    mounts.set(mount, { mount, fsType, source })
  }
  return [...mounts.values()]
}

/**
 * Windows' mounts are its drives. There is no mount table to read, so every
 * letter is asked whether it is there at all — `statfs` answers for a drive with
 * media and fails for an empty one — and the letter is both its mount point and
 * its source, which is what `df`-like tools name there.
 */
async function readDrives(): Promise<MountRecord[]> {
  const drives: MountRecord[] = []
  for (let letter = 65; letter <= 90; letter++) {
    const name = String.fromCharCode(letter)
    const mount = `${name}:\\`
    try {
      await fs.statfs(mount)
    } catch {
      continue
    }
    drives.push({ mount, fsType: 'drive', source: `${name}:` })
  }
  return drives
}

/** Run a tool and answer its stdout, or empty text when it could not run. */
function runTool(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 3000, maxBuffer: 1 << 20 }, (_error, stdout) =>
      resolve(typeof stdout === 'string' ? stdout : '')
    )
  })
}

/**
 * The mount point holding a path, matched by the *longest* mount this platform
 * names that contains it — so a directory on a nested mount answers with the
 * inner one rather than the root. Null when the mounts cannot be read.
 */
async function mountPointFor(target: string): Promise<string | null> {
  const resolved = path.resolve(target)
  let best: string | null = null
  for (const { mount } of await readMounts()) {
    if (!isWithinMount(resolved, mount)) continue
    if (best === null || mount.length > best.length) best = mount
  }
  return best
}

/**
 * The filesystem types that are not a place a user browses: the kernel's own
 * interfaces, the memory filesystems, and the per-package images of snaps and
 * AppImages, which would bury the disks among packages. The mount holding the
 * pane is offered whatever its type — it is where the user already is — so a
 * pane inside a tmpfs or an AppImage still has its own row.
 */
const VIRTUAL_FS = new Set([
  'proc',
  'sysfs',
  'devtmpfs',
  'devpts',
  'tmpfs',
  'ramfs',
  'cgroup',
  'cgroup2',
  'securityfs',
  'debugfs',
  'tracefs',
  'configfs',
  'fusectl',
  'bpf',
  'pstore',
  'mqueue',
  'hugetlbfs',
  'efivarfs',
  'autofs',
  'binfmt_misc',
  'rpc_pipefs',
  'selinuxfs',
  'nsfs',
  'overlay',
  'squashfs',
  'fuse.portal',
  'fuse.gvfsd-fuse',
  'fuse.lxcfs',
  // macOS's own: the device filesystem, the automounter, and the map it mounts
  // a network home through. None is a place a pane browses.
  'devfs',
  'autofs',
  'map'
])

/**
 * Whether a mount is one of the machine's places rather than something the
 * system mounted for itself. An AppImage mounts its own image under
 * `/tmp/.mount_…` for as long as it runs, and a pane can be inside one; every
 * other transient image is not worth a row.
 */
function isVirtualMount(record: MountRecord): boolean {
  if (VIRTUAL_FS.has(record.fsType)) return true
  return record.mount.startsWith('/tmp/.mount_')
}

/**
 * Whether this user can browse a mount. A listing reads the directory and
 * searches it for its entries, so a place that fails either is not somewhere a
 * pane can go: `/boot/efi` is root's on a stock Ubuntu, and offering it would
 * only be a permission error one click later.
 */
async function canBrowse(dir: string): Promise<boolean> {
  try {
    await fs.access(dir, fsConstants.R_OK | fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The machine's mounted filesystems, for the occupancy chip's dropdown. Each is
 * weighed with the same `statfs` the chip's own reading uses, so the row and the
 * chip can never disagree about the disk they share; a mount whose usage cannot
 * be read (a stale network handle, a device pulled out) is left out rather than
 * offered as a place to go, and so is one this user cannot browse. Sorted by
 * mount point, so `/` leads and the nesting reads down the list.
 */
async function mountsFor(target: string): Promise<MountUsage[]> {
  const probe = isArchivePath(target)
    ? (splitArchivePath(target) as { archive: string }).archive
    : target
  const current = await mountPointFor(probe)
  const usages: MountUsage[] = []
  for (const record of await readMounts()) {
    const isCurrent = record.mount === current
    if (!isCurrent && isVirtualMount(record)) continue
    if (!isCurrent && !(await canBrowse(record.mount))) continue
    try {
      const stats = await fs.statfs(record.mount)
      const blockSize = stats.bsize
      usages.push({
        mount: record.mount,
        total: blockSize * stats.blocks,
        used: blockSize * (stats.blocks - stats.bfree),
        free: blockSize * stats.bavail,
        fsType: record.fsType,
        source: record.source
      })
    } catch {
      // Nothing to offer: the place cannot be weighed, so a pane could not
      // meaningfully go there either.
    }
  }
  usages.sort((a, b) => (a.mount < b.mount ? -1 : a.mount > b.mount ? 1 : 0))
  return usages
}

/**
 * How long a listing waits for a work tree's status before answering without it.
 * A status read is usually a few milliseconds; in a work tree large enough that
 * it is not, the rows are worth more than the marks, and the pane asks git again
 * on its own — main's read is deduplicated and cached, so that second ask joins
 * the read already in flight rather than starting another.
 */
const GIT_BUDGET_MS = 400

/** The value a read settles with when it misses its budget. */
const LATE = Symbol('late')

function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout>
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms)
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/**
 * How full the filesystem holding a path is. `statfs` answers in blocks, so the
 * block size turns them into bytes; `bavail` is what a non-root writer may still
 * use, while `bfree` is every free block including the reserved ones `df`'s
 * "used" subtracts. A path inside an archive is answered for the archive file
 * itself — that is the disk extracting into it would fill — which is also what
 * makes this usable from the listing, where the path may be an archive location.
 */
async function diskUsageFor(target: string): Promise<DiskUsage> {
  const probe = isArchivePath(target)
    ? (splitArchivePath(target) as { archive: string }).archive
    : target
  const stats = await fs.statfs(probe)
  const blockSize = stats.bsize
  return {
    total: blockSize * stats.blocks,
    used: blockSize * (stats.blocks - stats.bfree),
    free: blockSize * stats.bavail,
    mount: await mountPointFor(probe)
  }
}

/**
 * The names a `.mchide` file's text lists — one per line — with blank lines
 * skipped and every line trimmed, so a Windows line ending or a stray space
 * around a name still matches the entry it names. The reader of a listing and the
 * writer the pane menu borrows both come through here, because a rule that lived
 * in one of them and not the other would show up as a name that hides nothing.
 */
function parseHiddenNames(text: string): Set<string> {
  const names = new Set<string>()
  for (const line of text.split('\n')) {
    const name = line.trim()
    if (name) names.add(name)
  }
  return names
}

/**
 * The names a `.mchide` file lists — one per line — or null when the file cannot
 * be read (missing, unreadable, a dangling symlink), in which case it lists
 * nothing.
 */
async function readHiddenNames(file: string): Promise<Set<string> | null> {
  try {
    return parseHiddenNames(await fs.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Whether a name can be written as one line of a `.mchide` file. The format is a
 * name per line, so an empty name or one spanning lines cannot be spelled in it at
 * all — writing it would hide a different entry, or nothing.
 */
function isListableHiddenName(name: string): boolean {
  return name.trim() !== '' && !/[\r\n]/.test(name)
}

/** Whether an IPC argument is the list of names a hide write takes. */
function isNameList(names: unknown): names is string[] {
  return Array.isArray(names) && names.length > 0 && names.every((name) => typeof name === 'string')
}

/**
 * Put names in a directory's `.mchide` file, which is how the pane menu's `Hide`
 * adds to a folder's list without the file being opened in the editor.
 *
 * The names are one set: the file is read once and appended to once, so hiding a
 * marked selection is one write rather than one per name (a remote pane pays a
 * round trip for the call, and this is the call). It appends rather than rewrites,
 * a name already listed is left alone — the request is "hide these", not "list
 * them twice" — and one name given twice is written once. A newline is added first
 * when the file does not end in one, since otherwise the first new name would join
 * the last line and hide whatever that line happened to spell. A name that cannot
 * be spelled in the format is reported as refused and the rest still go in, so one
 * pathological name in a marked set does not leave the others unhidden.
 */
export async function addHiddenNames(dir: string, names: string[]): Promise<HideOutcome> {
  const target = path.join(path.resolve(dir), HIDE_MARKER)
  const refused = names.filter((name) => !isListableHiddenName(name))
  const wanted = names.filter(isListableHiddenName).map((name) => name.trim())
  if (wanted.length === 0) return { file: target, refused }

  // A missing file is the ordinary case: this is how a folder gets its list at
  // all. A read that failed for any other reason (a permission) fails the append
  // below just the same, and *that* error is the honest one to report.
  let text = ''
  try {
    text = await fs.readFile(target, 'utf8')
  } catch {
    text = ''
  }

  const listed = parseHiddenNames(text)
  const fresh: string[] = []
  for (const name of wanted) {
    if (listed.has(name)) continue
    listed.add(name)
    fresh.push(name)
  }
  if (fresh.length === 0) return { file: target, refused }

  const separator = text === '' || text.endsWith('\n') ? '' : '\n'
  await fs.appendFile(target, `${separator}${fresh.join('\n')}\n`)
  return { file: target, refused }
}

/**
 * Take names out of a directory's `.mchide` file, which is how the pane menu's
 * `Remove from .mchide` lets rows stop being normally hidden. It takes the same
 * set the add does and writes the file once.
 *
 * Only the lines that spell those names are dropped; every other line — blank ones
 * and whatever a hand-written file holds that the format does not read — is
 * rewritten exactly as it was read, because the request is about names and not
 * about tidying the file up. Names the file does not list leave it untouched
 * rather than rewriting what is already right, and the file is never created: a
 * name taken out of a list that does not exist has already been taken out.
 */
export async function removeHiddenNames(dir: string, names: string[]): Promise<HideOutcome> {
  const target = path.join(path.resolve(dir), HIDE_MARKER)
  const refused = names.filter((name) => !isListableHiddenName(name))
  const wanted = new Set(names.filter(isListableHiddenName).map((name) => name.trim()))
  if (wanted.size === 0) return { file: target, refused }

  let text: string
  try {
    text = await fs.readFile(target, 'utf8')
  } catch (error) {
    // A missing file lists nothing, so there is nothing to take out of it. Any
    // other read failure — a folder of that name, a permission — is the honest
    // one to report.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { file: target, refused }
    throw error
  }

  const lines = text.split('\n')
  const kept = lines.filter((line) => !wanted.has(line.trim()))
  if (kept.length === lines.length) return { file: target, refused }

  await fs.writeFile(target, kept.join('\n'))
  return { file: target, refused }
}

/**
 * Read a directory, together with the names its `.mchide` file lists — one per
 * line. The names are reported rather than applied: the pane owns the hide mode
 * (it can be switched off and on without touching the folder), so main's job is
 * only to say what the file asked for. Blank lines are skipped and every line is
 * trimmed, so a Windows line ending or a stray space still matches the entry it
 * names. A folder called `.mchide` is not the file, and an unreadable one — a
 * dangling symlink, a permission — lists nothing.
 *
 * The work-tree status and the disk occupancy a listing also carries are the
 * handler's to answer, not this reader's: it is about what the folder holds.
 */
export async function listDirectory(input: string): Promise<ListingEntries> {
  const dir = path.resolve(input)
  const dirents = await fs.readdir(dir, { withFileTypes: true })

  const settled = await Promise.allSettled(dirents.map((d) => readEntry(dir, d.name)))

  const entries: DirEntry[] = []
  for (const item of settled) {
    if (item.status === 'fulfilled') entries.push(item.value)
  }

  // The file is looked up in the listing just read rather than by a separate
  // stat, so a directory is never walked twice to answer one question.
  const marker = entries.find(
    (entry) => entry.name === HIDE_MARKER && entry.kind !== 'directory'
  )
  const names = marker ? await readHiddenNames(marker.path) : null

  const parent = path.dirname(dir)
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    entries,
    hiddenNames: names ? [...names] : []
  }
}

/**
 * How many metadata reads a commit list keeps in flight at once. A changed set
 * can be thousands of paths, and the fs thread pool is small, so the reads are
 * batched exactly as a directory listing batched its own: enough to saturate the
 * pool, not enough to flood it.
 */
const STAT_ENTRIES_BATCH = 16

/**
 * The metadata of a set of paths the caller already knows. Every path goes
 * through the listing's own reader, so a commit-list row and a listed row mean
 * the same thing — a symlink is followed for the kind, size and mode. A path git
 * reports as deleted (or one that has left since) has no answer and is simply
 * left out, rather than failing the batch or being reported as a zero.
 */
async function statEntries(paths: string[]): Promise<DirEntry[]> {
  const entries: DirEntry[] = []
  for (let at = 0; at < paths.length; at += STAT_ENTRIES_BATCH) {
    const batch = paths.slice(at, at + STAT_ENTRIES_BATCH)
    const settled = await Promise.allSettled(
      batch.map((target) => readEntry(path.dirname(target), path.basename(target)))
    )
    for (const item of settled) if (item.status === 'fulfilled') entries.push(item.value)
  }
  return entries
}

/**
 * How often a walk may report its running total. A tree can hold hundreds of
 * thousands of files, so a message per entry would cost more than the walking;
 * one report per frame (about sixty a second) is what the size column can draw
 * while the walk itself stays the work.
 */
const SIZE_PROGRESS_MS = 1000 / 60

/**
 * How many `lstat`s one walk keeps in flight. A walk used to stat a directory's
 * files one at a time, which leaves three of the fs thread pool's four threads
 * idle while every call waits; a batch keeps the pool busy without a single walk
 * monopolising it. The batch is small on purpose: the walks themselves are
 * limited too (two at a time in the pane), so the worst case is a handful of
 * queued stats rather than an unbounded fan-out that would delay the app's
 * listings and previews.
 */
const SIZE_STAT_BATCH = 12

/**
 * The total size of everything under a directory, in bytes. The walk does not
 * follow symlinks — a link back up its own tree would make it endless, and the
 * answer is about what the folder itself holds — so a link is counted as the
 * link it is, exactly as `du` counts one. An unreadable entry is skipped rather
 * than failing the whole answer, so a tree with one protected subdirectory still
 * reports the rest of itself.
 *
 * Folders are discovered through `Dirent.isDirectory`, which is the entry's
 * own kind and never a link's target, so nothing is descended through a link.
 *
 * `onProgress` is called with the running total, throttled to `SIZE_PROGRESS_MS`,
 * so a row can say how much has been found while the rest is still being walked.
 *
 * `isCancelled` is checked between batches: a walk that has been taken back
 * answers `null` rather than a total, so a partial sum is never presented as the
 * size of the folder.
 */
async function directorySize(
  input: string,
  onProgress?: (bytes: number) => void,
  isCancelled?: () => boolean
): Promise<DirSize | null> {
  const root = path.resolve(input)
  let bytes = 0
  let lastReport = 0
  const pending: string[] = [root]

  const cancelled = (): boolean => isCancelled?.() ?? false

  const report = (): void => {
    if (onProgress === undefined || cancelled()) return
    const now = performance.now()
    if (lastReport !== 0 && now - lastReport < SIZE_PROGRESS_MS) return
    lastReport = now
    onProgress(bytes)
  }

  while (pending.length > 0) {
    if (cancelled()) return null

    const dir = pending.pop() as string

    let dirents
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      // Only the folder the user asked about can fail the answer: a
      // subdirectory the walk cannot open is simply not part of what it can
      // count, exactly as an unreadable file contributes nothing.
      if (dir === root) throw error
      continue
    }

    for (let start = 0; start < dirents.length; start += SIZE_STAT_BATCH) {
      if (cancelled()) return null

      // A batch of entries at a time, so the stats of one directory are not a
      // chain of waits. Subdirectories are only queued here — the walk visits
      // them in turn below — and the pushed paths keep the walk's own order.
      const batch = dirents.slice(start, start + SIZE_STAT_BATCH)
      const sizes = await Promise.all(
        batch.map(async (dirent) => {
          const full = path.join(dir, dirent.name)
          if (dirent.isDirectory()) {
            pending.push(full)
            return 0
          }
          try {
            return (await fs.lstat(full)).size
          } catch {
            // Vanished, or not ours to read: it contributes nothing.
            return 0
          }
        })
      )
      for (const size of sizes) bytes += size

      // The first batch reports at once, so a row says something is happening
      // even when the walk is spread over many directories.
      report()
    }
  }

  return { bytes }
}

/**
 * The viewer decodes what it reads as UTF-8 text, so a NUL byte in the head of
 * the file is the cheapest reliable signal that it is not text — decoding it
 * anyway would flood the editor with replacement characters.
 */
function looksBinary(buffer: Buffer): boolean {
  const sample = Math.min(buffer.length, 8000)
  for (let i = 0; i < sample; i += 1) {
    if (buffer[i] === 0) return true
  }
  return false
}

/**
 * Ceiling on what the viewer will load. A model larger than this is read only
 * up to the limit and flagged `truncated` rather than pulling gigabytes into
 * the renderer.
 */
const MAX_VIEW_BYTES = 8 * 1024 * 1024

/**
 * Read a regular file for the viewer. O_NONBLOCK matters: without it the `open`
 * of a FIFO waits for a writer and the handler would never answer, so the kind
 * check below could not run. Directories, sockets, FIFOs and devices are
 * refused here, which is why the renderer only offers regular files.
 */
async function readFileForViewer(input: string): Promise<FileContent> {
  const target = path.resolve(input)
  const handle = await fs.open(target, READ_OPEN_FLAGS)

  try {
    const stats = await handle.stat()
    if (!stats.isFile()) {
      throw Object.assign(new Error(`"${path.basename(target)}" is not a regular file`), {
        code: 'EINVAL'
      })
    }

    const length = Math.min(stats.size, MAX_VIEW_BYTES)
    const buffer = Buffer.allocUnsafe(length)
    // A single read of a regular file can return short; keep going until the
    // buffer is full or the file ends.
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }

    const content = buffer.subarray(0, filled)
    if (looksBinary(content)) {
      throw Object.assign(new Error(`"${path.basename(target)}" looks binary`), {
        code: 'EBINARY'
      })
    }

    return {
      path: target,
      text: content.toString('utf8'),
      truncated: stats.size > length
    }
  } finally {
    await handle.close()
  }
}

/**
 * Below this a preview is sent exactly as the file is on disk: small enough
 * that the base64 round trip is cheap, and it keeps what re-encoding would lose
 * — an animated GIF stays animated, an SVG stays vector, a JPEG keeps its EXIF
 * orientation (which `nativeImage` does not apply).
 */
const RAW_PREVIEW_BYTES = 16 * 1024 * 1024

/**
 * A downscaled preview never needs to be larger than this on its longest side.
 * The footer shows at most 160x64 CSS px — 320x128 on a HiDPI display — so the
 * headroom is for crispness rather than size.
 */
const PREVIEW_MAX_DIM = 512

/**
 * Ceiling for a file too large to send raw *and* one the platform decoder
 * cannot read (an SVG, or a format `nativeImage` does not handle). Reading it
 * whole is then the only way to show it, but past this the payload stops being
 * worth moving at all for a 64px strip.
 */
const LARGE_RAW_PREVIEW_BYTES = 64 * 1024 * 1024

/**
 * Read a regular file to the end. A single read of a regular file can return
 * short, so keep going until the buffer is full or the file ends.
 */
async function readAll(handle: FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(size)
  let filled = 0
  while (filled < size) {
    const { bytesRead } = await handle.read(buffer, filled, size - filled, filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return buffer.subarray(0, filled)
}

/**
 * Decode an image and shrink it to fit the preview, as a PNG data URL, or null
 * if this build cannot read the format. This is what keeps an arbitrarily large
 * source from becoming an arbitrarily large payload: past `RAW_PREVIEW_BYTES`
 * the bar gets the thumbnail, not the original. The decode is synchronous, so
 * it does block main for the length of one image — which is why the caller
 * reaches it only for a cursor that has settled (see below), and why the small
 * file path skips it entirely.
 */
function downscalePreview(target: string): string | null {
  const image = nativeImage.createFromPath(target)
  if (image.isEmpty()) return null

  const { width, height } = image.getSize()
  const longest = Math.max(width, height)
  if (longest <= 0) return null
  if (longest <= PREVIEW_MAX_DIM) return image.toDataURL()

  const scale = PREVIEW_MAX_DIM / longest
  const resized = image.resize({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  })
  return resized.toDataURL()
}

/**
 * A preview is worth keeping. Scrolling back and forth over a folder re-visits
 * the same rows, and without this every return pays the read — or the decode of
 * a large image — again. The key carries the file's size and mtime, exactly what
 * the renderer keys its read on, so a rewrite on disk misses the cache as well.
 * Entries larger than the whole budget are not cached at all, which in practice
 * means only downscaled previews and small files are.
 */
const PREVIEW_CACHE_MAX_BYTES = 24 * 1024 * 1024
const PREVIEW_CACHE_MAX_ENTRIES = 32

const previewCache = new Map<string, { dataUrl: string; bytes: number }>()

function previewCacheKey(target: string, mtimeMs: number, size: number): string {
  return `${target}\u0000${mtimeMs}:${size}`
}

function readPreviewCache(key: string): string | null {
  const hit = previewCache.get(key)
  if (!hit) return null
  // Re-insert so the map's order stays least-recently-used first.
  previewCache.delete(key)
  previewCache.set(key, hit)
  return hit.dataUrl
}

function writePreviewCache(key: string, dataUrl: string): void {
  if (dataUrl.length > PREVIEW_CACHE_MAX_BYTES) return

  previewCache.delete(key)
  previewCache.set(key, { dataUrl, bytes: dataUrl.length })

  let total = 0
  for (const entry of previewCache.values()) total += entry.bytes

  while (total > PREVIEW_CACHE_MAX_BYTES || previewCache.size > PREVIEW_CACHE_MAX_ENTRIES) {
    const oldest = previewCache.keys().next()
    if (oldest.done) break
    total -= previewCache.get(oldest.value)?.bytes ?? 0
    previewCache.delete(oldest.value)
  }
}

/**
 * Read a regular image file for a pane's status-bar preview. The extension is
 * the same map the renderer used to decide to ask, so a successful read is
 * always a format it can decode. O_NONBLOCK and the regular-file check mirror
 * `readFileForViewer`: a FIFO must not block the handler, and a directory or
 * device is not an image. Size is handled rather than refused — a small file
 * goes over as-is, a large one is downscaled.
 */
async function readImageForPreview(input: string): Promise<ImagePreview> {
  const target = path.resolve(input)
  const mime = imageMimeFor(target)
  if (!mime) {
    throw Object.assign(new Error(`"${path.basename(target)}" is not a supported image`), {
      code: 'EINVAL'
    })
  }

  let size = 0
  let key: string | null = null
  const handle = await fs.open(target, READ_OPEN_FLAGS)

  try {
    const stats = await handle.stat()
    if (!stats.isFile()) {
      throw Object.assign(new Error(`"${path.basename(target)}" is not a regular file`), {
        code: 'EINVAL'
      })
    }

    size = stats.size
    key = previewCacheKey(target, stats.mtimeMs, size)

    const cached = readPreviewCache(key)
    if (cached !== null) return { dataUrl: cached }

    if (size <= RAW_PREVIEW_BYTES) {
      const bytes = await readAll(handle, size)
      const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`
      writePreviewCache(key, dataUrl)
      return { dataUrl }
    }
  } finally {
    await handle.close()
  }

  const downscaled = downscalePreview(target)
  if (downscaled !== null) {
    if (key !== null) writePreviewCache(key, downscaled)
    return { dataUrl: downscaled }
  }

  // The decoder could not read it, so the bytes have to travel after all.
  if (size > LARGE_RAW_PREVIEW_BYTES) {
    throw Object.assign(new Error(`"${path.basename(target)}" is too large to preview`), {
      code: 'E2BIG'
    })
  }
  const bytes = await fs.readFile(target)
  return { dataUrl: `data:${mime};base64,${bytes.toString('base64')}` }
}

/**
 * How much of a file the size probe reads. The dimensions sit in the header of
 * every format handled here, but a JPEG's can come after its EXIF and an
 * embedded thumbnail, so this is generous — reading a prefix is still cheap
 * next to the decode the preview itself needs.
 */
const SIZE_PROBE_BYTES = 256 * 1024

/**
 * The dimensions of an image file, so the renderer can reserve a preview of the
 * right shape before the image is read. Only a prefix of the file is read and
 * nothing is decoded, so this answers in well under a millisecond even for a
 * file the preview read would take hundreds of milliseconds to decode. A format
 * the probe cannot measure answers null rather than failing: there is simply no
 * shape to reserve.
 */
async function readImageSizeForPreview(input: string): Promise<PixelSize | null> {
  const target = path.resolve(input)
  if (!imageMimeFor(target)) return null

  const handle = await fs.open(target, READ_OPEN_FLAGS)
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) return null
    const bytes = await readAll(handle, Math.min(stats.size, SIZE_PROBE_BYTES))
    return readImageSize(bytes)
  } finally {
    await handle.close()
  }
}

/**
 * Read one entry of an archive for the viewer, mirroring `readFileForViewer`:
 * the same binary test and the same ceiling, so a file an archive holds reads
 * exactly like the same file on disk. The entry's bytes are pulled through 7z
 * rather than a file handle, which is why it is a second reader and not a branch
 * inside the first.
 */
async function readEntryForViewer(
  archive: string,
  inner: string,
  location: string
): Promise<FileContent> {
  const bytes = await readArchiveEntry(archive, inner, MAX_VIEW_BYTES)
  if (looksBinary(bytes)) {
    throw Object.assign(new Error(`"${inner}" looks binary`), { code: 'EBINARY' })
  }
  return {
    path: location,
    text: bytes.toString('utf8'),
    truncated: bytes.length >= MAX_VIEW_BYTES
  }
}

/**
 * Read an image entry of an archive for a pane's preview, mirroring
 * `readImageForPreview`: a small image travels as it is, a large one is decoded
 * and shrunk, and the extension is the same map the renderer asked by. There is
 * no header-size probe for an archive entry (it would mean streaming the whole
 * entry just to read a prefix), so the box reserves nothing and fills when the
 * read lands.
 */
async function readEntryImageForPreview(
  archive: string,
  inner: string
): Promise<ImagePreview> {
  const name = inner.slice(inner.lastIndexOf('/') + 1)
  const mime = imageMimeFor(name)
  if (!mime) {
    throw Object.assign(new Error(`"${name}" is not a supported image`), { code: 'EINVAL' })
  }

  const bytes = await readArchiveEntry(archive, inner, LARGE_RAW_PREVIEW_BYTES)
  if (bytes.length <= RAW_PREVIEW_BYTES) {
    return { dataUrl: `data:${mime};base64,${bytes.toString('base64')}` }
  }

  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) {
    throw Object.assign(new Error(`"${name}" is too large to preview`), { code: 'E2BIG' })
  }
  const { width, height } = image.getSize()
  const longest = Math.max(width, height)
  if (longest <= PREVIEW_MAX_DIM) return { dataUrl: image.toDataURL() }
  const scale = PREVIEW_MAX_DIM / longest
  return {
    dataUrl: image
      .resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) })
      .toDataURL()
  }
}

/**
 * One folder walk's cancellation flag. The walks of a window are kept together
 * by the webContents that asked, because Escape's "stop that" is the window's,
 * and a cancel must reach every walk it started.
 */
interface SizeWalk {
  cancelled: boolean
}

const sizeWalks = new Map<number, Set<SizeWalk>>()

/** Find file walks this window is running, by the id the renderer gave each. */
const findRuns = new Map<number, Map<string, FindRun>>()

export function registerFsHandlers(): void {
  ipcMain.handle('fs:home', () => os.homedir())

  ipcMain.handle('fs:list', async (_event, dir: string): Promise<Result<DirListing>> => {
    try {
      if (isArchivePath(dir)) {
        const { archive, inner } = splitArchivePath(dir) as { archive: string; inner: string }
        // An archive holds no repository, but it does sit on a filesystem, so
        // the occupancy is still the pane's to draw.
        const [listing, disk] = await Promise.all([
          listArchive(archive, inner),
          diskUsageFor(dir).catch(() => null)
        ])
        return { ok: true, data: { ...listing, git: null, gitPending: false, disk } }
      }
      // The three answers a pane needs when it lands somewhere — what is here,
      // what git says about it, and how full the disk is — are read together and
      // travel in one answer, so a remote pane spends one round trip on all of
      // them rather than three. Git and the disk are side information: a work
      // tree too broken to read, or a filesystem that will not answer, costs the
      // pane those marks and that meter and not its listing.
      const [listing, git, disk] = await Promise.all([
        listDirectory(dir),
        within(gitStatusFor(dir), GIT_BUDGET_MS),
        diskUsageFor(dir).catch(() => null)
      ])
      const settled = git !== LATE && git.ok ? git.data : null
      return {
        ok: true,
        data: {
          ...listing,
          git: settled,
          // A status that missed its budget is the one answer that is not final:
          // the pane asks for it rather than showing no marks.
          gitPending: git === LATE,
          disk
        }
      }
    } catch (error) {
      return { ok: false, error: toFsError(error) }
    }
  })

  // The metadata of the paths a commit list already knows. It is not a listing:
  // there is no directory to read, and the caller supplies the entries — the work
  // tree's changed paths — that git reported. Local-only, like the commit itself.
  ipcMain.handle(
    'fs:stat-entries',
    async (_event, paths: unknown): Promise<Result<DirEntry[]>> => {
      if (
        !Array.isArray(paths) ||
        paths.some((target) => typeof target !== 'string' || target.length === 0)
      ) {
        return { ok: false, error: { code: 'EINVAL', message: 'No paths to stat' } }
      }
      try {
        return { ok: true, data: await statEntries(paths as string[]) }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }
  )

  // Whether a pane can enter archives at all. Asked once by the renderer; false
  // is why Enter on a `.zip` opens it with the system instead.
  ipcMain.handle('fs:can-archive', () => canArchive())

  /**
   * Find file, walked on this machine. The matches stream to the window in
   * batches while the walk is still going (`fs:find-hits`), and the invoke
   * settles with the outcome — stopped is an outcome, not a failure, and only a
   * starting directory that cannot be read is an error. Searches are keyed by
   * the window that asked and the id it gave, so two panes can search at once
   * and a stop reaches the right walk.
   */
  ipcMain.handle(
    'fs:find',
    async (
      event,
      id: string,
      options: FindOptions
    ): Promise<Result<FindOutcome>> => {
      if (
        typeof id !== 'string' ||
        id === '' ||
        typeof options?.start !== 'string' ||
        options.start === ''
      ) {
        return { ok: false, error: { code: 'EINVAL', message: 'No search to start' } }
      }

      const sender = event.sender
      let runs = findRuns.get(sender.id)
      if (!runs) {
        runs = new Map()
        findRuns.set(sender.id, runs)
      }
      // One id is one search: a duplicate replaces the one it names.
      runs.get(id)?.cancel()

      const run = startFind(
        options,
        (hits, found) => {
          if (!sender.isDestroyed()) sender.send('fs:find-hits', { id, hits, found })
        },
        (progress) => {
          if (!sender.isDestroyed()) sender.send('fs:find-progress', { id, ...progress })
        }
      )
      runs.set(id, run)
      const cancelOnDestroy = (): void => run.cancel()
      sender.once('destroyed', cancelOnDestroy)

      try {
        return { ok: true, data: await run.done }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      } finally {
        sender.removeListener('destroyed', cancelOnDestroy)
        if (runs.get(id) === run) runs.delete(id)
        if (runs.size === 0) findRuns.delete(sender.id)
      }
    }
  )

  ipcMain.on('fs:find-cancel', (event, id: string) => {
    if (typeof id === 'string') findRuns.get(event.sender.id)?.get(id)?.cancel()
  })

  ipcMain.handle('fs:dir-size', async (event, target: string): Promise<Result<DirSize>> => {
    if (typeof target !== 'string' || target.length === 0) {
      return { ok: false, error: { code: 'EINVAL', message: 'No directory to size' } }
    }

    // A folder inside an archive is sized from the listing that is already in
    // hand — every entry's stored size is known — so there is no walk and no
    // cancellation to track.
    if (isArchivePath(target)) {
      try {
        const { archive, inner } = splitArchivePath(target) as { archive: string; inner: string }
        return { ok: true, data: { bytes: await archiveDirSize(archive, inner) } }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }

    const sender = event.sender
    const walk: SizeWalk = { cancelled: false }
    let walks = sizeWalks.get(sender.id)
    if (!walks) {
      walks = new Set()
      sizeWalks.set(sender.id, walks)
    }
    walks.add(walk)

    try {
      // `stat` rather than `lstat` so a link to a folder is a folder here too,
      // exactly as the listing shows it: the walk below is what must not follow
      // the links *inside*.
      if (!(await fs.stat(target)).isDirectory()) {
        return {
          ok: false,
          error: {
            code: 'ENOTDIR',
            message: `"${path.basename(target)}" is not a directory`
          }
        }
      }

      const resolved = path.resolve(target)
      const data = await directorySize(
        resolved,
        (bytes) => {
          if (sender.isDestroyed()) return
          sender.send('fs:dir-size-progress', { path: resolved, bytes })
        },
        () => walk.cancelled || sender.isDestroyed()
      )

      // A taken-back walk has no answer: reporting a partial total as the size
      // of the folder would be worse than reporting nothing.
      if (data === null) {
        return { ok: false, error: { code: 'EABORTED', message: 'Size walk stopped' } }
      }
      return { ok: true, data }
    } catch (error) {
      return { ok: false, error: toFsError(error) }
    } finally {
      walks.delete(walk)
      if (walks.size === 0) sizeWalks.delete(sender.id)
    }
  })

  // Escape gives the walks back. A flag rather than an abort of a socket: the
  // walk is a set of fs calls already in flight, and the batch boundary is the
  // soonest it can honestly stop without leaving a readdir half-consumed.
  ipcMain.on('fs:dir-size-cancel', (event) => {
    const walks = sizeWalks.get(event.sender.id)
    if (!walks) return
    for (const walk of walks) walk.cancelled = true
  })

  // A transfer the user stopped. The flag is read between entries and at each
  // chunk; aborting the controller interrupts the file being streamed, which is
  // the soonest a copy can honestly stop — and the handler takes back the entry
  // it was half through, so a cancel leaves no partial file behind.
  ipcMain.on('fs:transfer-cancel', (event, id: unknown) => {
    if (typeof id !== 'string') return
    const control = transfers.get(event.sender.id)?.get(id)
    if (!control) return
    control.cancelled = true
    control.controller.abort()
  })

  // The answer to a collision a running copy or move is held on. The "… all"
  // forms are remembered for the rest of that transfer, so the same choice is not
  // asked again; cancel stops the transfer as the stop key would.
  ipcMain.on('fs:transfer-conflict-answer', (event, payload: unknown) => {
    const { id, requestId, choice } = (payload ?? {}) as {
      id?: unknown
      requestId?: unknown
      choice?: unknown
    }
    if (typeof id !== 'string' || typeof requestId !== 'string') return
    const control = transfers.get(event.sender.id)?.get(id)
    const pending = control?.conflicts.get(requestId)
    if (!control || !pending) return
    control.conflicts.delete(requestId)

    if (choice === 'overwriteAll') {
      control.decisions[pending.kind] = 'overwrite'
      pending.resolve('overwrite')
      return
    }
    if (choice === 'skipAll') {
      control.decisions[pending.kind] = 'skip'
      pending.resolve('skip')
      return
    }
    if (choice === 'cancel') {
      control.cancelled = true
      control.controller.abort()
      pending.resolve('cancel')
      return
    }
    pending.resolve(choice === 'overwrite' ? 'overwrite' : 'skip')
  })

  // How full the filesystem holding a pane's path is. The pane's title bar draws
  // it, and its listing carries the same reading (see `fs:list`); this is for the
  // callers that ask about a path on its own.
  ipcMain.handle('fs:disk-usage', async (_event, target: string): Promise<Result<DiskUsage>> => {
    if (typeof target !== 'string' || target.length === 0) {
      return { ok: false, error: { code: 'EINVAL', message: 'No path to measure' } }
    }
    try {
      return { ok: true, data: await diskUsageFor(target) }
    } catch (error) {
      return { ok: false, error: toFsError(error) }
    }
  })

  // The machine's mounted filesystems, for the occupancy chip's dropdown. The
  // path is the pane's, so the mount it is on is offered whatever its type.
  ipcMain.handle('fs:mounts', async (_event, target: string): Promise<Result<MountUsage[]>> => {
    if (typeof target !== 'string' || target.length === 0) {
      return { ok: false, error: { code: 'EINVAL', message: 'No path to look mounts up from' } }
    }
    try {
      return { ok: true, data: await mountsFor(target) }
    } catch (error) {
      return { ok: false, error: toFsError(error) }
    }
  })

  ipcMain.handle('fs:open', async (_event, target: string) => {
    // An entry inside an archive has no path the system could open; the message
    // is non-empty, which is how a failure travels back to the pane's notice.
    if (isArchivePath(target)) return 'Extract this entry to open it'
    return shell.openPath(target)
  })

  /**
   * A link in a typeset document, handed to the system's browser. Only the three
   * schemes a document may reasonably point at are accepted: the renderer is not
   * allowed to make the app launch an arbitrary local handler, and `file:` in
   * particular would be a way around the archive and path rules.
   */
  ipcMain.handle('fs:open-external', async (_event, url: string): Promise<boolean> => {
    if (typeof url !== 'string' || url.length === 0) return false
    let protocol: string
    try {
      protocol = new URL(url).protocol
    } catch {
      return false
    }
    if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'mailto:') return false
    try {
      await shell.openExternal(url)
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('fs:read', async (_event, target: string): Promise<Result<FileContent>> => {
    if (typeof target !== 'string' || target.length === 0) {
      return { ok: false, error: { code: 'EINVAL', message: 'No file to read' } }
    }
    try {
      if (isArchivePath(target)) {
        const { archive, inner } = splitArchivePath(target) as { archive: string; inner: string }
        return { ok: true, data: await readEntryForViewer(archive, inner, target) }
      }
      return { ok: true, data: await readFileForViewer(target) }
    } catch (error) {
      return { ok: false, error: toFsError(error) }
    }
  })

  ipcMain.handle('fs:read-image', async (_event, target: string): Promise<Result<ImagePreview>> => {
    if (typeof target !== 'string' || target.length === 0) {
      return { ok: false, error: { code: 'EINVAL', message: 'No image to read' } }
    }
    try {
      if (isArchivePath(target)) {
        const { archive, inner } = splitArchivePath(target) as { archive: string; inner: string }
        return { ok: true, data: await readEntryImageForPreview(archive, inner) }
      }
      return { ok: true, data: await readImageForPreview(target) }
    } catch (error) {
      return { ok: false, error: toFsError(error) }
    }
  })

  ipcMain.handle('fs:image-size', async (_event, target: string): Promise<PixelSize | null> => {
    if (typeof target !== 'string' || target.length === 0) return null
    // No shape is reserved for an entry inside an archive: measuring it would
    // mean streaming the whole entry for a prefix. The preview still arrives.
    if (isArchivePath(target)) return null
    try {
      return await readImageSizeForPreview(target)
    } catch {
      // Nothing to reserve is not an error the renderer can act on.
      return null
    }
  })

  ipcMain.handle(
    'fs:write',
    async (_event, target: string, text: string): Promise<Result<string>> => {
      if (typeof target !== 'string' || target.length === 0) {
        return { ok: false, error: { code: 'EINVAL', message: 'No file to write' } }
      }
      // Writing an entry back into an archive is the next phase; until then the
      // save is refused with a message rather than a path 7z would never see.
      if (isArchivePath(target)) {
        return {
          ok: false,
          error: { code: 'ENOTSUP', message: 'Saving inside an archive is not supported yet' }
        }
      }
      if (typeof text !== 'string') {
        return { ok: false, error: { code: 'EINVAL', message: 'Refusing to write non-text content' } }
      }

      const resolved = path.resolve(target)
      try {
        // Only an existing regular file (or a symlink to one) is a save target.
        // A directory, socket or device would either fail oddly or write into
        // something the editor never showed. A path that no longer exists is
        // allowed: re-saving a deleted file recreates it, as an editor should.
        try {
          const stats = await fs.lstat(resolved)
          if (!stats.isFile() && !stats.isSymbolicLink()) {
            return {
              ok: false,
              error: {
                code: 'EINVAL',
                message: `"${path.basename(resolved)}" is not a regular file`
              }
            }
          }
        } catch {
          // Missing target — a fresh save recreates it.
        }

        await fs.writeFile(resolved, text, 'utf8')
        return { ok: true, data: resolved }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }
  )

  ipcMain.handle('fs:reveal', (_event, target: string) => {
    // There is nothing to point at inside an archive; the archive file itself is
    // the closest real item to show.
    if (isArchivePath(target)) {
      const { archive } = splitArchivePath(target) as { archive: string }
      shell.showItemInFolder(archive)
      return
    }
    shell.showItemInFolder(target)
  })

  ipcMain.handle(
    'fs:rename',
    async (_event, source: string, target: string): Promise<Result<string>> => {
      try {
        if (typeof source !== 'string' || typeof target !== 'string') {
          return { ok: false, error: { code: 'EINVAL', message: 'Invalid rename arguments' } }
        }

        if (isArchivePath(source) || isArchivePath(target)) {
          return {
            ok: false,
            error: { code: 'ENOTSUP', message: 'Renaming inside an archive is not supported yet' }
          }
        }

        const from = path.resolve(source)
        const to = path.resolve(target)

        if (from === to) return { ok: true, data: to }

        if (from === path.parse(from).root) {
          return {
            ok: false,
            error: { code: 'EPERM', message: 'Refusing to rename a filesystem root' }
          }
        }

        // `rename` would silently clobber an existing target on POSIX, so make
        // the collision an error the pane can surface instead of data loss.
        try {
          await fs.lstat(to)
          return {
            ok: false,
            error: { code: 'EEXIST', message: `"${path.basename(to)}" already exists` }
          }
        } catch {
          // Target is free — proceed.
        }

        await fs.rename(from, to)
        return { ok: true, data: to }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }
  )

  /**
   * Replace the target of an existing symlink (Shift+F4).
   *
   * `target` is text stored in the link, not a path resolved here: a relative
   * target means the link's own folder, and the user may also be writing a
   * dangling one on purpose. So it is not trimmed, not made absolute and not
   * checked for existence — the listing's own red `→ target` says whether it
   * resolves afterwards.
   *
   * The write is one symlink and one rename in the link's own directory: the
   * rename replaces the link atomically, so a failure before it leaves the old
   * link untouched, and there is never a moment with no link at all. Clearing
   * the path with `unlink` first would give both up.
   *
   * This is the one write that must not go through `fs:write`: a write follows
   * the link and would edit the target file instead.
   */
  ipcMain.handle(
    'fs:relink',
    async (_event, link: string, target: string): Promise<Result<string>> => {
      try {
        if (typeof link !== 'string' || typeof target !== 'string') {
          return { ok: false, error: { code: 'EINVAL', message: 'Invalid link arguments' } }
        }
        if (target.length === 0 || target.includes('\0')) {
          return { ok: false, error: { code: 'EINVAL', message: 'A symbolic link needs a target' } }
        }
        if (isArchivePath(link)) {
          return {
            ok: false,
            error: { code: 'ENOTSUP', message: 'Editing links inside an archive is not supported' }
          }
        }

        const linkPath = path.resolve(link)
        const stats = await fs.lstat(linkPath)
        if (!stats.isSymbolicLink()) {
          return {
            ok: false,
            error: {
              code: 'EINVAL',
              message: `"${path.basename(linkPath)}" is not a symbolic link`
            }
          }
        }

        if ((await fs.readlink(linkPath)) === target) return { ok: true, data: linkPath }

        const temp = path.join(path.dirname(linkPath), `.mclink-${randomUUID()}`)
        try {
          // The target is the raw text, unlike a copy's `fs:symlink` caller,
          // which turns a source path into a target of its own.
          await fs.symlink(target, temp)
          await fs.rename(temp, linkPath)
        } catch (error) {
          await fs.rm(temp, { force: true }).catch(() => {})
          throw error
        }
        return { ok: true, data: linkPath }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }
  )

  /**
   * Make a directory for the pane the gesture was made in (F7). The name is
   * whatever the user typed: a plain folder name, or a path — absolute, or
   * relative to the pane's directory, exactly as the transfer dialogs resolve
   * their destination. Creation is deliberately *not* recursive: the gesture is
   * "make this directory", so a name that is already there (`EEXIST`) or one
   * whose parent is not (`ENOENT`) is the honest answer rather than something
   * papered over by making a chain of folders, and `recursive` would report an
   * existing directory as a silent success. The resolved directory that was made
   * is returned, so the pane can land its cursor on it.
   */
  ipcMain.handle(
    'fs:mkdir',
    async (_event, dir: string, name: string): Promise<Result<string>> => {
      if (typeof name !== 'string' || name.length === 0) {
        return { ok: false, error: { code: 'EINVAL', message: 'No directory name' } }
      }
      if (name.includes('\0')) {
        return { ok: false, error: { code: 'EINVAL', message: 'Invalid directory name' } }
      }

      if (isArchivePath(dir)) {
        return {
          ok: false,
          error: { code: 'ENOTSUP', message: 'Making a folder inside an archive is not supported yet' }
        }
      }

      // A relative name belongs to the pane the gesture was made in, not to the
      // process working directory — typing `sub` must mean `<pane>/sub`.
      const base =
        typeof dir === 'string' && dir.length > 0 ? path.resolve(dir) : process.cwd()
      const target = path.isAbsolute(name) ? path.resolve(name) : path.resolve(base, name)

      try {
        await fs.mkdir(target, { recursive: false })
        return { ok: true, data: target }
      } catch (error) {
        // A name that is already taken reads better named than quoted from the
        // machine's own `mkdir` failure, exactly as rename's collision does.
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          return {
            ok: false,
            error: { code: 'EEXIST', message: `"${path.basename(target)}" already exists` }
          }
        }
        return { ok: false, error: toFsError(error) }
      }
    }
  )

  ipcMain.handle(
    'fs:copy',
    async (
      event,
      id: unknown,
      sources: string[],
      destination: string,
      baseDir: string
    ): Promise<Result<CopyOutcome>> => {
      if (typeof destination !== 'string' || destination.length === 0) {
        return { ok: false, error: { code: 'EINVAL', message: 'No destination directory' } }
      }
      if (!Array.isArray(sources)) {
        return { ok: false, error: { code: 'EINVAL', message: 'Invalid copy arguments' } }
      }

      if (sources.some((source) => isArchivePath(source)) || isArchivePath(destination)) {
        return {
          ok: false,
          error: { code: 'ENOTSUP', message: 'Copying into or out of an archive is not supported yet' }
        }
      }

      // A relative destination belongs to the pane being copied from, not to
      // the process working directory — typing `sub` must mean `<pane>/sub`.
      const base =
        typeof baseDir === 'string' && baseDir.length > 0 ? path.resolve(baseDir) : process.cwd()
      const dest = path.isAbsolute(destination)
        ? path.resolve(destination)
        : path.resolve(base, destination)

      const valid = sources.filter(
        (source): source is string => typeof source === 'string' && source.length > 0
      )

      // A trailing separator means "a directory", the way a shell reads it, and
      // is how one asks for a fresh folder when a single entry could also be a
      // rename.
      const forceDirectory = /[/\\]$/.test(destination)

      // A `*` in the last component names each entry rather than being a name:
      // `*.backup` copies `a.txt` to `a.txt.backup`. The destination is then the
      // folder that mask sits in, and every entry lands there under its own name.
      const pattern = forceDirectory ? null : destinationPattern(path.basename(destination))

      let destStats: Stats | null = null
      if (pattern === null) {
        try {
          destStats = await fs.lstat(dest)
        } catch {
          destStats = null
        }
      }

      // The destination is a directory to copy *into* when it already is one, or
      // when a path that does not exist yet can only be a folder because several
      // entries share it (a trailing separator asks for the same, and a mask
      // always does). Otherwise — a single entry naming a path that is not a
      // directory — it is the copy's new name: `a.txt` -> `b.txt` copies to
      // `b.txt`, rather than making a `b.txt` folder and copying `a.txt` inside
      // it. This mirrors `fs:move`.
      const intoDirectory =
        pattern !== null ||
        (destStats?.isDirectory() ?? false) ||
        (!destStats && (forceDirectory || valid.length > 1))

      if (intoDirectory && destStats && !destStats.isDirectory()) {
        return {
          ok: false,
          error: { code: 'ENOTDIR', message: `"${path.basename(dest)}" is not a directory` }
        }
      }

      if (!intoDirectory && valid.length > 1) {
        return {
          ok: false,
          error: {
            code: 'ENOTDIR',
            message: 'Copying several entries needs an existing destination directory'
          }
        }
      }

      // A folder destination the dialog named but that does not exist yet is
      // created, so typing a fresh folder name works instead of failing on a
      // missing parent. A mask's folder is its parent; the mask itself is never
      // a literal path to make.
      const destDir = intoDirectory && pattern === null ? dest : path.dirname(dest)
      if (intoDirectory && !destStats) {
        try {
          await fs.mkdir(destDir, { recursive: true })
        } catch (error) {
          return { ok: false, error: toFsError(error) }
        }
      }

      const sender = event.sender
      const transferId = typeof id === 'string' ? id : ''
      const control = newTransferControl()
      if (transferId) registerTransfer(sender.id, transferId, control)

      let copiedBytes = 0
      let totalBytes = 0
      let filesDone = 0
      let totalFiles = 0
      /** The file being written, as the log shows it, or null between files. */
      let inFlight: TransferFileProgress | null = null
      const started: TransferFileStart[] = []
      let skippedCount = 0
      let lastReport = 0
      let sourceRoot = ''

      const report = (force: boolean): void => {
        if (!transferId || sender.isDestroyed()) return
        const now = Date.now()
        if (!force && now - lastReport < TRANSFER_REPORT_MS) return
        lastReport = now
        sender.send('fs:transfer-progress', {
          id: transferId,
          copied: copiedBytes,
          total: totalBytes,
          started: started.splice(0),
          inFlight: inFlight === null ? [] : [inFlight],
          files: filesDone,
          totalFiles
        })
      }

      const hooks: CopyHooks = {
        bytes: (count) => {
          copiedBytes += count
          if (inFlight !== null) inFlight.copied += count
          report(false)
        },
        file: (file, size) => {
          const name = copyCurrent(sourceRoot, file)
          control.current = name
          inFlight = { name, copied: 0, total: size }
          noteFileStart(started, name, size)
          report(false)
        },
        fileDone: () => {
          filesDone += 1
          inFlight = null
        },
        skipped: () => {
          skippedCount += 1
        }
      }

      const ask: AskConflict = (kind, from, to) =>
        askConflict(sender, transferId, control, kind, from, to)

      try {
        // Weigh the whole transfer up front so the bar is determinate from the
        // first chunk; a tree with nothing to weigh stays at zero, and the bar
        // slides rather than claim a fraction it does not know.
        const measuring = measureReporter(sender, transferId)
        for (const source of valid) {
          if (control.cancelled) break
          const measured = await measureCopy(
            path.resolve(source),
            control,
            measuring.tally,
            measuring.count,
            measuring.found
          )
          totalBytes += measured.bytes
          totalFiles += measured.files
        }
        report(true)

        const copied: string[] = []
        const failed: CopyFailure[] = []

        for (const source of valid) {
          if (control.cancelled) break
          const from = path.resolve(source)
          const to =
            pattern !== null
              ? path.join(destDir, patternedName(pattern, path.basename(from)))
              : intoDirectory
                ? path.join(dest, path.basename(from))
                : dest
          control.current = path.basename(from)
          sourceRoot = from

          // A copy onto itself — a mask that leaves the name alone, or the field
          // naming the entry it is copying — is refused rather than asked about:
          // overwriting would remove the source it is still reading from.
          if (to === from) {
            failed.push({
              path: from,
              error: { code: 'EINVAL', message: 'The source and the destination are the same' }
            })
            continue
          }

          const existed = await pathExists(to)
          try {
            // A directory cannot be copied into itself or into one of its own
            // descendants: that would recurse without end.
            if (to.startsWith(from + path.sep)) {
              failed.push({
                path: from,
                error: { code: 'EINVAL', message: 'Cannot copy a directory into itself' }
              })
              continue
            }

            // The copy is our own recursive stream rather than `fs.cp`, which
            // reports no bytes: a link is preserved, a file streamed, a folder
            // walked, and the bytes and files counted along the way. A name that
            // is already taken is put to the user by `ask`, not clobbered.
            const before = skippedCount
            await copyTree(from, to, hooks, control, ask)
            if (skippedCount === before) copied.push(to)
          } catch (error) {
            // A cancelled entry is a half-written tree: take it back rather than
            // leaving a partial copy the next attempt would refuse as existing —
            // but not a target that was already there (a merge), which is not
            // ours to remove.
            if (control.cancelled || (error as NodeJS.ErrnoException).code === 'EABORTED') {
              if (!existed) await fs.rm(to, { recursive: true, force: true }).catch(() => {})
              break
            }
            failed.push({ path: from, error: toFsError(error) })
          }
        }

        if (control.cancelled) {
          return { ok: false, error: { code: 'EABORTED', message: 'Copy cancelled' } }
        }
        report(true)
        return { ok: true, data: { copied, failed, destination: destDir, skipped: skippedCount } }
      } catch (error) {
        // A cancellation raised while weighing, or any other escape, still
        // answers as a Result rather than rejecting across the bridge.
        return { ok: false, error: toFsError(error) }
      } finally {
        if (transferId) releaseTransfer(sender.id, transferId)
      }
    }
  )

  /**
   * Extract part of an archive into a folder. The destination is always the
   * folder the entries land in — unlike a copy's, it can never be a new name —
   * and it is made when it is not there, because that is what the dialog's
   * default (the archive's own name, less its extension) is: a folder that does
   * not exist yet.
   *
   * Every collision is settled *before* 7z is started. An extraction cannot be
   * held open to ask a question the way `copyTree` is, and 7z has no per-name
   * answer, so the names the user chose to leave are simply not passed to it and
   * the ones they said to write are, with `-aoa` making the write final. A
   * folder onto a folder is the one merge; anything else is replaced, and a
   * target of the wrong kind is cleared first so 7z never trips over it.
   *
   * The progress, the stop and the "… all" answers are the copy's own machinery,
   * under the copy's own id and events.
   */
  ipcMain.handle(
    'fs:extract',
    async (
      event,
      id: unknown,
      archivePath: unknown,
      inner: unknown,
      names: unknown,
      destinationField: unknown
    ): Promise<Result<CopyOutcome>> => {
      if (typeof archivePath !== 'string' || archivePath.length === 0) {
        return { ok: false, error: { code: 'EINVAL', message: 'No archive to extract' } }
      }
      if (isArchivePath(archivePath)) {
        return {
          ok: false,
          error: {
            code: 'ENOTSUP',
            message: 'Extracting a place inside an archive is not supported yet'
          }
        }
      }
      if (typeof destinationField !== 'string' || destinationField.length === 0) {
        return { ok: false, error: { code: 'EINVAL', message: 'No destination folder' } }
      }

      const sender = event.sender
      const transferId = typeof id === 'string' ? id : ''
      const archive = path.resolve(archivePath)
      const where = typeof inner === 'string' ? inner : ''
      const wanted = Array.isArray(names)
        ? names.filter((name): name is string => typeof name === 'string' && name.length > 0)
        : []

      // A relative destination is read from the archive's own place, the way the
      // pane reads its own `..`: at the archive's root `..` leaves to the folder
      // holding it. See `resolveExtractDestination`.
      const dest = path.isAbsolute(destinationField)
        ? path.resolve(destinationField)
        : resolveExtractDestination(archive, destinationField)

      const control = newTransferControl()
      if (transferId) registerTransfer(sender.id, transferId, control)

      /** The top-level entries this run writes, and whether each was already there. */
      const placed: { path: string; existed: boolean }[] = []
      let destMade = false
      /**
       * Where 7z writes when the selection has a path prefix to drop: a folder of
       * the destination's own filesystem, so the entries can be renamed into place
       * rather than copied across one.
       */
      let staging: string | null = null

      const dropStaging = async (): Promise<void> => {
        if (staging === null) return
        await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
        staging = null
      }

      try {
        const destStats = await fs.lstat(dest).catch(() => null)
        if (destStats && !destStats.isDirectory()) {
          return {
            ok: false,
            error: { code: 'ENOTDIR', message: `"${path.basename(dest)}" is not a folder` }
          }
        }

        const plan = await planExtraction(archive, where, wanted)
        const missing: CopyFailure[] = [
          ...plan.missing.map((name) => ({
            path: `${archive}/${name}`,
            error: { code: 'ENOENT', message: 'The archive does not hold this entry' }
          })),
          ...plan.unsafe.map((name) => ({
            path: `${archive}/${name}`,
            error: { code: 'EINVAL', message: "This entry's path would leave the destination" }
          }))
        ]

        const include: {
          name: string
          relative: string
          bytes: number
          files: number
          existed: boolean
        }[] = []
        let skipped = 0

        for (const top of plan.top) {
          if (control.cancelled) throw abortError()
          const to = path.join(dest, top.relative)
          const stats = await fs.lstat(to).catch(() => null)
          if (stats === null) {
            include.push({
              name: top.name,
              relative: top.relative,
              bytes: top.bytes,
              files: top.files,
              existed: false
            })
            continue
          }

          // A folder onto a folder merges; anything else replaces what is there.
          const kind: ConflictKind = top.isDir && stats.isDirectory() ? 'directory' : 'file'
          const choice = await askConflictWith(sender, transferId, control, kind, {
            source: `${archive}/${top.name}`,
            target: to,
            sourceSize: top.isDir ? null : top.bytes,
            sourceMtime: top.mtimeMs > 0 ? top.mtimeMs : null,
            targetSize: stats.isFile() ? stats.size : null,
            targetMtime: stats.mtimeMs
          })
          if (choice === 'skip') {
            skipped += 1
            continue
          }
          if (choice === 'cancel') throw abortError()

          // 7z can replace a file in place but cannot make a file out of a folder
          // (or the other way round), so a target of the wrong kind goes first —
          // the answer to the collision was "overwrite", and this is what that
          // means for a shape 7z cannot merge.
          if (top.isDir !== stats.isDirectory()) {
            await fs.rm(to, { recursive: true, force: true })
          }
          include.push({
            name: top.name,
            relative: top.relative,
            bytes: top.bytes,
            files: top.files,
            existed: true
          })
        }

        for (const entry of include) {
          placed.push({ path: path.join(dest, entry.relative), existed: entry.existed })
        }

        if (include.length === 0) {
          // Everything chosen is already there (or the archive is empty): there
          // is nothing to write, and a folder made for nothing is not left behind.
          return {
            ok: true,
            data: {
              copied: [],
              failed: missing,
              destination: dest,
              skipped
            }
          }
        }

        await fs.mkdir(dest, { recursive: true })
        destMade = destStats === null

        let totalBytes = 0
        let totalFiles = 0
        for (const entry of include) {
          totalBytes += entry.bytes
          totalFiles += entry.files
        }

        let doneBytes = 0
        let doneFiles = 0
        /** The entry 7z is writing now, as the log shows it, or null before it. */
        let inFlight: TransferFileProgress | null = null
        const started: TransferFileStart[] = []
        let lastReport = 0

        const report = (force: boolean): void => {
          if (!transferId || sender.isDestroyed()) return
          const now = Date.now()
          if (!force && now - lastReport < TRANSFER_REPORT_MS) return
          lastReport = now
          sender.send('fs:transfer-progress', {
            id: transferId,
            copied: doneBytes + (inFlight?.copied ?? 0),
            total: totalBytes,
            started: started.splice(0),
            inFlight: inFlight === null ? [] : [inFlight],
            files: doneFiles,
            totalFiles
          })
        }

        const hooks: ExtractHooks = {
          entry: (name, size) => {
            // The entry that was in flight is finished: 7z names the next one
            // only once the previous is written whole.
            if (inFlight !== null) {
              doneBytes += inFlight.total
              doneFiles += 1
            }
            control.current = name
            inFlight = { name, copied: 0, total: size }
            noteFileStart(started, name, size)
            report(false)
          },
          written: (bytes) => {
            if (inFlight !== null) inFlight.copied = bytes
            report(false)
          }
        }

        // 7z writes the paths the archive stores and cannot be told to drop a
        // prefix, so a selection made inside a folder is extracted into a staging
        // folder and each top-level entry is then renamed into place — that is
        // what makes the gesture mean "these files, here" rather than "the folders
        // that hold them". A whole archive has no prefix to drop and goes straight
        // into the destination.
        const needsStaging = include.some((entry) => entry.name !== entry.relative)
        if (needsStaging) staging = await fs.mkdtemp(path.join(dest, '.mc-extract-'))
        const into = staging ?? dest

        report(true)
        await extractArchive({
          archive,
          innerTar: plan.innerTar,
          names: include.map((entry) => entry.name),
          destination: into,
          hooks,
          signal: control.controller.signal
        })

        const failed: CopyFailure[] = [...missing]

        if (staging !== null) {
          const stagingDir = staging
          // A rename reports nothing, and the bar already carries the extraction
          // it just watched; this only names the entry being put in place.
          const moveHooks: CopyHooks = {
            bytes: () => undefined,
            file: (file) => {
              control.current = path.relative(stagingDir, file)
            },
            fileDone: () => undefined,
            skipped: () => undefined
          }
          // Every collision was answered before anything was written, so a merge
          // inside a folder that is already there is the same answer.
          const overwrite: AskConflict = async () => 'overwrite'
          for (const entry of include) {
            if (control.cancelled) throw abortError()
            control.current = entry.relative
            try {
              await moveEntry(
                path.join(stagingDir, entry.name),
                path.join(dest, entry.relative),
                moveHooks,
                control,
                overwrite
              )
            } catch (error) {
              if (control.cancelled) throw abortError()
              failed.push({ path: path.join(dest, entry.relative), error: toFsError(error) })
            }
          }
        }

        // The job's own last reading: a bar that stopped at the last tick would
        // not say the extraction finished.
        doneBytes = totalBytes
        inFlight = null
        report(true)

        return {
          ok: true,
          data: {
            copied: include.map((entry) => path.join(dest, entry.relative)),
            failed,
            destination: dest,
            skipped
          }
        }
      } catch (error) {
        if (control.cancelled || (error as NodeJS.ErrnoException).code === 'EABORTED') {
          // A stopped extraction takes back the entries that were not there
          // before, and the folder it made — exactly as a stopped copy takes its
          // half-written entry back. A merge is not ours to unmake.
          await dropStaging()
          for (const entry of placed) {
            if (!entry.existed) await fs.rm(entry.path, { recursive: true, force: true }).catch(() => undefined)
          }
          if (destMade) await fs.rmdir(dest).catch(() => undefined)
          return { ok: false, error: { code: 'EABORTED', message: 'Extraction cancelled' } }
        }
        return { ok: false, error: toFsError(error) }
      } finally {
        await dropStaging()
        if (transferId) releaseTransfer(sender.id, transferId)
      }
    }
  )

  /**
   * Write a new archive from a selection — the compress dialog's one operation.
   * It is local-only (7z is this machine's), and it never edits an archive that
   * exists: the new one is written under a temporary name and renamed into place
   * only once it is whole, so a stop or a failure leaves whatever was there
   * untouched. A taken name is the same question a copy's is, asked before the
   * first byte is written.
   */
  ipcMain.handle(
    'fs:compress',
    async (
      event,
      id: unknown,
      dir: unknown,
      names: unknown,
      archiveField: unknown,
      formatField: unknown
    ): Promise<Result<CopyOutcome>> => {
      if (typeof dir !== 'string' || dir.length === 0 || isArchivePath(dir)) {
        return { ok: false, error: { code: 'EINVAL', message: 'No folder to compress into' } }
      }
      const format = COMPRESS_FORMATS.find((candidate) => candidate.id === formatField)?.id
      if (format === undefined) {
        return { ok: false, error: { code: 'EINVAL', message: 'Unknown archive format' } }
      }

      const requested = typeof archiveField === 'string' ? archiveField.trim() : ''
      if (
        requested === '' ||
        requested === '.' ||
        requested === '..' ||
        requested.includes('/') ||
        requested.includes('\\')
      ) {
        return {
          ok: false,
          error: { code: 'EINVAL', message: 'The archive needs a plain file name' }
        }
      }

      const folder = path.resolve(dir)
      const output = path.join(folder, withArchiveExtension(requested, format))
      const inputs = [
        ...new Set(
          (Array.isArray(names) ? names : [])
            .filter((name): name is string => typeof name === 'string' && name.length > 0)
            .map((name) => path.resolve(folder, name))
            .filter((name) => name !== folder && name.startsWith(folder + path.sep))
        )
      ]
      if (inputs.length === 0) {
        return { ok: false, error: { code: 'EINVAL', message: 'Nothing to compress' } }
      }
      if (inputs.includes(output)) {
        return {
          ok: false,
          error: {
            code: 'EINVAL',
            message: 'The archive cannot be one of the files it would hold'
          }
        }
      }

      const sender = event.sender
      const transferId = typeof id === 'string' ? id : ''
      const control = newTransferControl()
      if (transferId) registerTransfer(sender.id, transferId, control)

      const temp = path.join(folder, `.mc-compress-${randomUUID()}${archiveExtension(format)}`)

      try {
        const existing = await fs.lstat(output).catch(() => null)
        if (existing?.isDirectory()) {
          return {
            ok: false,
            error: { code: 'EISDIR', message: `"${path.basename(output)}" is a folder` }
          }
        }
        if (existing) {
          const choice = await askConflictWith(sender, transferId, control, 'file', {
            source: output,
            target: output,
            sourceSize: null,
            sourceMtime: null,
            targetSize: existing.size,
            targetMtime: existing.mtimeMs
          })
          if (choice === 'cancel' || choice === 'skip') throw abortError()
        }

        let totalBytes = 0
        let totalFiles = 0
        const measuring = measureReporter(sender, transferId)
        for (const input of inputs) {
          if (control.cancelled) throw abortError()
          const measured = await measureCopy(
            input,
            control,
            measuring.tally,
            measuring.count,
            measuring.found
          )
          totalBytes += measured.bytes
          totalFiles += measured.files
        }

        let doneBytes = 0
        let doneFiles = 0
        /** The entry 7z is compressing now, as the log shows it, or null. */
        let inFlight: TransferFileProgress | null = null
        const started: TransferFileStart[] = []
        let lastReport = 0

        const report = (force: boolean): void => {
          if (!transferId || sender.isDestroyed()) return
          const now = Date.now()
          if (!force && now - lastReport < TRANSFER_REPORT_MS) return
          lastReport = now
          sender.send('fs:transfer-progress', {
            id: transferId,
            copied: doneBytes,
            total: totalBytes,
            started: started.splice(0),
            inFlight: inFlight === null ? [] : [inFlight],
            files: doneFiles,
            totalFiles
          })
        }

        const hooks: CompressHooks = {
          entry: (name) => {
            // A tar holds directory records too; they are not files the count
            // promised, and there is nothing of theirs being compressed.
            if (name.endsWith('/')) return
            control.current = name
            doneFiles += 1
            inFlight = { name, copied: 0, total: 0 }
            noteFileStart(started, name, 0)
            report(false)
          },
          progress: (copied, total) => {
            doneBytes = copied
            totalBytes = total
            report(false)
          }
        }

        report(true)
        await compressArchive({
          dir: folder,
          names: inputs.map((input) => path.relative(folder, input)),
          output: temp,
          format,
          inputBytes: totalBytes,
          inputFiles: totalFiles,
          hooks,
          signal: control.controller.signal
        })

        // A rename replaces a file atomically where the platform allows it; one
        // that refuses is cleared first, the answer to its collision already given.
        try {
          await fs.rename(temp, output)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') throw error
          await fs.rm(output, { force: true })
          await fs.rename(temp, output)
        }

        doneBytes = totalBytes
        inFlight = null
        report(true)

        return {
          ok: true,
          data: { copied: [output], failed: [], destination: folder, skipped: 0 }
        }
      } catch (error) {
        if (control.cancelled || (error as NodeJS.ErrnoException).code === 'EABORTED') {
          return { ok: false, error: { code: 'EABORTED', message: 'Compression cancelled' } }
        }
        return { ok: false, error: toFsError(error) }
      } finally {
        await fs.rm(temp, { force: true }).catch(() => undefined)
        if (transferId) releaseTransfer(sender.id, transferId)
      }
    }
  )

  /**
   * A copy or move whose two ends are different targets. The renderer names the
   * target on each side because a pane's own API is scoped to its host and
   * cannot answer for the other; the app is the only thing that can see both.
   */
  ipcMain.handle(
    'fs:cross-copy',
    async (
      event,
      id: unknown,
      sourceTarget: unknown,
      sources: string[],
      destTarget: unknown,
      destination: string,
      baseDir: string
    ): Promise<Result<CopyOutcome>> => {
      try {
        const answer = await runCrossTransfer(
          event.sender,
          typeof id === 'string' ? id : '',
          String(sourceTarget ?? ''),
          Array.isArray(sources) ? sources : [],
          String(destTarget ?? ''),
          typeof destination === 'string' ? destination : '',
          typeof baseDir === 'string' ? baseDir : '',
          false
        )
        return answer as Result<CopyOutcome>
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }
  )

  ipcMain.handle(
    'fs:cross-move',
    async (
      event,
      id: unknown,
      sourceTarget: unknown,
      sources: string[],
      destTarget: unknown,
      destination: string,
      baseDir: string
    ): Promise<Result<MoveOutcome>> => {
      try {
        const answer = await runCrossTransfer(
          event.sender,
          typeof id === 'string' ? id : '',
          String(sourceTarget ?? ''),
          Array.isArray(sources) ? sources : [],
          String(destTarget ?? ''),
          typeof destination === 'string' ? destination : '',
          typeof baseDir === 'string' ? baseDir : '',
          true
        )
        return answer as Result<MoveOutcome>
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }
  )

  ipcMain.handle(
    'fs:move',
    async (
      event,
      id: unknown,
      sources: string[],
      destination: string,
      baseDir: string
    ): Promise<Result<MoveOutcome>> => {
      if (typeof destination !== 'string' || destination.length === 0) {
        return { ok: false, error: { code: 'EINVAL', message: 'No destination directory' } }
      }
      if (!Array.isArray(sources)) {
        return { ok: false, error: { code: 'EINVAL', message: 'Invalid move arguments' } }
      }

      if (sources.some((source) => isArchivePath(source)) || isArchivePath(destination)) {
        return {
          ok: false,
          error: { code: 'ENOTSUP', message: 'Moving into or out of an archive is not supported yet' }
        }
      }

      // A relative destination belongs to the pane being moved from, exactly as
      // for copy: typing `sub` must mean `<pane>/sub`.
      const base =
        typeof baseDir === 'string' && baseDir.length > 0 ? path.resolve(baseDir) : process.cwd()
      const dest = path.isAbsolute(destination)
        ? path.resolve(destination)
        : path.resolve(base, destination)

      const valid = sources.filter(
        (source): source is string => typeof source === 'string' && source.length > 0
      )

      // A trailing separator means "a directory", the way a shell reads it, and
      // is how one asks for a fresh folder when a single entry could also be a
      // rename.
      const forceDirectory = /[/\\]$/.test(destination)

      // A `*` in the last component names each entry rather than being a name:
      // `*.backup` moves `a.txt` to `a.txt.backup`. The destination is then the
      // folder that mask sits in, and every entry lands there under its own name.
      const pattern = forceDirectory ? null : destinationPattern(path.basename(destination))

      let destStats: Stats | null = null
      if (pattern === null) {
        try {
          destStats = await fs.lstat(dest)
        } catch {
          destStats = null
        }
      }

      // The destination is a directory to move *into* when it already is one, or
      // when a path that does not exist yet can only be a folder because several
      // entries share it (a trailing separator asks for the same, and a mask
      // always does). Otherwise — a single entry naming a path that is not a
      // directory — it is the entry's new name: `blah` -> `blah2` renames,
      // rather than making a `blah2` folder and moving `blah` inside it.
      const intoDirectory =
        pattern !== null ||
        (destStats?.isDirectory() ?? false) ||
        (!destStats && (forceDirectory || valid.length > 1))

      if (intoDirectory && destStats && !destStats.isDirectory()) {
        return {
          ok: false,
          error: { code: 'ENOTDIR', message: `"${path.basename(dest)}" is not a directory` }
        }
      }

      if (!intoDirectory && valid.length > 1) {
        return {
          ok: false,
          error: {
            code: 'ENOTDIR',
            message: 'Moving several entries needs an existing destination directory'
          }
        }
      }

      // A folder destination the dialog named but that does not exist yet is
      // created, so typing a fresh folder name works instead of failing on a
      // missing parent. A mask's folder is its parent; the mask itself is never
      // a literal path to make.
      const destDir = intoDirectory && pattern === null ? dest : path.dirname(dest)
      if (intoDirectory && !destStats) {
        try {
          await fs.mkdir(destDir, { recursive: true })
        } catch (error) {
          return { ok: false, error: toFsError(error) }
        }
      }

      const sender = event.sender
      const transferId = typeof id === 'string' ? id : ''
      const control = newTransferControl()
      if (transferId) registerTransfer(sender.id, transferId, control)

      // A move within one filesystem is a rename and reports nothing; only the
      // part that must be copied — an entry on another device than the
      // destination — is weighed, and it is weighed up front so the bar is
      // determinate from the first file, exactly as a copy's is.
      let copiedBytes = 0
      let totalBytes = 0
      let filesDone = 0
      let totalFiles = 0
      /** The file being written, as the log shows it, or null between files. */
      let inFlight: TransferFileProgress | null = null
      const started: TransferFileStart[] = []
      let skippedCount = 0
      let lastReport = 0
      let sourceRoot = ''

      const report = (force: boolean): void => {
        if (!transferId || sender.isDestroyed()) return
        const now = Date.now()
        if (!force && now - lastReport < TRANSFER_REPORT_MS) return
        lastReport = now
        sender.send('fs:transfer-progress', {
          id: transferId,
          copied: copiedBytes,
          total: totalBytes,
          started: started.splice(0),
          inFlight: inFlight === null ? [] : [inFlight],
          files: filesDone,
          totalFiles
        })
      }

      const hooks: CopyHooks = {
        bytes: (count) => {
          copiedBytes += count
          if (inFlight !== null) inFlight.copied += count
          report(false)
        },
        file: (file, size) => {
          const name = copyCurrent(sourceRoot, file)
          control.current = name
          inFlight = { name, copied: 0, total: size }
          noteFileStart(started, name, size)
          report(false)
        },
        fileDone: () => {
          filesDone += 1
          inFlight = null
        },
        skipped: () => {
          skippedCount += 1
        }
      }

      const ask: AskConflict = (kind, from, to) =>
        askConflict(sender, transferId, control, kind, from, to)

      try {
        const moved: string[] = []
        const failed: MoveFailure[] = []

        // The entries that pass every check, with where each is going. A root, or
        // a move into a directory's own descendant, is refused before any work.
        const pairs: Array<{ from: string; to: string }> = []
        for (const source of valid) {
          const from = path.resolve(source)
          const to =
            pattern !== null
              ? path.join(destDir, patternedName(pattern, path.basename(from)))
              : intoDirectory
                ? path.join(dest, path.basename(from))
                : dest

          // Moving an entry to where it already is leaves it where it is.
          if (from === to) continue

          if (from === path.parse(from).root) {
            failed.push({
              path: from,
              error: { code: 'EPERM', message: 'Refusing to move a filesystem root' }
            })
            continue
          }

          // A directory cannot be moved into itself or into one of its own
          // descendants.
          if (to.startsWith(from + path.sep)) {
            failed.push({
              path: from,
              error: { code: 'EINVAL', message: 'Cannot move a directory into itself' }
            })
            continue
          }

          pairs.push({ from, to })
        }

        // Weigh only what has to be copied across: an entry on another device
        // than the destination cannot be renamed, so it will be streamed.
        const destDevice = await deviceOf(destDir)
        const measuring = measureReporter(sender, transferId)
        for (const { from } of pairs) {
          if (control.cancelled) break
          const fromDevice = await deviceOf(from)
          if (destDevice === null || fromDevice === null || fromDevice !== destDevice) {
            const measured = await measureCopy(
              from,
              control,
              measuring.tally,
              measuring.count,
              measuring.found
            )
            totalBytes += measured.bytes
            totalFiles += measured.files
          }
        }
        report(true)

        for (const { from, to } of pairs) {
          if (control.cancelled) break
          control.current = path.basename(from)
          sourceRoot = from
          const existed = await pathExists(to)
          const before = skippedCount
          try {
            await moveEntry(from, to, hooks, control, ask)
            if (skippedCount === before) moved.push(to)
          } catch (error) {
            if (control.cancelled || (error as NodeJS.ErrnoException).code === 'EABORTED') {
              // Take back a copy this transfer was part way through — but not a
              // target that was already there (a merge), which is not ours to
              // remove.
              if (!existed) await fs.rm(to, { recursive: true, force: true }).catch(() => {})
              break
            }
            failed.push({ path: from, error: toFsError(error) })
          }
        }

        if (control.cancelled) {
          return { ok: false, error: { code: 'EABORTED', message: 'Move cancelled' } }
        }
        report(true)
        return { ok: true, data: { moved, failed, destination: destDir, skipped: skippedCount } }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      } finally {
        if (transferId) releaseTransfer(sender.id, transferId)
      }
    }
  )

  ipcMain.handle(
    'fs:delete',
    async (event, id: unknown, targets: string[]): Promise<Result<DeleteOutcome>> => {
      if (!Array.isArray(targets)) {
        return { ok: false, error: { code: 'EINVAL', message: 'Invalid delete arguments' } }
      }

      if (targets.some((target) => typeof target === 'string' && isArchivePath(target))) {
        return {
          ok: false,
          error: { code: 'ENOTSUP', message: 'Deleting inside an archive is not supported yet' }
        }
      }

      const sender = event.sender
      const transferId = typeof id === 'string' ? id : ''
      const control = newTransferControl()
      if (transferId) registerTransfer(sender.id, transferId, control)

      let bytesDone = 0
      let totalBytes = 0
      let filesDone = 0
      let totalFiles = 0
      /** The entry being removed, as the log shows it, or null between entries. */
      let inFlight: TransferFileProgress | null = null
      const started: TransferFileStart[] = []
      let lastReport = 0
      let sourceRoot = ''

      const report = (force: boolean): void => {
        if (!transferId || sender.isDestroyed()) return
        const now = Date.now()
        if (!force && now - lastReport < TRANSFER_REPORT_MS) return
        lastReport = now
        sender.send('fs:transfer-progress', {
          id: transferId,
          copied: bytesDone,
          total: totalBytes,
          started: started.splice(0),
          inFlight: inFlight === null ? [] : [inFlight],
          files: filesDone,
          totalFiles
        })
      }

      const hooks: CopyHooks = {
        bytes: (count) => {
          bytesDone += count
          if (inFlight !== null) inFlight.copied += count
          report(false)
        },
        file: (file, size) => {
          const name = copyCurrent(sourceRoot, file)
          control.current = name
          inFlight = { name, copied: 0, total: size }
          noteFileStart(started, name, size)
          report(false)
        },
        fileDone: () => {
          filesDone += 1
          inFlight = null
        },
        // A delete has no collisions: nothing is left alone.
        skipped: () => {}
      }

      const deleted: string[] = []
      const failed: DeleteFailure[] = []

      try {
        // A filesystem root is refused before anything is measured: weighing one
        // would walk the whole disk, and there is nothing a walk would decide.
        const removable: string[] = []
        for (const target of targets) {
          if (typeof target !== 'string' || target.length === 0) continue
          const resolved = path.resolve(target)
          if (resolved === path.parse(resolved).root) {
            failed.push({
              path: resolved,
              error: { code: 'EPERM', message: 'Refusing to delete a filesystem root' }
            })
            continue
          }
          removable.push(resolved)
        }

        const measuring = measureReporter(sender, transferId)
        for (const target of removable) {
          if (control.cancelled) break
          const measured = await measureCopy(
            target,
            control,
            measuring.tally,
            measuring.count,
            measuring.found
          )
          totalBytes += measured.bytes
          totalFiles += measured.files
        }
        report(true)

        for (const resolved of removable) {
          if (control.cancelled) break
          control.current = path.basename(resolved)
          sourceRoot = resolved
          try {
            await deleteTree(resolved, hooks, control)
            deleted.push(resolved)
          } catch (error) {
            // A stop is not an entry's failure: it leaves the tree half removed
            // where it stood and the caller reports the stop itself.
            if (control.cancelled || (error as NodeJS.ErrnoException).code === 'EABORTED') break
            failed.push({ path: resolved, error: toFsError(error) })
          }
        }

        if (control.cancelled) {
          return { ok: false, error: { code: 'EABORTED', message: 'Delete cancelled' } }
        }
        report(true)
        return { ok: true, data: { deleted, failed } }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      } finally {
        if (transferId) releaseTransfer(sender.id, transferId)
      }
    }
  )

  ipcMain.handle(
    'fs:hide-add',
    async (_event, dir: string, names: string[]): Promise<Result<HideOutcome>> => {
      if (typeof dir !== 'string' || dir.length === 0 || !isNameList(names)) {
        return { ok: false, error: { code: 'EINVAL', message: 'No entry to hide' } }
      }

      if (isArchivePath(dir)) {
        return {
          ok: false,
          error: { code: 'ENOTSUP', message: 'A hide list inside an archive is not supported yet' }
        }
      }

      try {
        return { ok: true, data: await addHiddenNames(dir, names) }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }
  )

  ipcMain.handle(
    'fs:hide-remove',
    async (_event, dir: string, names: string[]): Promise<Result<HideOutcome>> => {
      if (typeof dir !== 'string' || dir.length === 0 || !isNameList(names)) {
        return {
          ok: false,
          error: { code: 'EINVAL', message: 'No entry to take out of the hide list' }
        }
      }

      if (isArchivePath(dir)) {
        return {
          ok: false,
          error: { code: 'ENOTSUP', message: 'A hide list inside an archive is not supported yet' }
        }
      }

      try {
        return { ok: true, data: await removeHiddenNames(dir, names) }
      } catch (error) {
        return { ok: false, error: toFsError(error) }
      }
    }
  )
}
