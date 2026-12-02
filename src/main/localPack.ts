import { createReadStream, promises as fs } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import * as path from 'node:path'
import { createGzip } from 'node:zlib'
import { abortError } from './crossTransfer'
import type {
  AskCrossConflict,
  CrossControl,
  ManifestEntry,
  TransferEndpoint
} from './crossTransfer'

/**
 * The local half of a copy *into* a host. The relay can pack its own tree
 * (`fs:pack`); this is the mirror where the tree is here: a local walk plans what
 * will be written, and the tar is *made as it is sent* — the host's extractor
 * pulls a chunk, the sink sends that chunk, and only then does the packer read the
 * next file. There is no archive on either disk, and the walk's progress is the
 * transfer's progress.
 *
 * None of it touches Electron, so the plan and the stream can be exercised on
 * their own.
 */

/** One tar block; every header and every stretch of file data starts on one. */
const BLOCK = 512

/** How much of the gzip stream one upload request carries. */
const SEND_CHUNK = 1 << 20

/** A file mode, an id or a size as tar writes it: octal digits, NUL, a space. */
function octal(block: Buffer, offset: number, length: number, value: number): void {
  const digits = Math.max(0, Math.floor(value))
    .toString(8)
    .padStart(length - 1, '0')
    .slice(-(length - 1))
  block.write(digits, offset, length - 1, 'ascii')
  block[offset + length - 1] = 0
}

/**
 * One header block. The name field is 100 bytes; a longer name is carried by an
 * `L` record before it (GNU's convention), so the truncation here is only what
 * the header itself holds — a reader that honours long records never sees it. The
 * same goes for a link target and its `K` record.
 */
function headerBlock(
  name: string,
  mode: number,
  size: number,
  type: string,
  linkname: string,
  mtimeSeconds: number
): Buffer {
  const block = Buffer.alloc(BLOCK)
  block.write(name, 0, 100, 'utf8')
  octal(block, 100, 8, mode & 0o7777)
  octal(block, 108, 8, 0)
  octal(block, 116, 8, 0)
  octal(block, 124, 12, size)
  octal(block, 136, 12, mtimeSeconds)
  block.fill(0x20, 148, 156)
  block[156] = type.charCodeAt(0)
  block.write(linkname, 157, 100, 'utf8')
  block.write('ustar  \0', 257, 8, 'ascii')

  let sum = 0
  for (let index = 0; index < BLOCK; index += 1) sum += block[index] ?? 0
  block.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  block[154] = 0
  block[155] = 0x20
  return block
}

/** The zeroes that take file data up to the next block boundary. */
function paddingFor(size: number): Buffer {
  const padding = (BLOCK - (size % BLOCK)) % BLOCK
  return padding > 0 ? Buffer.alloc(padding) : Buffer.alloc(0)
}

/** A GNU long-name (L) or long-link (K) record and the data that carries it. */
function longRecord(kind: 'L' | 'K', text: string): Buffer[] {
  const data = Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])])
  return [headerBlock('././@LongLink', 0o644, data.length, kind, '', 0), data, paddingFor(data.length)]
}

/** The header(s) one entry needs, long-name records included. */
function entryHeaders(name: string, stats: {
  isDirectory(): boolean
  isSymbolicLink(): boolean
  isFile(): boolean
  mode: number
  size: number
  mtimeMs: number
}, linkname: string): Buffer[] {
  const blocks: Buffer[] = []
  let storedName = name
  if (Buffer.byteLength(name, 'utf8') > 100) {
    blocks.push(...longRecord('L', name))
    storedName = name.slice(0, 50)
  }
  let storedLink = linkname
  if (linkname !== '' && Buffer.byteLength(linkname, 'utf8') > 100) {
    blocks.push(...longRecord('K', linkname))
    storedLink = linkname.slice(0, 50)
  }
  const type = stats.isDirectory() ? '5' : stats.isSymbolicLink() ? '2' : '0'
  const size = stats.isFile() ? stats.size : 0
  blocks.push(
    headerBlock(storedName, stats.mode, size, type, storedLink, Math.floor(stats.mtimeMs / 1000))
  )
  return blocks
}

/** What the stream reports as it goes, the same shape the walk's copy uses. */
export interface LocalStreamHooks {
  file(target: string, size: number): void
  bytes(target: string, count: number): void
  fileDone(target: string, copied: boolean): void
}

/**
 * The archive, made lazily: each `next` reads the next file as the consumer asks
 * for it. That is what makes the transfer a stream — the tar is never a file of
 * its own, and a slow host simply pauses the walk.
 */
