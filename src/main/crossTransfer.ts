import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { targetRegistry } from './relay/registry'
import { MEASURE_FOUND_MAX } from '@shared/transfer'
import type {
  ConflictChoice,
  ConflictKind,
  FsError,
  MeasureFound,
  MeasureTally
} from '@shared/types'

/**
 * A copy between two targets — a local pane and a remote one, or two different
 * hosts — proxies its bytes through the app. Neither end's filesystem sees the
 * other, so there is nothing to hand a path to: main reads the source in chunks
 * and writes them to the destination, one file at a time, reporting the same
 * progress, asking the same collisions and taking back the same half-written
 * entry a same-host copy does.
 *
 * The local end is node's `fs` here; the other is the relay, asked for chunks
 * over the same protocol everything else uses (`fs:readChunk`, `fs:writeChunk`
 * and a reading of each directory that carries its children's metadata — see
 * `relay/transfer.go`). Both ends wear the same small interface below, so the
 * walk knows nothing about which is which, and neither knows the other exists.
 *
 * See docs/design.md, "A copy between two hosts proxies its bytes".
 */

/**
 * One chunk's most bytes. This is the relay's own `maxChunkBytes` — the ceiling
 * one `fs:readChunk` or `fs:writeChunk` can carry — so a cross transfer uses the
 * largest request the protocol allows. Big enough to keep a link busy; the walk
 * draws its progress between these with `useProgressFill`.
 */
const CHUNK_BYTES = 8 * 1024 * 1024

/** What a path says about itself, as a transfer needs to hear it. */
export interface EndpointStats {
  kind: string
  size: number
  mode: number
  mtimeMs: number
}

/** A directory's child, metadata included — what one read of a folder answers. */
export interface EndpointEntry {
  name: string
  stats: EndpointStats
}

/** One path of a tree, relative to the tree's root, as a manifest reports it. */
export interface ManifestEntry {
  path: string
  kind: string
  size: number
  mode: number
}

/**
 * One end of a cross-target transfer. Paths are joined, split and resolved by
 * the endpoint itself: a remote's are POSIX, a local one is whatever the app is
 * running on.
 */
export interface TransferEndpoint {
  lstat(target: string): Promise<EndpointStats | null>
  readdir(target: string): Promise<EndpointEntry[]>
  readlink(target: string): Promise<string>
  symlink(link: string, target: string): Promise<void>
  mkdir(target: string, recursive: boolean): Promise<void>
  /**
   * What copying `target` will write: the bytes and the number of regular files,
   * counted the way the copy counts them. On a host this is one local walk; a
   * relay answers it in one request, because a directory at a time over the link
   * is the "Measuring…" that never ends. A local walk fills `tally` as it goes and
   * calls `onCounted`, which is what the dialog's Measuring design reads; a relay
   * has nothing to stream back and ignores both.
   */
  measure(
    target: string,
    control?: CrossControl,
    tally?: MeasureTally,
    onCounted?: () => void,
    found?: MeasureFound[]
  ): Promise<{ bytes: number; files: number }>
  /**
   * Every path under `target` — relative, `''` for the root — or null when it is
   * not there. A stream cannot stop to ask about a name it has already passed, so
   * a copy *into* a host asks up front: this is what says what is already there.
   */
  manifest(target: string): Promise<ManifestEntry[] | null>
  /**
   * Start extracting a gzipped tar into `base`, a chunk at a time. The stream is
   * the transfer: each `unpackChunk` is written only when the extractor is ready
   * for it, so the packing side is paced by the destination's disk. Every
   * collision was answered before the first byte was sent, so this replaces and
   * merges; `unpackEnd` answers with what could not be written.
   */
  unpackBegin(id: string, base: string): Promise<void>
  unpackChunk(id: string, data: Buffer): Promise<void>
  unpackEnd(id: string): Promise<FsError[]>
  unpackCancel(id: string): Promise<void>
  /** The bytes at `offset`; `eof` means the file had no more to give. */
  readChunk(target: string, offset: number, length: number): Promise<{ data: Buffer; eof: boolean }>
  writeChunk(target: string, offset: number, data: Buffer, mode: number, truncate: boolean): Promise<void>
  chmod(target: string, mode: number): Promise<void>
  remove(target: string): Promise<void>
  join(dir: string, name: string): string
  dirname(target: string): string
  basename(target: string): string
  resolve(base: string, target: string): string
}

