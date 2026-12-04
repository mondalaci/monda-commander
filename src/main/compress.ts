import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import * as path from 'node:path'
import { createGzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { archiveExtension, type CompressFormat } from '@shared/archive'
import { failureText, SEVEN_ZIP } from './archive'

/**
 * Writing a new archive from a selection, through the same 7z the reader uses.
 *
 * Nothing here updates an existing archive: every update 7z offers is a whole
 * archive rewrite — it writes `<archive>.tmp` and renames it over the original —
 * so a "compress" is a *new* file, written under a temporary name and put in
 * place only once it is whole. The caller asks about a name collision and does
 * the rename; a stop removes the temporary and leaves any archive that was
 * already there untouched.
 *
 * Nothing here touches Electron: this is the writer as `archive.ts` is the
 * reader, and `ipc/fs.ts` is what wires it to the bridge.
 */

/** What a compression reports as it goes. */
export interface CompressHooks {
  /** The entry 7z is reading, named as the archive will store it. */
  entry(name: string): void
  /**
   * Bytes of the whole job done, and the weight it has. A `tar.gz` is two passes
   * — a tar, then gzip — and its weight is fixed from the start at the input plus
   * an estimate of the tar, so the bar cannot jump backwards when the real tar
   * size arrives.
   */
  progress(copied: number, total: number): void
}

export interface CompressOptions {
  /** The folder the entries are in; 7z runs there so the archive stores their names. */
  dir: string
  /** The entries, relative to `dir`. */
  names: string[]
  /** The file to create — a temporary name the caller renames when it is whole. */
  output: string
  format: CompressFormat
  /** What the entries weigh together, for the bar. */
  inputBytes: number
  /** How many files that is, for the tar's own overhead in a `tar.gz`'s estimate. */
  inputFiles: number
  hooks: CompressHooks
  signal: AbortSignal
}

interface CompressFailure extends Error {
  code?: string
}

function compressFailure(message: string, code = 'EARCHIVE'): CompressFailure {
  return Object.assign(new Error(message), { code })
}

/** The formats that are a tar and then a compression of it. */
const COMPRESSED_TARS = new Set<CompressFormat>(['tar.gz', 'tar.bz2', 'tar.xz'])

/**
 * Write the selection into `output` in `format`. `zip`, `7z` and `tar` are one
 * 7z pass. A compressed tar is two: the tar in a staging folder, then the
 * compression of it. The wrapper's single member has to be named `<base>.tar`,
 * and those compressors carry no name of their own — the listing synthesizes the
 * member from the wrapper's file name — so the tar is written under its final
 * base name and compressed into the output rather than from a scratch name.
 * `tar.gz` is gzipped by Node, whose byte count is the bar; `tar.bz2` and
 * `tar.xz` are 7z's own bzip2/xz handlers, reporting their own percent.
 */
export async function compressArchive(options: CompressOptions): Promise<void> {
  if (options.names.length === 0) throw compressFailure('Nothing to compress')

  if (!COMPRESSED_TARS.has(options.format)) {
    await runAdd({
      dir: options.dir,
      names: options.names,
      output: options.output,
      type: options.format,
      hooks: options.hooks,
      countEntries: true,
      onPercent: (percent) =>
        options.hooks.progress(
          Math.round((options.inputBytes * percent) / 100),
          options.inputBytes
        ),
      signal: options.signal
    })
    return
  }

  const staging = await fs.mkdtemp(path.join(options.dir, '.mc-compress-'))
  try {
    const extension = archiveExtension(options.format)
    const name = path.basename(options.output)
    const base = name.toLowerCase().endsWith(extension) ? name.slice(0, -extension.length) : name
    const tarPath = path.join(staging, `${base}.tar`)

    // The tar is written first and compressed second, so the job's weight is both
    // passes. The tar's own size is not known until it exists, but it is the
    // input plus a header per file and some padding — a few kilobytes either way
    // on anything worth watching — so the bar is drawn from that estimate from
    // the first byte rather than starting from zero.
    const estimate = options.inputBytes + options.inputFiles * 1536 + 20480
    await runAdd({
      dir: options.dir,
      names: options.names,
      output: tarPath,
      type: 'tar',
      hooks: options.hooks,
      countEntries: true,
      onPercent: (percent) =>
        options.hooks.progress(
          Math.round((options.inputBytes * percent) / 100),
          options.inputBytes + estimate
        ),
      signal: options.signal
    })

    const tarBytes = (await fs.stat(tarPath)).size
    const total = options.inputBytes + tarBytes
    options.hooks.progress(options.inputBytes, total)

    if (options.format === 'tar.gz') {
      let read = 0
      const source = createReadStream(tarPath)
      source.on('data', (chunk: Buffer) => {
        read += chunk.length
        options.hooks.progress(options.inputBytes + read, total)
      })
      try {
        await pipeline(source, createGzip(), createWriteStream(options.output), {
          signal: options.signal
        })
      } catch (error) {
        if (options.signal.aborted) throw compressFailure('Compression cancelled', 'EABORTED')
        throw error
      }
      return
    }

    await runAdd({
      dir: options.dir,
      names: [tarPath],
      output: options.output,
      type: options.format === 'tar.bz2' ? 'bzip2' : 'xz',
      hooks: options.hooks,
      countEntries: false,
      onPercent: (percent) =>
        options.hooks.progress(
          options.inputBytes + Math.round((tarBytes * percent) / 100),
          total
        ),
      signal: options.signal
    })
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * One `7z a` run, reporting the entry it is reading and how far it says it has
 * got. 7z writes its progress updates to stdout overwritten with backspaces (a
 * long file updates the same line for seconds), so the stream is walked a
 * character at a time, the backspaces erasing what they walk over, and the
 * percentages are read from the part of the line before the entry it names.
 */
function runAdd(options: {
  dir: string
  names: string[]
  output: string
  type: string
  hooks: CompressHooks
  /** Whether this pass's `+ entry` lines are files of the job (a wrapper's tar is not). */
  countEntries: boolean
  onPercent: (percent: number) => void
  signal: AbortSignal
}): Promise<void> {
  const args = ['a', `-t${options.type}`, '-bsp1', '-bb1', '--', options.output, ...options.names]
  const child = spawn(SEVEN_ZIP, args, { cwd: options.dir, stdio: ['ignore', 'pipe', 'pipe'] })

  let stderr = ''
  let settled = false
  let line = ''
  let lastPercent = -1
  let resolveRun: () => void = () => undefined
  let rejectRun: (error: unknown) => void = () => undefined

  const finish = (fn: () => void): void => {
    if (settled) return
    settled = true
    options.signal.removeEventListener('abort', stop)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    fn()
  }

  const stop = (): void => {
    finish(() => rejectRun(compressFailure('Compression cancelled', 'EABORTED')))
  }

  const reportPercent = (value: number): void => {
    if (value === lastPercent) return
    lastPercent = value
    options.onPercent(value)
  }

  const readPercent = (text: string): void => {
    // The path 7z is naming comes after `+ `, and a file may hold a `%`; only the
    // progress field in front of it is a percentage.
    const marker = text.indexOf('+ ')
    const scan = marker >= 0 ? text.slice(0, marker) : text
    let last: number | null = null
    for (const match of scan.matchAll(/(\d{1,3})%/g)) last = Number(match[1])
    if (last !== null) reportPercent(last)
  }

  const takeLine = (text: string): void => {
    if (!options.countEntries) return
    const entry = /^\s*(?:[\d.,]+\s*[KMGTkmgt]?[Bb%]?\s*)*\+\s+(\S.*)$/.exec(text)
    if (entry?.[1]) options.hooks.entry(entry[1].trim())
  }

  const onStdout = (chunk: Buffer): void => {
    for (const character of chunk.toString('utf8')) {
      if (character === '\b') {
        line = line.slice(0, -1)
        continue
      }
      if (character === '\n' || character === '\r') {
        if (line.trim() !== '') takeLine(line)
        line = ''
        continue
      }
      line += character
      if (character === '%') readPercent(line)
    }
  }

  options.signal.addEventListener('abort', stop, { once: true })
  child.stdout?.on('data', onStdout)
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  child.on('error', (error: NodeJS.ErrnoException) => {
    finish(() =>
      rejectRun(
        error.code === 'ENOENT'
          ? compressFailure('7z is not installed', 'ENO7Z')
          : compressFailure(error.message, error.code ?? 'EARCHIVE')
      )
    )
  })

  const done = new Promise<void>((resolve, reject) => {
    resolveRun = resolve
    rejectRun = reject
  })

  child.on('close', (code) => {
    if (code === 0) {
      finish(() => resolveRun())
      return
    }
    finish(() =>
      rejectRun(compressFailure(failureText(stderr) || `7z exited with code ${code ?? 'null'}`))
    )
  })

  return done.finally(() => options.signal.removeEventListener('abort', stop))
}