async function* tarBlocks(
  source: string,
  include: string[],
  destEp: TransferEndpoint,
  base: string,
  control: CrossControl,
  hooks: LocalStreamHooks
): AsyncGenerator<Buffer> {
  const parent = path.dirname(source)
  for (const name of include) {
    if (control.cancelled) throw abortError()
    const absolute = path.join(parent, name)
    const stats = await fs.lstat(absolute)
    if (!stats.isDirectory() && !stats.isSymbolicLink() && !stats.isFile()) continue

    const linkname = stats.isSymbolicLink() ? await fs.readlink(absolute) : ''
    for (const block of entryHeaders(name, stats, linkname)) yield block

    if (!stats.isFile()) continue

    const target = destEp.join(base, name)
    hooks.file(target, stats.size)
    let copied = false
    try {
      for await (const chunk of createReadStream(absolute)) {
        if (control.cancelled) throw abortError()
        yield chunk as Buffer
        hooks.bytes(target, (chunk as Buffer).length)
      }
      const padding = paddingFor(stats.size)
      if (padding.length > 0) yield padding
      copied = true
    } finally {
      hooks.fileDone(target, copied)
    }
  }
  // Two zero blocks say the archive ended where it should.
  yield Buffer.alloc(BLOCK * 2)
}

/**
 * Make the archive and send it, one request at a time. The sink coalesces gzip's
 * small writes into transfer-sized chunks and awaits each one, so backpressure
 * runs all the way back to the file being read: a host that writes slowly reads
 * slowly.
 */
export async function streamLocalTree(
  source: string,
  include: string[],
  destEp: TransferEndpoint,
  base: string,
  sessionId: string,
  control: CrossControl,
  hooks: LocalStreamHooks
): Promise<void> {
  let pending: Buffer[] = []
  let pendingBytes = 0

  const flush = async (): Promise<void> => {
    if (pendingBytes === 0) return
    const data = Buffer.concat(pending)
    pending = []
    pendingBytes = 0
    await destEp.unpackChunk(sessionId, data)
  }

  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      pending.push(chunk)
      pendingBytes += chunk.length
      if (pendingBytes < SEND_CHUNK) {
        callback()
        return
      }
      flush().then(
        () => callback(),
        (error: unknown) => callback(error as Error)
      )
    },
    final(callback) {
      flush().then(
        () => callback(),
        (error: unknown) => callback(error as Error)
      )
    }
  })

  await pipeline(
    Readable.from(tarBlocks(source, include, destEp, base, control, hooks)),
    createGzip({ level: 4 }),
    sink
  )
}

/**
 * What a local tree's stream will write, and which of its entries the user said
 * to write at all. The destination is read first (one manifest, asked of the host
 * that holds it) and every collision is put to the dialog *now*: a stream cannot
 * stop half way through a file to ask, so the archive is built without the
 * entries that were declined — and a declined folder takes its subtree with it.
 */
export async function planLocalCopy(
  source: string,
  root: string,
  base: string,
  destEp: TransferEndpoint,
  ask: AskCrossConflict,
  control: CrossControl,
  skipped: () => void
): Promise<{ include: string[]; bytes: number; files: number }> {
  const already = await destEp.manifest(destEp.join(base, root))
  const existing = new Map<string, ManifestEntry>()
  for (const entry of already ?? []) existing.set(entry.path, entry)
  const include: string[] = []
  let bytes = 0
  let files = 0

  const visit = async (absolute: string, relative: string): Promise<void> => {
    if (control.cancelled) throw abortError()
    const stats = await fs.lstat(absolute)
    const kind = stats.isSymbolicLink()
      ? 'symlink'
      : stats.isDirectory()
        ? 'directory'
        : stats.isFile()
          ? 'file'
          : 'special'
    if (kind === 'special') return

    const archiveName = relative === '' ? root : `${root}/${relative}`
    const taken = existing.get(relative)
    if (taken !== undefined) {
      const bothDirectories = kind === 'directory' && taken.kind === 'directory'
      const choice = await ask(
        bothDirectories ? 'directory' : 'file',
        absolute,
        destEp.join(base, archiveName)
      )
      if (choice === 'skip') {
        skipped()
        return
      }
      if (choice === 'cancel') throw abortError()
    }

    include.push(archiveName)
    if (kind === 'file') {
      bytes += stats.size
      files += 1
    }
    if (kind === 'directory') {
      const names = await fs.readdir(absolute)
      for (const name of names) {
        await visit(path.join(absolute, name), relative === '' ? name : `${relative}/${name}`)
      }
    }
  }

  await visit(source, '')
  return { include, bytes, files }
}
