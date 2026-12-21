import { reactive, ref } from 'vue'
import type { TargetApi } from '@shared/target'
import { LOCAL_TARGET_ID } from '@shared/target'

/**
 * The quick cd bookmarks of every target the window has loaded, keyed by
 * `Target.id`: `local`, `root`, or `ssh-user-host[-port]`. A bookmark is a path
 * on one machine, as one user sees it, so each target keeps its own list — the
 * same `/home/laci/projects` on the laptop and on a server are different
 * folders. The list belongs to that host and is stored there: local in the
 * app's `userData`, a relay target in the user's `~/.config/monda/quick-cd.json`
 * on that host, which is what keeps it with the user rather than with whichever
 * machine happened to open the connection.
 *
 * The order is the user's: it is only ever appended to and filtered, never
 * sorted. The stored array is replaced whole on every change, so a pane
 * watching its target's list sees the change and two panes on one host stay in
 * step without either reading the file again.
 */
const lists = reactive(new Map<string, string[]>())

/**
 * Each loaded target's home directory, read from the same target as the list so
 * a bookmark under it can be shown with `~` rather than the full prefix. Empty
 * until it is read, and left empty when it cannot be, in which case paths are
 * shown as they are. This is a separate map from the app's local `homeDir`
 * because a remote pane's `~` is that host's home, not this machine's.
 */
const homes = reactive(new Map<string, string>())

/** A load in flight per target, shared by its panes, so a toggle cannot race one. */
const loads = new Map<string, Promise<boolean>>()

/** The answer for a target that is not loaded yet: an empty list, never a write. */
const EMPTY: readonly string[] = Object.freeze([])

/**
 * The local machine's home directory, asked for alongside the local list so
 * command-line `cd` resolution can expand `~` before the pane exists. Empty
 * until it is read. The bookmark rows themselves use the per-target home
 * (`quickCdHomeFor`).
 */
export const homeDir = ref('')

function cleanDirs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
}

/**
 * Ask main for the local list that was left last time, and for the local home
 * directory. Called once on mount, like the hide mode's answer — a pane cannot
 * have its quick cd mode on before the user asks, so there is no first paint to
 * wait for. Remote lists are loaded per target by their pane (`loadQuickCdFor`).
 */
export async function loadQuickCd(): Promise<void> {
  try {
    homeDir.value = await window.mc.fs.home()
    if (homeDir.value) homes.set(LOCAL_TARGET_ID, homeDir.value)
  } catch {
    homeDir.value = ''
  }
  try {
    lists.set(LOCAL_TARGET_ID, cleanDirs(await window.mc.quickCd.get()))
  } catch {
    // Nothing to show is the honest answer when the list cannot be read.
    if (!lists.has(LOCAL_TARGET_ID)) lists.set(LOCAL_TARGET_ID, [])
  }
}

/**
 * Read one target's bookmarks and home from wherever that target keeps them.
 * Answers whether the list arrived: a failed read leaves any list already in
 * hand alone rather than blanking a host whose link merely dropped, and the
 * first successful read makes the target ready to show and edit. Concurrent
 * calls for one target share the request.
 */
export function loadQuickCdFor(api: TargetApi): Promise<boolean> {
  const id = api.target.id
  const inFlight = loads.get(id)
  if (inFlight !== undefined) return inFlight

  const loading = (async () => {
    const [listOutcome, homeOutcome] = await Promise.allSettled([
      api.quickCd.get(),
      api.fs.home()
    ])
    if (homeOutcome.status === 'fulfilled' && homeOutcome.value) {
      homes.set(id, homeOutcome.value)
    }
    if (listOutcome.status !== 'fulfilled') return false
    lists.set(id, cleanDirs(listOutcome.value))
    return true
  })()

  loads.set(id, loading)
  void loading.then(() => {
    if (loads.get(id) === loading) loads.delete(id)
  })
  return loading
}

/** The bookmarks a target is showing. */
export function quickCdDirsFor(targetId: string): readonly string[] {
  return lists.get(targetId) ?? EMPTY
}

/** Whether a target's list has been read, so a mutation can replace it safely. */
export function isQuickCdLoaded(targetId: string): boolean {
  return lists.has(targetId)
}

