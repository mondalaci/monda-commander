#!/usr/bin/env node
/**
 * scripts/make-test-dir.mjs — generate the Commander fixture tree.
 *
 * The tree is a directory of files that each exercise one thing the app does:
 * every preview kind, every codec branch, every archive format the reader and
 * the writer take, every awkward filename, every git state a pane draws. It is
 * *generated* rather than committed because its contents are all synthesizable
 * on the machine that runs the app (ffmpeg for the codec matrix, poppler for
 * PDFs, 7z for archives, FreeCAD for CAD documents), and because a fixture set
 * is a description of the feature set: it has to be regenerated from the source
 * it describes, not maintained beside it.
 *
 *   npm run testdir                    generate ./test-tree
 *   npm run testdir -- --out <dir>     somewhere else
 *   npm run testdir -- --only images   regenerate one section in place
 *   npm run testdir -- --big           add the size-boundary fixtures
 *   npm run testdir -- --check         generate, then assert every fixture
 *   npm run testdir -- --list          show the sections and exit
 *
 * Everything is deterministic: no randomness the eye can see, and every mtime is
 * derived from the file's own path, so a run is byte-identical in content and
 * identical in the listing's order and date column.
 *
 * Tools that are missing only skip their section — the rest of the tree is still
 * generated — so a machine without ffmpeg or FreeCAD still gets the naming,
 * entry, git and code fixtures.
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'

import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const MARKER = '.make-test-dir'

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const option = (name, fallback) => {
  const at = argv.indexOf(`--${name}`)
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback
}
const list = (name) =>
  (option(name, '') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')

const BIG = flag('big')
const KEEP = flag('keep')
const ONLY = list('only')
const SKIP = new Set(list('skip'))

// ---------------------------------------------------------------------------
// Output directory
// ---------------------------------------------------------------------------

const OUT = path.resolve(option('out', path.join(REPO, 'test-tree')))

function guardOutput() {
  const forbidden = new Set([REPO, path.dirname(REPO), os.homedir(), '/'])
  if (forbidden.has(OUT)) {
    fail(`refusing to generate into ${OUT}`)
  }
  if (!fs.existsSync(OUT)) return
  const entries = fs.readdirSync(OUT)
  const marked = fs.existsSync(path.join(OUT, MARKER))
  if (marked) {
    // Only wipe a full run. A single-section run reuses the tree in place.
    if (ONLY.length === 0 && !KEEP) forceRemove(OUT)
  } else if (entries.length > 0 && !KEEP) {
    fail(
      `${OUT} is not empty and was not made by this script — pass --keep to write into it anyway`
    )
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const abs = (rel) => path.join(OUT, rel)

function fail(message) {
  console.error(`make-test-dir: ${message}`)
  process.exit(1)
}

/** Write one file, making its parents. Text or bytes. */
function write(rel, content) {
  const full = abs(rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}

/** Remove a tree even when a fixture inside it was chmodded against us. */
function forceRemove(directory) {
  if (!fs.existsSync(directory)) return
  const repair = (full) => {
    let stats
    try {
      stats = fs.lstatSync(full)
    } catch {
      return
    }
    // A link is never chmodded: chmod follows it, and a link to `..` would set
    // the mode of the directory we are walking.
    if (!stats.isSymbolicLink()) {
      try {
        fs.chmodSync(full, stats.isDirectory() ? 0o700 : 0o600)
      } catch {
        // Not ours to change; rmSync will say so if it matters.
      }
    }
    if (stats.isDirectory()) {
      try {
        for (const entry of fs.readdirSync(full)) repair(path.join(full, entry))
      } catch {
        // Unreadable; the chmod above is all we can do.
      }
    }
  }
  repair(directory)
  fs.rmSync(directory, { recursive: true, force: true })
}

/** Make a directory an external tool will write into. */
function mkdirp(rel) {
  fs.mkdirSync(abs(rel), { recursive: true })
}

/** `lines(...)` — join with newlines and end with one. */
const lines = (...parts) => `${parts.join('\n')}\n`

/** A fenced block for the markdown fixtures (tilde fences: no backtick escapes). */
const fence = (language, body) => [`~~~${language}`, ...body, '~~~', '']

const notes = []

function note(message) {
  notes.push(message)
}

// ---------------------------------------------------------------------------
// Running external tools
// ---------------------------------------------------------------------------

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 << 20,
    ...options
  })
  if (result.error) throw result.error
  const allow = options.allow ?? [0]
  if (!allow.includes(result.status)) {
    throw new Error(
      `${command} ${args.join(' ')} exited ${result.status}\n${(result.stderr ?? '').trim()}`
    )
  }
  return result
}

function which(name) {
  if (process.platform === 'win32') return null
  const result = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() || null : null
}

/** Run one artifact's maker, and let a toolchain difference be a note. */
function attempt(label, make) {
  try {
    make()
  } catch (error) {
    note(`${label}: ${String(error.message).split('\n')[0]}`)
  }
}

let muxersOnce = null
/** The muxers this ffmpeg was built with, asked once. */
function ffmpegMuxers() {
  if (muxersOnce === null) {
    muxersOnce = tools.ffmpeg === null
      ? ''
      : run(tools.ffmpeg, ['-hide_banner', '-muxers'], { allow: [0, 1] }).stdout
  }
  return muxersOnce
}

/** Whether this ffmpeg carries a muxer by that name. */
function canMux(name) {
  return ffmpegMuxers()
    .split('\n')
    .some((line) => {
      const fields = /^\s*[DE ]{2}\s+(\S+)\s/.exec(line)
      return fields !== null && (fields[1] ?? '').split(',').includes(name)
    })
}

let encodersOnce = null
/** The encoders this ffmpeg was built with, asked once. */
function ffmpegEncoders() {
  if (encodersOnce === null) {
    encodersOnce = tools.ffmpeg === null
      ? ''
      : run(tools.ffmpeg, ['-hide_banner', '-encoders'], { allow: [0, 1] }).stdout
  }
  return encodersOnce
}

const tools = {
  ffmpeg: which('ffmpeg'),
  ffprobe: which('ffprobe'),
  pdfinfo: which('pdfinfo'),
  pdftotext: which('pdftotext'),
  sevenZip: which('7z'),
  convert: which('convert') ?? which('magick'),
  gs: which('gs'),
  freecad: which('freecadcmd'),
  git: which('git'),
  tar: which('tar'),
  python: which('python3'),
  mkfifo: which('mkfifo')
}

// ---------------------------------------------------------------------------
// Deterministic timestamps
// ---------------------------------------------------------------------------

const BASE = Date.UTC(2025, 0, 1)

function hash32(value) {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** A stamp spread over 2025 so the date column, the sorts and the ages vary. */
function stampFor(rel) {
  const hash = hash32(rel)
  const mtime = BASE + ((hash % 330) * 86_400_000 + ((hash >>> 9) % 24) * 3_600_000 + ((hash >>> 15) % 60) * 60_000)
  const atime = mtime - (((hash >>> 20) % 96) * 3_600_000)
  return { atime: atime / 1000, mtime: mtime / 1000 }
}

/** Every path gets its own date, and directories are stamped last. */
function stampTree() {
  const files = []
  const dirs = []

  const visit = (directory, rel) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    dirs.push({ full: directory, rel })
    for (const entry of entries) {
      const full = path.join(directory, entry.name)
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) visit(full, childRel)
      else files.push({ full, rel: childRel, link: entry.isSymbolicLink() })
    }
  }

  visit(OUT, '')

  const apply = ({ full, rel, link }) => {
    const { atime, mtime } = stampFor(rel)
    try {
      if (link) fs.lutimesSync(full, atime, mtime)
      else fs.utimesSync(full, atime, mtime)
    } catch {
      // An unreadable or vanished entry keeps its own time; nothing to do.
    }
  }

  files.forEach(apply)
  dirs.forEach(apply)
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

/** A BMP, written by hand: instant, huge, and a real image for the size gates. */function writeBmp(rel, width, height, paint) {
  const rowBytes = width * 3 + ((4 - ((width * 3) % 4)) % 4)
  const pixels = Buffer.allocUnsafe(rowBytes * height)
  for (let y = 0; y < height; y++) {
    const row = (height - 1 - y) * rowBytes
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y, width, height)
      const at = row + x * 3
      pixels[at] = b
      pixels[at + 1] = g
      pixels[at + 2] = r
    }
  }
  const header = Buffer.alloc(54)
  header.write('BM', 0, 'latin1')
  header.writeUInt32LE(54 + pixels.length, 2)
  header.writeUInt32LE(54, 10)
  header.writeUInt32LE(40, 14)
  header.writeInt32LE(width, 18)
  header.writeInt32LE(height, 22)
  header.writeUInt16LE(1, 26)
  header.writeUInt16LE(24, 28)
  header.writeUInt32LE(pixels.length, 34)
  write(rel, Buffer.concat([header, pixels]))
}

/** A JPEG with an APP1 Exif orientation, so the header reader has to swap the shape. */
function withOrientation(jpeg, orientation) {
  const tiff = Buffer.alloc(26)
  tiff.write('II', 0, 'latin1')
  tiff.writeUInt16LE(0x2a, 2)
  tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(1, 8) // one directory entry
  tiff.writeUInt16LE(0x0112, 10) // Orientation
  tiff.writeUInt16LE(3, 12) // SHORT
  tiff.writeUInt32LE(1, 14)
  tiff.writeUInt16LE(orientation, 18)
  tiff.writeUInt32LE(0, 22) // no next IFD
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const segment = Buffer.alloc(4)
  segment.writeUInt16BE(0xffe1, 0)
  segment.writeUInt16BE(payload.length + 2, 2)
  return Buffer.concat([jpeg.subarray(0, 2), segment, payload, jpeg.subarray(2)])
}

/** Drop the `date:create`/`date:modify` text chunks ImageMagick writes into a PNG. */
function cleanPng(rel) {
  const buffer = fs.readFileSync(abs(rel))
  if (buffer.subarray(0, 8).toString('latin1') !== '\u0089PNG\r\n\u001a\n') return
  const kept = [buffer.subarray(0, 8)]
  let at = 8
  while (at + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(at)
    const type = buffer.toString('latin1', at + 4, at + 8)
    const end = at + 12 + length
    const isText = type === 'tEXt' || type === 'iTXt' || type === 'zTXt'
    if (type === 'tIME') {
      at = end
      continue
    }
    if (isText) {
      const body = buffer.subarray(at + 8, at + 8 + length).toString('latin1').toLowerCase()
      if (body.startsWith('date:')) {
        at = end
        continue
      }
    }
    kept.push(buffer.subarray(at, end))
    at = end
    if (type === 'IEND') break
  }
  fs.writeFileSync(abs(rel), Buffer.concat(kept))
}

/** FreeCAD stamps the wall clock into its STEP and IGES headers. */
function freezeCadTimestamp(rel) {
  const text = fs.readFileSync(abs(rel), 'latin1')
  const frozen = text
    .replaceAll(/\d{8}\.\d{6}/g, '20260102.030405')
    .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/g, '2026-01-02T03:04:05')
  if (frozen !== text) fs.writeFileSync(abs(rel), frozen, 'latin1')
}

/** Give a written archive one timestamp, so re-packing it is deterministic. */
function freezeArchiveTime(rel) {
  const when = new Date(FIXED_DATE.replace(' UTC', 'Z'))
  try {
    fs.utimesSync(abs(rel), when, when)
  } catch {
    // Nothing to freeze.
  }
}

/** A `.fcstd` is a zip whose XML carries the clock; python can rewrite it. */
function freezeFcstd(rel) {
  const { python } = tools
  if (!python || !fs.existsSync(abs(rel))) return
  run(python, [
    '-c',
    [
      'import os, re, sys, zipfile',
      'source = sys.argv[1]',
      'with zipfile.ZipFile(source) as archive:',
      '    entries = [(item.filename, archive.read(item.filename)) for item in archive.infolist()]',
      'temporary = source + ".tmp"',
      'with zipfile.ZipFile(temporary, "w", zipfile.ZIP_DEFLATED) as archive:',
      '    for name, body in entries:',
      '        if name.endswith(".xml"):',
      '            body = re.sub(rb"\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}", b"2026-01-02T03:04:05", body)',
      '            body = re.sub(rb"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", b"00000000-0000-4000-8000-000000000000", body)',
      '            counter = iter(range(1, 9999))',
      '            body = re.sub(rb" id=\\"\\d+\\"", lambda match: b" id=\\"" + str(next(counter)).encode() + b"\\"", body)',
      '        info = zipfile.ZipInfo(name, date_time=(2026, 1, 2, 3, 4, 5))',
      '        info.compress_type = zipfile.ZIP_DEFLATED',
      '        info.external_attr = 0o644 << 16',
      '        archive.writestr(info, body)',
      'os.replace(temporary, source)'
    ].join('\n'),
    abs(rel)
  ])
}

