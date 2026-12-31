import type { TargetApi } from '@shared/target'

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

/**
 * Expand a leading `~` or `~/` in a path field to `home`, the way a shell reads
 * it. `~user` is left as typed: a target API only knows the running user's home,
 * so a dialog has nothing to expand another user's name to. An empty `home`
 * leaves the text untouched rather than turning it into a path at `/`.
 */
export function expandHomePath(target: string, home: string): string {
  if (!home) return target
  if (target === '~') return home
  if (!target.startsWith('~/')) return target
  const rest = target.slice(2)
  if (rest === '') return home
  return /[/\\]$/.test(home) ? `${home}${rest}` : `${home}/${rest}`
}

/**
 * Expand a dialog's path field against the home directory of the target it acts
 * on — this machine's for a local pane, the host's for a remote one. A field
 * with no leading `~` is returned unchanged without asking the target anything.
 */
export async function expandDialogPath(target: string, api: TargetApi): Promise<string> {
  if (target !== '~' && !target.startsWith('~/')) return target
  let home = ''
  try {
    home = await api.fs.home()
  } catch {
    home = ''
  }
  return expandHomePath(target, home)
}