export interface CrossHooks {
  /** Bytes written for the named file. */
  bytes(target: string, count: number): void
  /** The named file is starting, and this is how big it is. */
  file(target: string, size: number): void
  /** The named file is over; `copied` is false when it failed part way. */
  fileDone(target: string, copied: boolean): void
  skipped(): void
}

/**
 * How many pieces of work a cross-target copy keeps in flight. Every file is a
 * round trip on the source's side, and a tree of small files is thousands of
 * them; copying eight at once turns the wait into the link's latency divided by
 * eight rather than multiplied by the file count. Eight is enough to cover a
 * link's latency without burying a host's disk or flooding a relay.
 */
export const CROSS_CONCURRENCY = 8

/** A counted gate around the work that is worth running several at a time. */
export interface Limiter {
  run<T>(task: () => Promise<T>): Promise<T>
}

export function createLimiter(limit: number): Limiter {
  let active = 0
  const waiting: (() => void)[] = []

  async function acquire(): Promise<void> {
    if (active < limit) {
      active += 1
      return
    }
    await new Promise<void>((resolve) => waiting.push(resolve))
  }

  function release(): void {
    // A waiter takes the slot over as it is released, so `active` does not move.
    const next = waiting.shift()
    if (next) next()
    else active -= 1
  }

  return {
    async run(task) {
      await acquire()
      try {
        return await task()
      } finally {
        release()
      }
    }
  }
}

/** The one thing the walk needs to know about a transfer's stop. */
export interface CrossControl {
  cancelled: boolean
}

export type AskCrossConflict = (
  kind: ConflictKind,
  from: string,
  to: string
) => Promise<ConflictChoice>

export function abortError(): NodeJS.ErrnoException {
  const error = new Error('Transfer cancelled') as NodeJS.ErrnoException
  error.code = 'EABORTED'
  return error
}

function fsError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  return error
}

function kindOfStats(stats: {
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}): string {
  if (stats.isSymbolicLink()) return 'symlink'
  if (stats.isDirectory()) return 'directory'
  if (stats.isFile()) return 'file'
  return 'special'
}

/** The name the dialog's log gives a file the walk found: its path under the
 * measured entry, as `copyCurrent` names a file the copy writes. */
function measureName(root: string, file: string): string {
  if (file === root) return path.basename(root)
  return `${path.basename(root)}/${path.relative(root, file)}`
}

