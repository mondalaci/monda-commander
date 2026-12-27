import { createHash } from 'node:crypto'
import { rmSync, writeSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { app, ipcMain } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { readImageSize } from './imageSize'
import {
  modelRequestCancelled,
  readModelAt,
  releaseModelRequest,
  trackModelRequest
} from './model'
import { pdfInfoFor, pdfTextFor, pdftocairoAvailable, renderPdfPage } from './pdf'
import { remoteBaseName, safeTargetSegment, shortenName } from './remotePath'
import { targetRegistry } from './relay/registry'
import type {
  ImagePreview,
  ModelData,
  PdfInfo,
  PdfPageText,
  PixelSize,
  Result
} from '@shared/types'

/**
 * The bytes a local pipeline needs, fetched from a relay target.
 *
 * An image can travel as the data URL `fs:readImage` already builds, and a clip
 * can stream through the media protocol a range at a time. A PDF page, a model
 * and a page's text layer cannot: poppler and the model reader open a real file,
 * and a CAD conversion shells out to FreeCAD. So those are copied here once,
 * under the session's temp tree, and the local reader is pointed at the copy.
 *
 * A copy belongs to the target, the path and the file's size and mtime: a
 * rewrite is a new copy, and a pane asking again for the same document costs a
 * lookup rather than another transfer.
 */

/** Where the preview copies live; the whole tree is the app's to throw away. */
const PREVIEW_ROOT = 'monda-commander-preview'

/** The most one preview copy may be. PDFs and models are rarely larger. */
const PREVIEW_MAX_BYTES = 256 * 1024 * 1024

/** How often the app is told about a copy's bytes while it runs: once per frame. */
const PROGRESS_REPORT_MS = 1000 / 60

/** How much of an image is enough for its header to say its shape. */
const IMAGE_HEADER_BYTES = 64 * 1024

interface RemoteCopy {
  path: string
}

/** What a watcher of a copy is told: its bytes, and when it is over. */
export interface CopyProgressListener {
  progress: (loaded: number, total: number) => void
  done: (failed: boolean) => void
}

interface CopyJob {
  promise: Promise<RemoteCopy>
  listeners: Set<CopyProgressListener>
  /** Whether the copy is over, so a late request does not attach a listener
   * that can never hear anything. */
  settled: boolean
}

const copies = new Map<string, CopyJob>()

/** The temp tree the previews live under. */
function previewRoot(): string {
  return path.join(app.getPath('temp'), PREVIEW_ROOT)
}

/** Remove every copy left by this or an earlier run. Called on start and on quit. */
export function clearPreviewCopies(): void {
  copies.clear()
  try {
    rmSync(previewRoot(), { recursive: true, force: true })
  } catch {
    // A copy a poppler child still holds can refuse to go; the next start tries
    // again.
  }
}

/**
 * A local copy of a remote file, fetched once per target/path/content identity.
 * Answers the local path the reader should use, and the metadata the copy was
 * asked about.
 */
async function copyFor(
  targetId: string,
  remotePath: string,
  maxBytes: number,
  listener?: CopyProgressListener
): Promise<RemoteCopy> {
  let stat: Awaited<ReturnType<typeof targetRegistry.request>>
  try {
    stat = await targetRegistry.request(targetId, 'fs:stat', { path: remotePath, follow: true })
  } catch (error) {
    throw new Error(reasonOf(error))
  }
  if (!stat.ok) throw new Error(stat.error?.message ?? 'The file could not be read')

  const info = (stat.data ?? {}) as { kind?: unknown; size?: unknown; mode?: unknown; mtimeMs?: unknown }
  if (info.kind !== 'file') throw new Error('Not a regular file')
  const size = typeof info.size === 'number' ? info.size : 0
  if (size > maxBytes) throw new Error('The file is too large to preview')

  const key = `${targetId}\u0000${remotePath}\u0000${size}\u0000${String(info.mtimeMs ?? '')}`
  const known = copies.get(key)
  if (known) {
    if (listener && !known.settled) known.listeners.add(listener)
    return known.promise
  }

  const listeners = new Set<CopyProgressListener>()
  if (listener) listeners.add(listener)

  const job = { settled: false } as CopyJob
  job.promise = fetchCopy(targetId, remotePath, size, maxBytes, (loaded, total) => {
    for (const item of listeners) item.progress(loaded, total)
  })
    .then(
      (copy) => {
        for (const item of listeners) item.done(false)
        return copy
      },
      (error: unknown) => {
        for (const item of listeners) item.done(true)
        throw error
      }
    )
    .finally(() => {
      job.settled = true
      listeners.clear()
    })
  job.listeners = listeners
  copies.set(key, job)
  // A failure is not remembered: the next request tries again.
  job.promise.catch(() => {
    if (copies.get(key) === job) copies.delete(key)
  })
  return job.promise
}

/** The transfer itself: one temp directory, one file, read in relay chunks. */
async function fetchCopy(
  targetId: string,
  remotePath: string,
  size: number,
  maxBytes: number,
  onProgress?: (loaded: number, total: number) => void
): Promise<RemoteCopy> {
  const root = previewRoot()
  const targetDir = path.join(root, safeTargetSegment(targetId))
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (!(await isRealDirectory(root))) throw new Error('Could not prepare a place for the copy')
    await chmod(root, 0o700)
    await mkdir(targetDir, { recursive: true, mode: 0o700 })
    if (!(await isRealDirectory(targetDir))) throw new Error('Could not prepare a place for the copy')
    await chmod(targetDir, 0o700)
  } catch (error) {
    throw new Error(reasonOf(error))
  }

  const hash = createHash('sha1').update(`${targetId}\0${remotePath}`).digest('hex').slice(0, 12)
  const dir = await mkdtemp(path.join(targetDir, `${hash}-`))
  const part = path.join(dir, 'copy.part')
  const final = path.join(dir, shortenName(remoteBaseName(remotePath)))

  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(part, 'wx', 0o600)
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw new Error(reasonOf(error))
  }

  try {
    const copy = { loaded: 0, failure: null as Error | null, lastReport: 0 }
    onProgress?.(0, size)
    copy.lastReport = Date.now()
    const answer = await targetRegistry.requestStream(
      targetId,
      'fs:readStream',
      { path: remotePath, offset: 0, length: maxBytes },
      (chunk) => {
        if (copy.failure !== null) return
        if (copy.loaded + chunk.length > maxBytes) {
          copy.failure = new Error('The file is too large to preview')
          return
        }
        try {
          writeSync(handle.fd, chunk, 0, chunk.length, copy.loaded)
        } catch (error) {
          copy.failure = error instanceof Error ? error : new Error('The copy could not be written')
          return
        }
        copy.loaded += chunk.length
        // Each read arrives as a frame; the UI hears at a readable rate, and
        // the frame that completes the file always reports so the bar can end.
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
    await handle.close()
    await chmod(part, 0o400)
    await rename(part, final)
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
    throw new Error(reasonOf(error))
  }

  return { path: final }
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

function fail<T>(code: string, message: string): Result<T> {
  return { ok: false, error: { code, message } }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : 'The file could not be read'
}

/** Talk to the renderer that asked, about the copy it is waiting for. */
function progressListener(
  event: IpcMainInvokeEvent,
  targetId: string,
  remotePath: string
): CopyProgressListener {
  const send = (payload: Record<string, unknown>): void => {
    if (event.sender.isDestroyed()) return
    event.sender.send('remote:event', { targetId, path: remotePath, ...payload })
  }
  return {
    progress: (loaded, total) => send({ type: 'preview:progress', loaded, total }),
    done: (failed) => send({ type: 'preview:done', failed })
  }
}

/**
 * The target-aware preview reads. Each one names the connection and the remote
 * path, so it can find the copy the local reader needs; the caller is the
 * renderer's target API, never a local pane's.
 */
export function registerRemotePreviewHandlers(): void {
  ipcMain.handle(
    'remote:image-size',
    async (_event, targetId: string, remotePath: string): Promise<PixelSize | null> => {
      if (typeof targetId !== 'string' || typeof remotePath !== 'string' || remotePath === '') {
        return null
      }
      try {
        const answer = await targetRegistry.request(targetId, 'fs:readChunk', {
          path: remotePath,
          offset: 0,
          length: IMAGE_HEADER_BYTES
        })
        if (!answer.ok || !answer.blob) return null
        return readImageSize(answer.blob)
      } catch {
        return null
      }
    }
  )

  ipcMain.handle(
    'remote:pdf-info',
    async (event, targetId: string, remotePath: string): Promise<PdfInfo | null> => {
      if (typeof targetId !== 'string' || typeof remotePath !== 'string' || remotePath === '') {
        return null
      }
      if (!(await pdftocairoAvailable())) return null
      try {
        const copy = await copyFor(
          targetId,
          remotePath,
          PREVIEW_MAX_BYTES,
          progressListener(event, targetId, remotePath)
        )
        return await pdfInfoFor(copy.path)
      } catch {
        return null
      }
    }
  )

  ipcMain.handle(
    'remote:pdf-page',
    async (
      event,
      targetId: string,
      remotePath: string,
      page: number,
      width: number
    ): Promise<Result<ImagePreview>> => {
      if (typeof targetId !== 'string' || typeof remotePath !== 'string' || remotePath === '') {
        return fail('EINVAL', 'No PDF to render')
      }
      if (!(await pdftocairoAvailable())) {
        return fail('ENOTSUP', 'No PDF renderer available')
      }
      const wanted = Math.max(1, Number.isFinite(page) ? Math.floor(page) : 1)
      const pixels = Math.min(2400, Math.max(16, Math.round(width) || 160))
      try {
        const copy = await copyFor(
          targetId,
          remotePath,
          PREVIEW_MAX_BYTES,
          progressListener(event, targetId, remotePath)
        )
        return { ok: true, data: await renderPdfPage(copy.path, wanted, pixels) }
      } catch (error) {
        return fail('ERENDER', reasonOf(error))
      }
    }
  )

  ipcMain.handle(
    'remote:pdf-text',
    async (
      event,
      targetId: string,
      remotePath: string,
      page: number
    ): Promise<Result<PdfPageText>> => {
      if (typeof targetId !== 'string' || typeof remotePath !== 'string' || remotePath === '') {
        return fail('EINVAL', 'No PDF to read')
      }
      const wanted = Math.max(1, Number.isFinite(page) ? Math.floor(page) : 1)
      try {
        const copy = await copyFor(
          targetId,
          remotePath,
          PREVIEW_MAX_BYTES,
          progressListener(event, targetId, remotePath)
        )
        const text = await pdfTextFor(copy.path, wanted)
        if (text === null) return fail('ETEXT', 'Could not read the page text')
        return { ok: true, data: text }
      } catch (error) {
        return fail('ETEXT', reasonOf(error))
      }
    }
  )

  ipcMain.handle(
    'remote:read-model',
    async (
      event,
      targetId: string,
      remotePath: string,
      requestId?: string
    ): Promise<Result<ModelData>> => {
      if (typeof targetId !== 'string' || typeof remotePath !== 'string' || remotePath === '') {
        return fail('EINVAL', 'No model to read')
      }
      const id = typeof requestId === 'string' ? requestId : undefined
      if (id !== undefined) trackModelRequest(id)
      try {
        const copy = await copyFor(
          targetId,
          remotePath,
          PREVIEW_MAX_BYTES,
          progressListener(event, targetId, remotePath)
        )
        if (modelRequestCancelled(id)) return fail('EABORTED', 'The model read was cancelled')
        return await readModelAt(copy.path, id)
      } catch (error) {
        return fail('EREAD', reasonOf(error))
      } finally {
        if (id !== undefined) releaseModelRequest(id)
      }
    }
  )
}