function makeImages() {
  const { ffmpeg, convert } = tools
  mkdirp('images')
  if (!ffmpeg && !convert) {
    note('images: no ffmpeg or ImageMagick — skipped the encoded stills')
    return
  }

  const gradient = 'gradient:#1d4ed8-#f59e0b'

  // Stills through ImageMagick when it is there (deterministic gradients).
  if (convert) {
    run(convert, ['-size', '320x240', gradient, abs('images/png.png')])
    run(convert, ['-size', '320x240', gradient, '-quality', '85', abs('images/jpeg.jpg')])
    run(convert, ['-size', '320x240', gradient, abs('images/webp.webp')])
    run(convert, ['-size', '320x240', gradient, abs('images/bmp.bmp')])
    run(convert, ['-size', '320x240', gradient, '-define', 'icon:auto-resize=48,32,16', abs('images/ico.ico')])
    run(convert, ['-size', '120x90', gradient, abs('images/gif-single.gif')])
    run(convert, ['-delay', '8', '-size', '64x64', 'gradient:#111827-#f472b6', '-size', '64x64', 'gradient:#f472b6-#111827', '-size', '64x64', 'gradient:#22c55e-#0ea5e9', '-loop', '0', abs('images/gif-animated.gif')])
    run(convert, ['-size', '200x200', 'xc:none', '-fill', '#f97316', '-draw', 'circle 100,100 100,24', abs('images/png-transparent.png')])
    run(convert, ['-size', '1x1', 'xc:#dc2626', abs('images/png-1x1.png')])
    run(convert, ['-size', '16000x120', gradient, abs('images/png-16000-wide.png')])
    run(convert, ['-size', '2400x1600', gradient, abs('images/png-3mb.png')])
    for (const name of ['png.png', 'png-transparent.png', 'png-1x1.png', 'png-16000-wide.png', 'png-3mb.png']) {
      cleanPng(`images/${name}`)
    }
  }

  if (ffmpeg) {
    const ff = (args) => run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args])
    if (!canMux('avif') || !ffmpegEncoders().includes('libaom-av1')) {
      // AVIF arrived in ffmpeg 5.0; Ubuntu 22.04 ships 4.4.
      note('images: this ffmpeg has no avif muxer — avif.avif is skipped')
    } else {
      attempt('images: avif.avif', () =>
        ff(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=10:duration=1', '-c:v', 'libaom-av1', '-crf', '40', abs('images/avif.avif')])
      )
    }
    attempt('images: apng.apng', () =>
      ff(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=1', '-plays', '0', '-f', 'apng', abs('images/apng.apng')])
    )
    // The JPEG the Exif fixture is built from.
    attempt('images: jpeg-exif-rotated.jpg', () => {
      const plain = abs('images/.jpeg-plain.jpg')
      ff(['-f', 'lavfi', '-i', 'testsrc2=size=480x320:rate=1:duration=1', '-frames:v', '1', '-q:v', '4', plain])
      write('images/jpeg-exif-rotated.jpg', withOrientation(fs.readFileSync(plain), 6))
      fs.rmSync(plain, { force: true })
    })
    // A grayscale JPEG for the PDF's scanned page.
    attempt('images: the PDF scan page', () =>
      ff(['-f', 'lavfi', '-i', 'testsrc2=size=800x600:rate=1:duration=1', '-frames:v', '1', '-pix_fmt', 'gray', '-q:v', '5', abs('images/.pdf-scan.jpg')])
    )
  } else {
    // Without ffmpeg, ImageMagick can still carry the avif and the Exif tag.
    if (convert) {
      run(convert, ['-size', '320x240', gradient, abs('images/avif.avif')])
      const plain = abs('images/.jpeg-plain.jpg')
      run(convert, ['-size', '480x320', gradient, '-quality', '88', plain])
      write('images/jpeg-exif-rotated.jpg', withOrientation(fs.readFileSync(plain), 6))
      fs.rmSync(plain, { force: true })
    }
  }

  write(
    'images/svg.svg',
    lines(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200" width="320" height="200">',
      '  <defs>',
      '    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">',
      '      <stop offset="0" stop-color="#0ea5e9"/>',
      '      <stop offset="1" stop-color="#f59e0b"/>',
      '    </linearGradient>',
      '  </defs>',
      '  <rect width="320" height="200" fill="url(#sky)"/>',
      '  <circle cx="240" cy="52" r="28" fill="#fde68a"/>',
      '  <path d="M0 150 L80 110 L150 145 L230 95 L320 130 L320 200 L0 200 Z" fill="#1e293b"/>',
      '  <text x="16" y="32" font-family="sans-serif" font-size="18" fill="#f8fafc">vector.svg</text>',
      '</svg>'
    )
  )

  // Files that are images by name and not by content.
  write('images/broken.png', Buffer.from('not a png at all\n', 'latin1'))
  write('images/broken.svg', '<svg xmlns="http://www.w3.org/2000/svg"><oops')

  // The size gates of `fs:read-image`: >16 MiB is downscaled, >=64 MiB refused.
  writeBmp('images/bmp-17mb-downscaled.bmp', 2400, 2400, (x, y, w, h) => {
    const band = Math.floor(((x / w) * 8 + (y / h) * 4) % 8)
    return [40 + band * 24, 180 - band * 16, 90 + ((x * y) % 60)]
  })

  if (BIG) {
    writeBmp('images/bmp-66mb-refused.bmp', 4400, 5600, (x, y) => [(x * 7) % 256, (y * 11) % 256, ((x + y) * 13) % 256])
  } else {
    note('images: bmp-66mb-refused.bmp is behind --big')
  }
}

// ---------------------------------------------------------------------------
// Video and audio
// ---------------------------------------------------------------------------

