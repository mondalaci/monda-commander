import { ipcMain, nativeImage, net } from 'electron'
import type { ImagePreview, Result } from '@shared/types'

/**
 * The pictures a document addresses by URL.
 *
 * A document's own references are resolved against its place and read through
 * the pane's target, but one that names a page — `![shot](https://…)` — is on no
 * disk the app can reach. It is not handed to the renderer's `<img>` as it
 * stands: the renderer's CSP deliberately has no `img-src` for the web, so that a
 * document cannot widen the app's own policy. Main is not under that policy, so
 * the fetch happens here and the picture travels to the display as a `data:` URL
 * — the same shape every other picture the renderer draws arrives in.
 *
 * Only `http:` and `https:` are fetched, so a document cannot make main read a
 * `file:` or reach a scheme of its own. A fetch is timed, capped and cached: a
 * dead host must not hold the display, a huge file must not sit in memory, and a
 * live document re-typeset on every keystroke must not re-download its
 * screenshots.
 */

/** How long a fetch may take before the picture is given up on. */
const FETCH_TIMEOUT_MS = 10_000

/** The most a picture may weigh before it is refused outright. */
const MAX_BYTES = 16 * 1024 * 1024

/**
 * The most a picture may weigh and still travel exactly as it arrived. Past this
 * it is decoded and shrunk, as a pane's preview read shrinks a large file: a
 * document's column is around a thousand pixels wide, so a camera-sized photo
 * carries nothing the reader can see and a great deal of memory.
 */
const RAW_BYTES = 2 * 1024 * 1024

/** The longest side a picture past `RAW_BYTES` is shrunk to. */
const SHRUNK_MAX_DIM = 2000

/**
 * The pictures this session has already read, by URL. Re-typesetting a live
 * document asks for the same references again, and a document read twice should
 * not cost the network twice; the ceilings are the preview read's, for the same
 * reason — a handful of screenshots is a few megabytes, not a folder of them.
 */
const IMAGE_CACHE_MAX_BYTES = 24 * 1024 * 1024
const IMAGE_CACHE_MAX_ENTRIES = 32

const imageCache = new Map<string, { dataUrl: string; bytes: number }>()

/**
 * The reads under way, by URL. A document is re-typeset whole, so two renders
 * can ask for one picture at once; the second waits on the first's answer rather
 * than making the request again.
 */
const inFlight = new Map<string, Promise<string>>()

function readImageCache(url: string): string | null {
  const hit = imageCache.get(url)
  if (!hit) return null
  // Re-insert so the map's order stays least-recently-used first.
  imageCache.delete(url)
  imageCache.set(url, hit)
  return hit.dataUrl
}

function writeImageCache(url: string, dataUrl: string): void {
  if (dataUrl.length > IMAGE_CACHE_MAX_BYTES) return

  imageCache.delete(url)
  imageCache.set(url, { dataUrl, bytes: dataUrl.length })

  let total = 0
  for (const entry of imageCache.values()) total += entry.bytes

  while (total > IMAGE_CACHE_MAX_BYTES || imageCache.size > IMAGE_CACHE_MAX_ENTRIES) {
    const oldest = imageCache.keys().next()
    if (oldest.done) break
    total -= imageCache.get(oldest.value)?.bytes ?? 0
    imageCache.delete(oldest.value)
  }
}

