/**
 * Where a pane is: a real directory, or a place inside an archive file.
 *
 * A location is one string, so every path-keyed thing in the app — marks, the
 * cursor anchor, the size-walk map, the watcher's match — keeps working by equal
 * string comparison, and no consumer has to learn a second shape. The two halves
 * are joined by NUL, which cannot occur in a POSIX path *or* in an archive entry
 * name (names are NUL-terminated), so the separator can never be mistaken for a
 * character a file or an entry really contains. `<archive>\0<inner>` is an
 * archive location; `<inner>` may be empty, which is the archive's own root.
 *
 * The NUL form is internal. Nothing is ever handed to a syscall or shown to the
 * user; `archiveDisplay` is the readable form the pane title draws.
 */
export const ARCHIVE_SEP = '\u0000'

/** Whether a path names a place inside an archive rather than a real path. */
export function isArchivePath(value: string): boolean {
  return value.includes(ARCHIVE_SEP)
}

/**
 * The two halves of an archive location: the archive file's real path, and the
 * entry path inside it (forward-slashed, no leading or trailing separator; empty
 * at the archive's root). Null for a real path.
 */
export function splitArchivePath(value: string): { archive: string; inner: string } | null {
  const at = value.indexOf(ARCHIVE_SEP)
  if (at < 0) return null
  return { archive: value.slice(0, at), inner: value.slice(at + 1) }
}

/**
 * Join an archive's real path and an entry path into one location string. The
 * inner path is normalized to the shape `splitArchivePath` returns — forward
 * slashes, no leading or trailing separator — so a location built here and one
 * read back from a listing are the same string.
 */
export function joinArchivePath(archive: string, inner: string): string {
  const clean = normalizeInner(inner)
  return `${archive}${ARCHIVE_SEP}${clean}`
}

/** An entry path with its separators normalized and its ends trimmed. */
export function normalizeInner(inner: string): string {
  const parts = inner.replaceAll('\\', '/').split('/').filter((part) => part !== '' && part !== '.')
  return parts.join('/')
}

/** The last path segment of a real path, for a name to show; both separators. */
export function baseName(value: string): string {
  const slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  return slash >= 0 ? value.slice(slash + 1) : value
}

/**
 * What the pane title draws for an archive location: the archive's own name, the
 * directory that holds it, and the full path for the chip's tooltip, plus the
 * entry path to show after it. Null when the pane is not inside an archive, which
 * is when the title is the plain path.
 */
export function archiveDisplay(
  value: string
): { name: string; dir: string; full: string; inner: string } | null {
  const location = splitArchivePath(value)
  if (!location) return null
  const full = location.archive
  const slash = Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\'))
  return {
    name: slash >= 0 ? full.slice(slash + 1) : full,
    dir: slash > 0 ? full.slice(0, slash) : slash === 0 ? '/' : '',
    full,
    inner: location.inner
  }
}

/**
 * Extensions a pane will offer to enter as a directory. This is deliberately its
 * own list, not the icon table's `archive` set: the icon table *colours* a name
 * (a `.img`, a `.dmg`), while entering one is a promise that the backend can
 * actually open it, and the icon table is not about that. The last extension is
 * what is tested, so a compound name like `tar.gz` is answered by `gz` — which is
 * the one 7z opens first, and listing then follows through to the tar inside.
 */
const ENTERABLE_ARCHIVE_EXTENSIONS = new Set([
  'zip',
  'zipx',
  '7z',
  'rar',
  'tar',
  'gz',
  'bz2',
  'xz',
  'zst',
  'lz',
  'lzma',
  'lzo',
  'z',
  'cab',
  'ar',
  'cpio',
  'iso',
  'deb',
  'rpm',
  'jar',
  'war',
  'ear',
  'apk',
  'aar',
  'whl',
  'xpi',
  'crx',
  'vsix',
  'nupkg',
  'ipa',
  'msi',
  'chm',
  'xar'
])

/**
 * Whether entering a file of this name means entering an archive. A name with no
 * extension, or one the backend does not open, answers false and is treated as an
 * ordinary file — which is the fallback whenever this is wrong in either
 * direction: a false negative just opens the file as it always did.
 */
export function isEnterableArchiveName(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return false
  return ENTERABLE_ARCHIVE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
}

/**
 * The compression suffix of a compound tar name, whose second extension belongs
 * to the wrapper rather than to the archive: `foo.tar.gz` is a tar, so the folder
 * it extracts to is `foo`, not `foo.tar`.
 */
const TAR_COMPRESSION_EXTENSIONS = new Set([
  'gz',
  'bz2',
  'xz',
  'zst',
  'lzma',
  'lz',
  'lzo',
  'z'
])

/**
 * Where an archive extracts to when the user has not said otherwise: a folder
 * beside it, named after the archive without its extension — `pkg.zip` becomes
 * `pkg`, and `pkg.tar.gz` becomes `pkg` too (the `.tar` is part of the compound
 * name, so stripping only `.gz` would leave a `.tar` folder nobody asked for).
 * The answer is an absolute path in the archive's own directory, and the archive
 * file's own extension is never touched: a name with no extension keeps its name
 * as the folder, and `.zip` (a dot-file) keeps the dot-file's name.
 */