function makeMedia() {
  const { ffmpeg } = tools
  mkdirp('media')
  if (!ffmpeg) {
    note('media: no ffmpeg — skipped every clip and tone')
    return
  }

  /** ffmpeg with the deterministic flags inserted just before the output path. */
  const ff = (args) => {
    const output = args[args.length - 1]
    run(ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      ...args.slice(0, -1),
      '-map_metadata',
      '-1',
      '-fflags',
      '+bitexact',
      output
    ])
  }

  const video = (rel, videoArgs, audioArgs = ['-c:a', 'aac', '-b:a', '96k']) =>
    ff([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25:duration=4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=4',
      '-map',
      '0:v',
      '-map',
      '1:a',
      ...videoArgs,
      ...audioArgs,
      '-shortest',
      abs(rel)
    ])

  // AV1: which encoder is compiled in depends on the build, so ask.
  const encoders = ffmpegEncoders()
  const av1 = encoders.includes('libsvtav1')
    ? ['-c:v', 'libsvtav1', '-preset', '12', '-crf', '50']
    : encoders.includes('libaom-av1')
      ? ['-c:v', 'libaom-av1', '-cpu-used', '8', '-crf', '40']
      : null

  // Decodable: Chromium plays these as they stand.
  video('media/h264-decodable.mp4', ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-movflags', '+faststart'])
  video('media/h264-decodable.mov', ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p'])
  video('media/vp9-decodable.webm', ['-c:v', 'libvpx-vp9', '-b:v', '300k', '-deadline', 'realtime', '-cpu-used', '8'], ['-c:a', 'libopus', '-b:a', '64k'])
  video('media/vp8-decodable.webm', ['-c:v', 'libvpx', '-b:v', '400k', '-deadline', 'realtime', '-cpu-used', '8'], ['-c:a', 'libopus', '-b:a', '64k'])
  if (av1 !== null) {
    video('media/av1-decodable.mp4', [...av1, '-pix_fmt', 'yuv420p'])
  } else {
    note('media: no AV1 encoder — av1-decodable.mp4 is skipped')
  }

  // Sniffed and transcoded: the header says a codec Chromium cannot decode.
  video('media/hevc-needs-transcode.mp4', ['-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '32', '-tag:v', 'hvc1', '-x265-params', 'log-level=none'])
  video('media/hevc-needs-transcode.mov', ['-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '32', '-tag:v', 'hvc1', '-x265-params', 'log-level=none'])

  // Transcode-only containers.
  video('media/mpeg4-needs-transcode.avi', ['-c:v', 'mpeg4', '-q:v', '8'], ['-c:a', 'libmp3lame', '-b:a', '96k'])

  // Audio: the status bar's player. Each is a container Chromium decodes.
  const tone = (rel, args) =>
    ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4', ...args, abs(rel)])

  tone('media/tone.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k'])
  tone('media/tone.m4a', ['-c:a', 'aac', '-b:a', '128k'])
  tone('media/tone.wav', ['-c:a', 'pcm_s16le'])
  tone('media/tone.flac', ['-c:a', 'flac'])
  tone('media/tone.ogg', ['-c:a', 'libopus', '-b:a', '96k'])
  tone('media/tone.opus', ['-c:a', 'libopus', '-b:a', '96k', '-f', 'ogg'])
  tone('media/tone.weba', ['-c:a', 'libopus', '-b:a', '96k', '-f', 'webm'])

  // A container Chromium has nothing for at all: the system player's job.
  tone('media/tone.aiff', ['-c:a', 'pcm_s16be', '-f', 'aiff'])

  if (BIG) {
    ff([
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=90',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p',
      abs('media/h264-90s-long.mp4')
    ])
  } else {
    note('media: h264-90s-long.mp4 is behind --big')
  }
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

const pdfEscape = (text) => text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')

/**
 * A hand-written PDF: real text runs (so poppler reports word boxes and the text
 * layer/selection fixtures are real), pages of any shape, rotation, and JPEG
 * pages that carry no text at all.
 */
function pdfDocument(pages) {
  const objects = []
  const put = (body) => {
    objects.push(body)
    return objects.length
  }
  const set = (id, body) => {
    objects[id - 1] = body
  }

  const catalog = put(null)
  const pagesObject = put(null)
  const fonts = {}
  for (const [key, base] of Object.entries({
    F1: 'Helvetica',
    F2: 'Helvetica-Bold',
    F3: 'Helvetica-Oblique'
  })) {
    fonts[key] = put(`<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`)
  }

  const kids = []
  for (const page of pages) {
    const resources = [`/Font << ${Object.entries(fonts).map(([key, id]) => `/${key} ${id} 0 R`).join(' ')} >>`]
    for (const image of page.images ?? []) {
      const imageId = put(
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.data.length} >>\nstream\n`,
            'latin1'
          ),
          image.data,
          Buffer.from('\nendstream', 'latin1')
        ])
      )
      resources.push(`/XObject << /${image.name} ${imageId} 0 R >>`)
    }
    const stream = page.content
    const contentId = put(
      `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`
    )
    const rotate = page.rotate === undefined ? '' : ` /Rotate ${page.rotate}`
    const width = page.width ?? 595
    const height = page.height ?? 842
    kids.push(
      put(
        `<< /Type /Page /Parent ${pagesObject} 0 R /MediaBox [0 0 ${width} ${height}]${rotate} /Resources << ${resources.join(' ')} >> /Contents ${contentId} 0 R >>`
      )
    )
  }

  set(pagesObject, `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(' ')}] /Count ${kids.length} >>`)
  set(catalog, `<< /Type /Catalog /Pages ${pagesObject} 0 R >>`)

  const chunks = []
  let offset = 0
  const emit = (buffer) => {
    chunks.push(buffer)
    offset += buffer.length
  }

  emit(Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1'))
  const offsets = []
  objects.forEach((body, index) => {
    const id = index + 1
    offsets[id] = offset
    emit(Buffer.from(`${id} 0 obj\n`, 'latin1'))
    emit(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'))
    emit(Buffer.from('\nendobj\n', 'latin1'))
  })

  const xref = offset
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let id = 1; id <= objects.length; id++) {
    table += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  }
  emit(Buffer.from(table, 'latin1'))
  emit(
    Buffer.from(
      `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
      'latin1'
    )
  )
  return Buffer.concat(chunks)
}

/** Text as positioned runs; a line may set its own font, size and place. */
function pdfText(entries, { margin = 64, top = 780, size = 11, leading = 17 } = {}) {
  return entries
    .map((entry, index) => {
      const line = typeof entry === 'string' ? { text: entry } : entry
      const font = line.font ?? 'F1'
      const fontSize = line.size ?? size
      const x = line.x ?? margin
      const y = line.y ?? top - index * leading
      return `BT /${font} ${fontSize} Tf 1 0 0 1 ${x} ${y} Tm (${pdfEscape(line.text)}) Tj ET`
    })
    .join('\n')
}

function prosePage(title, paragraphs, options = {}) {
  const entries = [{ text: title, font: 'F2', size: 20 }, '']
  for (const paragraph of paragraphs) entries.push(paragraph, '')
  return pdfText(entries, options)
}

function makePdf() {
  const paragraph =
    'The quick brown fox jumps over the lazy dog. Word boxes come out of poppler, '
  const para2 =
    'so selecting this sentence in the display must draw a highlight per run of words, '
  const para3 = 'and Ctrl+C must copy exactly those words and no more.'

  // 1. A text document, four pages, with headings and italic asides.
  write(
    'pdf/text-4-pages.pdf',
    pdfDocument(
      [1, 2, 3, 4].map((page) =>
        ({
          content: prosePage(`Page ${page} of four`, [
            paragraph + `This is page ${page}.`,
            para2,
            para3,
            { text: 'An italic aside, to prove a second font reaches the text layer.', font: 'F3' },
            { text: 'Numbers: 0123456789 — punctuation: a-b, c;d, "e", (f).', size: 9 }
          ])
        })
      )
    )
  )

  // 2. A page turned on its side.
  write(
    'pdf/rotated-page.pdf',
    pdfDocument([
      { content: prosePage('Upright', ['This page is the right way up.']) },
      {
        rotate: 90,
        content: prosePage('Rotated 90 degrees', [
          'The display must lay this page out sideways.',
          'pdftocairo reports the shape it draws, not the MediaBox.'
        ])
      }
    ])
  )

  // 3. Three different page shapes in one document.
  write(
    'pdf/mixed-page-sizes.pdf',
    pdfDocument([
      { width: 595, height: 842, content: prosePage('A4 portrait', ['595 x 842']) },
      { width: 420, height: 595, content: prosePage('A5 portrait', ['420 x 595'], { top: 545 }) },
      { width: 842, height: 595, content: prosePage('A4 landscape', ['842 x 595'], { top: 500 }) }
    ])
  )

  // 4. A scan: one page, one picture, no text at all.
  const scan = abs('images/.pdf-scan.jpg')
  if (fs.existsSync(scan)) {
    write(
      'pdf/image-only-no-text.pdf',
      pdfDocument([
        { content: 'q 595 0 0 842 0 0 cm /Im1 Do Q', images: [{ name: 'Im1', width: 800, height: 600, data: fs.readFileSync(scan) }] }
      ])
    )
    fs.rmSync(scan, { force: true })
  } else {
    note('pdf: image-only-no-text.pdf needs ffmpeg for its scanned page')
  }

  // 5. A blank page: a page count with no words.
  write('pdf/blank-page.pdf', pdfDocument([{ content: '' }]))

  // 6. Long enough that the stacked display has to window its pages.
  write(
    'pdf/long-200-pages.pdf',
    pdfDocument(
      Array.from({ length: 200 }, (_, index) => ({
        content: pdfText(
          [
            { text: `Page ${index + 1}`, font: 'F2', size: 18 },
            `A hundred and ninety-nine other pages follow this one.`,
            { text: 'Scrolling must render only the pages near the viewport.', size: 10 }
          ],
          { leading: 20 }
        )
      }))
    )
  )

  // 7. Not a PDF, with the extension of one.
  write('pdf/broken.pdf', Buffer.from('%PDF-1.4\nthis is not a pdf\n', 'latin1'))
}

// ---------------------------------------------------------------------------
// Documents (markdown, mermaid)
// ---------------------------------------------------------------------------

function makeDocs() {
  const { convert, ffmpeg } = tools
  mkdirp('docs/img')

  // A relative picture the document addresses by its own path.
  if (convert) {
    run(convert, ['-size', '240x160', 'gradient:#059669-#0ea5e9', abs('docs/img/relative.png')])
    cleanPng('docs/img/relative.png')
  } else if (ffmpeg) {
    run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=240x160:rate=1:duration=1', '-frames:v', '1', abs('docs/img/relative.png')])
  } else {
    note('docs: docs/img/relative.png needs ffmpeg or ImageMagick')
  }

  write(
    'docs/front-matter.md',
    lines(
      '---',
      'title: Front matter',
      'date: 2026-01-02',
      'tags: [fixture, front-matter]',
      'author:',
      '  name: Fixture',
      '  role: Generator',
      'nested:',
      '  deeper:',
      '    key: value',
      'draft: true',
      '---',
      '',
      '# The prose starts here',
      '',
      'The front matter above must be drawn as a small key/value card, not parsed as a',
      'heading — its opening `---` would otherwise be a setext rule.',
      '',
      'The date must stay the string it was written as, not become a timestamp.',
      ''
    )
  )

  write(
    'docs/front-matter-toml.md',
    lines(
      '+++',
      'title = "TOML front matter"',
      'draft = false',
      '+++',
      '',
      'A TOML block is shown as its own source rather than parsed.',
      ''
    )
  )

  write(
    'docs/front-matter-broken.md',
    lines('---', 'title: "unterminated', '  - this is not valid yaml: [', '---', '', 'The card says the block would not parse, and the prose below still renders.', '')
  )

  write(
    'docs/kitchen-sink.md',
    lines(
      '# Kitchen sink',
      '',
      'Every block the typesetter has to draw: headings, lists, tables, fences, quotes,',
      'task lists, and the things that must be **stripped**.',
      '',
      '## Heading two',
      '### Heading three',
      '#### Heading four',
      '',
      'A paragraph with `inline code`, *emphasis*, **strong**, ~~strikethrough~~, a',
      '[relative link](sibling.md), an [anchor link](#heading-two), and an',
      '[external link](https://example.com/).',
      '',
      '---',
      '',
      '- a bullet',
      '- with a nested list',
      '  - nested item',
      '    - deeper still',
      '- [ ] an unticked task',
      '- [x] a ticked task',
      '',
      '1. first',
      '2. second',
      '   1. nested ordered',
      '',
      '> A block quote.',
      '> It continues on a second line.',
      '>',
      '> And has a second paragraph.',
      '',
      '| Column | Another | Third |',
      '|:-------|:-------:|------:|',
      '| left   | centre  | right |',
      '| `code` | **bold**| 42    |',
      '',
      ...fence('js', [
        "import { readFile } from 'node:fs/promises'",
        '',
        'export async function load(path) {',
        '  const text = await readFile(path, "utf8")',
        '  return text.split("\\n").filter(Boolean)',
        '}'
      ]),
      ...fence('python', ['def walking(root):', '    for name in sorted(root):', '        yield name.upper()']),
      ...fence('rust', ['fn main() {', '    let total: u64 = (1..=10).sum();', '    println!("{total}");', '}']),
      ...fence('bash', ['#!/usr/bin/env bash', 'set -euo pipefail', 'for file in *.zip; do 7z l "$file"; done']),
      ...fence('json', ['{ "name": "fixture", "tags": ["alpha", "beta"], "count": 3 }']),
      ...fence('yaml', ['name: fixture', 'tags:', '  - alpha', '  - beta']),
      ...fence('diff', ['--- a/file.txt', '+++ b/file.txt', '@@ -1,3 +1,3 @@', ' context', '-removed', '+added', ' context']),
      ...fence('haskell', ['main :: IO ()', 'main = mapM_ print [1 .. 10]']),
      ...fence('nonsense-language', ['This fence has a language Shiki does not know,', 'so it must stay plain rather than borrow colours.']),
      ...fence('', ['A fence with no language at all.']),
      '',
      '## Raw HTML is untrusted',
      '',
      '<p>Ordinary HTML in a document.</p>',
      '',
      '<script>alert("this must never run")</script>',
      '',
      '<img src="x" onerror="alert(\'nor this\')">',
      '',
      '[a javascript: link](javascript:alert(1))',
      '',
      '<details><summary>A detail block</summary>Its contents.</details>',
      ''
    )
  )

  write(
    'docs/mermaid.md',
    lines(
      '# Diagrams',
      '',
      '## A flowchart',
      '',
      '~~~mermaid',
      'flowchart LR',
      '  A[Pane] -->|F5| B{Copy?}',
      '  B -->|yes| C[Transfer dialog]',
      '  B -->|no| D[Marks]',
      '~~~',
      '',
      '## A sequence',
      '',
      '~~~mermaid',
      'sequenceDiagram',
      '  participant U as User',
      '  participant P as Pane',
      '  participant M as Main',
      '  U->>P: Enter on a clip',
      '  P->>M: mc-media range request',
      '  M-->>P: 206 Partial Content',
      '~~~',
      '',
      '## State',
      '',
      '~~~mermaid',
      'stateDiagram-v2',
      '  [*] --> Collapsed',
      '  Collapsed --> Expanded: Ctrl+O',
      '  Expanded --> Collapsed: Ctrl+O',
      '~~~',
      '',
      '## Gantt',
      '',
      '~~~mermaid',
      'gantt',
      '  dateFormat YYYY-MM-DD',
      '  section Copy',
      '  Measure :a1, 2026-01-01, 1d',
      '  Write   :after a1, 2d',
      '~~~',
      '',
      '## A broken diagram is shown as its source, with a note',
      '',
      '~~~mermaid',
      'flowchart TD',
      '  A[[[unclosed',
      '~~~',
      ''
    )
  )

  write(
    'docs/mermaid-standalone.mmd',
    lines(
      'flowchart TD',
      '  Start([Open a .mmd]) --> Typeset',
      '  Typeset --> Fit{fitted or own size?}',
      '  Fit -->|standalone| Own[its own size]',
      '  Fit -->|inside prose| Column[the column]',
      ''
    )
  )

  write(
    'docs/sibling.md',
    lines('# Sibling', '', 'A document reached by a relative link from `kitchen-sink.md`.', '', '[Back to the kitchen sink](kitchen-sink.md) · [front matter](front-matter.md)', '')
  )

  write(
    'docs/links-and-images.md',
    lines(
      '# Links and pictures',
      '',
      'A picture beside this file, read through the pane target and handed to the',
      'renderer as a data URL:',
      '',
      '![a relative gradient](img/relative.png "the title is kept as the tooltip")',
      '',
      'A picture the document addresses by URL, which main fetches instead:',
      '',
      '![a remote picture](https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png)',
      '',
      'A missing sibling is left as its alt text: ![not here](img/missing.png)',
      '',
      'Links: [a sibling](./sibling.md), [back up](../README.md), and [an anchor](#links-and-pictures).',
      ''
    )
  )

  write(
    'docs/remote-image.md',
    lines(
      '# Only a remote picture',
      '',
      'The display must reveal with the alt text and fill the picture in when it lands,',
      'never wait for it:',
      '',
      '![remote](https://upload.wikimedia.org/wikipedia/commons/thumb/9/9a/Gull_portrait_ca_usa.jpg/320px-Gull_portrait_ca_usa.jpg)',
      ''
    )
  )

  write('docs/crlf.md', ['# CRLF', '', 'Every line in this file ends with a carriage return.', 'The diff must compare it without the terminator.', ''].join('\r\n'))

  if (BIG) {
    const body = Array.from(
      { length: 140_000 },
      (_, index) => `Line ${index + 1}: the reader shows as far as its limit and says so at the end.`
    )
    write('docs/truncated-9mb.md', ['# A document past the reader limit', '', ...body, ''].join('\n'))
  } else {
    note('docs: truncated-9mb.md is behind --big')
  }
}

// ---------------------------------------------------------------------------
// Archives
// ---------------------------------------------------------------------------

const FIXED_DATE = '2026-01-02 03:04:05 UTC'

/** A scratch tree under `out/.staging`, returned by its name inside `.staging`. */
function staging(rel, files) {
  const root = path.join('.staging', rel)
  fs.rmSync(abs(root), { recursive: true, force: true })
  for (const [name, content] of Object.entries(files)) {
    const full = abs(path.join(root, name))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    if (content === null) fs.mkdirSync(full, { recursive: true })
    else fs.writeFileSync(full, content)
  }
  chmodFixed(abs(root))
  stampFixed(abs(root))
  return rel
}

/** One mode for a whole staging tree, so the archive bytes do not depend on the umask. */
function chmodFixed(directory) {
  const visit = (full) => {
    let stats
    try {
      stats = fs.lstatSync(full)
    } catch {
      return
    }
    if (stats.isSymbolicLink()) return
    try {
      fs.chmodSync(full, stats.isDirectory() ? 0o755 : 0o644)
    } catch {
      // Never mind one mode.
    }
    if (stats.isDirectory()) {
      try {
        for (const entry of fs.readdirSync(full)) visit(path.join(full, entry))
      } catch {
        // Nothing to descend into.
      }
    }
  }
  visit(directory)
}

/** One timestamp for a whole staging tree, so the archive bytes do not drift. */
function stampFixed(directory) {
  const when = new Date(FIXED_DATE.replace(' UTC', 'Z'))
  const visit = (full) => {
    let stats
    try {
      stats = fs.lstatSync(full)
    } catch {
      return
    }
    if (stats.isDirectory()) {
      try {
        for (const entry of fs.readdirSync(full)) visit(path.join(full, entry))
      } catch {
        // Nothing to descend into.
      }
    }
    try {
      if (stats.isSymbolicLink()) fs.lutimesSync(full, when, when)
      else fs.utimesSync(full, when, when)
    } catch {
      // Never mind one stamp.
    }
  }
  visit(directory)
}

function makeArchives() {
  const { sevenZip, tar, python } = tools
  mkdirp('archives')
  if (!sevenZip && !tar) {
    note('archives: no 7z and no tar — skipped')
    return
  }

  const longName = `deep/${'nested-directory-with-a-rather-long-name/'.repeat(4)}file.txt`
  const tree = staging('tree', {
    'notes.md': '# Archive contents\n\nA folder with text, a second folder, and something binary.\n',
    'data/numbers.csv': 'id,label\n1,alpha\n2,beta\n3,gamma\n',
    'data/nested/values.json': '{\n  "a": 1,\n  "b": [2, 3]\n}\n',
    'binary.bin': Buffer.from(Array.from({ length: 256 }, (_, index) => index)),
    [longName]: 'A path longer than a hundred characters, so the tar needs an L header.\n',
    'empty-folder': null
  })

  if (sevenZip) {
    const seven = (args, cwd = abs('.staging')) =>
      run(sevenZip, ['a', '-bd', '-bb0', ...args], { cwd })
    seven(['-tzip', abs('archives/tree.zip'), tree])
    seven(['-t7z', abs('archives/tree.7z'), tree])
    if (tar === null) seven(['-ttar', abs('archives/tree.tar'), tree])
    // Single-file wrappers: 7z names the one member after the archive itself.
    seven(['-tgzip', abs('archives/single-file.txt.gz'), `${tree}/notes.md`])
    seven(['-tbzip2', abs('archives/single-file.txt.bz2'), `${tree}/notes.md`])
    seven(['-txz', abs('archives/single-file.txt.xz'), `${tree}/notes.md`])
    for (const name of ['tree.zip', 'tree.7z', 'tree.tar', 'single-file.txt.gz', 'single-file.txt.bz2', 'single-file.txt.xz']) {
      freezeArchiveTime(`archives/${name}`)
    }
    // A zip inside a zip: a listing that has to follow one more level.
    seven(['-tzip', abs('archives/nested.zip'), 'tree.zip'], abs('archives'))
    freezeArchiveTime('archives/nested.zip')
  } else {
    note('archives: the zip/7z/single-file wrappers need 7z')
  }

  if (tar) {
    const gnu = run(tar, ['--version']).stdout.includes('GNU')
    const archive = (rel, flags) => {
      const args = [...flags, abs(rel), '-C', abs('.staging'), tree]
      if (gnu) args.unshift(`--mtime=${FIXED_DATE}`, '--sort=name', '--format=gnu')
      run(tar, args)
    }
    archive('archives/tree.tar', ['-cf'])
    archive('archives/tree.tar.gz', ['-czf'])
    archive('archives/tree.tar.bz2', ['-cjf'])
    archive('archives/tree.tar.xz', ['-cJf'])
    for (const name of ['tree.tar', 'tree.tar.gz', 'tree.tar.bz2', 'tree.tar.xz']) {
      freezeArchiveTime(`archives/${name}`)
    }

    // Symlinks travel as symlinks, including a dangling one.
    const links = staging('links', {
      'real.txt': 'the target exists\n',
      'folder/inside.txt': 'inside a folder\n'
    })
    const linkRoot = abs(path.join('.staging', links))
    fs.symlinkSync('../real.txt', path.join(linkRoot, 'link-to-file'))
    fs.symlinkSync('folder', path.join(linkRoot, 'link-to-folder'))
    fs.symlinkSync('../nowhere-at-all', path.join(linkRoot, 'link-broken'))
    const linkArgs = ['-czf', abs('archives/symlinks.tar.gz'), '-C', abs('.staging'), links]
    if (gnu) linkArgs.unshift(`--mtime=${FIXED_DATE}`, '--sort=name', '--format=gnu')
    run(tar, linkArgs)
    freezeArchiveTime('archives/symlinks.tar.gz')
  } else {
    note('archives: the tar family needs tar')
  }

  // Entries that try to leave the folder they are extracted into.
  if (python) {
    run(python, [
      '-c',
      [
        'import gzip, io, sys, tarfile',
        'path = sys.argv[1]',
        'raw = open(path, "wb")',
        'gz = gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0)',
        'with tarfile.open(fileobj=gz, mode="w") as archive:',
        '    for name, body in [',
        '        ("../escape-one-level.txt", b"must not be written outside\\n"),',
        '        ("/absolute-escape.txt", b"must not be written at the root\\n"),',
        '        ("ok/nested/../../escape-two-levels.txt", b"must not escape either\\n"),',
        '        ("fine.txt", b"this one is fine\\n"),',
        '    ]:',
        '        info = tarfile.TarInfo(name)',
        '        info.size = len(body)',
        '        info.mtime = 1767000000',
        '        archive.addfile(info, io.BytesIO(body))',
        'gz.close()',
        'raw.close()'
      ].join('\n'),
      abs('archives/hostile.tar.gz')
    ])
    run(python, [
      '-c',
      [
        'import sys, zipfile',
        'def entry(archive, name, body):',
        '    info = zipfile.ZipInfo(name, date_time=(2026, 1, 2, 3, 4, 5))',
        '    info.external_attr = 0o644 << 16',
        '    archive.writestr(info, body)',
        'with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as archive:',
        '    entry(archive, "a/b/c/d/e/f/g/h/file.txt", "eight levels down, so extracting")',
        '    entry(archive, "a/b/c/d/e/f/g/h/second.txt", "the prefix must be dropped")'
      ].join('\n'),
      abs('archives/deep.zip')
    ])
    run(python, ['-c', ['import sys, zipfile', 'zipfile.ZipFile(sys.argv[1], "w").close()'].join('\n'), abs('archives/empty.zip')])
    for (const name of ['hostile.tar.gz', 'deep.zip', 'empty.zip']) freezeArchiveTime(`archives/${name}`)
  } else {
    note('archives: hostile.tar.gz, deep.zip and empty.zip need python3')
  }

  // A folder that *looks* like an archive — and must not be entered as one.
  write('archives/named-like-an-archive.zip/readme.txt', 'This is a directory whose name ends in .zip.\n')

  fs.rmSync(abs('.staging'), { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// 3D models
// ---------------------------------------------------------------------------

const CUBE_FACES = [
  { normal: [0, 0, 1], corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
  { normal: [0, 0, -1], corners: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
  { normal: [1, 0, 0], corners: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
  { normal: [-1, 0, 0], corners: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
  { normal: [0, 1, 0], corners: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]] },
  { normal: [0, -1, 0], corners: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] }
]

const CUBE_VERTICES = [...new Set(CUBE_FACES.flatMap((face) => face.corners.map((corner) => corner.join(','))))].map(
  (key) => key.split(',').map(Number)
)
const CUBE_VERTEX_INDEX = new Map(CUBE_VERTICES.map((vertex, index) => [vertex.join(','), index]))

function cubeTriangles() {
  const triangles = []
  for (const face of CUBE_FACES) {
    const [a, b, c, d] = face.corners
    triangles.push([a, b, c], [a, c, d])
  }
  return triangles
}

/** 36 flat-shaded vertices: position and normal per corner, no index buffer. */
function cubeMesh() {
  const positions = []
  const normals = []
  for (const face of CUBE_FACES) {
    const [a, b, c, d] = face.corners
    for (const corner of [a, b, c, a, c, d]) {
      positions.push(...corner)
      normals.push(...face.normal)
    }
  }
  return { positions, normals }
}

const gltfJson = (mesh, withUri) => ({
  asset: { version: '2.0', generator: 'monda-commander fixtures' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }] }],
  materials: [
    {
      name: 'fixture-brass',
      pbrMetallicRoughness: { baseColorFactor: [0.72, 0.55, 0.25, 1], metallicFactor: 0.15, roughnessFactor: 0.75 }
    }
  ],
  accessors: [
    {
      bufferView: 0,
      componentType: 5126,
      count: 36,
      type: 'VEC3',
      min: [-1, -1, -1],
      max: [1, 1, 1]
    },
    { bufferView: 1, componentType: 5126, count: 36, type: 'VEC3' }
  ],
  bufferViews: [
    { buffer: 0, byteOffset: 0, byteLength: 432 },
    { buffer: 0, byteOffset: 432, byteLength: 432 }
  ],
  buffers: [withUri ? { byteLength: 864, uri: `data:application/octet-stream;base64,${mesh.toString('base64')}` } : { byteLength: 864 }]
})

function makeModels() {
  mkdirp('models')
  const mesh = cubeMesh()
  const buffer = Buffer.alloc(864)
  Buffer.from(new Float32Array(mesh.positions).buffer).copy(buffer, 0)
  Buffer.from(new Float32Array(mesh.normals).buffer).copy(buffer, 432)

  // STL, ascii
  const facets = cubeTriangles()
    .map(([a, b, c]) => {
      const normal = CUBE_FACES.find((face) => face.corners.some((corner) => corner.join(',') === a.join(','))).normal
      return [
        `  facet normal ${normal.join(' ')}`,
        '    outer loop',
        `      vertex ${a.join(' ')}`,
        `      vertex ${b.join(' ')}`,
        `      vertex ${c.join(' ')}`,
        '    endloop',
        '  endfacet'
      ].join('\n')
    })
    .join('\n')
  write('models/cube-ascii.stl', `solid cube\n${facets}\nendsolid cube\n`)

  // STL, binary
  const triangles = cubeTriangles()
  const binary = Buffer.alloc(84 + triangles.length * 50)
  binary.write('monda-commander fixture, binary STL', 0, 'latin1')
  binary.writeUInt32LE(triangles.length, 80)
  triangles.forEach(([a, b, c], index) => {
    const face = CUBE_FACES.find((candidate) => candidate.corners.some((corner) => corner.join(',') === a.join(',')))
    const at = 84 + index * 50
    face.normal.forEach((value, axis) => binary.writeFloatLE(value, at + axis * 4))
    ;[a, b, c].forEach((corner, vertex) => {
      corner.forEach((value, axis) => binary.writeFloatLE(value, at + 12 + vertex * 12 + axis * 4))
    })
  })
  write('models/cube-binary.stl', binary)

  // OBJ, quads (the loader triangulates)
  write(
    'models/cube.obj',
    lines(
      '# monda-commander fixture',
      'o cube',
      ...CUBE_VERTICES.map((vertex) => `v ${vertex.join(' ')}`),
      ...[0, 1, 2, 3, 4, 5].map((face) => {
        const corners = CUBE_FACES[face].corners.map((corner) => CUBE_VERTEX_INDEX.get(corner.join(',')) + 1)
        return `f ${corners.join(' ')}`
      })
    )
  )

  // PLY, ascii
  write(
    'models/cube.ply',
    lines(
      'ply',
      'format ascii 1.0',
      'comment monda-commander fixture',
      `element vertex ${CUBE_VERTICES.length}`,
      'property float x',
      'property float y',
      'property float z',
      `element face ${cubeTriangles().length}`,
      'property list uchar int vertex_indices',
      'end_header',
      ...CUBE_VERTICES.map((vertex) => vertex.join(' ')),
      ...cubeTriangles().map(([a, b, c]) => `3 ${CUBE_VERTEX_INDEX.get(a.join(','))} ${CUBE_VERTEX_INDEX.get(b.join(','))} ${CUBE_VERTEX_INDEX.get(c.join(','))}`)
    )
  )

  // glTF (a data URI buffer) and GLB (the same JSON, binary chunks).
  write('models/cube.gltf', `${JSON.stringify(gltfJson(buffer, true), null, 2)}\n`)

  const json = Buffer.from(JSON.stringify(gltfJson(buffer, false)), 'utf8')
  const jsonPadding = (4 - (json.length % 4)) % 4
  const jsonChunk = Buffer.concat([json, Buffer.alloc(jsonPadding, 0x20)])
  const binPadding = (4 - (buffer.length % 4)) % 4
  const binChunk = Buffer.concat([buffer, Buffer.alloc(binPadding)])
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length
  const glb = Buffer.alloc(total)
  glb.write('glTF', 0, 'latin1')
  glb.writeUInt32LE(2, 4)
  glb.writeUInt32LE(total, 8)
  glb.writeUInt32LE(jsonChunk.length, 12)
  glb.writeUInt32LE(0x4e4f534a, 16) // 'JSON'
  jsonChunk.copy(glb, 20)
  glb.writeUInt32LE(binChunk.length, 20 + jsonChunk.length)
  glb.writeUInt32LE(0x004e4942, 24 + jsonChunk.length) // 'BIN\0'
  binChunk.copy(glb, 28 + jsonChunk.length)
  write('models/cube.glb', glb)

  // 3MF: a zip of XML parts.
  const { sevenZip } = tools
  if (sevenZip) {
    const model = lines(
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
      '  <resources>',
      '    <object id="1" type="model">',
      '      <mesh>',
      '        <vertices>',
      ...CUBE_VERTICES.map((vertex) => `          <vertex x="${vertex[0]}" y="${vertex[1]}" z="${vertex[2]}"/>`),
      '        </vertices>',
      '        <triangles>',
      ...cubeTriangles().map(
        ([a, b, c]) =>
          `          <triangle v1="${CUBE_VERTEX_INDEX.get(a.join(','))}" v2="${CUBE_VERTEX_INDEX.get(b.join(','))}" v3="${CUBE_VERTEX_INDEX.get(c.join(','))}"/>`
      ),
      '        </triangles>',
      '      </mesh>',
      '    </object>',
      '  </resources>',
      '  <build>',
      '    <item objectid="1"/>',
      '  </build>',
      '</model>'
    )
    const dir = staging('3mf', {
      '[Content_Types].xml': lines(
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>',
        '</Types>'
      ),
      '_rels/.rels': lines(
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
        '  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>',
        '</Relationships>'
      ),
      '3D/3dmodel.model': model
    })
    run(sevenZip, ['a', '-bd', '-bb0', '-tzip', abs('models/cube.3mf'), '[Content_Types].xml', '_rels', '3D'], {
      cwd: abs(path.join('.staging', dir))
    })
    fs.rmSync(abs('.staging'), { recursive: true, force: true })
  } else {
    note('models: cube.3mf needs 7z')
  }

  write('models/model with space.stl', fs.readFileSync(abs('models/cube-ascii.stl')))
  write('models/broken.stl', Buffer.from('solid cube\n  facet normal 0 0 1\n  outer loop\n  vertex 1 2\nendsolid\n', 'latin1'))

  // CAD documents: boundary representations only FreeCAD can mesh.
  const { freecad } = tools
  if (freecad) {
    const script = [
      'import os, sys',
      'import FreeCAD, Part',
      'out = sys.argv[-1]',
      'doc = FreeCAD.newDocument("fixture")',
      'box = doc.addObject("Part::Box", "Box")',
      'box.Length = 30.0',
      'box.Width = 20.0',
      'box.Height = 10.0',
      'cyl = doc.addObject("Part::Cylinder", "Cylinder")',
      'cyl.Radius = 6.0',
      'cyl.Height = 18.0',
      'cyl.Placement.Base = FreeCAD.Vector(36, 10, 0)',
      'doc.recompute()',
      'doc.saveAs(os.path.join(out, "box.FCStd"))',
      'Part.export([box], os.path.join(out, "box.step"))',
      'Part.export([box], os.path.join(out, "box.iges"))',
      'Part.export([box, cyl], os.path.join(out, "two-solids.step"))',
      'print("exported")'
    ].join('\n')
    const scriptPath = abs('models/.export.py')
    write('models/.export.py', `${script}\n`)
    try {
      run(freecad, [scriptPath, abs('models')], { timeout: 180_000 })
      for (const name of ['box.step', 'box.iges', 'two-solids.step', 'box.FCStd']) {
        if (!fs.existsSync(abs(`models/${name}`))) note(`models: FreeCAD did not write ${name}`)
      }
      for (const name of ['box.step', 'box.iges', 'two-solids.step']) freezeCadTimestamp(`models/${name}`)
      freezeFcstd('models/box.FCStd')
    } catch (error) {
      note(`models: FreeCAD export failed — ${String(error.message).split('\n')[0]}`)
    }
    fs.rmSync(scriptPath, { force: true })
  } else {
    note('models: box.step/box.iges/*.FCStd need freecadcmd')
  }
}

// ---------------------------------------------------------------------------
// Code (syntax highlighting, shebang detection)
// ---------------------------------------------------------------------------

const CODE = {
  'example.js': lines(
    "import { basename } from 'node:path'",
    '',
    'export class Pane {',
    '  #path = null',
    '',
    '  constructor(path) {',
    '    this.#path = path',
    '  }',
    '',
    '  get name() {',
    '    return basename(this.#path)',
    '  }',
    '}',
    '',
    'const TOTAL = 42_000',
    'console.log(await Promise.resolve({ TOTAL }))'
  ),
  'example.mjs': lines("export const shared = (a, b) => a ** b", 'export default { shared }'),
  'example.cjs': lines("const fs = require('node:fs')", "module.exports = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK"),
  'example.ts': lines(
    'type Entry = { name: string; size: number }',
    '',
    'export function largest(entries: Entry[]): Entry | undefined {',
    '  return entries.sort((a, b) => b.size - a.size)[0]',
    '}',
    '',
    'const entry: Entry = { name: "a", size: 1 }',
    'console.log(largest([entry])?.name satisfies string)'
  ),
  'example.tsx': lines(
    "import { useState } from 'react'",
    '',
    'export function Counter() {',
    '  const [count, setCount] = useState(0)',
    '  return <button onClick={() => setCount(count + 1)}>{count}</button>',
    '}'
  ),
  'example.jsx': lines('export const Hello = ({ name }) => <p>Hello {name}</p>'),
  'example.vue': lines(
    '<script setup lang="ts">',
    'const props = defineProps<{ title: string }>()',
    '</script>',
    '',
    '<template>',
    '  <h1 class="title">{{ props.title }}</h1>',
    '</template>',
    '',
    '<style scoped>',
    '.title { color: var(--color-accent); }',
    '</style>'
  ),
  'example.svelte': lines('<script>', '  let count = 0', '</script>', '', '<button on:click={() => count++}>{count}</button>'),
  'example.py': lines(
    'from dataclasses import dataclass',
    '',
    '@dataclass(frozen=True)',
    'class Entry:',
    '    name: str',
    '    size: int',
    '',
    'def largest(entries: list[Entry]) -> Entry | None:',
    '    return max(entries, key=lambda entry: entry.size, default=None)',
    '',
    'if __name__ == "__main__":',
    '    print(largest([Entry("a", 1)]))'
  ),
  'example.rb': lines(
    'class Pane',
    '  attr_reader :path',
    '',
    '  def initialize(path)',
    '    @path = path',
    '  end',
    '',
    '  def name = File.basename(path)',
    'end',
    '',
    'puts Pane.new("/tmp").name'
  ),
  'example.php': lines('<?php', 'declare(strict_types=1);', '', '$entries = ["a" => 1, "b" => 2];', 'foreach ($entries as $name => $size) {', '    echo "$name: $size\\n";', '}'),
  'example.java': lines(
    'public final class Pane {',
    '    private final String path;',
    '',
    '    public Pane(String path) {',
    '        this.path = path;',
    '    }',
    '',
    '    @Override public String toString() {',
    '        return "Pane(" + path + ")";',
    '    }',
    '}'
  ),
  'example.kt': lines('data class Entry(val name: String, val size: Long)', '', 'fun main() {', '    println(listOf(Entry("a", 1)).maxBy { it.size })', '}'),
  'example.scala': lines('object Pane {', '  def total(entries: List[Long]): Long = entries.sum', '  def main(args: Array[String]): Unit = println(total(List(1, 2, 3)))', '}'),
  'example.cs': lines('namespace Fixture;', '', 'public sealed record Entry(string Name, long Size);', '', 'public static class Program {', '    public static void Main() => Console.WriteLine(new Entry("a", 1));', '}'),
  'example.go': lines(
    'package main',
    '',
    'import (',
    '\t"fmt"',
    '\t"sort"',
    ')',
    '',
    'func main() {',
    '\tsizes := []int{3, 1, 2}',
    '\tsort.Ints(sizes)',
    '\tfmt.Println(sizes)',
    '}'
  ),
  'example.rs': lines(
    'use std::collections::BTreeMap;',
    '',
    '#[derive(Debug)]',
    'struct Pane { path: String }',
    '',
    'fn main() {',
    '    let mut sizes: BTreeMap<&str, u64> = BTreeMap::new();',
    '    sizes.insert("a", 1);',
    '    println!("{sizes:?}");',
    '}'
  ),
  'example.c': lines(
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '',
    'int main(int argc, char **argv) {',
    '    for (int index = 1; index < argc; index++) {',
    '        printf("%s\\n", argv[index]);',
    '    }',
    '    return EXIT_SUCCESS;',
    '}'
  ),
  'example.h': lines('#pragma once', '', 'struct pane {', '    const char *path;', '    unsigned long long size;', '};', '', 'int pane_open(struct pane *pane, const char *path);'),
  'example.cpp': lines(
    '#include <iostream>',
    '#include <string>',
    '#include <vector>',
    '',
    'template <typename T>',
    'T total(const std::vector<T> &values) {',
    '    T sum{};',
    '    for (const auto &value : values) sum += value;',
    '    return sum;',
    '}',
    '',
    'int main() { std::cout << total<int>({1, 2, 3}) << "\\n"; }'
  ),
  'example.swift': lines('struct Pane {', '    let path: String', '', '    var name: String { (path as NSString).lastPathComponent }', '}', '', 'print(Pane(path: "/tmp").name)'),
  'example.dart': lines('void main() {', '  final sizes = [3, 1, 2]..sort();', '  print(sizes);', '}'),
  'example.lua': lines('local Pane = {}', '', 'function Pane.new(path)', '  return setmetatable({ path = path }, { __index = Pane })', 'end', '', 'print(Pane.new("/tmp").path)'),
  'example.pl': lines('use strict;', 'use warnings;', '', 'my %sizes = (a => 1, b => 2);', 'for my $name (sort keys %sizes) {', '    print "$name: $sizes{$name}\\n";', '}'),
  'analysis.r': lines('sizes <- c(3, 1, 2)', 'largest <- function(values) max(values)', 'print(largest(sizes))'),
  'example.hs': lines('module Main where', '', 'import Data.List (sort)', '', 'main :: IO ()', 'main = print (sort [3, 1, 2 :: Int])'),
  'example.sh': lines('#!/usr/bin/env bash', 'set -euo pipefail', '', 'for file in "$@"; do', '  printf \'%s\\n\' "$(basename "$file")"', 'done'),
  'example.zsh': lines('#!/usr/bin/env zsh', 'setopt extendedglob', 'print -l **/*.zip'),
  'example.ps1': lines('param([string]$Path)', '', 'Get-ChildItem -LiteralPath $Path | ForEach-Object {', '    Write-Output $_.Name', '}'),
  'example.sql': lines(
    'CREATE TABLE panes (',
    '    id INTEGER PRIMARY KEY,',
    '    path TEXT NOT NULL UNIQUE',
    ');',
    '',
    'SELECT path, count(*) AS entries',
    'FROM panes JOIN entries ON entries.pane_id = panes.id',
    'GROUP BY path',
    'ORDER BY entries DESC;'
  ),
  'example.html': lines(
    '<!doctype html>',
    '<html lang="en">',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <title>Fixture</title>',
    '    <link rel="stylesheet" href="example.css" />',
    '  </head>',
    '  <body>',
    '    <main data-role="pane">A fixture</main>',
    '    <script type="module" src="example.js"></script>',
    '  </body>',
    '</html>'
  ),
  'example.css': lines(':root {', '  --color-accent: #3b82f6;', '  --row-height: 20px;', '}', '', '.pane > .row:hover {', '  background: color-mix(in srgb, var(--color-accent) 20%, transparent);', '}'),
  'example.scss': lines('$accent: #3b82f6;', '', '.pane {', '  color: darken($accent, 20%);', '  &__row { height: 20px; }', '}'),
  'example.json': `${JSON.stringify({ name: 'fixture', version: '1.0.0', nested: { list: [1, 2, 3], enabled: true, nothing: null } }, null, 2)}\n`,
  'example.yaml': lines('name: fixture', 'version: 1.0.0', 'nested:', '  list:', '    - 1', '    - 2', '  enabled: true', '  nothing: null'),
  'example.toml': lines('[package]', 'name = "fixture"', 'version = "1.0.0"', '', '[dependencies]', 'serde = { version = "1", features = ["derive"] }'),
  'example.xml': lines('<?xml version="1.0" encoding="UTF-8"?>', '<panes>', '  <pane side="left" path="/home">', '    <entry name="a.txt" size="12"/>', '  </pane>', '</panes>'),
  'example.ini': lines('[section]', 'name = fixture', 'enabled = true', '', '; a comment', 'path = /home'),
  'example.md': lines('# A markdown file', '', 'Shown as text in the viewer, and typeset in the display.', '', '~~~js', 'console.log(1)', '~~~'),
  'example.diff': lines('--- a/renderer/src/App.vue', '+++ b/renderer/src/App.vue', '@@ -10,7 +10,8 @@', ' const rows = computed(() => listing.value.entries)', '-const cursor = ref(0)', '+const cursor = ref(-1)', '+const marked = new Set<string>()', ' ', ' function move(delta: number) {', '   cursor.value += delta'),
  'example.ipynb': `${JSON.stringify({ cells: [{ cell_type: 'markdown', source: ['# A notebook'] }, { cell_type: 'code', source: ['print(1 + 1)'], outputs: [] }], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 2)}\n`,
  'example.zig': lines('const std = @import("std");', '', 'pub fn main() !void {', '    const stdout = std.io.getStdOut().writer();', '    try stdout.print("hello\\n", .{});', '}'),
  'example.nim': lines('proc total(values: seq[int]): int =', '  for value in values: result += value', '', 'echo total(@[1, 2, 3])'),
  'example.ex': lines('defmodule Pane do', '  def name(path), do: Path.basename(path)', 'end', '', 'IO.puts Pane.name("/tmp")'),
  'example.clj': lines('(ns fixture.core)', '', '(defn total [values] (reduce + values))', '', '(println (total [1 2 3]))'),
  'example.tex': lines('\\documentclass{article}', '\\begin{document}', '\\section{Fixture}', 'A paragraph with \\textbf{bold}.', '\\end{document}'),
  'example.proto': lines('syntax = "proto3";', '', 'message Entry {', '  string name = 1;', '  uint64 size = 2;', '}'),
  'example.graphql': lines('query Listing($path: String!) {', '  listing(path: $path) {', '    entries { name size }', '    total', '  }', '}'),
  'example.hbs': lines('<h1>{{title}}</h1>', '{{#each entries}}', '  <li>{{name}} — {{size}}</li>', '{{/each}}'),
  'Makefile': lines('CC ?= cc', 'CFLAGS ?= -O2 -Wall', '', 'all: fixture', '', 'fixture: example.c', '\t$(CC) $(CFLAGS) -o $@ $<', '', 'clean:', '\trm -f fixture', '', '.PHONY: all clean'),
  'Dockerfile.dev': lines('FROM node:22-slim', 'WORKDIR /app', 'COPY package*.json ./', 'RUN npm ci', 'COPY . .', 'CMD ["npm", "run", "dev"]'),
  'bash.bashrc': lines('# a dotted tail, matched as a whole name', 'export HISTCONTROL=ignorespace', 'alias ll=\'ls -l\'', 'PS1=\'\\w \\$ \''),
  'CMakeLists.txt': lines('cmake_minimum_required(VERSION 3.20)', 'project(fixture C)', '', 'add_executable(fixture example.c)')
}

/** Files whose language is decided by their shebang, not their name. */
const SCRIPTS = {
  script: '#!/usr/bin/env node\nconsole.log(process.argv.slice(2))\n',
  'script-python': '#!/usr/bin/env python3 -u\nprint("no extension, an argument to env")\n',
  'script-perl': '#!/usr/bin/env VAR=1 perl\nprint "an assignment before the interpreter\\n";\n',
  'script-bash': '#!/bin/bash\nset -euo pipefail\necho "a plain interpreter path"\n',
  'script-unknown': '#!/usr/bin/definitely-not-a-real-interpreter\nwhat\n'
}

function makeCode() {
  for (const [name, content] of Object.entries(CODE)) write(`code/${name}`, content)
  for (const [name, content] of Object.entries(SCRIPTS)) write(`code/${name}`, content)

  // Files that are not text, and must not open the viewer.
  write('code/binary.bin', Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 37) % 256)))
  write('code/binary-with-nul.dat', Buffer.concat([Buffer.from('a header line\n'), Buffer.alloc(64), Buffer.from('after the null\n')]))
  write('code/empty.txt', '')
  write('code/no-extension-text', 'A text file with no extension at all, so no language and no shebang.\n')

  // A runnable file: green, and Enter runs it in the panes' own shell.
  write('code/runme.sh', lines('#!/usr/bin/env bash', 'printf \'runme.sh ran at %s\\n\' "$(date +%H:%M:%S)"', 'read -r -p \'press enter to finish: \' _'))
  fs.chmodSync(abs('code/runme.sh'), 0o755)

  // A .desktop file: green by its bit, but opened by the system, never run.
  write(
    'code/program.desktop',
    lines('[Desktop Entry]', 'Type=Application', 'Name=Fixture', 'Exec=true', 'Terminal=false', '')
  )
  fs.chmodSync(abs('code/program.desktop'), 0o755)
}

// ---------------------------------------------------------------------------
// Icon coverage — read from the icon table so it cannot drift
// ---------------------------------------------------------------------------

function tableKeys(source, marker) {
  const start = source.indexOf(marker)
  if (start < 0) return []
  const open = source.indexOf('{', start)
  let depth = 0
  let end = open
  for (; end < source.length; end++) {
    if (source[end] === '{') depth++
    else if (source[end] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  const body = source.slice(open + 1, end)
  return [...body.matchAll(/^\s*'?([^':\s,]+)'?\s*:/gm)].map((match) => match[1])
}

function makeIcons() {
  const source = fs.readFileSync(path.join(REPO, 'src/renderer/src/lib/fileIcon.ts'), 'utf8')
  const extensions = tableKeys(source, 'const EXTENSION_ICONS')
  const filenames = tableKeys(source, 'const FILENAME_ICONS')
  if (extensions.length === 0) {
    note('icons: could not read the icon table — skipped')
    return
  }
  for (const extension of extensions) write(`icons/extension/sample.${extension}`, '')
  for (const name of filenames) write(`icons/filename/${name}`, '')
  // Nothing in the table: the fallback tile with the name's own letters.
  write('icons/extension/unknown-extension.qqq', '')
  write('icons/filename/no-icon-here.txt', '')
}

// ---------------------------------------------------------------------------
// Awkward names and awkward entries
// ---------------------------------------------------------------------------

async function makeNames() {
  const names = [
    'plain.txt',
    'with space.txt',
    'two  spaces.txt',
    '-leading-dash.txt',
    '+leading-plus.txt',
    "'single quotes'.txt",
    '"double quotes".txt',
    'back\\slash.txt',
    'dollar$var.txt',
    'semi;colon.txt',
    'amp&and.txt',
    '(parens).txt',
    '[brackets].txt',
    '{braces}.txt',
    'pipe|pipe.txt',
    'star*.txt',
    'question?.txt',
    'less<greater>.txt',
    'at@sign.txt',
    'hash#tag.txt',
    'percent%20.txt',
    'caret^tilde~.txt',
    'equals=sign.txt',
    'exclam!ation.txt',
    'comma,and.txt',
    'tab\there.txt',
    'newline\nhere.txt',
    'unicode-åäö.txt',
    'unicode-日本語.txt',
    'unicode-العربية.txt',
    'emoji-🎉.txt',
    'emoji-family-👨‍👩‍👧‍👦.txt',
    'combining-é́.txt'
  ]
  for (const name of names) write(`odd-names/${name}`, tabsafe(name))

  // A name at the filesystem's own limit.
  const longest = `${'a'.repeat(251)}.txt`
  write(`odd-names/${longest}`, 'two hundred and fifty-five bytes\n')

  // Sorting: the collator's order, and a natural number order that differs.
  for (const name of ['file1.txt', 'file2.txt', 'file10.txt', 'file20.txt', 'A-upper.txt', 'a-lower.txt', '_underscore.txt', '0-digit.txt']) {
    write(`odd-names/sorting/${name}`, `${name}\n`)
  }

  // Select-group masks: `*`, `?` and `[...]` have to match these literally.
  for (const name of ['report-2025.txt', 'report-2026.txt', 'photo-01.jpg', 'photo-02.jpg', 'notes.tmp', 'notes.bak', 'README']) {
    write(`odd-names/select/${name}`, `${name}\n`)
  }

  // Which select-mask actually hits what.
  write('odd-names/select/[abc]-literal.txt', 'brackets in a name\n')
  write('odd-names/select/question?-literal.txt', 'a question mark in a name\n')
  write('odd-names/select/star*-literal.txt', 'an asterisk in a name\n')

  // Links.
  write('odd-entries/links/target.txt', 'a real file\n')
  write('odd-entries/links/folder/inside.txt', 'inside a folder\n')
  fs.symlinkSync('../target.txt', abs('odd-entries/links/link-to-file'))
  fs.symlinkSync('folder', abs('odd-entries/links/link-to-folder'))
  fs.symlinkSync('../../nowhere', abs('odd-entries/links/link-broken'))
  fs.symlinkSync('circular-b', abs('odd-entries/links/circular-a'))
  fs.symlinkSync('circular-a', abs('odd-entries/links/circular-b'))
  fs.symlinkSync('/etc/hostname', abs('odd-entries/links/link-absolute'))
  fs.symlinkSync('..', abs('odd-entries/links/link-to-parent'))
  fs.symlinkSync('link-to-file', abs('odd-entries/links/link-multi-hop'))

  // Hard links: the same inode under two names, and the links column.
  write('odd-entries/hardlinks/one.txt', 'the same inode under two names\n')
  fs.linkSync(abs('odd-entries/hardlinks/one.txt'), abs('odd-entries/hardlinks/two.txt'))

  // Kinds a listing has to draw and refuse.
  write('odd-entries/special/zero-byte.txt', '')
  fs.mkdirSync(abs('odd-entries/special/empty-folder'), { recursive: true })
  if (tools.mkfifo) {
    run(tools.mkfifo, ['-m', '644', abs('odd-entries/special/fifo')])
  } else {
    note('odd-entries: fifo needs mkfifo')
  }
  if (process.platform !== 'win32') {
    // Node unlinks a socket path when its server closes, so the node is left by
    // a child that binds it and is then killed without cleaning up.
    const socketPath = abs('odd-entries/special/unix-socket')
    try {
      await makeStaleSocket(socketPath)
    } catch (error) {
      note(`odd-entries: no unix socket — ${String(error.message).split('\n')[0]}`)
    }
  }

  // Permission bits.
  write('odd-entries/perms/exec.sh', '#!/bin/sh\necho runnable\n')
  fs.chmodSync(abs('odd-entries/perms/exec.sh'), 0o755)
  write('odd-entries/perms/setuid', '#!/bin/sh\nid\n')
  fs.chmodSync(abs('odd-entries/perms/setuid'), 0o4755)
  write('odd-entries/perms/setgid', '#!/bin/sh\nid -g\n')
  fs.chmodSync(abs('odd-entries/perms/setgid'), 0o2755)
  write('odd-entries/perms/read-only.txt', 'writable by nobody: the editor must refuse to save\n')
  fs.chmodSync(abs('odd-entries/perms/read-only.txt'), 0o444)
  write('odd-entries/perms/unreadable.txt', 'chmod 000: a read must fail with EACCES\n')
  fs.chmodSync(abs('odd-entries/perms/unreadable.txt'), 0o000)
  write('odd-entries/perms/shared-dir/inside.txt', 'a sticky, group-writable folder\n')
  fs.chmodSync(abs('odd-entries/perms/shared-dir'), 0o1777)
  write('odd-entries/perms/unreadable-dir/inside.txt', 'a folder that cannot be listed\n')
  fs.chmodSync(abs('odd-entries/perms/unreadable-dir'), 0o000)

  // Sizes: an apparent size that is not the space it takes.
  const sparse = abs('odd-entries/sizes/sparse-4g.bin')
  fs.mkdirSync(path.dirname(sparse), { recursive: true })
  const descriptor = fs.openSync(sparse, 'w')
  fs.ftruncateSync(descriptor, 4 * 1024 ** 3)
  fs.closeSync(descriptor)
  write('odd-entries/sizes/one-megabyte.bin', Buffer.alloc(1024 * 1024, 0x61))

  // Ages: the date column at each end of its range.
  write('odd-entries/ages/oldest.txt', 'the oldest stamp in the tree\n')
  fs.utimesSync(abs('odd-entries/ages/oldest.txt'), new Date('1999-12-31T23:59:59Z'), new Date('1999-12-31T23:59:59Z'))
  write('odd-entries/ages/newest.txt', 'the newest stamp in the tree\n')
  fs.utimesSync(abs('odd-entries/ages/newest.txt'), new Date('2026-12-31T23:59:59Z'), new Date('2026-12-31T23:59:59Z'))
}

/** A bound unix socket left behind: the child is killed, so nothing unlinks it. */
async function makeStaleSocket(socketPath) {
  fs.rmSync(socketPath, { force: true })
  const script =
    "const net = require('node:net');" +
    'const path = process.argv[process.argv.length - 1];' +
    "const server = net.createServer();" +
    "server.listen(path, () => console.log('bound'));"
  const child = spawn(process.execPath, ['-e', script, socketPath], {
    stdio: ['ignore', 'pipe', 'ignore']
  })
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the socket was never bound')), 5000)
      child.stdout.on('data', (data) => {
        if (String(data).includes('bound')) {
          clearTimeout(timer)
          resolve()
        }
      })
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  } finally {
    child.kill('SIGKILL')
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => child.once('exit', resolve))
    }
  }
  if (!fs.existsSync(socketPath)) throw new Error('the socket node vanished')
}

