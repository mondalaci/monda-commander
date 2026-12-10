import type { DiskUsage } from '@shared/types'

/**
 * A size for a title bar, where a fourth character is the difference between
 * the path fitting and not: `4T` rather than `4.0 TB`, `2.1T` rather than
 * `2.10 TB`. Whole units lose their decimal so the common round disk reads
 * cleanly.
 */
export function compactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0'
  const units = ['B', 'K', 'M', 'G', 'T', 'P']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const text = value.toFixed(value >= 100 ? 0 : 1).replace(/\.0$/, '')
  return `${text}${units[unit]}`
}

/** How full a filesystem is, as a whole percent. */
export function usedPercent(usage: Pick<DiskUsage, 'used' | 'total'> | null): number {
  if (!usage || usage.total <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((usage.used / usage.total) * 100)))
}

/** The same, unrounded, so a nearly-empty disk still draws a sliver. */
export function usedFraction(usage: Pick<DiskUsage, 'used' | 'total'> | null): number {
  if (!usage || usage.total <= 0) return 0
  return Math.min(1, Math.max(0, usage.used / usage.total))
}

/**
 * The ordinary fill takes the pane's own state rather than the runnable green:
 * the cursor band's blue on the focused pane, the inactive selection grey on the
 * other — the same pair the cursor band and the inactive band are drawn in
 * (`bg-cursor-band` / `bg-selection-inactive`), so the chip reads as part of the
 * title it sits in. The warning and full hues stay the app's traffic light
 * (archive gold, danger red). Read as theme tokens, so the two travel with the
 * palette — the light palette's band is a pale blue, which is why the reading
 * written on it is the light palette's ink.
 */
const FILL_OK_ACTIVE = 'var(--color-cursor-band)'
const FILL_OK_INACTIVE = 'var(--color-selection-inactive)'
const FILL_WARN = '#e2b93d'
const FILL_FULL = '#f14c4c'

/** Where the fill stops being dark and turns to the warning gold. */
const WARN_PERCENT = 75

/** Where it turns to the full red. */
const FULL_PERCENT = 90

/**
 * Whether a fill of this fullness is bright enough that the bar's ordinary ink
 * would sit poorly on it — the gold, and the red.
 */
export function isBrightFill(percent: number): boolean {
  return percent >= WARN_PERCENT
}

/**
 * The fill's hue walks the pane's own blue/grey → gold → red as the disk fills,
 * so a full disk reads with the same red the rest of the interface reserves for
 * something that wants attention.
 */
export function diskFill(percent: number, active: boolean): string {
  if (percent >= FULL_PERCENT) return FILL_FULL
  if (isBrightFill(percent)) return FILL_WARN
  return active ? FILL_OK_ACTIVE : FILL_OK_INACTIVE
}

/** The reading's ink, on the track: white in the dark palette, near-black in
 * the light one, where the track under it is a pale grey. */
export const DISK_LABEL = 'var(--disk-label)'

/**
 * The label where the fill under it is bright — the warning gold and the full
 * red. The ordinary ink is a poor reading on those (white especially, but the
 * light palette's ink is no better), so the part of the label the fill covers is
 * drawn near-black. A dark track under the ordinary ink and a bright fill under
 * near-black: the reading keeps its contrast whichever way the bar stands.
 */
export const DISK_LABEL_DARK = '#1f1f1f'

/** A shadow to hold the ink where it rides over a bright fill, and none where
 * the light palette's ink needs none. */
export const DISK_LABEL_SHADOW = 'var(--disk-label-shadow)'

/**
 * The empty track: dark in the dark palette, with the white label reading across
 * it and the fill and the boundary between them alike; a pale grey in the light
 * palette, under its own near-black ink.
 */
export const DISK_TRACK = 'var(--disk-track)'
