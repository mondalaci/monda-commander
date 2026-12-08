/**
 * The directory holding a path. The renderer has no `node:path` (isolation is
 * on), and both separators are handled so a Windows path lands in the folder it
 * came from; a drive root is its own parent, since slicing `C:\` at its
 * separator leaves `C:`, which Windows reads as "the current directory on that
 * drive" rather than the root.
 */
export function parentDir(target: string): string {
  const slash = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'))
  if (slash < 0) return target
  if (slash === 0) return '/'
  if (/^[A-Za-z]:[\\/]$/.test(target)) return target
  return target.slice(0, slash)
}