/** The content of a name fixture: its own name, made readable. */
function tabsafe(name) {
  return `${JSON.stringify(name)}\n`
}

// ---------------------------------------------------------------------------
// Git states
// ---------------------------------------------------------------------------

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z',
  GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
}

function gitAt(directory, ...args) {
  return run(
    tools.git,
    [
      '-C',
      directory,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'init.defaultBranch=main',
      '-c',
      'core.autocrlf=false',
      ...args
    ],
    { env: GIT_ENV, allow: [0, 1] }
  )
}

function gitCommitAt(directory, message) {
  gitAt(directory, 'add', '-A')
  gitAt(directory, 'commit', '-q', '-m', message)
}

function makeGit() {
  if (!tools.git) {
    note('git: no git — skipped the three repositories')
    return
  }
  const worktree = abs('git/worktree')
  fs.mkdirSync(worktree, { recursive: true })

  const base = (name) => `${name}\n\ntracked content, so a change is a real diff.\n`
  write('git/worktree/a.txt', base('a'))
  write('git/worktree/b.txt', base('b'))
  write('git/worktree/c.txt', base('c'))
  write('git/worktree/d.txt', base('d'))
  write('git/worktree/e.txt', base('e'))
  write('git/worktree/src/main.ts', "export const main = (): string => 'first'\n")
  write('git/worktree/src/util.ts', 'export const util = (): number => 1\n')
  write('git/worktree/.gitignore', lines('ignore.log', 'build/', '*.tmp'))
  write('git/worktree/README.md', lines('# A dirty work tree', '', 'Every mark the git column can draw is in here.', ''))

  gitAt(worktree, 'init', '-q')
  gitCommitAt(worktree, 'Initial commit')

  // Unstaged modification, and a staged one with a further unstaged change.
  write('git/worktree/a.txt', `${base('a')}\nan added line, not staged.\n`)
  write('git/worktree/b.txt', `${base('b')}\nan added line, staged.\n`)
  gitAt(worktree, 'add', 'b.txt')
  write('git/worktree/b.txt', `${base('b')}\nan added line, staged.\nand one more, not staged.\n`)
  write('git/worktree/e.txt', `${base('e')}\nstaged and then edited again.\n`)
  gitAt(worktree, 'add', 'e.txt')
  write('git/worktree/e.txt', `${base('e')}\nstaged and then edited again.\nand once more.\n`)

  // An unstaged deletion, a staged rename, a staged deletion.
  fs.rmSync(abs('git/worktree/c.txt'))
  gitAt(worktree, 'mv', 'd.txt', 'd-renamed.txt')
  gitAt(worktree, 'rm', '-q', 'src/util.ts')

  // Untracked, wholly untracked, and ignored.
  write('git/worktree/new.txt', 'untracked, and therefore not in any commit.\n')
  write('git/worktree/newdir/one.txt', 'a wholly untracked directory is one ?? record.\n')
  write('git/worktree/newdir/two.txt', 'so a pane inside it has nothing of its own for its subtree.\n')
  write('git/worktree/ignore.log', 'ignored by .gitignore\n')
  write('git/worktree/build/out.txt', 'an ignored directory\n')
  write('git/worktree/scratch.tmp', 'ignored by pattern\n')

  // A modification inside a tracked folder, so a folder roll-up has a ring.
  write('git/worktree/src/main.ts', "export const main = (): string => 'second'\n")

  // A clean repository, for a chip that says nothing.
  const clean = abs('git/clean')
  fs.mkdirSync(clean, { recursive: true })
  write('git/clean/README.md', lines('# A clean work tree', '', 'The chip shows the branch and no dirty count.', ''))
  write('git/clean/src/index.ts', "export const value = 1\n")
  gitAt(clean, 'init', '-q')
  gitCommitAt(clean, 'Initial commit')

  // A detached HEAD, three commits deep.
  const detached = abs('git/detached')
  fs.mkdirSync(detached, { recursive: true })
  write('git/detached/history.txt', 'one\n')
  gitAt(detached, 'init', '-q')
  gitCommitAt(detached, 'One')
  write('git/detached/history.txt', 'one\ntwo\n')
  gitCommitAt(detached, 'Two')
  write('git/detached/history.txt', 'one\ntwo\nthree\n')
  gitCommitAt(detached, 'Three')
  gitAt(detached, 'checkout', '-q', '--detach', 'HEAD~1')

  // A merge in progress: conflict marks, and a restore that must refuse it.
  const conflicted = abs('git/conflicted')
  fs.mkdirSync(conflicted, { recursive: true })
  write('git/conflicted/shared.txt', 'base version\n')
  gitAt(conflicted, 'init', '-q')
  gitCommitAt(conflicted, 'Base')
  gitAt(conflicted, 'checkout', '-q', '-b', 'other')
  write('git/conflicted/shared.txt', 'the other branch changed this\n')
  gitCommitAt(conflicted, 'Other')
  gitAt(conflicted, 'checkout', '-q', 'main')
  write('git/conflicted/shared.txt', 'main changed this too\n')
  gitCommitAt(conflicted, 'Main')
  const merged = gitAt(conflicted, 'merge', 'other')
  if (merged.status !== 1) note('git: the conflict fixture did not conflict')
}

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

