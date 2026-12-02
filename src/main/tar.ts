import type { Readable } from 'node:stream'

/**
 * A pull reader for the tar stream a packed tree arrives as (`relay/pack.go`).
 * The archive is the app's own on both ends, so the format is fixed: GNU tar —
 * 512-byte headers, octal sizes, `L`/`K` records for names too long for the
 * header — wrapped in gzip. There is no PAX to parse and no hard links to
 * resolve: a link is a symlink, and a special file is not packed at all.
 *
 * The reader is deliberately dumb about the filesystem: it says what the next
 * entry is and hands out its bytes. What a directory means at the destination,
 * and what to do when a name is taken, belongs to the copy (`copyCrossTree`'s
 * sibling), which is also what reports progress.
 */

export interface TarEntry {
  name: string
  mode: number
  size: number
  /** `0`/`\0` file, `5` directory, `2` symlink; anything else is skipped. */
  type: string
  linkname: string
}

/** A NUL-terminated field of a 512-byte header. */
function field(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return (end === -1 ? slice : slice.subarray(0, end)).toString('utf8')
}

function octal(block: Buffer, offset: number, length: number): number {
  const text = field(block, offset, length).trim()
  if (text === '') return 0
  const value = Number.parseInt(text, 8)
  return Number.isNaN(value) ? 0 : value
}

const BLOCK = 512

export class TarReader {
  private readonly iterator: AsyncIterator<Buffer>
  /**
   * The bytes pulled from the stream and not yet handed out, as a queue rather
   * than one growing buffer: concatenating what is held onto every read is
   * quadratic in the read size, and a 200 MB file read a megabyte at a time would
   * copy gigabytes for nothing. `take` copies only when a read spans chunks, and
   * then only the chunks it needs.
   */
  private queue: Buffer[] = []
  private queued = 0
  private ended = false
  /** Bytes of the current entry's data not yet read, and its trailing padding. */
  private remaining = 0
  private padding = 0

  constructor(stream: Readable) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  private async pull(size: number): Promise<void> {
    while (this.queued < size) {
      const { value, done } = await this.iterator.next()
      if (done) {
        this.ended = true
        throw new Error('The archive ended before its last entry')
      }
      const chunk = value as Buffer
      if (chunk.length === 0) continue
      this.queue.push(chunk)
      this.queued += chunk.length
    }
  }

  /** Exactly `size` bytes from the front of the queue. Call after `pull`. */
  private take(size: number): Buffer {
    const first = this.queue[0]
    if (first === undefined) return Buffer.alloc(0)
    if (first.length >= size) {
      if (first.length === size) this.queue.shift()
      else this.queue[0] = first.subarray(size)
      this.queued -= size
      return first.subarray(0, size)
    }

    const parts: Buffer[] = []
    let needed = size
    while (needed > 0) {
      const chunk = this.queue[0]
      if (chunk === undefined) break
      if (chunk.length <= needed) {
        parts.push(chunk)
        this.queue.shift()
        needed -= chunk.length
        this.queued -= chunk.length
      } else {
        parts.push(chunk.subarray(0, needed))
        this.queue[0] = chunk.subarray(needed)
        this.queued -= needed
        needed = 0
      }
    }
    return Buffer.concat(parts, size)
  }

  private async read(size: number): Promise<Buffer> {
    await this.pull(size)
    return this.take(size)
  }

  /** The next entry, or null at the end of the archive. */
  async next(): Promise<TarEntry | null> {
    // A caller that did not consume the previous entry's bytes would leave the
    // stream mid-file; skip them so the next header is where it should be.
    if (this.remaining > 0) await this.skip(this.remaining)

    let longName: string | null = null
    let longLink: string | null = null

    for (;;) {
      const block = await this.read(BLOCK)
      if (block.every((byte) => byte === 0)) return null

      const name = field(block, 0, 100)
      const type = String.fromCharCode(block[156] ?? 0) || '0'
      const size = octal(block, 124, 12)
      const linkname = field(block, 157, 100)

      // GNU's long-name records: a header of type L (or K) whose data is the
      // name (or link target) that the *next* header could not hold.
      if (type === 'L' || type === 'K') {
        const body = size > 0 ? (await this.read(size)).toString('utf8').replace(/\0+$/u, '') : ''
        const pad = (BLOCK - (size % BLOCK)) % BLOCK
        if (pad > 0) await this.read(pad)
        if (type === 'L') longName = body
        else longLink = body
        continue
      }

      const entry: TarEntry = {
        name: longName ?? name,
        mode: octal(block, 100, 8),
        size,
        type,
        linkname: longLink ?? linkname
      }
      this.remaining = size
      this.padding = (BLOCK - (size % BLOCK)) % BLOCK
      return entry
    }
  }

  /** The current entry's bytes, a block of at most `chunk` at a time. */
  async *data(chunk = 1 << 20): AsyncGenerator<Buffer> {
    while (this.remaining > 0) {
      const wanted = Math.min(chunk, this.remaining)
      await this.pull(wanted)
      this.remaining -= wanted
      yield this.take(wanted)
    }
    await this.finishEntry()
  }

  /** Discard the current entry's bytes. */
  async skip(size = this.remaining): Promise<void> {
    let left = size
    while (left > 0) {
      const wanted = Math.min(1 << 20, left)
      await this.pull(wanted)
      this.take(wanted)
      left -= wanted
    }
    this.remaining -= size
    if (this.remaining <= 0) await this.finishEntry()
  }

  private async finishEntry(): Promise<void> {
    if (this.padding > 0) await this.read(this.padding)
    this.padding = 0
    this.remaining = 0
  }

  /** Whether the stream ended where it should have — no dangling bytes. */
  get finished(): boolean {
    return this.ended
  }
}