/** This machine's filesystem, as an endpoint. */
export function localEndpoint(): TransferEndpoint {
  return {
    lstat: async (target) => {
      try {
        const stats = await fs.lstat(target)
        return { kind: kindOfStats(stats), size: stats.size, mode: stats.mode, mtimeMs: stats.mtimeMs }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    readdir: async (target) => {
      const names = await fs.readdir(target)
      const entries: EndpointEntry[] = []
      for (const name of names) {
        const stats = await fs.lstat(path.join(target, name))
        entries.push({
          name,
          stats: {
            kind: kindOfStats(stats),
            size: stats.size,
            mode: stats.mode,
            mtimeMs: stats.mtimeMs
          }
        })
      }
      return entries
    },
    readlink: (target) => fs.readlink(target),
    symlink: async (link, target) => {
      await fs.symlink(link, target)
    },
    mkdir: async (target, recursive) => {
      await fs.mkdir(target, { recursive })
    },
    measure: async (target, control, tally, onCounted, found) => {
      // The same count the copy writes: a link is recreated as a link and weighs
      // nothing here — neither a byte nor a file — and a special file is not
      // copied at all. An unreadable entry contributes nothing and is left to
      // fail, or be skipped, in the copy itself.
      const root = target
      const walk = async (current: string): Promise<{ bytes: number; files: number }> => {
        if (control?.cancelled) throw abortError()
        let stats
        try {
          stats = await fs.lstat(current)
        } catch {
          return { bytes: 0, files: 0 }
        }
        if (stats.isSymbolicLink()) return { bytes: 0, files: 0 }
        if (stats.isFile()) {
          if (tally) {
            tally.files += 1
            tally.bytes += stats.size
            if (found) {
              found.push({ name: measureName(root, current), size: stats.size })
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
          names = await fs.readdir(current)
        } catch {
          return { bytes, files }
        }
        for (const name of names) {
          const measured = await walk(path.join(current, name))
          bytes += measured.bytes
          files += measured.files
        }
        return { bytes, files }
      }
      return walk(target)
    },
    manifest: async (target) => {
      try {
        await fs.lstat(target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
      const entries: ManifestEntry[] = []
      const add = async (current: string, relative: string): Promise<void> => {
        const stats = await fs.lstat(current)
        entries.push({
          path: relative,
          kind: kindOfStats(stats),
          size: stats.size,
          mode: stats.mode
        })
        if (!stats.isDirectory()) return
        for (const name of await fs.readdir(current)) {
          await add(path.join(current, name), relative === '' ? name : `${relative}/${name}`)
        }
      }
      await add(target, '')
      return entries
    },
    unpackBegin: async () => {
      throw fsError('ENOTSUP', 'A local destination extracts the packed stream itself')
    },
    unpackChunk: async () => {
      throw fsError('ENOTSUP', 'A local destination extracts the packed stream itself')
    },
    unpackEnd: async () => {
      throw fsError('ENOTSUP', 'A local destination extracts the packed stream itself')
    },
    unpackCancel: async () => {},
    readChunk: async (target, offset, length) => {
      const handle = await fs.open(target, 'r')
      try {
        const buffer = Buffer.alloc(Math.min(length, CHUNK_BYTES))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
        return { data: buffer.subarray(0, bytesRead), eof: bytesRead < buffer.length }
      } finally {
        await handle.close()
      }
    },
    writeChunk: async (target, offset, data, mode, truncate) => {
      const first = truncate && offset === 0
      const handle = await fs
        .open(target, first ? 'w' : 'r+')
        .catch(async (error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          return fs.open(target, 'w', mode & 0o7777)
        })
      try {
        await handle.write(data, 0, data.length, offset)
      } finally {
        await handle.close()
      }
      // The first chunk is where the file is made, so it is also where the
      // source's mode is stamped: the caller does not pay a second round trip
      // for it. The umask may have narrowed the create mode, hence the chmod.
      if (first) await fs.chmod(target, mode & 0o7777)
    },
    chmod: async (target, mode) => {
      await fs.chmod(target, mode & 0o7777)
    },
    remove: async (target) => {
      await fs.rm(target, { recursive: true, force: true })
    },
    join: (dir, name) => path.join(dir, name),
    dirname: (target) => path.dirname(target),
    basename: (target) => path.basename(target),
    resolve: (base, target) =>
      path.isAbsolute(target) ? path.normalize(target) : path.resolve(base, target)
  }
}

/**
 * A relay's filesystem, as the same endpoint. Every call is one request on the
 * target's connection, so the walk is shaped around that: a folder is read once,
 * with its children's metadata in the same answer, so a thousand files are a
 * round trip each rather than a stat each — one per folder, not per entry.
 */
export function relayEndpoint(targetId: string): TransferEndpoint {
  const posix = path.posix

  async function ask(
    op: string,
    args: Record<string, unknown>,
    blob?: Buffer
  ): Promise<{ data?: unknown; blob?: Buffer }> {
    const response = await targetRegistry.request(targetId, op, args, blob)
    if (!response.ok) {
      const error = response.error ?? { code: 'EUNKNOWN', message: 'The relay refused' }
      throw fsError(error.code, error.message)
    }
    return { data: response.data, blob: response.blob }
  }

  function toStats(info: Partial<EndpointStats> | undefined): EndpointStats {
    return {
      kind: typeof info?.kind === 'string' ? info.kind : 'special',
      size: typeof info?.size === 'number' ? info.size : 0,
      mode: typeof info?.mode === 'number' ? info.mode : 0,
      mtimeMs: typeof info?.mtimeMs === 'number' ? info.mtimeMs : 0
    }
  }

  return {
    lstat: async (target) => {
      try {
        const { data } = await ask('fs:stat', { path: target })
        return toStats(data as Partial<EndpointStats>)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    readdir: async (target) => {
      const { data } = await ask('fs:readdir', { path: target })
      if (!Array.isArray(data)) return []
      const entries: EndpointEntry[] = []
      for (const raw of data as { name?: unknown; kind?: unknown }[]) {
        if (typeof raw?.name !== 'string' || raw.name === '') continue
        entries.push({ name: raw.name, stats: toStats(raw as Partial<EndpointStats>) })
      }
      return entries
    },
    readlink: async (target) => String((await ask('fs:readlink', { path: target })).data ?? ''),
    symlink: async (link, target) => {
      await ask('fs:symlink', { path: target, link })
    },
    mkdir: async (target, recursive) => {
      await ask('fs:mkdirPath', { path: target, recursive })
    },
    measure: async (target) => {
      // One request, one walk on the host. Counting a tree a directory at a time
      // over the link is the "Measuring…" that never ends.
      const { data } = await ask('fs:measure', { path: target })
      const info = (data ?? {}) as { bytes?: unknown; files?: unknown }
      return {
        bytes: typeof info.bytes === 'number' ? info.bytes : 0,
        files: typeof info.files === 'number' ? info.files : 0
      }
    },
    manifest: async (target) => {
      try {
        const { data } = await ask('fs:manifest', { path: target })
        if (!Array.isArray(data)) return []
        return (data as { path?: unknown; kind?: unknown; size?: unknown; mode?: unknown }[])
          .filter((entry) => typeof entry.path === 'string')
          .map((entry) => ({
            path: entry.path as string,
            kind: typeof entry.kind === 'string' ? entry.kind : 'special',
            size: typeof entry.size === 'number' ? entry.size : 0,
            mode: typeof entry.mode === 'number' ? entry.mode : 0
          }))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    unpackBegin: async (id, base) => {
      await ask('fs:unpackBegin', { id, destination: base })
    },
    unpackChunk: async (id, data) => {
      await ask('fs:unpackChunk', { id }, data)
    },
    unpackEnd: async (id) => {
      const { data } = await ask('fs:unpackEnd', { id })
      const listing = (data ?? {}) as { failed?: { path?: unknown; error?: unknown }[] }
      const failures: FsError[] = []
      for (const entry of listing.failed ?? []) {
        const detail = (entry.error ?? {}) as { code?: unknown; message?: unknown }
        failures.push({
          code: typeof detail.code === 'string' ? detail.code : 'EUNKNOWN',
          message:
            typeof detail.message === 'string'
              ? entry.path
                ? `${entry.path}: ${detail.message}`
                : detail.message
              : 'Could not be written'
        })
      }
      return failures
    },
    unpackCancel: async (id) => {
      await ask('fs:unpackCancel', { id }).catch(() => undefined)
    },
    readChunk: async (target, offset, length) => {
      const answer = await ask('fs:readChunk', { path: target, offset, length })
      const data = answer.blob ?? Buffer.alloc(0)
      const meta = (answer.data ?? {}) as { eof?: unknown }
      return { data, eof: meta.eof === true || data.length < length }
    },
    writeChunk: async (target, offset, data, mode, truncate) => {
      await ask('fs:writeChunk', { path: target, offset, mode, truncate }, data)
    },
    chmod: async (target, mode) => {
      await ask('fs:chmod', { path: target, mode })
    },
    remove: async (target) => {
      await ask('fs:removePath', { path: target })
    },
    join: (dir, name) => posix.join(dir, name),
    dirname: (target) => posix.dirname(target),
    basename: (target) => posix.basename(target),
    resolve: (base, target) =>
      target.startsWith('/') ? posix.normalize(target) : posix.resolve(base, target)
  }
}

/** The endpoint for a target id, local or a relay. */
export function endpointFor(targetId: string): TransferEndpoint {
  const target = targetRegistry.get(targetId)
  if (target === undefined) throw fsError('EINVAL', `Unknown target ${targetId}`)
  return target.kind === 'local' ? localEndpoint() : relayEndpoint(targetId)
}

/** Whether a target's files are reached through a relay — root or a host. */
export function targetIsRelay(targetId: string): boolean {
  const target = targetRegistry.get(targetId)
  return target !== undefined && target.kind !== 'local'
}

/**
 * Copy one entry across two targets, mirroring `copyTree` in `ipc/fs.ts`: a link
 * is recreated rather than followed, a file is streamed in chunks, a directory
 * is made, filled and only then given the source's mode. A name that is already
 * taken is a question, never a silent clobber.
 *
 * A folder's children are handed out at once and `limiter` decides how many are
 * actually in flight: every file is a round trip on the source's side, so eight
 * at a time is the difference between minutes and hours on a tree of small
 * files. A folder's own work — its collision, its make, its two directory reads
 * — also takes a slot, then releases it before its children run, so a deep tree
 * cannot hold the pool while it waits for itself.
 *
 * `sourceStats` and `targetStats` are what the caller has already read: the
 * source's from its parent's directory read, the destination's from the same.
 * `undefined` means "not read, go and look", `null` means "known not to be
 * there". That is what keeps a tree walk to one round trip per folder.
 */
export async function copyCrossTree(
  from: TransferEndpoint,
  fromPath: string,
  to: TransferEndpoint,
  toPath: string,
  hooks: CrossHooks,
  control: CrossControl,
  ask: AskCrossConflict,
  limiter: Limiter,
  sourceStats?: EndpointStats,
  targetStats?: EndpointStats | null
): Promise<void> {
  if (control.cancelled) throw abortError()

  const stats = sourceStats ?? (await from.lstat(fromPath))
  if (stats === null) throw fsError('ENOENT', `${from.basename(fromPath)} is not there`)

  const taken = targetStats === undefined ? await to.lstat(toPath) : targetStats

  if (stats.kind === 'symlink') {
    if (control.cancelled) throw abortError()
    const link = await from.readlink(fromPath)
    if (taken !== null) {
      const choice = await ask('file', fromPath, toPath)
      if (choice === 'skip') {
        hooks.skipped()
        return
      }
      if (choice === 'cancel') throw abortError()
      await to.remove(toPath)
    }
    await to.symlink(link, toPath)
    return
  }

  if (stats.kind === 'directory') {
    // The folder's own work, under a slot: what it meets at the destination, the
    // question that settles it, its make, and one read of each side. The slot is
    // released before the children run, so a child is never waiting on its
    // parent's slot.
    const ready = await limiter.run(async () => {
      let merge = taken !== null
      if (taken !== null) {
        if (taken.kind !== 'directory') {
          const choice = await ask('file', fromPath, toPath)
          if (choice === 'skip') return { skipped: true as const }
          if (choice === 'cancel') throw abortError()
          await to.remove(toPath)
          await to.mkdir(toPath, false)
          merge = false
        } else {
          const choice = await ask('directory', fromPath, toPath)
          if (choice === 'skip') return { skipped: true as const }
          if (choice === 'cancel') throw abortError()
          // Overwriting a folder is a merge: the one there stays and is filled.
        }
      } else {
        await to.mkdir(toPath, false)
      }

      const children = await from.readdir(fromPath)
      // In a merge, one read of the destination says what each child will meet.
      const existing = merge
        ? new Map((await to.readdir(toPath)).map((child) => [child.name, child.stats]))
        : null
      return { skipped: false as const, children, existing }
    })

    if (ready.skipped) {
      hooks.skipped()
      return
    }

    // Every child is waited for, failure or not: the folder is only over when
    // nothing of it is still being written, so a failure can be reported against
    // a quiescent tree rather than racing the siblings it gave up on.
    const settled = await Promise.allSettled(
      ready.children.map((child) => {
        if (control.cancelled) return Promise.reject(abortError())
        const childFrom = from.join(fromPath, child.name)
        const childTo = to.join(toPath, child.name)
        const childTarget = ready.existing === null ? null : (ready.existing.get(child.name) ?? null)
        const copy = (): Promise<void> =>
          copyCrossTree(from, childFrom, to, childTo, hooks, control, ask, limiter, child.stats, childTarget)

        // A folder's own work takes its slot inside the recursion; a file is the
        // whole job and takes one here.
        return child.stats.kind === 'directory' ? copy() : limiter.run(copy)
      })
    )
    const failure = settled.find((result) => result.status === 'rejected')
    if (failure && failure.status === 'rejected') throw failure.reason
    await to.chmod(toPath, stats.mode)
    return
  }

  if (stats.kind === 'file') {
    if (taken !== null) {
      // The source is a file, so the question is a file's — a folder in the way
      // is replaced whole when the answer is overwrite, as the local copy does.
      const choice = await ask('file', fromPath, toPath)
      if (choice === 'skip') {
        hooks.skipped()
        return
      }
      if (choice === 'cancel') throw abortError()
      await to.remove(toPath)
    }

    // Only a file that will be written goes on the bar, and it leaves the bar
    // when it is over however it ends — a skip never touched it at all.
    hooks.file(fromPath, stats.size)
    let copied = false
    try {
      const mode = stats.mode & 0o7777
      if (stats.size === 0) {
        // A zero-byte source is still an entry, and the first write is what
        // makes the destination: an empty chunk with `truncate` creates the file.
        await to.writeChunk(toPath, 0, Buffer.alloc(0), mode, true)
      } else {
        // The size read with the entry bounds the read, so a small file is one
        // round trip rather than two — a full chunk followed by an empty one that
        // only says "that was all". A file that grew meanwhile is copied as the
        // size that was measured, which is what the bar promised.
        let offset = 0
        while (offset < stats.size) {
          if (control.cancelled) throw abortError()
          const wanted = Math.min(CHUNK_BYTES, stats.size - offset)
          const chunk = await from.readChunk(fromPath, offset, wanted)
          if (chunk.data.length === 0) break
          await to.writeChunk(toPath, offset, chunk.data, mode, offset === 0)
          offset += chunk.data.length
          hooks.bytes(fromPath, chunk.data.length)
          if (chunk.eof) break
        }
      }
      // The first write stamped the mode, so there is no chmod round trip here:
      // only a folder needs one after it is filled.
      copied = true
    } finally {
      hooks.fileDone(fromPath, copied)
    }
    return
  }

  throw fsError('ENOTSUP', `"${from.basename(fromPath)}" is not a regular file`)
}

/**
 * Write the entries of a packed tree (`relay/pack.go`) through the destination
 * endpoint. This is the other half of the stream: the source's host produced the
 * bytes, and here they meet the filesystem and the collision questions, so the
 * copy's progress, its per-name dialog and its skipped count are the same they
 * are for a walked tree.
 *
 * Nothing here is per-file over a link: the bytes are already in hand, and a
 * local destination writes them straight down. A name that is taken is still a
 * question, never a clobber.
 */
export async function extractTarStream(
  tar: import('./tar').TarReader,
  base: string,
  to: TransferEndpoint,
  hooks: CrossHooks,
  control: CrossControl,
  ask: AskCrossConflict,
  /** The source path an archive name came from, for the collision dialog. */
  sourceFor: (archiveName: string) => string = (name) => name
): Promise<void> {
  const dirModes: [string, number][] = []
  // A folder whose merge was declined is left whole: its children are the next
  // entries in the stream, and none of them belongs anywhere.
  let skipPrefix: string | null = null

  for (;;) {
    if (control.cancelled) throw abortError()
    const entry = await tar.next()
    if (entry === null) break

    const relative = archivePath(entry.name)
    if (skipPrefix !== null) {
      if (relative !== null && relative.startsWith(`${skipPrefix}/`)) {
        await tar.skip()
        continue
      }
      skipPrefix = null
    }
    if (relative === null) {
      // An absolute path or one climbing out of the destination is not something
      // a copy may ever write; the entry's bytes still have to be consumed.
      await tar.skip()
      continue
    }

    const target = to.join(base, relative)
    const mode = entry.mode & 0o7777
    const taken = await to.lstat(target)

    if (entry.type === '5') {
      if (taken === null) {
        await to.mkdir(target, false)
      } else if (taken.kind !== 'directory') {
        const choice = await ask('file', sourceFor(entry.name), target)
        if (choice === 'skip') {
          hooks.skipped()
          continue
        }
        if (choice === 'cancel') throw abortError()
        await to.remove(target)
        await to.mkdir(target, false)
      } else {
        const choice = await ask('directory', sourceFor(entry.name), target)
        if (choice === 'skip') {
          hooks.skipped()
          skipPrefix = relative
          continue
        }
        if (choice === 'cancel') throw abortError()
        // A merge: the folder that is there stays and is filled.
      }
      dirModes.push([target, mode])
      continue
    }

    if (entry.type === '2') {
      if (taken !== null) {
        const choice = await ask('file', sourceFor(entry.name), target)
        if (choice === 'skip') {
          hooks.skipped()
          continue
        }
        if (choice === 'cancel') throw abortError()
        await to.remove(target)
      }
      await to.symlink(entry.linkname, target)
      continue
    }

    if (entry.type === '0' || entry.type === '\0') {
      if (taken !== null) {
        const choice = await ask('file', sourceFor(entry.name), target)
        if (choice === 'skip') {
          hooks.skipped()
          await tar.skip()
          continue
        }
        if (choice === 'cancel') throw abortError()
        await to.remove(target)
      }

      hooks.file(target, entry.size)
      let copied = false
      try {
        let offset = 0
        for await (const chunk of tar.data()) {
          if (control.cancelled) throw abortError()
          await to.writeChunk(target, offset, chunk, mode, offset === 0)
          offset += chunk.length
          hooks.bytes(target, chunk.length)
        }
        if (entry.size === 0) {
          // A zero-byte entry still has to be made.
          await to.writeChunk(target, 0, Buffer.alloc(0), mode, true)
        }
        copied = true
      } finally {
        hooks.fileDone(target, copied)
      }
      continue
    }

    // A hard link, fifo or device is not something the pack makes.
    await tar.skip()
  }

  // A folder may be read-only; it is only safe to become so once it is filled,
  // deepest first.
  for (const [target, mode] of dirModes.reverse()) await to.chmod(target, mode)
}

/** A tar entry's path, normalised, or null when it would escape the destination. */
function archivePath(name: string): string | null {
  if (name === '') return null
  if (name.startsWith('/') || name.startsWith('\\')) return null
  const parts = name.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.length === 0) return null
  if (parts.includes('..')) return null
  return parts.join('/')
}

/** The error a caller puts in its failure list, in the shape a `Result` carries. */
export function crossError(error: unknown): FsError {
  const err = error as NodeJS.ErrnoException
  return {
    code: err.code ?? 'EUNKNOWN',
    message: err.message || 'Unknown filesystem error'
  }
}