function makeTransfer() {
  const payload = (index) => {
    const size = 1024 + ((index * 7919) % 180_000)
    const chunk = `${`entry ${index} `.repeat(24)}\n`
    return chunk.repeat(Math.max(1, Math.floor(size / chunk.length)))
  }

  for (let folder = 0; folder < 12; folder++) {
    for (let file = 0; file < 30; file++) {
      const index = folder * 30 + file
      write(`transfer/bulk/folder-${String(folder + 1).padStart(2, '0')}/file-${String(file + 1).padStart(3, '0')}.txt`, payload(index))
    }
  }

  write(
    'transfer/bulk/deep/a/b/c/d/e/f/g/h/i/j/file.txt',
    'a deep path, so a transfer dialog names a path long enough to truncate.\n'
  )
  write('transfer/bulk/deep/a/b/c/d/e/f/g/h/i/j/second.txt', 'and a second one beside it.\n')

  write('transfer/single/one-megabyte.bin', Buffer.alloc(1024 * 1024, 0x62))
  write('transfer/single/eight-megabytes.bin', Buffer.alloc(8 * 1024 * 1024, 0x63))

  // A name collision, both ways: a file over a file, a folder over a folder.
  write('transfer/collide/name.txt', 'the source\n')
  write('transfer/collide/folder/source.txt', 'the source folder\n')
  write('transfer/destination/name.txt', 'the destination, already here\n')
  write('transfer/destination/folder/destination.txt', 'the destination folder, already here\n')

  const descriptor = fs.openSync(abs('transfer/single/sparse-1g.bin'), 'w')
  fs.ftruncateSync(descriptor, 1024 ** 3)
  fs.closeSync(descriptor)

  if (BIG) {
    write('transfer/bulk-big/half-a-gigabyte.bin', Buffer.alloc(512 * 1024 * 1024, 0x64))
    for (let index = 0; index < 3000; index++) {
      write(`transfer/many/${String(index).padStart(5, '0')}.txt`, `${index}\n`)
    }
  } else {
    note('transfer: the 512 MiB file and the 3000-file folder are behind --big')
  }
}

