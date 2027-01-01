const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']

/**
 * A clip's position or length, as `m:ss` — or `h:mm:ss` once it runs past the
 * hour, which a camcorder tape's files do.
 */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  const pad = (value: number): string => String(value).padStart(2, '0')

  if (minutes < 60) return `${minutes}:${pad(rest)}`
  return `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(rest)}`
}

/**
 * How far a clip was stepped, for the seek flash: whole minutes as `1m`/`10m` —
 * the coarser keys step by those — and seconds otherwise.
 */
export function formatSeekStep(seconds: number): string {
  const total = Math.abs(seconds)
  return total >= 60 && total % 60 === 0 ? `${total / 60}m` : `${total}`
}

export function formatSize(bytes: number): string {
  if (bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`

  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }

  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(decimals)} ${SIZE_UNITS[unit]}`
}

/**
 * Below this, a size is the listing's ordinary text: colouring every small file
 * would make the column noisy without saying anything, since almost everything
 * is small. The heat is reserved for what is worth spotting at a glance.
 */
const SIZE_HEAT_MIN = 1024 * 1024 // 1 MiB

/** At and above this a size is fully red; the ramp runs to here and clamps. */
const SIZE_HEAT_FULL = 1024 ** 4 // 1 TiB

/**
 * The colour the size column draws a number in, read from how big it is: the
 * plain `null` (the caller's ordinary text colour) up to `SIZE_HEAT_MIN`, then a
 * heat ramp from amber through orange to red as the number grows toward
 * `SIZE_HEAT_FULL`. Sizes span orders of magnitude, so the ramp is over the
 * *logarithm*: every doubling of a big file moves it the same distance, which is
 * what lets one scale serve a 2 MiB log and a 400 GiB disk image.
 *
 * It is a colour rather than a class because it is chosen per entry, from a
 * number — the same reason `lib/gitMark.ts` keeps its palette in code.
 */
export function sizeColor(bytes: number): string | null {
  if (bytes < SIZE_HEAT_MIN) return null

  const t = Math.min(1, Math.log(bytes / SIZE_HEAT_MIN) / Math.log(SIZE_HEAT_FULL / SIZE_HEAT_MIN))
  const hue = Math.round(45 * (1 - t)) // amber 45 → red 0
  const sat = Math.round(65 + 15 * t) // brighter as it warms

  return `hsl(${hue} ${sat}% 62%)`
}

const relativeFormatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

const RELATIVE_DIVISIONS: { amount: number; unit: Intl.RelativeTimeFormatUnit }[] = [
  { amount: 60, unit: 'minute' },
  { amount: 24, unit: 'hour' },
  { amount: 7, unit: 'day' },
  { amount: 4.34524, unit: 'week' },
  { amount: 12, unit: 'month' },
  { amount: Number.POSITIVE_INFINITY, unit: 'year' }
]

/**
 * How long ago a file was modified, as `2 hours ago` / `yesterday` / `last
 * month` — the listing's own sense of time, which cares about the order of
 * events rather than their exact instant. The exact timestamp is one hover
 * away (`formatExactDate`).
 *
 * Anything younger than a minute reads as one constant word ("now", localized
 * through the formatter's own zero-second answer) rather than counting
 * seconds: a freshly written file's mtime advances on every refresh, and a
 * column ticking `3 seconds ago` → `4 seconds ago` while the row is merely
 * still being written is noise, not information.
 */
export function formatRelativeDate(mtimeMs: number, nowMs: number = Date.now()): string {
  let duration = (mtimeMs - nowMs) / 1000

  if (Math.abs(duration) < 60) return relativeFormatter.format(0, 'second')
  duration /= 60

  for (const { amount, unit } of RELATIVE_DIVISIONS) {
    if (Math.abs(duration) < amount) return relativeFormatter.format(Math.round(duration), unit)
    duration /= amount
  }

  return ''
}

/**
 * The colour bands of the date columns, newest first. The age each holds is
 * measured in milliseconds and the hue walks from a fresh green through lime
 * and amber to orange-red as it ages: green/yellow reads as fresh, orange as
 * getting on, and after a month the date settles back to the column's plain
 * text colour (`null`) because nothing is gained by shouting about old age.
 * The bands line up with the relative date's own words (now, minutes, hours,
 * days, weeks), so the colour names the same grain of time as the text.
 */
const DATE_HEAT_BANDS: { maxAgeMs: number; color: string }[] = [
  { maxAgeMs: 60 * 1000, color: 'hsl(145 65% 55%)' },
  { maxAgeMs: 60 * 60 * 1000, color: 'hsl(90 60% 52%)' },
  { maxAgeMs: 24 * 60 * 60 * 1000, color: 'hsl(48 85% 58%)' },
  { maxAgeMs: 7 * 24 * 60 * 60 * 1000, color: 'hsl(28 88% 58%)' },
  { maxAgeMs: 30 * 24 * 60 * 60 * 1000, color: 'hsl(10 78% 58%)' }
]

/**
 * The colour a date column draws a timestamp in, read from how old it is: the
 * freshest entries stand out and the column cools back to its ordinary colour
 * after a month. A future timestamp (a clock skew, a file stamped ahead) is
 * treated as fresh rather than falling through the bands.
 *
 * Like `sizeColor`, it is a colour rather than a class because it is chosen
 * per entry, from a number.
 */
export function dateColor(mtimeMs: number, nowMs: number = Date.now()): string | null {
  const age = Math.max(0, nowMs - mtimeMs)

  for (const band of DATE_HEAT_BANDS) {
    if (age < band.maxAgeMs) return band.color
  }

  return null
}

const exactFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
})

/** The timestamp behind a relative date, for the hover tooltip. */
export function formatExactDate(mtimeMs: number): string {
  return exactFormatter.format(new Date(mtimeMs))
}

const PERMISSION_SYMBOLS = [
  { mask: 0o400, symbol: 'r' },
  { mask: 0o200, symbol: 'w' },
  { mask: 0o100, symbol: 'x' },
  { mask: 0o040, symbol: 'r' },
  { mask: 0o020, symbol: 'w' },
  { mask: 0o010, symbol: 'x' },
  { mask: 0o004, symbol: 'r' },
  { mask: 0o002, symbol: 'w' },
  { mask: 0o001, symbol: 'x' }
] as const

export function formatMode(mode: number): string {
  let result = ''
  for (const { mask, symbol } of PERMISSION_SYMBOLS) {
    result += (mode & mask) === mask ? symbol : '-'
  }
  return result
}

/**
 * The permission bits in octal — the numeric half of `formatMode`, so a mode is
 * either `rw-r--r--` or `644`. The file-type bits are not a permission and are
 * left out, and the four-digit form appears on its own when a setuid, setgid or
 * sticky bit is set (`4755`), so the number is always at least three digits.
 */
export function formatModeNumeric(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(3, '0')
}