export function defaultExtractDir(archivePath: string): string {
  const slash = Math.max(archivePath.lastIndexOf('/'), archivePath.lastIndexOf('\\'))
  const separator = slash >= 0 ? archivePath[slash] ?? '/' : '/'
  const dir = slash > 0 ? archivePath.slice(0, slash) : slash === 0 ? '/' : ''
  const name = slash >= 0 ? archivePath.slice(slash + 1) : archivePath

  const dot = name.lastIndexOf('.')
  const folder = (stem: string): string =>
    dir === '' ? stem : dir === separator ? `${separator}${stem}` : `${dir}${separator}${stem}`
  if (dot <= 0) return folder(name)

  let stem = name.slice(0, dot)
  const extension = name.slice(dot + 1).toLowerCase()
  if (TAR_COMPRESSION_EXTENSIONS.has(extension) && stem.toLowerCase().endsWith('.tar')) {
    stem = stem.slice(0, -'.tar'.length)
  }
  if (stem === '') stem = name

  return folder(stem)
}

/** The archive formats a selection can be compressed into. */
export type CompressFormat = 'zip' | '7z' | 'tar.gz' | 'tar.bz2' | 'tar.xz' | 'tar'

/**
 * Every format 7z can create from a selection, in the order the dialog offers
 * them: the one every machine can open first, then 7-Zip's own, then the
 * compressed tars and the plain one. The list is the writer's whole reach — the
 * formats it cannot create are not offered (see `COMPRESS_FORMATS`'s use in the
 * dialog and `fs:compress`).
 */
export const COMPRESS_FORMATS: readonly {
  id: CompressFormat
  label: string
  extension: string
}[] = [
  { id: 'zip', label: 'Zip', extension: '.zip' },
  { id: '7z', label: '7z', extension: '.7z' },
  { id: 'tar.gz', label: 'Tar.gz', extension: '.tar.gz' },
  { id: 'tar.bz2', label: 'Tar.bz2', extension: '.tar.bz2' },
  { id: 'tar.xz', label: 'Tar.xz', extension: '.tar.xz' },
  { id: 'tar', label: 'Tar', extension: '.tar' }
]

/** The extension a format's archives are named with. */
export function archiveExtension(format: CompressFormat): string {
  return COMPRESS_FORMATS.find((candidate) => candidate.id === format)?.extension ?? '.zip'
}

/** The extensions a chosen format replaces rather than appends to. */
const ARCHIVE_EXTENSIONS = [
  '.tar.gz',
  '.tgz',
  '.tar.bz2',
  '.tbz2',
  '.tbz',
  '.tar.xz',
  '.txz',
  '.zip',
  '.7z',
  '.tar'
]

/** A name without the extension an archive of it would have. */
function withoutExtension(name: string): string {
  const lower = name.toLowerCase()
  const known = ARCHIVE_EXTENSIONS.find((extension) => lower.endsWith(extension))
  if (known) return name.slice(0, -known.length)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

/**
 * A name with the extension of `format`: an archive extension already on it is
 * swapped, so choosing another format renames the archive rather than producing
 * `foo.zip.7z`, while a name of the user's own (`backup.data`) keeps what it has
 * and only gains the extension.
 */
export function withArchiveExtension(name: string, format: CompressFormat): string {
  const lower = name.toLowerCase()
  const known = ARCHIVE_EXTENSIONS.find((extension) => lower.endsWith(extension))
  const stem = known ? name.slice(0, -known.length) : name
  return `${stem}${archiveExtension(format)}`
}

/**
 * The format a name's extension asks for, or null when the name does not end in
 * one of them — what the dialog follows while the name is typed, so `pkg.7z`
 * selects 7z without the format having to be chosen twice.
 */
/** The short spellings a user may type for the same archives. */
const EXTENSION_ALIASES: Record<string, CompressFormat> = {
  '.tgz': 'tar.gz',
  '.tbz': 'tar.bz2',
  '.tbz2': 'tar.bz2',
  '.txz': 'tar.xz'
}

export function formatForName(name: string): CompressFormat | null {
  const lower = name.toLowerCase()
  const found = COMPRESS_FORMATS.find((candidate) => lower.endsWith(candidate.extension))
  if (found !== undefined) return found.id
  for (const [extension, format] of Object.entries(EXTENSION_ALIASES)) {
    if (lower.endsWith(extension)) return format
  }
  return null
}

/**
 * What the compress dialog proposes: the single entry's own name, or — for a set
 * — the folder the pane is in, so compressing a whole folder produces
 * `download.zip` rather than a name about one of its files.
 */
export function defaultArchiveName(dir: string, names: string[]): string {
  const [only] = names
  let proposed: string
  if (names.length === 1 && only !== undefined) {
    const base = baseName(only)
    const stem = withoutExtension(base)
    proposed = `${stem === '' ? base : stem}.zip`
  } else {
    const folder = baseName(dir.replace(/[/\\]+$/, ''))
    proposed = `${folder === '' ? 'archive' : folder}.zip`
  }

  // An archive is never one of the files it would hold: selecting `foo.zip` and
  // being offered `foo.zip` again would be a name the operation then has to
  // refuse, so a name that matches a selected entry gains a second extension.
  return names.some((name) => baseName(name) === proposed) ? `${proposed}.zip` : proposed
}