/** An error carrying the code the pane's answer reports. */
function fail(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/**
 * The address a fetch may be made for, or null: `http:` and `https:` only, and
 * only one that parses. A protocol-relative `//host/pic.png` is a page's address
 * too, and is taken as `https:` — what a browser would do with it from a
 * document that is not itself served over the web.
 */
function fetchableUrl(input: string): string | null {
  const raw = input.trim()
  const absolute = raw.startsWith('//') ? `https:${raw}` : raw
  let url: URL
  try {
    url = new URL(absolute)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url.href
}

/** The image MIME a `Content-Type` header declares, or null when it declares none. */
function declaredMime(header: string | null): string | null {
  const mime = (header ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (!mime.startsWith('image/') || mime.length <= 'image/'.length) return null
  return mime === 'image/jpg' ? 'image/jpeg' : mime
}

/**
 * The MIME an image's own bytes declare. A server that labels a picture
 * `application/octet-stream` — some CDNs do — is still serving a picture, and the
 * reader is better served by drawing it than by an alt text.
 */
function sniffMime(bytes: Buffer): string | null {
  const ascii = (from: number, length: number): string =>
    bytes.toString('latin1', from, Math.min(bytes.length, from + length))

  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (ascii(0, 4) === 'GIF8') return 'image/gif'
  if (ascii(0, 2) === 'BM') return 'image/bmp'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp'
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x00000100) return 'image/x-icon'
  if (ascii(4, 4) === 'ftyp' && (ascii(8, 4) === 'avif' || ascii(8, 4) === 'avis')) {
    return 'image/avif'
  }
  if (/<svg[\s>]/i.test(ascii(0, 8192))) return 'image/svg+xml'
  return null
}

/**
 * A picture's bytes as the `data:` URL the renderer draws. One that is small
 * enough travels as it arrived; a larger one is decoded and shrunk, and a
 * photograph stays a photograph — a PNG would be larger than the JPEG it came
 * from. A format the decoder cannot open (an SVG) has no shrink, so it is handed
 * over whole or refused.
 */
function toDataUrl(bytes: Buffer, mime: string): string {
  if (bytes.length <= RAW_BYTES) return `data:${mime};base64,${bytes.toString('base64')}`

  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) throw fail('E2BIG', 'This picture is too large to show')

  const { width, height } = image.getSize()
  const longest = Math.max(width, height)
  if (longest <= 0) throw fail('EINVAL', 'This picture has no size')

  const scale = Math.min(1, SHRUNK_MAX_DIM / longest)
  const shrunk =
    scale < 1
      ? image.resize({
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale))
        })
      : image

  if (mime === 'image/jpeg') return `data:image/jpeg;base64,${shrunk.toJPEG(88).toString('base64')}`
  return shrunk.toDataURL()
}

/** Fetch one picture and turn it into the URL the display draws. */
async function downloadImage(url: string): Promise<string> {
  let response: Response
  try {
    response = await net.fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch (error) {
    // The signal is the only reason this fetch is ever aborted, so an abort is a
    // time-out whichever name the runtime gives it.
    const name = (error as { name?: string }).name
    const timedOut = name === 'TimeoutError' || name === 'AbortError'
    throw fail(
      timedOut ? 'ETIMEDOUT' : 'ENETWORK',
      timedOut ? 'The server did not answer in time' : 'This picture could not be fetched'
    )
  }

  if (!response.ok) throw fail('EHTTP', `The server answered ${response.status}`)

  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    throw fail('E2BIG', 'This picture is too large to show')
  }

  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length > MAX_BYTES) throw fail('E2BIG', 'This picture is too large to show')

  const mime = declaredMime(response.headers.get('content-type')) ?? sniffMime(bytes)
  if (mime === null) throw fail('EINVAL', 'This address is not a picture')

  return toDataUrl(bytes, mime)
}

/** A picture a document named by URL, read once and remembered. */
async function readDocumentImage(input: string): Promise<ImagePreview> {
  const url = fetchableUrl(input)
  if (url === null) throw fail('EINVAL', 'Only http and https pictures can be shown')

  const cached = readImageCache(url)
  if (cached !== null) return { dataUrl: cached }

  const running = inFlight.get(url)
  if (running !== undefined) return { dataUrl: await running }

  const job = downloadImage(url).then((dataUrl) => {
    writeImageCache(url, dataUrl)
    return dataUrl
  })
  inFlight.set(url, job)
  try {
    return { dataUrl: await job }
  } finally {
    inFlight.delete(url)
  }
}

export function registerDocImageHandlers(): void {
  ipcMain.handle('fs:doc-image', async (_event, url: string): Promise<Result<ImagePreview>> => {
    if (typeof url !== 'string' || url.trim() === '') {
      return { ok: false, error: { code: 'EINVAL', message: 'No picture to read' } }
    }

    try {
      return { ok: true, data: await readDocumentImage(url) }
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      return {
        ok: false,
        error: {
          code: err.code ?? 'EUNKNOWN',
          message: err.message || 'This picture could not be read'
        }
      }
    }
  })
}