// ---------------------------------------------------------------------------
// Hide mode
// ---------------------------------------------------------------------------

function makeHide() {
  write(
    'hide/with-mchide/.mchide',
    lines('# one name per line, and a comment the writer must preserve', 'secret.txt', 'draft-folder', '', 'scratch.log')
  )
  write('hide/with-mchide/secret.txt', 'covered by the hide mode\n')
  write('hide/with-mchide/scratch.log', 'covered too\n')
  write('hide/with-mchide/draft-folder/notes.txt', 'a covered folder, with its own contents\n')
  write('hide/with-mchide/visible.txt', 'not covered\n')
  write('hide/with-mchide/README.md', lines('# Hide mode', '', 'Alt+. covers the three names `.mchide` lists.', ''))

  // A name the format cannot spell: adding it must be refused, and said.
  write('hide/unspellable/has a\nnewline.txt', 'a newline cannot be a line of .mchide\n')
  write('hide/unspellable/ordinary.txt', 'this one can be hidden\n')
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

const SECTIONS = [
  {
    id: 'images',
    title: 'Images',
    covers: [
      'Every MIME in `shared/image.ts`: png, apng, jpeg, gif, webp, bmp, ico, svg, avif',
      'EXIF orientation (a 480×320 JPEG that must be drawn 320×480)',
      'Transparency, a 1×1 pixel, and a 16000-pixel-wide shape',
      'The `fs:read-image` gates: >16 MiB downscaled, ≥64 MiB refused (`--big`)',
      'Undecodable content behind an image extension'
    ],
    check: checkImages,
    make: makeImages
  },
  {
    id: 'media',
    title: 'Video and audio',
    covers: [
      'Decodable video: H.264 (mp4 and mov), VP9, VP8, AV1',
      'Sniffed-and-transcoded video: HEVC in mp4 and in mov, MPEG-4 part 2 in avi',
      'The status-bar audio player: mp3, m4a, wav, flac, ogg, opus, weba',
      'A container Chromium has nothing for (aiff), which the system must open',
      'A long clip for the transport bar and the ETA (`--big`)'
    ],
    check: checkMedia,
    make: makeMedia
  },
  {
    id: 'pdf',
    title: 'PDF',
    covers: [
      'A real text layer: word boxes, the drawn highlight, and Ctrl+C',
      'A page rotated 90°, and three page shapes in one document',
      'A page with a picture and no text at all',
      'A blank page, and 200 pages for the windowed display',
      '`pdfinfo`/`pdftocairo` refusal on a broken file'
    ],
    check: checkPdf,
    make: makePdf
  },
  {
    id: 'docs',
    title: 'Documents',
    covers: [
      'Front matter: YAML (with a date and a nested map), TOML, and invalid YAML',
      'Every block the typesetter draws, and raw HTML/JS that must be stripped',
      'Fences in languages Shiki knows, one it does not, and none at all',
      'Mermaid: flowchart, sequence, state, gantt, a standalone `.mmd`, a broken diagram',
      'Relative and remote images, relative and anchor links, a missing sibling',
      'A CRLF document, and one past the reader limit (`--big`)'
    ],
    check: checkDocs,
    make: makeDocs
  },
  {
    id: 'archives',
    title: 'Archives',
    covers: [
      'Every enterable format: zip, 7z, tar, tar.gz, tar.bz2, tar.xz',
      'The wrapper chain (a tar inside gzip/bzip2/xz) and single-member wrappers',
      'A tar with GNU long-name headers, symlinks, and a broken symlink',
      'Hostile entries (`../`, an absolute path) the extractor must refuse',
      'A deep tree for the extraction prefix, a nested zip, an empty zip',
      'A directory whose name ends in `.zip`, which must not be entered'
    ],
    check: checkArchives,
    make: makeArchives
  },
  {
    id: 'models',
    title: '3D models',
    covers: [
      'Mesh formats the renderer parses: stl (ascii and binary), obj (quads), ply, gltf, glb, 3mf',
      'CAD documents main meshes through FreeCAD: step (one and two solids), iges, fcstd',
      'A name with a space, and a file that will not parse'
    ],
    check: checkModels,
    make: makeModels
  },
  {
    id: 'code',
    title: 'Code and syntax highlighting',
    covers: [
      'A file per highlighter family, for the Shiki grammars and the tokens API',
      'Language by name: `Dockerfile.dev`, `bash.bashrc`, `Makefile`, `CMakeLists.txt`',
      'Language by shebang: `env`, `env VAR=1 cmd`, an argument, an unknown interpreter',
      'A binary and a file with an interior NUL, which must not open the viewer',
      'A runnable file (green, Enter runs it) and a `.desktop` (green, never run)'
    ],
    check: checkCode,
    make: makeCode
  },
  {
    id: 'icons',
    title: 'Icon coverage',
    covers: [
      'One file per extension in `EXTENSION_ICONS`, one per name in `FILENAME_ICONS`',
      'Two names the table does not know, for the fallback tile'
    ],
    check: checkIcons,
    make: makeIcons
  },
  {
    id: 'names',
    title: 'Awkward names and entries',
    dirs: ['odd-names', 'odd-entries'],
    covers: [
      'Names with spaces, quotes, dashes, shell metacharacters, tabs, newlines',
      'Unicode, RTL, combining marks, emoji and a ZWJ family, and a 255-byte name',
      'Sorting: the collator, natural numbers, case, and a leading underscore',
      'Select masks: `*`, `?` and `[...]` as literals in the name',
      'Entries: symlinks (file, folder, broken, circular, absolute, parent), hard links',
      'A fifo, a unix socket, an empty folder, zero bytes, a 4 GiB sparse file',
      'Permission bits: exec, setuid, setgid, sticky, read-only, unreadable file and folder',
      'The date column at both ends of its range'
    ],
    check: checkNames,
    make: makeNames
  },
  {
    id: 'git',
    title: 'Git states',
    covers: [
      'A dirty work tree: staged, unstaged, staged-then-edited, deletion, rename, untracked',
      'A wholly untracked directory, an ignored file and an ignored folder',
      'A clean work tree, a detached HEAD, and a merge conflict in progress'
    ],
    check: checkGit,
    make: makeGit
  },
  {
    id: 'transfer',
    title: 'Transfers',
    covers: [
      '360 files across twelve folders, for the measuring ghost and the copy log',
      'One 1 MiB and one 8 MiB file, for the single-file bars',
      'A name collision in both shapes, for the conflict dialog',
      'A sparse 1 GiB file, and a 512 MiB file plus 3000 files (`--big`)'
    ],
    check: checkTransfer,
    make: makeTransfer
  },
  {
    id: 'hide',
    title: 'Hide mode',
    covers: [
      'A `.mchide` with a comment, a blank line, a folder and a name',
      'A newline in a name, which the format cannot spell and the menu refuses'
    ],
    check: checkHide,
    make: makeHide
  }
]


// ---------------------------------------------------------------------------
// Checks — what each generated file claims, asserted without the app's own code
// ---------------------------------------------------------------------------

/**
 * `--check` asks the tree whether it is still what the section table says it is.
 *
 * The observer here is deliberately *not* the app: the point is to catch a
 * fixture that has stopped exercising its branch (an encoder that renames a
 * codec tag, an ImageMagick that drops the EXIF tag, a 7z that names a wrapper's
 * member differently). If this imported `DECODABLE_VIDEO_CODECS` or the archive
 * reader, it would follow the app instead of pinning the file, and the day the
 * app changed, the fixture would quietly agree with it.
 */
let checksPassed = 0
let checksFailed = 0
let failureLines = []

function expect(claim, condition, detail) {
  if (condition) {
    checksPassed += 1
    return
  }
  checksFailed += 1
  failureLines.push(`    ✗ ${claim}${detail === undefined ? '' : ` — ${detail}`}`)
}

const exists = (rel) => fs.existsSync(abs(rel))
const bytesOf = (rel) => fs.readFileSync(abs(rel))
const textOf = (rel) => fs.readFileSync(abs(rel), 'utf8')
const sizeOf = (rel) => fs.statSync(abs(rel)).size

/** PNG's IHDR, read here rather than through the app's reader. */
function pngShape(base) {
  if (base.subarray(0, 8).toString('latin1') !== '\u0089PNG\r\n\u001a\n') return null
  return { width: base.readUInt32BE(16), height: base.readUInt32BE(20) }
}

/** A JPEG's stored shape and its EXIF orientation, read from the segment walk. */
function jpegInfo(base) {
  let at = 2
  let width = null
  let height = null
  let orientation = null
  while (at + 4 <= base.length && base[at] === 0xff) {
    const marker = base[at + 1]
    const length = base.readUInt16BE(at + 2)
    if (marker === 0xe1) {
      const payload = base.subarray(at + 4, at + 2 + length)
      if (payload.subarray(0, 6).toString('latin1') === 'Exif\u0000\u0000') {
        const tiff = payload.subarray(6)
        const little = tiff.toString('latin1', 0, 2) === 'II'
        const u16 = (offset) => (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset))
        const u32 = (offset) => (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset))
        const directory = u32(4)
        const entries = u16(directory)
        for (let index = 0; index < entries; index += 1) {
          const entry = directory + 2 + index * 12
          if (u16(entry) === 0x0112) orientation = u16(entry + 8)
        }
      }
    }
    if (marker >= 0xc0 && marker <= 0xc3) {
      height = base.readUInt16BE(at + 5)
      width = base.readUInt16BE(at + 7)
      break
    }
    at += 2 + length
  }
  return { width, height, orientation }
}