/** The home directory a target's labels are shortened against. */
export function quickCdHomeFor(targetId: string): string {
  return homes.get(targetId) ?? ''
}

/**
 * A directory's label on a target's quick cd list: that target's home directory
 * and everything under it is shown with `~`, so `~/projects` reads where
 * `/home/laci/projects` says the same thing longer. The path itself is never
 * changed — this is the row's display only.
 */
export function quickCdLabel(targetId: string, dir: string): string {
  const home = quickCdHomeFor(targetId)
  if (!home) return dir
  if (dir === home) return '~'
  if (dir.startsWith(`${home}/`) || dir.startsWith(`${home}\\`)) {
    return `~${dir.slice(home.length)}`
  }
  return dir
}

/** Whether a directory is already on a target's list. */
export function isQuickCd(targetId: string, dir: string): boolean {
  return quickCdDirsFor(targetId).includes(dir)
}

async function ready(api: TargetApi): Promise<boolean> {
  const id = api.target.id
  if (lists.has(id)) return true
  return loadQuickCdFor(api)
}

/**
 * Replace a target's stored list with `next`. The assignment is a fresh array so
 * every pane's watcher on that target's list sees the change — the list is
 * replaced whole, never mutated in place. Answers whether it was saved: a list
 * that cannot be written (a read-only home, a permission, a dropped link) is put
 * back the way it was, so the rows never show an entry the next visit to that
 * host will not have, and the caller can say so. The array handed across the
 * bridge is a plain copy, never Vue's reactive proxy.
 */
async function persist(api: TargetApi, next: string[], previous: string[]): Promise<boolean> {
  const id = api.target.id
  const saved = [...next]
  lists.set(id, saved)
  try {
    await api.quickCd.set(saved)
    return true
  } catch {
    lists.set(id, [...previous])
    return false
  }
}

/** Put a directory on a target's list, at the end, unless it is already there. */
export async function addQuickCd(api: TargetApi, dir: string): Promise<boolean> {
  if (!dir) return true
  if (!(await ready(api))) return false
  const id = api.target.id
  const list = [...quickCdDirsFor(id)]
  if (list.includes(dir)) return true
  return persist(api, [...list, dir], list)
}

/** Take a directory off a target's list. */
export async function removeQuickCd(api: TargetApi, dir: string): Promise<boolean> {
  if (!(await ready(api))) return false
  const id = api.target.id
  const list = [...quickCdDirsFor(id)]
  if (!list.includes(dir)) return true
  return persist(
    api,
    list.filter((entry) => entry !== dir),
    list
  )
}

/**
 * Move a directory one place up (`delta` -1) or down (`+1`) in a target's list,
 * swapping it with its neighbour. The order is the user's, so this is the way it
 * is changed — an add still appends, and the list is never sorted on its own. A
 * move off either end changes nothing.
 */
export async function reorderQuickCd(
  api: TargetApi,
  dir: string,
  delta: number
): Promise<boolean> {
  if (delta === 0) return true
  if (!(await ready(api))) return false
  const id = api.target.id
  const list = [...quickCdDirsFor(id)]
  const from = list.indexOf(dir)
  if (from < 0) return true
  const to = from + delta
  if (to < 0 || to >= list.length) return true

  const next = [...list]
  const moved = next[from]!
  next[from] = next[to]!
  next[to] = moved
  return persist(api, next, list)
}

/**
 * Move a directory to a new place in a target's list, named as the index it
 * takes among the *other* entries: `0` is the head and `length` the tail. That
 * is how a drag and drop speaks — it points at a gap rather than counting steps
 * — so this is `reorderQuickCd`'s counterpart for a jump. A place the entry
 * already has, and a directory that is not on the list, change nothing.
 */
export async function moveQuickCdTo(
  api: TargetApi,
  dir: string,
  toIndex: number
): Promise<boolean> {
  if (!(await ready(api))) return false
  const id = api.target.id
  const list = [...quickCdDirsFor(id)]
  const from = list.indexOf(dir)
  if (from < 0) return true

  // The entry is lifted out first, so the index is read against the list the
  // drop actually lands in rather than against the one it left.
  const next = list.filter((entry) => entry !== dir)
  const to = Math.max(0, Math.min(toIndex, next.length))
  if (to === from) return true

  next.splice(to, 0, dir)
  return persist(api, next, list)
}
