import { archiveDisplay } from './archive'

/**
 * The most matches a search will list before it stops. A search whose answer is
 * "everything" would otherwise fill the pane with rows nobody asked to read;
 * this is where that answer stops being useful, and the pane says the list was
 * cut short. The relay's `findResultLimit` is the other half of the pair.
 */
export const FIND_RESULT_LIMIT = 5000

/**
 * Where a location reads on screen: a real path as itself, and a place inside an
 * archive as the archive's name followed by the entry path — the readable form
 * the pane title uses, never the NUL-joined string.
 */
export function readableLocation(value: string): string {
  const display = archiveDisplay(value)
  if (!display) return value
  return display.inner ? `${display.full}/${display.inner}` : display.full
}

/**
 * A directory's place in the search, relative to where it started: `sub/dir`, or
 * `.` for a result in the starting directory itself. Used for the dim folder a
 * find row carries after its name.
 */
export function relativeLocation(root: string, dir: string): string {
  // Both are compared with `/`, which is how the answer reads on screen: a
  // Windows path is turned for the comparison, so `sub/dir` is what a find row
  // shows there too.
  const from = readableLocation(root).replaceAll('\\', '/')
  const to = readableLocation(dir).replaceAll('\\', '/')
  if (to === from) return '.'
  const prefix = from.endsWith('/') ? from : `${from}/`
  return to.startsWith(prefix) ? to.slice(prefix.length) : to
}