function checkImages() {
  if (!exists('images/png.png')) {
    note('check: images needs ffmpeg or ImageMagick')
    return
  }

  const png = pngShape(bytesOf('images/png.png'))
  expect('png.png is a 320×240 PNG', png?.width === 320 && png?.height === 240)

  const exif = jpegInfo(bytesOf('images/jpeg-exif-rotated.jpg'))
  expect('the rotated JPEG is stored 480×320', exif.width === 480 && exif.height === 320, `${exif.width}×${exif.height}`)
  expect('and carries EXIF orientation 6, so the pane must swap it', exif.orientation === 6, String(exif.orientation))

  expect(
    'bmp-17mb is past the 16 MiB downscale gate',
    sizeOf('images/bmp-17mb-downscaled.bmp') > 16 * 1024 * 1024
  )
  if (BIG) {
    expect(
      'bmp-66mb is past the 64 MiB refusal',
      sizeOf('images/bmp-66mb-refused.bmp') >= 64 * 1024 * 1024
    )
  }

  expect('broken.png is not an image at all', sizeOf('images/broken.png') < 200)

  if (exists('images/avif.avif')) {
    const avif = bytesOf('images/avif.avif')
    expect(
      'avif.avif is an ISO-BMFF file branded avif',
      avif.toString('latin1', 4, 8) === 'ftyp' && avif.toString('latin1', 8, 32).includes('avif')
    )
  }

  if (exists('images/ico.ico')) {
    const ico = bytesOf('images/ico.ico')
    expect('ico.ico has the ICO header', ico.readUInt32LE(0) === 0x00010000)
  }

  if (exists('images/webp.webp')) {
    const webp = bytesOf('images/webp.webp')
    expect(
      'webp.webp is RIFF/WEBP',
      webp.toString('latin1', 0, 4) === 'RIFF' && webp.toString('latin1', 8, 12) === 'WEBP'
    )
  }
}

function probeStream(rel, selector, field) {
  const result = run(tools.ffprobe, [
    '-v',
    'error',
    '-select_streams',
    selector,
    '-show_entries',
    `stream=${field}`,
    '-of',
    'csv=p=0',
    abs(rel)
  ])
  return (result.stdout.trim().split('\n')[0] ?? '').trim()
}

function checkMedia() {
  if (tools.ffprobe === null) {
    note('check: media needs ffprobe')
    return
  }
  if (!exists('media/h264-decodable.mp4')) {
    note('check: media needs ffmpeg')
    return
  }

  const videoTags = {
    'media/h264-decodable.mp4': 'avc1',
    'media/h264-decodable.mov': 'avc1',
    'media/hevc-needs-transcode.mp4': 'hvc1',
    'media/hevc-needs-transcode.mov': 'hvc1',
    'media/av1-decodable.mp4': 'av01',
    'media/mpeg4-needs-transcode.avi': 'FMP4'
  }
  for (const [rel, tag] of Object.entries(videoTags)) {
    if (!exists(rel)) {
      note(`check: ${rel} was not generated`)
      continue
    }
    const found = probeStream(rel, 'v:0', 'codec_tag_string')
    expect(`${rel} is tagged ${tag}`, found === tag, found)
  }

  const codecs = {
    'media/vp9-decodable.webm': 'vp9',
    'media/vp8-decodable.webm': 'vp8',
    'media/tone.mp3': 'mp3',
    'media/tone.m4a': 'aac',
    'media/tone.wav': 'pcm_s16le',
    'media/tone.flac': 'flac',
    'media/tone.ogg': 'opus',
    'media/tone.weba': 'opus',
    'media/tone.aiff': 'pcm_s16be'
  }
  for (const [rel, codec] of Object.entries(codecs)) {
    if (!exists(rel)) {
      note(`check: ${rel} was not generated`)
      continue
    }
    const selector = rel.startsWith('media/tone') ? 'a:0' : 'v:0'
    const found = probeStream(rel, selector, 'codec_name')
    expect(`${rel} decodes as ${codec}`, found === codec, found)
  }
}

function pdfPages(rel) {
  const report = run(tools.pdfinfo, [abs(rel)]).stdout
  return Number(/^Pages:\s+(\d+)/m.exec(report)?.[1] ?? -1)
}

function pdfPageText(rel, page) {
  return run(tools.pdftotext, ['-f', String(page), '-l', String(page), abs(rel), '-']).stdout
}

function checkPdf() {
  if (tools.pdfinfo === null || tools.pdftotext === null) {
    note('check: pdf needs pdfinfo and pdftotext')
    return
  }

  expect('text-4-pages.pdf has four pages', pdfPages('pdf/text-4-pages.pdf') === 4)
  expect(
    'its first page carries a real text layer',
    pdfPageText('pdf/text-4-pages.pdf', 1).includes('quick brown fox')
  )
  expect('rotated-page.pdf has two pages', pdfPages('pdf/rotated-page.pdf') === 2)
  expect('mixed-page-sizes.pdf has three', pdfPages('pdf/mixed-page-sizes.pdf') === 3)
  expect('long-200-pages.pdf has two hundred', pdfPages('pdf/long-200-pages.pdf') === 200)
  expect('blank-page.pdf has one', pdfPages('pdf/blank-page.pdf') === 1)

  if (exists('pdf/image-only-no-text.pdf')) {
    const scanned = pdfPageText('pdf/image-only-no-text.pdf', 1).trim()
    expect('the scanned page has no words to select', scanned === '', JSON.stringify(scanned))
  }

  const broken = spawnSync(tools.pdfinfo, [abs('pdf/broken.pdf')], { encoding: 'utf8' })
  expect('broken.pdf is refused by poppler', broken.status !== 0)
}

function checkDocs() {
  if (!exists('docs/front-matter.md')) {
    note('check: the document fixtures are missing')
    return
  }

  expect('front-matter.md opens with a YAML fence', textOf('docs/front-matter.md').startsWith('---\n'))
  expect(
    'kitchen-sink.md carries raw HTML for the sanitizer to strip',
    textOf('docs/kitchen-sink.md').includes('<script>alert(')
  )
  expect(
    'mermaid.md has its diagrams as fences',
    textOf('docs/mermaid.md').split('\n').filter((line) => line === '~~~mermaid').length >= 5
  )

  const document = textOf('docs/links-and-images.md')
  const targets = [...document.matchAll(/\]\(([^)\s]+)/g)].map((match) => match[1] ?? '')
  const local = targets.filter(
    (target) => target !== '' && !target.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(target)
  )
  expect('the document links to something', local.length > 0)
  const pictureMade = exists('docs/img/relative.png')
  for (const target of local) {
    const found = fs.existsSync(path.resolve(abs('docs'), target.split('#')[0] ?? ''))
    // One picture is meant to be absent: the display must leave its alt text.
    if (target.includes('missing')) {
      expect(`${target} is absent, so its alt text shows`, !found)
    } else if (!pictureMade && target.endsWith('.png')) {
      // No ImageMagick and no ffmpeg: the picture was never made.
      note('check: docs/img/relative.png needs ffmpeg or ImageMagick')
    } else {
      expect(`${target} resolves to a file beside the document`, found)
    }
  }
}

function sevenPaths(rel) {
  const listing = run(tools.sevenZip, ['l', '-slt', '-bd', abs(rel)]).stdout
  return listing
    .split('\n')
    .filter((line) => line.startsWith('Path = '))
    .map((line) => line.slice('Path = '.length))
    .slice(1)
}

function tarNames(rel, verbose = false) {
  const args = [verbose ? '-tvzf' : '-tzf', abs(rel)]
  return run(tools.tar, args, { allow: [0, 1, 2] })
    .stdout.split('\n')
    .filter((line) => line.trim() !== '')
}

function checkArchives() {
  if (tools.tar !== null) {
    const names = tarNames('archives/tree.tar.gz')
    expect('tree.tar.gz lists more than ten entries', names.length > 10, String(names.length))
    expect(
      'and the long path survived the gzip wrapper',
      names.some((name) => name.length > 100 && name.endsWith('file.txt'))
    )

    const links = tarNames('archives/symlinks.tar.gz', true)
    expect(
      'symlinks.tar.gz keeps a symlink as a symlink',
      links.some((line) => line.includes('link-to-file -> ../real.txt'))
    )
    expect(
      'including the broken one',
      links.some((line) => line.includes('link-broken -> ../nowhere-at-all'))
    )

    expect(
      'hostile.tar.gz still holds the entry that climbs out',
      tarNames('archives/hostile.tar.gz').includes('../escape-one-level.txt')
    )
  } else {
    note('check: the tar family needs tar')
  }

  if (tools.sevenZip !== null) {
    expect(
      'a bz2 names no member of its own, which is why the reader infers one',
      sevenPaths('archives/single-file.txt.bz2').length === 0
    )
    expect('an empty zip holds nothing', sevenPaths('archives/empty.zip').length === 0)
    expect(
      'deep.zip keeps its eight levels',
      sevenPaths('archives/deep.zip').includes('a/b/c/d/e/f/g/h/file.txt')
    )
    expect(
      'nested.zip holds another archive',
      sevenPaths('archives/nested.zip').includes('tree.zip')
    )
    expect(
      'cube.3mf is a package with a model part',
      sevenPaths('models/cube.3mf').includes('3D/3dmodel.model')
    )
  } else {
    note('check: the zip and 3mf fixtures need 7z')
  }

  expect(
    'named-like-an-archive.zip is a directory, not an archive',
    fs.statSync(abs('archives/named-like-an-archive.zip')).isDirectory()
  )
}

function checkModels() {
  const glb = bytesOf('models/cube.glb')
  expect('cube.glb has the glTF magic', glb.toString('latin1', 0, 4) === 'glTF')
  expect(
    'and declares its own length',
    glb.readUInt32LE(8) === glb.length,
    `${glb.readUInt32LE(8)} of ${glb.length}`
  )

  expect('cube-ascii.stl is an ascii solid', textOf('models/cube-ascii.stl').startsWith('solid cube'))

  const binary = bytesOf('models/cube-binary.stl')
  expect(
    'cube-binary.stl counts twelve triangles',
    binary.readUInt32LE(80) === 12,
    String(binary.readUInt32LE(80))
  )
  expect('and is the size that implies', binary.length === 84 + 12 * 50, String(binary.length))

  const ply = textOf('models/cube.ply')
  expect('cube.ply declares eight vertices', ply.includes('element vertex 8'))
  expect('and twelve faces', ply.includes('element face 12'))

  const obj = textOf('models/cube.obj').split('\n')
  expect('cube.obj has eight vertices', obj.filter((line) => line.startsWith('v ')).length === 8)
  expect('and six quad faces', obj.filter((line) => line.startsWith('f ')).length === 6)

  if (exists('models/box.step')) {
    expect('box.step is an ISO 10303 document', textOf('models/box.step').startsWith('ISO-10303-21;'))
    expect(
      'box.iges carries IGES sections',
      textOf('models/box.iges')
        .split('\n')
        .some((line) => line.length > 72 && line[72] === 'S')
    )
  } else {
    note('check: the CAD documents need freecadcmd')
  }
}

function checkCode() {
  for (const [name] of Object.entries(SCRIPTS)) {
    expect(`code/${name} opens with a shebang`, textOf(`code/${name}`).startsWith('#!'))
  }

  expect(
    'binary.bin has a NUL, so the viewer must refuse it',
    bytesOf('code/binary.bin').includes(0)
  )
  expect('runme.sh is executable', (fs.statSync(abs('code/runme.sh')).mode & 0o111) !== 0)
  expect(
    'program.desktop is executable but a .desktop, which is never run',
    (fs.statSync(abs('code/program.desktop')).mode & 0o111) !== 0
  )
}

function checkIcons() {
  const source = fs.readFileSync(path.join(REPO, 'src/renderer/src/lib/fileIcon.ts'), 'utf8')
  const extensions = tableKeys(source, 'const EXTENSION_ICONS')
  const filenames = tableKeys(source, 'const FILENAME_ICONS')

  const missing = extensions.filter(
    (extension) => !fs.existsSync(abs(`icons/extension/sample.${extension}`))
  )
  expect('every extension in the icon table has a file', missing.length === 0, missing.join(' '))

  const missingNames = filenames.filter((name) => !fs.existsSync(abs(`icons/filename/${name}`)))
  expect('and every name in it', missingNames.length === 0, missingNames.join(' '))

  expect(
    'two names are there for the fallback tile',
    fs.existsSync(abs('icons/extension/unknown-extension.qqq')) &&
      fs.existsSync(abs('icons/filename/no-icon-here.txt'))
  )
}

function checkNames() {
  const names = fs.readdirSync(abs('odd-names'))
  expect(
    'a name fills the filesystem’s 255 bytes',
    names.some((name) => Buffer.byteLength(name) === 255)
  )
  expect('a name holds a newline', fs.existsSync(abs('odd-names/newline\nhere.txt')))
  expect(
    'the three mask-syntax names are literal, not patterns',
    ['[abc]-literal.txt', 'question?-literal.txt', 'star*-literal.txt'].every((name) =>
      fs.existsSync(abs(`odd-names/select/${name}`))
    )
  )

  if (exists('odd-entries/special/unix-socket')) {
    expect('a unix socket is a socket', fs.lstatSync(abs('odd-entries/special/unix-socket')).isSocket())
  } else {
    note('check: the unix socket needs a POSIX platform')
  }
  if (exists('odd-entries/special/fifo')) {
    expect('a fifo is a fifo', fs.lstatSync(abs('odd-entries/special/fifo')).isFIFO())
  } else {
    note('check: the fifo needs mkfifo')
  }
  expect(
    'unreadable.txt is unreadable',
    (fs.statSync(abs('odd-entries/perms/unreadable.txt')).mode & 0o777) === 0
  )
  expect(
    'the two hard links are one inode',
    fs.statSync(abs('odd-entries/hardlinks/one.txt')).ino ===
      fs.statSync(abs('odd-entries/hardlinks/two.txt')).ino
  )
  expect(
    'a broken link points nowhere',
    fs.readlinkSync(abs('odd-entries/links/link-broken')) === '../../nowhere'
  )
  expect(
    'a circular pair points at itself',
    fs.readlinkSync(abs('odd-entries/links/circular-a')) === 'circular-b'
  )
}

function checkGit() {
  if (tools.git === null) {
    note('check: git states need git')
    return
  }

  const status = (rel) =>
    run(tools.git, ['-C', abs(rel), 'status', '--porcelain=v2', '-z', '--branch'], { env: GIT_ENV }).stdout

  const dirty = status('git/worktree')
  for (const code of ['1 .M ', '1 MM ', '1 .D ', '2 R. ', '1 D. ', '? new.txt', '? newdir/']) {
    expect(`git/worktree carries ${JSON.stringify(code)}`, dirty.includes(code))
  }
  expect('the dirty tree is on main', dirty.includes('# branch.head main'))

  expect(
    'git/clean has no changes at all',
    status('git/clean')
      .split('\0')
      .filter((record) => record !== '' && !record.startsWith('#'))
      .length === 0
  )
  expect('git/detached is detached', status('git/detached').includes('# branch.head (detached)'))
  expect('git/conflicted is unmerged', status('git/conflicted').includes('u UU '))
}

function countFiles(directory) {
  let count = 0
  const visit = (full) => {
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(path.join(full, entry.name))
      else count += 1
    }
  }
  visit(abs(directory))
  return count
}

function checkTransfer() {
  expect(
    'bulk holds twelve folders of thirty files, and the deep path',
    countFiles('transfer/bulk') === 362,
    String(countFiles('transfer/bulk'))
  )
  expect(
    'every folder really holds thirty',
    [...Array(12).keys()].every(
      (index) => countFiles(`transfer/bulk/folder-${String(index + 1).padStart(2, '0')}`) === 30
    )
  )
  expect(
    'the collision pair really differ',
    textOf('transfer/collide/name.txt') !== textOf('transfer/destination/name.txt')
  )
  const sparse = fs.statSync(abs('transfer/single/sparse-1g.bin'))
  expect(
    'the sparse file is 1 GiB apparent and far less on disk',
    sparse.size >= 1024 ** 3 && sparse.blocks * 512 < sparse.size / 100
  )
}

function checkHide() {
  const names = textOf('hide/with-mchide/.mchide')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
  expect('.mchide lists three names', names.length === 3, String(names.length))
  expect(
    'one of them is a folder',
    fs.statSync(abs(`hide/with-mchide/${names[1] ?? ''}`)).isDirectory()
  )
  expect(
    'a name the format cannot spell is there to be refused',
    fs.existsSync(abs('hide/unspellable/has a\nnewline.txt'))
  )
}

/** Run each section's checks, and answer whether everything held. */
function runChecks(selected) {
  const started = checksFailed
  for (const section of selected) {
    if (typeof section.check !== 'function') continue
    failureLines = []
    const passedBefore = checksPassed
    try {
      section.check()
    } catch (error) {
      checksFailed += 1
      failureLines.push(`    ✗ threw: ${String(error.message).split('\n')[0]}`)
    }
    const passed = checksPassed - passedBefore
    if (failureLines.length === 0) {
      console.log(`${section.id.padEnd(10)} ok (${passed} checks)`)
    } else {
      console.log(`${section.id.padEnd(10)} ${failureLines.length} failed`)
      for (const line of failureLines) console.log(line)
    }
  }
  return checksFailed === started
}

for (const section of SECTIONS) section.dirs ??= [section.id]

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function measure(rel) {
  const root = rel === '' ? OUT : abs(rel)
  if (!fs.existsSync(root)) return { files: 0, bytes: 0 }
  let files = 0
  let bytes = 0
  const visit = (directory) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (!entry.isSymbolicLink()) {
        files++
        try {
          // Blocks, not size: the sparse fixtures must not inflate the total.
          bytes += fs.lstatSync(full).blocks * 512
        } catch {
          // An unreadable entry contributes nothing.
        }
      }
    }
  }
  visit(root)
  return { files, bytes }
}

function human(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

function sectionMeasure(section) {
  let files = 0
  let bytes = 0
  for (const dir of section.dirs) {
    const found = measure(dir)
    files += found.files
    bytes += found.bytes
  }
  return { files, bytes }
}

function writeReadme() {
  const present = SECTIONS.filter((section) => sectionMeasure(section).files > 0)
  const rows = SECTIONS.map((section) => {
    const { files, bytes } = sectionMeasure(section)
    return `| \`${section.dirs.join('`, `')}/\` | ${section.title} | ${files > 0 ? files : '—'} | ${files > 0 ? human(bytes) : ''} |`
  })
  write(
    'README.md',
    lines(
      '# Commander fixture tree',
      '',
      'Generated by `npm run testdir` — `scripts/make-test-dir.mjs` in the',
      'monda-commander checkout. Nothing here is meant to be edited: the next run',
      'replaces the tree. Everything is synthesizable, so the generator rather than',
      'the bytes is what lives in git.',
      '',
      '| Folder | What it exercises | Files | On disk |',
      '|--------|-------------------|------:|--------:|',
      ...rows,
      '',
      '## Determinism',
      '',
      'Every fixture is byte-identical between two runs: no randomness, fixed mtimes',
      'derived from each path, and the encoders run with `-bitexact`. The exceptions',
      'are three things that carry their own clock — a `.git/index` (git stores the',
      'stat cache), and the intentionally unreadable and special entries, which a',
      'plain `diff -r` cannot read either.',
      '',
      '## Regenerating',
      '',
      '~~~sh',
      'npm run testdir                      # ./test-tree',
      'npm run testdir -- --out ~/test-tree # somewhere else',
      'npm run testdir -- --only images     # one section, in place',
      'npm run testdir -- --big             # add the size-boundary fixtures',
      'npm run testdir -- --check           # generate, then assert every claim',
      'npm run testdir -- --list            # the sections, and what each covers',
      '~~~',
      '',
      '## What each folder covers',
      '',
      ...SECTIONS.filter((section) => present.includes(section)).flatMap((section) => [
        `### \`${section.dirs.join('`, `')}/\` — ${section.title}`,
        '',
        ...section.covers.map((cover) => `- ${cover}`),
        ''
      ]),
      '## Tools',
      '',
      'A section is skipped, and said so, when its tool is missing: ffmpeg',
      '(stills, clips, tones, the scanned PDF page), ImageMagick (stills), poppler',
      '(the PDFs are written by hand, but reading them needs it), 7z and tar',
      '(archives and 3MF), `freecadcmd` (STEP, IGES, FCStd), git (the three',
      'repositories) and python3 (the hostile tar, the deep and the empty zip).',
      ''
    )
  )
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (flag('help') || flag('h')) {
    const help = fs
      .readFileSync(fileURLToPath(import.meta.url), 'utf8')
      .split('\n')
      .slice(1, 30)
      .filter((line) => line.startsWith(' *'))
      .map((line) => line.replace(/^ \* ?/, ''))
    console.log(help.join('\n'))
    return
  }

  if (flag('list')) {
    for (const section of SECTIONS) {
      console.log(`${section.id.padEnd(10)} ${section.title}`)
      for (const cover of section.covers) console.log(`  - ${cover}`)
    }
    return
  }

  const unknown = ONLY.filter((id) => !SECTIONS.some((section) => section.id === id))
  if (unknown.length > 0) fail(`unknown section(s): ${unknown.join(', ')} — try --list`)

  guardOutput()
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, MARKER), 'Generated by scripts/make-test-dir.mjs\n')

  const selected = SECTIONS.filter(
    (section) =>
      !SKIP.has(section.id) && (ONLY.length === 0 || ONLY.includes(section.id))
  )

  const started = Date.now()
  const failures = []
  for (const section of selected) {
    const before = Date.now()
    process.stdout.write(`${section.id.padEnd(10)} … `)
    try {
      await section.make()
      console.log(`ok (${((Date.now() - before) / 1000).toFixed(1)}s)`)
    } catch (error) {
      console.log('failed')
      failures.push({ section, error })
    }
  }

  stampTree()

  if (ONLY.length === 0 || flag('readme')) writeReadme()

  console.log('')
  for (const section of SECTIONS) {
    const { files, bytes } = sectionMeasure(section)
    if (files > 0) console.log(`  ${section.id.padEnd(10)} ${String(files).padStart(6)} files  ${human(bytes).padStart(9)}`)
  }
  const total = measure('')
  console.log(`  ${'total'.padEnd(10)} ${String(total.files).padStart(6)} files  ${human(total.bytes).padStart(9)}`)
  console.log(`  ${OUT}`)
  console.log(`  ${((Date.now() - started) / 1000).toFixed(1)}s`)

  if (flag('check')) {
    console.log('')
    const ok = runChecks(selected)
    console.log('')
    if (!ok) {
      console.log(`  ${checksPassed} checks, ${checksFailed} failed`)
      process.exitCode = 1
    } else {
      console.log(`  ${checksPassed} checks, none failed`)
    }
  }

  if (notes.length > 0) {
    console.log('\nskipped:')
    for (const entry of notes) console.log(`  - ${entry}`)
  }

  if (failures.length > 0) {
    for (const { section, error } of failures) {
      console.error(`\n${section.id} failed:\n${error.stack ?? error.message}`)
    }
    process.exitCode = 1
  }
}

await main()
