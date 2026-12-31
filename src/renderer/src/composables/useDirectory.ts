import { markRaw, onScopeDispose, reactive, watch } from 'vue'
import {
  isArchivePath,
  isEnterableArchiveName,
  joinArchivePath,
  splitArchivePath
} from '@shared/archive'
import { archiveSupported } from '@renderer/lib/archive'
import { hideMode } from '@renderer/composables/useHideMode'
import {
  isQuickCdLoaded,
  loadQuickCdFor,
  quickCdDirsFor,
  quickCdHomeFor,
  quickCdLabel,
  moveQuickCdTo
} from '@renderer/composables/useQuickCd'
import { buildGitView, deletedPaths, type GhostPath, type GitView } from '@renderer/lib/gitMark'
import {
  commitBranchLabel,
  commitEntries,
  commitRelPath,
  type CommitEntry
} from '@renderer/lib/commit'
import { compileMask } from '@shared/selectMask'
import { relativeLocation } from '@shared/find'
import {
  clampThumbStep,
  nextViewMode,
  stepThumbScale,
  THUMB_SCALE_DEFAULT_STEP,
  type ViewMode
} from '@shared/viewMode'
import type { TargetApi } from '@renderer/lib/targetApi'
import { shouldExecute } from '@renderer/lib/executable'
import { expandDialogPath, parentDir } from '@renderer/lib/paths'
import { previewTargetFor } from '@renderer/lib/preview'
import type {
  DirEntry,
  DiskUsage,
  FindHit,
  FindOptions,
  GitStatus,
  PanelSide
} from '@shared/types'

export type PaneEntry = DirEntry & {
  isParent?: boolean
  /**
   * For a find result: the listing the entry was read from, which is what a
   * reveal navigates to. It is the raw location — an archive's NUL-joined one
   * included — because the row's own path is not necessarily a path a pane can
   * be pointed at with a folder split.
   */
  findParent?: string
  /** For a find result: where it sits relative to the search's root. */
  findDir?: string
  /**
   * For a commit-list row: the path git reported has no metadata on disk — it was
   * deleted, or it left between the status read and the commit list. The row keeps
   * its name and status, but the columns a file would fill are blank rather than
   * showing zeros.
   */
  absent?: boolean
  /**
   * For a commit-list row that has not had its metadata read yet: the columns are
   * blank for the moment the read takes, but the path is not known to be gone, so
   * the row is not drawn as a deletion until the answer says so.
   */
  unread?: boolean
}

/**
 * The Find file search a pane is showing results for. The rows themselves live
 * in `allRows`/`entries`, exactly as a listing's do, so every cursor move, mark,
 * sort and transfer works on them; this is the search's own state — what was
 * asked, and how far it has got.
 */
export interface FindState {
  /** The search's id, which its batches and its stop are addressed by. */
  id: string
  root: string
  mask: string
  content: string
  patterns: boolean
  recursive: boolean
  caseSensitive: boolean
  /** True until the host's walk has answered. */
  scanning: boolean
  /** True once a stop has been asked for, before the walk has answered. */
  stopping: boolean
  stopped: boolean
  /** True when the host stopped at the result limit rather than the tree's end. */
  limit: boolean
  /**
   * Whether the user has given the results an order. False is the state a search
   * starts in: the rows are appended as the host finds them, in discovery order,
   * rather than being re-ordered under the cursor with every batch. A header click
   * is what sets it, and from then on each batch is folded in by that column.
   */
  ordered: boolean
  found: number
  /** Folders listed so far, reported by the host while it walks. */
  dirs: number
  /** Files and other non-directories looked at so far. */
  files: number
  /** The folder the walk was in at its last report; empty before the first. */
  current: string
  /** When the search began, for the elapsed reading beside its counters. */
  startedAt: number
}

export type ScrollAlign = 'nearest' | 'start' | 'end'

/**
 * The commit list the pane is showing: the work tree's changed entries as the
 * pane's rows, so the commit gesture's selection is made with the listing's own
 * marks — the cursor, Insert, right-click, the masks and the footer all work on
 * them unchanged. It is a mode of the pane like quick cd and find: the pane's
 * path, watcher and shell sync go on meaning the directory behind it, and a
 * navigation leaves it. The rows carry no listing beside them — this is the work
 * tree's status, not the folder's entries — so they all come from `GitView`.
 */
export interface CommitState {
  root: string
  branch: string
  detached: boolean
  upstream: string | null
  /** Every changed entry the list was built from, by absolute path. */
  entries: Map<string, CommitEntry>
  /**
   * Whether the list was narrowed to the pane's marks rather than holding the
   * whole work tree. It is only what the instruction bar says, so a scoped list
   * does not read as the whole tree's changes.
   */
  fromSelection: boolean
}

/**
 * Which column the listing is ordered by, and which kinds of column a pane can
 * show. The two are one set on purpose: every column is drawn from the entry's
 * own metadata (`DirEntry`), and any one of them can be the column the listing
 * is ordered by. A column that is not the sort still shows, and a column that is
 * the sort still shows its own value — sorting and showing are the same list of
 * questions a listing already answers.
 *
 * The set is the one an orthodox file manager offers: the name, the size, the
 * three times a listing is read for (`modified`, `accessed` and `changed`), the
 * mode drawn two ways, the owner and the group, and the link count `stat`
 * answers.
 */
export type SortKey =
  | 'name'
  | 'size'
  | 'modified'
  | 'accessed'
  | 'changed'
  | 'mode'
  | 'modeNumeric'
  | 'owner'
  | 'group'
  | 'links'

/**
 * Every column a pane can show, in the order the column editor's pickers offer
 * them: the name first, then the size and the times, then the permissions and
 * identities, and the raw link count last.
 * `columnOrder` is a subset of this, one entry per shown column. The two mode
 * columns are the same bits drawn two ways — symbolic (`rw-r--r--`) and numeric
 * (`644`) — so a pane can show one, the other, or both; the owner and the group
 * are two columns rather than one `user:group`, since which of the two a listing
 * is read for is the question being asked (who wrote it, or what a group of
 * people shares).
 */
export const COLUMN_TYPES: readonly SortKey[] = [
  'name',
  'size',
  'modified',
  'accessed',
  'changed',
  'mode',
  'modeNumeric',
  'owner',
  'group',
  'links'
]

/** Whether the chosen column runs smallest-to-largest or the other way. */
export type SortDirection = 'asc' | 'desc'

export interface PaneState {
  side: PanelSide
  path: string
  parent: string | null
  /**
   * The entry names the current directory's `.mchide` file lists. Non-empty means
   * the folder has a hide list, which is what the title bar's icon stands for;
   * these are the names the rows leave out while the mode is on.
   */
  hideNames: Set<string>
  /**
   * Every entry the last listing returned, the hidden ones included. The hide
   * filter is applied on top of this rather than baked into it, so switching the
   * mode is a re-filter of what is already in hand, not another read.
   */
  allEntries: DirEntry[]
  /**
   * A count of the times what the hide mode covers has changed for this pane —
   * a toggle, or a `.mchide` edit a refresh picked up. It exists only to tell
   * the *view* which row changes are the mode's and so worth showing as rows
   * leaving and arriving (see lib/hideAnimation.ts); a listing can change for
   * many reasons, and only this one is animated.
   */
  hideTick: number
  allRows: PaneEntry[]
  entries: PaneEntry[]
  itemCount: number
  cursor: number
  pageRows: number
  scrollAlign: ScrollAlign
  /**
   * The column the listing is ordered by, and the way it runs. Held per pane so
   * each can be read in the order its own user asked for, and kept across a
   * navigation — walking into a folder should not throw away how it was being
   * read.
   */
  sortKey: SortKey
  sortDir: SortDirection
  /**
   * Whether the pane is showing the quick cd directories instead of its own
   * directory. While it is on, `allRows`/`entries`/`cursor` describe the
   * bookmarks rather than the listing, so every cursor move, page jump, scroll
   * and row lookup works on the list unchanged; the pane's own directory is kept
   * aside (`browseListing`) and given back when the mode is left. It is a mode of
   * the pane (Alt+C), not a place: the path, the watcher and the shell sync all
   * go on referring to the directory behind it.
   */
  quickCd: boolean
  /**
   * The Find file search whose results the pane is showing in place of its
   * listing, or null. It is a mode of the pane like quick cd: the pane's path,
   * watcher and shell sync go on meaning the directory the search started in,
   * while `allRows` are the matches. A navigation leaves it; Escape gives the
   * listing back exactly as it was.
   */
  find: FindState | null
  /**
   * The commit list the pane is showing in place of its listing, or null. Like
   * the other two modes it replaces `allRows`/`entries`/`cursor` while the pane's
   * path and watcher go on meaning the directory behind them; the rows are the
   * work tree's changed entries and the marks are the set to be committed.
   */
  commit: CommitState | null
  /**
   * The left-to-right order of the listing's columns, kept per pane. It is not
   * the sort: that says *which* column orders the rows, this says where each
   * column is shown, and dragging a header rearranges one without touching the
   * other. The ".." row and every cell follow it, so moving a column moves what
   * belongs to it.
   */
  columnOrder: SortKey[]
  /**
   * Whether the pane is editing its columns. While it is on, the header swaps
   * each column's label for a picker of column types, draws a remove button per
   * column and an add button in every gap, so the pane's own layout can be built
   * from the interface rather than only rearranged by dragging. It is a mode of
   * the pane (the icon beside the headers, and Alt+E), left again by the icon,
   * the shortcut, or Escape.
   */
  columnEdit: boolean
  /**
   * Which column the keyboard is on while the editor is on: the one the arrows
   * move between and Enter, Insert, Delete and Alt+Left/Right act on. It is kept
   * inside the current order, and it is only ever read while `columnEdit` is on —
   * a click on a column's capsule puts it there too, so the pointer and the keys
   * agree on which column is "this one".
   */
  columnFocus: number
  /**
   * How the pane draws its own rows: the ordinary detail listing, or a wall of
   * thumbnails. A property of the pane like its sort and its columns — it
   * changes the drawing and not the rows, so the cursor, the marks, the search
   * and the transfers are all untouched by it. Alt+T cycles it (see
   * `shared/viewMode.ts`).
   */
  viewMode: ViewMode
  /**
   * How many cells a thumbnail row holds, measured by the view that draws it.
   * It is what lets the up/down arrows move by a whole row rather than one
   * entry (see App.vue), exactly as `pageRows` lets a page move do the same. The
   * detail listing never reads it.
   */
  cellsPerRow: number
  /**
   * Which rung of the tile-size ladder a wall is drawn at — `Ctrl+=` and `Ctrl+-`
   * walk it, `Ctrl+0` returns to the middle. It is a *step* rather than a size, so
   * the sizes are the ladder's and not a free scale, exactly as a PDF display's
   * magnifications are; the grid animates toward the rung rather than jumping to
   * it. Per pane, like the sort, and read only by the wall.
   */
  thumbStep: number
  /**
   * Whether the move that just happened should be shown as a quick scroll
   * rather than a jump. Only a page or an end-to-end jump asks for it — a
   * one-row move must stay instant, or holding an arrow key would animate
   * every step and lag behind the key. Reset once the pane has applied it.
   */
  animateScroll: boolean
  searchActive: boolean
  searchQuery: string
  selected: Set<string>
  loading: boolean
  /**
   * The stage an ssh target's relay is at while the pane waits for its first
   * listing — "contacting", "installing", "starting", "verifying" — and how far
   * through the connect it sits, 0..1. Null for a local or root target (root is
   * launched locally and comes up at once), or once the first listing has come
   * back. Both panes report the same connect, which App draws as one bar across
   * the pane row rather than twice over.
   */
  connectPhase: string | null
  connectValue: number | null
  /**
   * The connection's own failure, while it stands: the privileged relay's
   * authorisation was dismissed, so nothing is retried and asking again is the
   * user's gesture (`Ctrl+R`, or the notice's `Try again`). Kept apart from
   * `error` because it is not this pane's mistake and must not be replaced by the
   * next one — it outranks the pane's notice while it lasts, and clears when a
   * connect is attempted or comes back.
   */
  connectError: string | null
  error: string | null
  /**
   * The remote file a pane is fetching so the system can open a copy of it, and
   * how much has arrived. The row it names draws the same hairline the playing
   * row draws — the wait is answered where the eye already is, not in a dialog.
   * Null when nothing is being opened, and for a local open, which has no wait.
   */
  opening: { run: number; path: string; loaded: number; total: number } | null
  /**
   * A remote file being copied here for a *preview* — a PDF or a model, whose
   * local reader needs real bytes — and how much has arrived. It draws the same
   * row hairline an open copy does; null when no such copy is running.
   */
  copying: { path: string; loaded: number; total: number } | null
  /**
   * What a folder's contents add up to, by path, for the folders the user asked
   * about with Space. Only a folder the gesture was made on is here: walking a
   * tree is a question worth asking, not one to ask about every row, so the
   * listing never sizes anything on its own.
   */
  dirSizes: Map<string, number>
  /** Folders whose walk is still running, so Space can ask again for no one. */
  sizing: Set<string>
  /**
   * Folders whose walk has been running long enough to be worth a bar — about
   * a third of a second. A folder of a few files is walked faster than the eye
   * can catch, and a bar that flicked in and out for it would say only that
   * something happened, not that anything was still happening; below the delay
   * the walk is simply too quick to be worth mentioning. Kept apart from
   * `sizing`, which is the walk itself and starts at once.
   */
  sizeSlow: Set<string>
  /**
   * Folders whose displayed size is stale: a recalculation is queued behind
   * `SIZE_WALK_LIMIT` but has not started, so the number on the row is the
   * previous answer. The row draws it dimmed rather than letting an old total
   * pass for a fresh one while the walk waits for its turn; it is dropped the
   * moment the walk starts, at which point the running total takes the column.
   */
  sizeStale: Set<string>
  /**
   * Path of the entry currently being renamed in place, or null. The row list
   * keys off this to swap the name cell for an input; it is null whenever the
   * pane is not editing.
   */
  renaming: string | null
  /**
   * Path of the symlink whose target is being edited in place, or null. Like
   * `renaming`, the row keys off this to swap the `→ target` span for an input;
   * it is null whenever the pane is not editing.
   */
  relinking: string | null
  /**
   * Paths a refresh just found new or changed. Membership alone drives the
   * row's transient highlight, and the set is emptied shortly after each batch
   * (and on navigation) so a later change replays the animation.
   */
  fresh: Set<string>
  /**
   * How full the filesystem holding this directory is, as the listing carried
   * it. The pane title bar draws it, and it arrives with the rows rather than as
   * a request of its own (see `DirListing.disk`).
   */
  disk: DiskUsage | null
  /**
   * What git thinks of this directory, when it is inside a work tree: the
   * changed entries and the folders holding them, both keyed by absolute path so
   * a row's own path is the whole of the lookup. Null outside a repository, and
   * null on a machine with no git to ask — the same nothing, drawn the same way.
   *
   * Replaced whole on every read and never edited, which is why it is held raw:
   * the mark a row shows is decided by the object the pane was handed, not by
   * anything reactive inside it.
   */
  git: GitView | null
}

/**
 * What a transfer reports when it is over: whether it completed (a stopped or
 * failed one did not), the directory a copy or move landed in, and how many of
 * its entries were left alone at a collision (`skipped`) or failed.
 */
export interface TransferOutcome {
  ok: boolean
  destination: string | null
  failed: number
  skipped: number
}

export interface PaneController {
  /**
   * The connection this pane lives on. Two panes of one workspace can be on
   * different hosts, so nothing may read the workspace's target and assume it is
   * the pane's: the filesystem, git, the shell's cwd sync and the media previews
   * all ask here.
   */
  readonly api: TargetApi
  readonly state: PaneState
  init(): Promise<void>
  navigateTo(dir: string, focusPath?: string): Promise<void>
  refresh(focusPath?: string): Promise<void>
  /**
   * The connection dropped and came back. The relay forgot this connection's
   * watchers when it went, and the directory may have changed meanwhile, so the
   * watch bookkeeping is forgotten and the listing re-read — which re-registers
   * the watchers as a side effect.
   */
  reconnect(): Promise<void>
  goUp(): Promise<void>
  moveCursor(delta: number): void
  movePage(direction: 1 | -1): void
  moveTo(index: number): void
  /**
   * Open the row under the cursor. `force` is Shift+Enter's: a file is handed to
   * the system default application even where the app would handle it itself (a
   * displayed image or video, an enterable archive, a runnable file). Folders and
   * the `..` row are unaffected — there is no "default application" to force.
   */
  activate(force?: boolean): Promise<void>
  current(): PaneEntry | undefined
  /**
   * `sortBySize` is Shift+Space's, on the `..` row: after starting the walks,
   * order the listing by size descending. The order is the gesture's rather than
   * the pane's — leaving the directory puts back the sort it found.
   */
  sizeDirectory(sortBySize?: boolean): boolean
  /** Re-order the listing by a column, cycling the direction of the one in use. */
  sortBy(key: SortKey): void
  /** Move a column to a gap in the header order, for a dragged header. */
  moveColumn(from: SortKey, toIndex: number): void
  /** Toggle the pane's column edit mode — the header's icon, or Alt+E. */
  toggleColumnEdit(): void
  /** How the pane's own rows are drawn — the detail listing or a thumbnail wall. */
  setViewMode(mode: ViewMode): void
  /** Cycle the pane's view — Alt+T, and the title bar's own button. */
  toggleViewMode(): void
  /** One rung up or down the wall's tile-size ladder (Ctrl+= / Ctrl+-). */
  stepTileScale(delta: 1 | -1): void
  /** A picked rung of the wall's tile-size ladder, held to its ends. */
  setTileScale(step: number): void
  /** Back to the size a wall is drawn at by default (Ctrl+0). */
  resetTileScale(): void
  /**
   * Switch the pane between its own directory and the quick cd list (Alt+C).
   * Entering replaces the rows with the bookmarks; leaving restores the listing
   * the pane was showing, untouched.
   */
  toggleQuickCd(): void
  /**
   * Put a quick cd bookmark in a gap of the list as drawn — the index the row
   * has in `state.entries`, which is what the pane measured while dragging. The
   * drop is between two *visible* rows, and the list may be filtered, so the
   * bookmark lands beside the row it was dropped at rather than at an absolute
   * place among the bookmarks the filter is hiding. A gap beside the dragged row
   * itself changes nothing.
   */
  moveQuickCdRow(dir: string, gapIndex: number): void
  /**
   * Replace the pane's rows with a Find file search's results, streaming them in
   * as the host finds them. The search runs where the tree is — main for a local
   * pane, the relay for a remote one — so this is one request, not a listing per
   * directory. A search already running is abandoned, and a quick cd list gives
   * the listing back first.
   */
  startFind(options: FindOptions): void
  /** Ask the running search to stop where it is; what it found stays. */
  stopFind(): void
  /** Leave the results and give the listing back exactly as it was. */
  leaveFind(): void
  /** Re-run the search the results came from, from its own start directory. */
  restartFind(): void
  /**
   * Replace the pane's rows with the work tree's changed entries, every one of
   * them marked: the commit gesture's selection is made there, with the listing's
   * own marks, before the message dialog is asked for. A clean work tree, or a
   * pane outside one, is said in the pane's notice rather than entering an empty
   * list.
   */
  beginCommit(): void
  /** Leave the commit list and give the listing back exactly as it was. */
  leaveCommit(): void
  /**
   * The commit list's marked entries, by absolute path, or null while the mode is
   * off. Marks only — the list is a staging set, not a cursor selection, so an
   * unmarked list asks for no commit rather than silently taking the cursor row.
   */
  commitTargets(): CommitEntry[] | null
  /** Swap one column's type, rebuilding the listing when it was the sorted one. */
  setColumnType(index: number, key: SortKey): void
  /**
   * Insert a column of the first type not already shown, into a gap in the
   * header. Answers the index it landed at, so the caller can open the new
   * column's picker, or null when every type is already shown.
   */
  addColumn(gapIndex: number): number | null
  /** Drop one column; the sort falls back to another when it was the sorted one. */
  removeColumn(index: number): void
  /** Move the column editor's keyboard focus by `delta` columns, clamped. */
  focusColumn(delta: number): void
  /** Put the column editor's keyboard focus on the first or last column. */
  focusColumnEdge(edge: 'start' | 'end'): void
  /** Put the column editor's keyboard focus on one column, for a click. */
  setColumnFocus(index: number): void
  /** Re-order the focused column one place left or right. */
  moveFocusedColumn(delta: number): void
  /** Drop the focused column — never the name column. */
  removeFocusedColumn(): void
  isSelected(entry: PaneEntry): boolean
  selectedCount(): number
  /**
   * The total size of the marked entries, and whether that total is only a lower
   * bound — a marked folder whose contents no walk has counted yet.
   */
  selectedSize(): { bytes: number; partial: boolean }
  setSelected(path: string, value: boolean): void
  toggleSelection(): void
  toggleSelectAll(): void
  /**
   * Mark or unmark every entry whose name matches a shell-pattern mask — the
   * commander's `+` and `-`. `filesOnly` leaves folders alone (the `*` key's
   * rule), and `caseSensitive` is the dialog's own answer, since a Linux
   * filesystem's names are case-sensitive until the user says otherwise.
   */
  selectByMask(
    mask: string,
    select: boolean,
    options: { filesOnly: boolean; caseSensitive: boolean }
  ): void
  clearSelection(): void
  selectionTargets(): PaneEntry[]
  deletionTargets(): PaneEntry[]
  copyEntries(destination: string, transferId?: string, into?: PaneController): Promise<TransferOutcome>
  moveEntries(destination: string, transferId?: string, into?: PaneController): Promise<TransferOutcome>
  createDirectory(name: string): Promise<string | null>
  deleteEntries(transferId?: string): Promise<TransferOutcome>
  /**
   * Refuse the gesture when what it would act on is a path git reports as deleted
   * and the directory does not hold. `scope` is `'cursor'` for the gestures that
   * take the row under the cursor (Enter, the openers, rename, link-edit) and
   * `'marks'` for the transfers and Compress, which take the marks when there are
   * any and the cursor otherwise — a marked set holding a deleted row is refused
   * whole rather than losing it silently. Answers whether it refused, so a key
   * handler can say so and stop. The commit list is exempt.
   */
  refuseDeleted(scope?: 'cursor' | 'marks'): boolean
  /**
   * Put the row under the cursor back as git has it — the one gesture a deleted
   * row carries, and only on this machine (the relay has no restore op). Answers
   * whether anything was written.
   */
  restoreDeleted(): Promise<boolean>
  openSearch(): void
  updateSearch(query: string): boolean
  closeSearch(): void
  /**
   * Replace the dialog's own entry filter, or clear it with null. A folder and
   * the ".." row survive every such filter — a type filter is about the files a
   * folder holds, never about being unable to walk through its folders — and the
   * incremental search narrows the filtered rows on top. The picker is the one
   * caller: the portal request's glob filter is a filter of its own rather than
   * the user's search.
   */
  setRowFilter(filter: ((row: PaneEntry) => boolean) | null): void
  beginRename(): void
  cancelRename(): void
  commitRename(name: string): Promise<void>
  beginRelink(): void
  cancelRelink(): void
  commitRelink(target: string): Promise<void>
  beginSelfChange(): void
  endSelfChange(): void
}

const PARENT_LABEL = '..'

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * The order of two entries under one column, ascending, before the direction is
 * applied: names through the listing's own collator, sizes numerically, and
 * times earliest first. A folder's size is not something a listing carries, so it
 * is read from `sizes` — the totals `Space` has walked (`dirSizes`) — and falls
 * back to the folder's own metadata size for one the user never asked about.
 * That fallback is what keeps the column honest: the blank a folder shows until
 * it is walked means "not asked", not zero, and a walk is what replaces it with a
 * total the ordering then respects.
 *
 * The mode sorts numerically, as the row draws it: the bits read low to high, so
 * a runnable file follows a plain one, matching the order the column shows. The
 * two mode columns are one question — the bits — so they order alike whichever
 * way they are drawn.
 *
 * The owner and the group sort as the names they are, through the listing's
 * collator, so `alice` comes before `bob` rather than wherever their ids happen to
 * fall. A row with no name to offer — an entry inside an archive — orders as the
 * empty string and collects at the top, as its column draws it.
 *
 * The times and the numbers — the access and change times, the link count — sort
 * as numbers. A row the source cannot answer for (an archive's access time, a
 * bookmark's link count) sorts as zero, which is what its column draws as
 * nothing: the oldest instant, the smallest count.
 */
function compareByKey(a: DirEntry, b: DirEntry, key: SortKey, sizes: Map<string, number>): number {
  switch (key) {
    case 'size':
      return sizeFor(a, sizes) - sizeFor(b, sizes)
    case 'modified':
      return a.mtimeMs - b.mtimeMs
    case 'accessed':
      return (a.atimeMs ?? 0) - (b.atimeMs ?? 0)
    case 'changed':
      return (a.ctimeMs ?? 0) - (b.ctimeMs ?? 0)
    case 'owner':
      return collator.compare(a.owner ?? '', b.owner ?? '')
    case 'group':
      return collator.compare(a.group ?? '', b.group ?? '')
    case 'mode':
    case 'modeNumeric':
      return a.mode - b.mode
    case 'links':
      return (a.links ?? 0) - (b.links ?? 0)
    default:
      return collator.compare(a.name, b.name)
  }
}

/**
 * The number a row's size column orders it by. A file's size is its own metadata;
 * a folder's is whatever `Space` walked it to, when it has been walked, and its
 * metadata size otherwise — the same choice the row itself makes, so the order
 * and the column can never disagree about a folder.
 */
function sizeFor(entry: DirEntry, sizes: Map<string, number>): number {
  if (entry.kind === 'directory') {
    const walked = sizes.get(entry.path)
    if (walked !== undefined) return walked
  }
  return entry.size
}

/**
 * The listing's order. Folders keep their place in front — a directory is not a
 * row among files, it is where they live — and within the two groups the chosen
 * column decides, in the chosen direction. The name is always the tie-break,
 * ascending: entries a column cannot tell apart (two files of one size) keep a
 * stable, alphabetical order rather than whatever order the read returned. When
 * the column *is* the name, that tie-break is the comparison itself.
 */
function sortEntries(
  entries: DirEntry[],
  key: SortKey,
  direction: SortDirection,
  sizes: Map<string, number>
): DirEntry[] {
  const flip = direction === 'desc' ? -1 : 1
  return [...entries].sort((a, b) => {
    const aDir = a.kind === 'directory'
    const bDir = b.kind === 'directory'
    if (aDir !== bDir) return aDir ? -1 : 1

    const byKey = compareByKey(a, b, key, sizes)
    if (byKey !== 0) return byKey * flip
    return collator.compare(a.name, b.name)
  })
}

/**
 * The rows for a set of entries: sorted, with the ".." row in front when there
 * is somewhere to go. The entries handed in are already the ones the pane shows,
 * so the hide filter has been applied by the caller. The ".." row is prepended
 * rather than sorted in, so no chosen column — a size, a time — can move the way
 * up out of first place. `sizes` is the pane's walked folder totals, so a size
 * sort can order a sized folder by what its row actually shows.
 */
function toRows(
  entries: DirEntry[],
  parent: string | null,
  key: SortKey,
  direction: SortDirection,
  sizes: Map<string, number>
): PaneEntry[] {
  const sorted = sortEntries(entries, key, direction, sizes)
  if (!parent) return sorted

  const parentRow: PaneEntry = {
    name: PARENT_LABEL,
    path: parent,
    kind: 'directory',
    isSymlink: false,
    symlinkTarget: null,
    size: 0,
    mtimeMs: 0,
    atimeMs: null,
    ctimeMs: null,
    links: null,
    mode: 0,
    owner: null,
    group: null,
    isParent: true
  }

  return [parentRow, ...sorted]
}

function countRealRows(rows: PaneEntry[]): number {
  return rows.reduce((count, row) => (row.isParent ? count : count + 1), 0)
}

function firstMatchIndex(rows: PaneEntry[]): number {
  const index = rows.findIndex((row) => !row.isParent)
  return index >= 0 ? index : 0
}

/**
 * Whether two hidden-name sets say the same thing. A refresh replaces the set
 * whole, so identity says nothing about a change; the mode's coverage is what
 * the view animates on, and only a real difference is one.
 */
function sameNames(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const name of a) if (!b.has(name)) return false
  return true
}

/**
 * One animation cycle (see flash.css). A row whose change is a one-off sweeps
 * exactly once; a row that keeps changing has this timer re-armed by every
 * refresh, so it stays highlighted — and keeps sweeping — until a full cycle
 * passes with no further change.
 */
const FLASH_MS = 1600

/**
 * A refresh reporting more changes than this is a bulk operation (a large copy,
 * a checkout, a `git switch`) — hundreds of simultaneous animations would jank
 * the list to say nothing useful, so such a batch is not highlighted at all.
 */
const FLASH_MAX = 150

/**
 * How long a pane keeps ignoring changes after a user-initiated one ends. The
 * directory watcher debounces for up to 750ms, so its notification for the same
 * write arrives after the operation's own re-list; this tail keeps that
 * follow-up from re-announcing what the user just caused. A change made by
 * another program after the tail still sweeps.
 */
const QUIET_TAIL_MS = 1000

/**
 * How long a walk must run before its row shows a bar. A folder of a few files
 * is walked in a millisecond or two, and a bar for it would flick in and out
 * faster than it could be read; waiting 300ms means the bar only ever appears
 * over a walk that is really taking a while.
 */
const SIZE_BAR_DELAY_MS = 300

/**
 * How long a per-file bar stays after its copy is done. The bar is there from
 * the first moment, but a small file over a fast link can finish in a few
 * frames; a minimum keeps the gesture's answer visible instead of blinking.
 */
const FILE_BAR_MIN_MS = 350

/**
 * How many folder walks may run at once, for the whole app. Each walk keeps a
 * batch of stats in flight (see `SIZE_STAT_BATCH` in main), so two is already
 * enough to saturate the fs thread pool; more would only queue behind it while
 * costing memory, progress messages and — on a mechanical disk — the locality
 * of walking one tree at a time. Two also fills the rows in an order that can be
 * read, instead of every row crawling at once.
 */
const SIZE_WALK_LIMIT = 2

/** Walks waiting for one of the `SIZE_WALK_LIMIT` slots, oldest first. */
const sizeWalkQueue: Array<() => void> = []
let sizeWalksRunning = 0

/**
 * Start queued walks while there is room. A job whose pane has moved on by the
 * time it starts returns at once, so a queue left behind by a navigation drains
 * without doing work whose answer no row could show.
 */
function pumpSizeWalks(): void {
  while (sizeWalksRunning < SIZE_WALK_LIMIT && sizeWalkQueue.length > 0) {
    const job = sizeWalkQueue.shift()
    if (!job) break
    sizeWalksRunning += 1
    job()
  }
}

/** Hold a walk until a slot is free, keeping the limit shared by both panes. */
function queueSizeWalk(job: () => Promise<void>): void {
  sizeWalkQueue.push(() => {
    void job().finally(() => {
      sizeWalksRunning -= 1
      pumpSizeWalks()
    })
  })
  pumpSizeWalks()
}

/**
 * Bumped when Escape stops every walk in the app. A queued job carries the epoch
 * it was asked under, so a queue that was still waiting is dropped whole instead
 * of waking later for a listing whose walk has been taken back.
 */
let sizeEpoch = 0

/** What each live pane does when the walks are stopped, one entry per controller. */
const sizeStops = new Set<() => void>()

/**
 * Stop every folder walk in the app — the ones running and everything queued
 * behind them — the way Escape takes back any other gesture. Main is told so a
 * tree it is still traversing gives up at its next batch, and every pane clears
 * the marks it was showing (restoring the size it had before the walk, if any).
 * Answers whether there was anything to stop.
 */
export function stopAllSizeWalks(): boolean {
  if (sizeWalkQueue.length === 0 && sizeWalksRunning === 0) return false

  sizeWalkQueue.length = 0
  sizeEpoch += 1
  window.mc.fs.cancelDirSize()
  for (const stop of sizeStops) stop()
  return true
}

/**
 * Which entries a re-list found new or altered, by path. "Altered" is a changed
 * size, mtime or kind, which is exactly what the row's metadata columns show, so
 * a rewritten file is highlighted for the same reason a fresh one is.
 */
function diffEntries(before: PaneEntry[], after: PaneEntry[]): Set<string> {
  const seen = new Map<string, PaneEntry>()
  for (const row of before) seen.set(row.path, row)

  const changed = new Set<string>()
  for (const row of after) {
    // A deleted path's row is not an entry that arrived: it is the one that left,
    // still on screen because git still has to be told about it. There are no
    // bytes behind it to have changed, so it takes no sweep.
    if (row.isParent || row.absent) continue
    const old = seen.get(row.path)
    if (!old || old.size !== row.size || old.mtimeMs !== row.mtimeMs || old.kind !== row.kind) {
      changed.add(row.path)
    }
  }
  return changed
}

/**
 * Where the cursor lands after a re-list: the row it was on when that row is
 * still there, and otherwise the row closest *before* where it was — an entry
 * that left the directory must not throw the cursor to the top of the listing.
 *
 * Both listings handed in are the *visible* ones (`filteredRows`), so a filter
 * is respected: the walk reads the order the user was looking at, and a row the
 * filter is hiding can never become the anchor. `focusPath` wins when it names a
 * row, since the caller knows the entry under the cursor was renamed to it (an
 * in-place rename, a move to a name in the same directory, a fresh folder). Only
 * when nothing before the departed entry survives does the cursor fall forward.
 *
 * This is the one rule for a vanished cursor, so `F8` needs no walk of its own:
 * the rows it deleted are absent from the listing handed back in — or, in a
 * repository, still there as the deletion's own struck-through row, which is
 * where the cursor stays.
 */
function resolveAnchor(
  rows: PaneEntry[],
  before: PaneEntry[],
  previous: PaneEntry | undefined,
  focusPath: string | undefined
): PaneEntry | undefined {
  if (focusPath) {
    const focused = rows.find((row) => row.path === focusPath)
    if (focused) return focused
  }
  if (!previous) return undefined

  const present = new Set(rows.map((row) => row.path))
  if (present.has(previous.path)) return previous

  // The departed entry's place in the listing it left, so "closest before" is
  // read from the order the user was looking at rather than from a re-sort.
  const from = before.findIndex((row) => row.path === previous.path)
  if (from < 0) return previous

  for (let i = from - 1; i >= 0; i -= 1) {
    const row = before[i]
    if (row && present.has(row.path)) return row
  }
  for (let i = from + 1; i < before.length; i += 1) {
    const row = before[i]
    if (row && present.has(row.path)) return row
  }
  return previous
}

export interface PaneOptions {
  /**
   * The target's API: the filesystem, git and events of wherever this pane
   * lives. Local wraps main's bridge; root and ssh wrap the relay, so a pane
   * reads a remote directory exactly as it reads a local one.
   */
  api: TargetApi
  /**
   * Run a file the user asked to run. The pane decides *when* — Enter on a file
   * it can run (`lib/executable.ts`) — and hands the entry to whoever owns the
   * shell. `true` means it ran; a string is the reason it did not, in the pane's
   * own words (a target the shell is not on, or a shell that was busy), which the
   * pane shows as its notice.
   */
  run(entry: PaneEntry): Promise<boolean | string>
  /**
   * One operation of an ssh target's first connect, as the pane goes through it
   * — opening the channel, the relay's own steps, and the home directory read
   * before the first listing. Both panes report the same connect into the
   * workspace's log, which draws it once (see `useWorkspace`); a local or root
   * target never reports, because it has no wait worth showing.
   */
  noteConnectStep?: (phase: string) => void
}

export function useDirectory(side: PanelSide, options: PaneOptions): PaneController {
  const api = options.api
  const state = reactive<PaneState>({
    side,
    path: '',
    parent: null,
    hideNames: new Set<string>(),
    allEntries: [],
    hideTick: 0,
    allRows: [],
    entries: [],
    itemCount: 0,
    cursor: 0,
    pageRows: 10,
    scrollAlign: 'nearest',
    sortKey: 'name',
    sortDir: 'asc',
    quickCd: false,
    find: null,
    commit: null,
    columnOrder: ['name', 'size', 'modified'],
    columnEdit: false,
    columnFocus: 0,
    viewMode: 'details',
    cellsPerRow: 1,
    thumbStep: THUMB_SCALE_DEFAULT_STEP,
    animateScroll: false,
    searchActive: false,
    searchQuery: '',
    selected: new Set<string>(),
    loading: false,
    connectPhase: null,
    connectValue: null,
    connectError: null,
    error: null,
    opening: null,
    copying: null,
    renaming: null,
    relinking: null,
    fresh: new Set<string>(),
    disk: null,
    git: null,
    dirSizes: new Map<string, number>(),
    sizing: new Set<string>(),
    sizeSlow: new Set<string>(),
    sizeStale: new Set<string>()
  })

  function current(): PaneEntry | undefined {
    return state.entries[state.cursor]
  }

  /**
   * A preview copy of a PDF or a model is a transfer too: main reports its bytes
   * under the row being previewed, so the wait is drawn where the eye already is
   * rather than only as a spinner in the footer. The copy may be one another
   * pane asked for (a display reads through the asking pane's API), so this
   * listens for its target's events and matches the cursor's own media.
   */
  let copyingAt = 0
  const stopPreviewProgress = window.mc.remote.onEvent((event) => {
    if (event.targetId !== api.target.id) return
    const target = previewTargetFor(current())
    if (target === null) return

    if (event.type === 'preview:progress') {
      if (event.path !== target.path) return
      const loaded = typeof event.loaded === 'number' ? event.loaded : 0
      const total = typeof event.total === 'number' ? event.total : target.size
      if (!state.copying || state.copying.path !== target.path) copyingAt = performance.now()
      state.copying = { path: target.path, loaded, total: total > 0 ? total : target.size }
      return
    }

    const copied = state.copying
    if (event.type !== 'preview:done' || !copied || event.path !== copied.path) return
    const path = copied.path
    const left = FILE_BAR_MIN_MS - (performance.now() - copyingAt)
    if (left > 0) {
      window.setTimeout(() => {
        if (state.copying?.path === path) state.copying = null
      }, left)
    } else {
      state.copying = null
    }
  })
  onScopeDispose(stopPreviewProgress)

  /** Whether the pane is showing a place inside an archive rather than a directory. */
  function inArchive(): boolean {
    return isArchivePath(state.path)
  }

  /**
   * Refuse a change the archive backend does not make yet with the pane's own
   * notice, rather than letting a gesture reach main with a path it cannot
   * resolve. Returns whether it refused.
   */
  function refuseInArchive(): boolean {
    if (!inArchive()) return false
    state.error = 'Not supported inside an archive yet'
    return true
  }

  /**
   * The deleted paths the rows last carried, as one key: how a status read that
   * changed which paths are deletions is told from one that changed only a
   * modification — only the former needs the rows rebuilt.
   */
  let ghostKeySeen = ''

  /**
   * Whether a status read that landed while a mode was showing left the rows
   * behind it out of date. Leaving the mode then rebuilds the listing rather than
   * giving back a snapshot that still shows a committed deletion.
   */
  let ghostsStale = false

  /**
   * Rebuild the listing's rows when a status read changed which paths are ghosts.
   * The marks, filter and cursor are kept as they are; only the deletions that
   * arrived or left move the rows. A status read for a work tree that changed
   * nothing about a deletion is not a reason to rebuild a 10,000-row listing.
   */
  function syncGhostRows(): void {
    const key = ghostPathsNow()
      .map((ghost) => ghost.path)
      .join('\n')
    if (key === ghostKeySeen) return

    if (state.quickCd || state.find !== null || state.commit !== null) {
      ghostsStale = true
      return
    }

    rebuildGhostRows()
  }

  /** Re-derive the listing's rows in place, its cursor settled as a re-list would. */
  function rebuildGhostRows(): void {
    ghostsStale = false
    const before = state.entries
    const previous = current()
    state.allRows = buildRows()
    applyFilter(resolveAnchor(filteredRows(), before, previous, undefined))
    pruneSelection()
  }

  /**
   * The rows for the directory in hand, with the hide mode applied: the entries
   * whose names the folder's `.mchide` file lists are left out while the mode is
   * on. Built from `allEntries` rather than from a fresh read, so switching the
   * mode costs a filter and nothing else.
   *
   * The rows also include whatever git reports as deleted under this directory
   * and the listing no longer holds (`deletedPaths`). A deletion leaves no entry
   * of its own — the directory is what a listing lists — so the status is the only
   * source for it; those rows are marked `absent`, drawn struck through, and are
   * the ones the row menu can restore. They are derived, never stored: the next
   * status read takes them away the moment the deletion is committed or restored.
   */
  function buildRows(): PaneEntry[] {
    const names = state.hideNames
    const entries =
      hideMode.value && names.size > 0
        ? state.allEntries.filter((entry) => !names.has(entry.name))
        : state.allEntries
    const ghosts = ghostPathsNow()
    ghostKeySeen = ghosts.map((ghost) => ghost.path).join('\n')
    return toRows(
      [...entries, ...ghosts.map(ghostRow)],
      state.parent,
      state.sortKey,
      state.sortDir,
      state.dirSizes
    )
  }

  /**
   * The deleted paths of the pane's own directory, as git last reported it. The
   * hide mode covers a name there as it does a listing's row, so a `.mchide` name
   * that was deleted keeps its one answer.
   */
  function ghostPathsNow(): GhostPath[] {
    const view = state.git
    if (view === null || state.path === '') return []
    const present = new Set(state.allEntries.map((entry) => entry.path))
    return deletedPaths(view, state.path, present).filter(
      (ghost) => !(hideMode.value && state.hideNames.has(ghost.name))
    )
  }

  /** A deleted path as a row: no metadata, and `absent` is what every reader asks. */
  function ghostRow(ghost: GhostPath): PaneEntry {
    return {
      name: ghost.name,
      path: ghost.path,
      kind: ghost.directory ? 'directory' : 'file',
      isSymlink: false,
      symlinkTarget: null,
      size: 0,
      mtimeMs: 0,
      atimeMs: null,
      ctimeMs: null,
      links: null,
      mode: 0,
      owner: null,
      group: null,
      absent: true
    }
  }

  /**
   * Rebuild the rows after a change of the sort. Find results are already in
   * hand — there is no directory behind them to read — so they are re-ordered
   * directly, exactly as the listing's own rows are. A search that has not been
   * given an order yet is left in discovery order: there is no sorted column to
   * rebuild by.
   */
  function rebuildRows(): void {
    // The commit list is the work tree's status rather than the directory's
    // entries — there is no listing behind it to rebuild from — but its rows are
    // in hand like find results, so a header click orders them directly.
    if (state.commit !== null) {
      state.allRows = sortEntries(state.allRows, state.sortKey, state.sortDir, state.dirSizes)
      return
    }
    if (state.find !== null) {
      if (state.find.ordered) {
        state.allRows = sortEntries(state.allRows, state.sortKey, state.sortDir, state.dirSizes)
      }
      return
    }
    state.allRows = buildRows()
  }

  /**
   * Drop marks for rows that are no longer on screen — an entry that left the
   * directory, or one the hide mode is now covering. A mark is a promise about
   * what F5/F6/F8 act on, and an invisible one would make the footer's count
   * disagree with what those keys do. A deleted row is on screen, so its mark
   * stays: it is how the commit gesture is narrowed to that deletion.
   */
  function pruneSelection(): void {
    if (state.selected.size === 0) return
    const visible = new Set(state.allRows.map((row) => row.path))
    for (const path of [...state.selected]) {
      if (!visible.has(path)) state.selected.delete(path)
    }
  }

  /**
   * The mode is one answer for the whole app, so a toggle anywhere — in the other
   * pane, or in a workspace that is not on screen — re-filters this pane's rows
   * too, keeping the cursor on the entry it was on wherever that entry survives.
   */
  watch(hideMode, () => {
    // The rows on screen are a mode's — quick cd, find results or the commit
    // list — and the hide mode is about a directory listing, which is not the
    // one being shown.
    if (state.quickCd || state.find !== null || state.commit !== null) return
    const previous = current()
    state.allRows = buildRows()
    pruneSelection()
    applyFilter(previous)
    // The rows the mode has just covered — or uncovered — are the ones the view
    // shows leaving and arriving; every other change to the listing is quiet.
    state.hideTick += 1
  })

  function clampCursorTo(value: number): number {
    const last = state.entries.length - 1
    if (last < 0) return 0
    return Math.min(Math.max(value, 0), last)
  }

  /**
   * The dialog's own entry filter, or null for none. It is separate from the
   * user's incremental search: the portal request hands the picker file-type
   * filters, and choosing one narrows the listing to the names its globs accept
   * while folders still stay walkable.
   */
  let rowFilter: ((row: PaneEntry) => boolean) | null = null

  /**
   * The rows matching a query, the ".." row always among them: it survives every
   * filter, so it is never hidden by a search. An empty query is no filter at
   * all. Both `filteredRows` and the acceptance test below read this, so what the
   * listing shows and what a keystroke is judged by can never disagree. The
   * dialog's entry filter runs first, with folders left in so a type filter
   * never locks the user out of a folder.
   */
  function matchRows(query: string): PaneEntry[] {
    const predicate = rowFilter
    const rows =
      predicate === null
        ? state.allRows
        : state.allRows.filter(
            (row) => row.isParent || row.kind === 'directory' || predicate(row)
          )
    const needle = query.trim().toLowerCase()
    if (!needle) return rows
    return rows.filter((row) => row.isParent || row.name.toLowerCase().includes(needle))
  }

  /**
   * Whether a query would leave at least one real entry to find. The ".." row
   * does not count: it is present under every filter, so on its own it is a
   * search that found nothing.
   */
  function hasMatches(query: string): boolean {
    return matchRows(query).some((row) => !row.isParent)
  }

  /**
   * The rows the pane actually shows: `allRows` with the active query applied.
   * The listing the cursor reads for its fallback (`resolveAnchor`) is this one,
   * not `allRows`, so a filter cannot strand the cursor on a row it is hiding.
   */
  function filteredRows(): PaneEntry[] {
    return matchRows(state.searchQuery)
  }

  function applyFilter(previous: PaneEntry | undefined = current()): void {
    state.entries = filteredRows()

    state.itemCount = countRealRows(state.entries)

    // With an active query, only a real entry is worth keeping the cursor on:
    // the ".." row survives every filter, so holding it would strand the
    // cursor there instead of landing on the match.
    let preserved = -1
    if (previous && (state.searchQuery.trim() === '' || !previous.isParent)) {
      preserved = state.entries.findIndex((row) => row.path === previous.path)
    }

    state.cursor = preserved >= 0 ? preserved : firstMatchIndex(state.entries)
    state.scrollAlign = 'nearest'
    state.animateScroll = false
  }

  function openSearch(): void {
    if (state.quickCd) return
    if (state.searchActive) return
    state.searchActive = true
    state.searchQuery = ''
    applyFilter()
  }

  /**
   * Apply a keystroke's worth of query. A query that would leave nothing to find
   * is refused outright rather than shown: the listing stays as it was and the
   * caller is told, so the pane can put the last good query back and say why.
   * Returns whether the query was accepted.
   */
  function updateSearch(query: string): boolean {
    if (!state.searchActive) return false
    if (!hasMatches(query)) return false
    state.searchQuery = query
    applyFilter()
    return true
  }

  function closeSearch(): void {
    if (!state.searchActive) return
    state.searchActive = false
    state.searchQuery = ''
    applyFilter()
  }

  function setRowFilter(filter: ((row: PaneEntry) => boolean) | null): void {
    rowFilter = filter
    applyFilter(current())
  }

  /**
   * Start an in-place rename on the entry under the cursor. A filter is closed
   * first so the row stays in the list, and the ".." row is never renamed.
   */
  function beginRename(): void {
    if (state.quickCd) return
    if (state.commit !== null) {
      state.error = 'Leave the commit list to rename'
      return
    }
    if (state.find !== null) {
      state.error = 'Leave the find results to rename in place'
      return
    }
    if (refuseInArchive()) return
    if (refuseDeleted()) return
    const entry = current()
    if (!entry || entry.isParent) return
    if (state.searchActive) closeSearch()
    state.renaming = entry.path
  }

  function cancelRename(): void {
    state.renaming = null
  }

  /**
   * Commit the edited name. The argument is the raw input value — the basename
   * the user typed, not a path. An unchanged or empty name is a no-op, and a
   * failure (collision, permissions) surfaces through the pane's error line
   * while leaving the directory untouched.
   */
  async function commitRename(name: string): Promise<void> {
    if (refuseInArchive()) {
      state.renaming = null
      return
    }
    const source = state.renaming
    state.renaming = null
    if (!source) return

    const next = name.trim()
    if (!next) return
    if (next.includes('/') || next.includes('\\')) {
      state.error = 'EINVAL: A name cannot contain a path separator'
      return
    }
    if (next === '.' || next === '..') {
      state.error = 'EINVAL: Reserved name'
      return
    }

    const target = `${parentDir(source)}/${next}`
    if (target === source) {
      state.error = null
      return
    }

    const result = await api.fs.rename(source, target)
    if (!result.ok) {
      state.error = `${result.error.code}: ${result.error.message}`
      return
    }

    state.error = null
    // Land the cursor on the renamed entry rather than the path it used to
    // have, which no longer exists.
    await navigateTo(state.path, result.data)
  }

  /**
   * Start editing a symlink's target in place (Shift+F4). Gate on `isSymlink`
   * before the kind split: a link to a folder is a `directory` row and a broken
   * link is a `symlink` row, and those are exactly the ones F3/F4 cannot reach.
   * The row needs the listing it stands in, so the modes whose rows came from
   * somewhere else are refused exactly as rename refuses them.
   */
  function beginRelink(): void {
    if (state.quickCd) return
    if (state.commit !== null) {
      state.error = 'Leave the commit list to edit a link'
      return
    }
    if (state.find !== null) {
      state.error = 'Leave the find results to edit a link in place'
      return
    }
    if (refuseInArchive()) return
    if (refuseDeleted()) return
    const entry = current()
    if (!entry || entry.isParent) return
    if (!entry.isSymlink) {
      state.error = `EINVAL: "${entry.name}" is not a symbolic link`
      return
    }
    if (entry.symlinkTarget === null) {
      state.error = 'EACCES: The link target could not be read'
      return
    }
    if (state.searchActive) closeSearch()
    state.relinking = entry.path
  }

  function cancelRelink(): void {
    state.relinking = null
  }

  /**
   * Commit the edited link target. The argument is the text the user typed — the
   * target exactly as it is stored, relative or absolute as they wrote it — not
   * a path to resolve here: a relative target means the link's own folder, and
   * main makes the atomic replacement. Nothing is trimmed; a leading space is a
   * legal part of a target.
   */
  async function commitRelink(target: string): Promise<void> {
    if (refuseInArchive()) {
      state.relinking = null
      return
    }
    const source = state.relinking
    state.relinking = null
    if (!source) return

    if (target === '') {
      state.error = 'EINVAL: A symbolic link needs a target'
      return
    }

    const entry = state.allRows.find((row) => row.path === source)
    if (entry && entry.symlinkTarget === target) {
      state.error = null
      return
    }

    const result = await api.fs.relink(source, target)
    if (!result.ok) {
      state.error = `${result.error.code}: ${result.error.message}`
      return
    }

    state.error = null
    // The entry is the link itself, so its path does not move; the re-list is
    // what makes the `→ target` span — and its red for a broken one — tell the
    // truth, and the self-change keeps it from flashing as if someone else wrote.
    beginSelfChange()
    try {
      await refresh(source)
    } finally {
      endSelfChange()
    }
  }

  /**
   * Auto-refresh: main watches the pane's current directory and pushes a change
   * event whenever its contents change on disk, so a file created or removed by
   * another program (or by a shell command) appears without re-entering the
   * directory. The subscription follows `state.path` — retargeted on navigate
   * and refresh — and is refcounted in main so both panes may watch one
   * directory. Release happens when the pane moves on or the app unmounts.
   */
  let watchedPath: string | null = null

  /**
   * Clears highlighted rows one cycle after the last change. Re-armed by every
   * refresh, which is what keeps a row that is still being written to sweeping
   * instead of settling after its first pass.
   */
  let flashTimer: number | null = null

  /**
   * Nesting depth of user-initiated changes currently in flight. While it is
   * non-zero the pane's listing still updates, and a path that keeps changing —
   * a file the operation is still writing — sweeps; but a path seen only once is
   * that operation's finished result and stays quiet (see `markFresh`). The
   * entries a copy, move or shell command makes are ones the user asked for, and
   * the watcher reports them exactly like an external writer would.
   * `quietUntil` carries that suppression past the end of the operation so the
   * watcher's delayed notification is covered too.
   */
  let selfChanges = 0
  let quietUntil = 0

  /**
   * The paths the previous re-list found changing, and the paths the self-change
   * in flight is sweeping. A file still being written changes on every re-list,
   * so a path in *both* the previous diff and this one is the one on screen now;
   * a file the copy has finished is in neither, and so leaves the sweep. That is
   * what keeps a batch of copied files from pulsing together — only the one being
   * written does. Both are emptied when the operation ends, so its aftermath
   * cannot sweep on a stale recollection.
   */
  let pendingFresh = new Set<string>()
  let liveFresh = new Set<string>()

  function clearFresh(): void {
    if (flashTimer !== null) {
      window.clearTimeout(flashTimer)
      flashTimer = null
    }
    state.fresh.clear()
    pendingFresh = new Set()
    liveFresh = new Set()
  }

  function markFresh(paths: Set<string>): void {
    // A change that lands inside the quiet tail is the watcher's delayed report
    // of the user's own write, not news: it must not sweep, exactly as the
    // operation's own re-list did not.
    if (Date.now() < quietUntil) {
      pendingFresh = new Set()
      return
    }

    let sweep: Set<string>
    if (selfChanges > 0) {
      // While the pane is making a change at the user's request, only a path that
      // was *also* changing on the previous re-list is swept — the file being
      // written now. Whatever the transfer swept a moment ago and is no longer
      // changing leaves the set, so a long copy lights one row, not the pile of
      // files it has already finished.
      sweep = new Set<string>()
      for (const path of paths) if (pendingFresh.has(path)) sweep.add(path)
      pendingFresh = new Set(paths)
      if (sweep.size > FLASH_MAX) sweep = new Set()

      for (const path of liveFresh) if (!sweep.has(path)) state.fresh.delete(path)
      for (const path of sweep) state.fresh.add(path)
      liveFresh = sweep
    } else {
      pendingFresh = new Set()
      // The transfer's leftovers are the flash timer's to clear, not this call's.
      liveFresh = new Set()
      sweep = paths.size > FLASH_MAX ? new Set() : paths
      for (const path of sweep) state.fresh.add(path)
    }

    if (sweep.size === 0) return

    if (flashTimer !== null) window.clearTimeout(flashTimer)
    flashTimer = window.setTimeout(() => {
      flashTimer = null
      state.fresh.clear()
    }, FLASH_MS)
  }

  /**
   * Mark the start of a change this pane is making because the user asked for
   * it — a transfer, or a command typed at the prompt — so its finished result is
   * not swept (the file it is still writing is). Nested calls are counted, so
   * overlapping operations are all covered.
   */
  function beginSelfChange(): void {
    selfChanges += 1
  }

  function endSelfChange(): void {
    if (selfChanges === 0) return
    selfChanges -= 1
    if (selfChanges === 0) {
      quietUntil = Date.now() + QUIET_TAIL_MS
      pendingFresh = new Set()
      // The operation is over, so nothing it was writing is still changing: take
      // the last file out of the sweep rather than let it pulse on after the
      // transfer has left the dialog.
      for (const path of liveFresh) state.fresh.delete(path)
      liveFresh = new Set()
    }
  }

  function unwatchCurrent(): void {
    if (watchedPath === null) return
    const dir = watchedPath
    watchedPath = null
    void api.fs.unwatch(dir)
  }

  function watchCurrent(): void {
    if (state.path === watchedPath) return
    unwatchCurrent()
    // An archive has no inotify watcher: nothing is watched while the pane is
    // inside one, and a re-list happens on demand (or on the next navigation).
    if (!state.path || inArchive()) return
    watchedPath = state.path
    void api.fs.watch(state.path)
  }

  /**
   * What git thinks of a directory is read *with* the listing rather than after
   * it: main and the relay answer `fs:list` with the work tree's status in it
   * (`DirListing.git`), because a remote pane would otherwise spend a second
   * round trip before its marks appeared a frame behind its rows. This applies
   * that answer — and the `git:changed` path re-reads through `loadGit` below.
   *
   * Reads are sequenced rather than merely awaited: a pane navigated twice in
   * quick succession would otherwise let the first answer, for a directory it
   * has already left, land last and mark the wrong rows.
   */
  let gitSeq = 0

  /**
   * The work tree the pane is inside, as the last read reported it, whether or
   * not it had anything to say. Kept apart from `state.git` because it is also
   * what decides whether a change notification is this pane's news, and a
   * repository with nothing changed has no mark to hold it.
   */
  let gitRoot: string | null = null

  function applyGit(status: GitStatus | null | undefined): void {
    if (!status) {
      gitRoot = null
      state.git = null
      return
    }
    gitRoot = status.root
    state.git = markRaw(buildGitView(status))
  }

  /**
   * Take the work-tree status a listing brought. It is applied straight away when
   * it came with the rows; when the read missed the listing's budget — a work
   * tree big enough that a status read is not quick — it is asked for on its own
   * instead, and the marks arrive a moment after the rows as they always did.
   */
  function takeListingGit(status: GitStatus | null | undefined, pending: boolean | undefined): void {
    applyGit(status ?? null)
    if (pending === true) {
      void loadGit()
      return
    }
    watchCurrentRepo()
  }

  /**
   * A re-read asked for by the work tree itself — a stage, a commit, a checkout,
   * or a write anywhere in it — where there is no listing to carry the answer.
   * The state is applied through the same door as a listing's, so the marks, the
   * folder roll-ups and the watcher cannot disagree between the two paths.
   */
  async function loadGit(): Promise<void> {
    // Git has nothing to say about what an archive holds, and the location is not
    // a directory git could be asked about — so inside an archive the pane shows
    // no marks and holds no work-tree watcher, which is the same nothing a
    // folder outside a repository draws.
    if (inArchive()) {
      gitRoot = null
      state.git = null
      unwatchRepo()
      return
    }

    const mine = ++gitSeq
    const result = await api.git.status(state.path)
    if (mine !== gitSeq) return

    applyGit(result.ok ? result.data : null)
    watchCurrentRepo()
    // A deletion that was committed, restored or made from a terminal moves the
    // rows and not only the dots: the listing's ghosts are re-derived here, and
    // only when the set of them actually changed.
    syncGhostRows()
  }

  /**
   * One watcher per work tree rather than per directory. The pane re-targets it
   * only when it moves to a different repository, so walking between the folders
   * of one does not close and reopen main's watchers on `.git` at every step.
   */
  let watchedRepo: string | null = null

  function unwatchRepo(): void {
    if (watchedRepo === null) return
    const root = watchedRepo
    watchedRepo = null
    void api.git.unwatch(root)
  }

  function watchCurrentRepo(): void {
    const next = gitRoot
    if (next === watchedRepo) return

    const previous = watchedRepo
    watchedRepo = next
    if (previous !== null) void api.git.unwatch(previous)
    if (next !== null) void api.git.watch(next)
  }

  /**
   * A stage, a commit, a checkout — or an ordinary write to any directory of the
   * work tree the app is already watching, which main reports here as well, so a
   * file saved in one pane's folder marks its neighbour's row too.
   *
   * Only the status is re-read: a `.git` write is not a change to what a
   * directory holds, so there is no listing to take again.
   */
  const stopGitWatching = api.git.onChanged((event) => {
    if (event.root === gitRoot) void loadGit()
  })

  const stopWatching = api.fs.onChanged((event) => {
    if (event.path === state.path) void refresh()
  })

  /**
   * A walk's running total. Only a folder this pane is sizing is taken: another
   * pane may be walking a folder of its own, and a report for one this pane has
   * left behind must not appear in rows it is no longer showing.
   */
  const stopDirSizeProgress = api.fs.onDirSizeProgress((event) => {
    if (!state.sizing.has(event.path)) return
    state.dirSizes.set(event.path, event.bytes)
    scheduleSizeSort()
  })

  /**
   * A search belongs to the pane that asked for it, keyed by its id: the window
   * hears every search's batches and this pane takes only its own. A batch that
   * lands after the mode was left, or after another search replaced it, is not
   * one this pane has rows for.
   */
  const stopFindHits = api.fs.onFindHits((event) => {
    if (state.find === null || state.find.id !== event.id) return
    appendFindHits(event.hits)
  })

  /**
   * Where the walk is, from the host's own counters: what makes a search's wait
   * readable while it has no total to divide by. Like a batch, a report is this
   * pane's only when the id is its own — a second pane may be searching at the
   * same time.
   */
  const stopFindProgress = api.fs.onFindProgress((event) => {
    const find = state.find
    if (find === null || find.id !== event.id) return
    find.dirs = event.dirs
    find.files = event.files
    find.found = Math.max(find.found, event.found)
    find.current = event.current
  })

  onScopeDispose(() => {
    stopWatching()
    stopGitWatching()
    stopDirSizeProgress()
    stopFindHits()
    stopFindProgress()
    if (state.find !== null) api.fs.cancelFind(state.find.id)
    sizeStops.delete(stopSizing)
    unwatchCurrent()
    unwatchRepo()
    clearFresh()
    cancelSizeSort()
    // Whatever walk is still running belongs to a pane that is gone; neither
    // its answer nor its bar timer must touch this state any more.
    sizeRun += 1
  })

  /**
   * Bumped whenever the pane enters another directory, so a size walk started
   * for the one it left cannot land in the new listing's rows. Sizes belong to
   * the listing they were asked from, exactly as marks and the filter do.
   */
  let sizeRun = 0

  /**
   * What a folder's size column showed before the walk in flight overwrote it
   * with a running total. `null` means there was no earlier answer. Stopping the
   * walks puts this back, so Escape never leaves a partial sum looking like a
   * size, nor erases a total the folder already had.
   */
  const sizePrior = new Map<string, number | null>()

  /**
   * Escape's half of the stop: clear the marks, put back what the rows showed
   * before, and bump the run so an in-flight answer is ignored. Registered for
   * the app's `stopAllSizeWalks`, which also tells main to give up.
   */
  const stopSizing = (): void => {
    if (state.sizing.size === 0 && state.sizeSlow.size === 0) return

    for (const path of state.sizing) {
      const prior = sizePrior.get(path)
      if (prior === undefined || prior === null) state.dirSizes.delete(path)
      else state.dirSizes.set(path, prior)
      sizePrior.delete(path)
    }

    state.sizing.clear()
    state.sizeSlow.clear()
    state.sizeStale.clear()
    sizeRun += 1
    scheduleSizeSort()
  }

  sizeStops.add(stopSizing)

  /**
   * A size walk changing the listing's order, live. Sorting by size is a question
   * whose answer keeps arriving — a walk reports a running total once per frame —
   * so the rows are re-ordered as those totals land, not only when the walk ends.
   * The re-order is pinned to the animation frame: every report that lands between
   * two paints is folded into one sort drawn before the next, so the order follows
   * the count-up at the display's rate (about sixty a second) without sorting more
   * than once per frame. The cursor is kept on the entry it was on (`applyFilter`),
   * so the re-order moves rows around the cursor rather than off it — which is
   * what keeps the one-pass `Space` gesture usable.
   */
  let sizeSortFrame: number | null = null

  function scheduleSizeSort(): void {
    if (state.quickCd || state.commit !== null) return
    if (state.sortKey !== 'size') return
    // One sort per frame: a report that lands while one is already due needs no
    // second, since the sort will read every total as it stands.
    if (sizeSortFrame !== null) return

    sizeSortFrame = window.requestAnimationFrame(() => {
      sizeSortFrame = null
      sortBySizeNow()
    })
  }

  function cancelSizeSort(): void {
    if (sizeSortFrame !== null) {
      window.cancelAnimationFrame(sizeSortFrame)
      sizeSortFrame = null
    }
  }

  /** Re-list the rows in size order, keeping the cursor on the entry it was on. */
  function sortBySizeNow(): void {
    if (state.quickCd || state.commit !== null) return
    if (!state.path || state.sortKey !== 'size') return
    const previous = current()
    rebuildRows()
    applyFilter(previous)
  }

  /**
   * The sort a Shift+Space on ".." set aside so leaving the directory can put it
   * back. The gesture's ordering is a question about *this* listing — the folders
   * big to small — not a preference the next directory should inherit, so it is
   * kept apart from `sortKey`/`sortDir` and never written down as the pane's own.
   */
  let sizeSortUndo: { key: SortKey; dir: SortDirection } | null = null

  /** Shift+Space on "..": order by size, largest first, after starting the walks. */
  function sortBySizeDescending(): void {
    // Asking again while the gesture's order already stands must not overwrite
    // what it replaced with the order it set.
    if (state.sortKey === 'size' && state.sortDir === 'desc') return
    sizeSortUndo = { key: state.sortKey, dir: state.sortDir }
    state.sortKey = 'size'
    state.sortDir = 'desc'
    const previous = current()
    rebuildRows()
    applyFilter(previous)
  }

  /**
   * Put back the sort the gesture found, once, on the way into another directory.
   * Only an order that is still the gesture's is taken back: a sort the user chose
   * since then — a header click, another gesture — is theirs, and the undo is
   * simply dropped.
   */
  function restoreSizeSort(): void {
    if (sizeSortUndo === null) return
    if (state.sortKey === 'size' && state.sortDir === 'desc') {
      state.sortKey = sizeSortUndo.key
      state.sortDir = sizeSortUndo.dir
    }
    sizeSortUndo = null
  }

  async function navigateTo(dir: string, focusPath?: string): Promise<void> {
    // A navigation is about a real directory: the quick cd list gives the pane
    // back before the listing is replaced — the shell's own `cd` at the prompt
    // goes through here too, so a shell that moves must not leave the mode on
    // over a listing it is not showing. Find results are not a place either, so
    // the listing is given back before the new one is read — which is also what
    // leaves the pane whole if the read fails.
    if (state.find !== null) leaveFind()
    if (state.quickCd) toggleQuickCd()
    if (state.commit !== null) leaveCommit()
    state.loading = true
    state.error = null
    // A pending size re-order belongs to the listing being left; the new one is
    // built whole below, and a late sort must not touch rows it never saw.
    cancelSizeSort()

    const result = await api.fs.list(dir)
    state.loading = false

    if (!result.ok) {
      state.error = `${result.error.code}: ${result.error.message}`
      return
    }

    // The listing is kept whole; `buildRows` applies the hide filter on top of
    // it, so the mode can be switched without reading the directory again.
    state.path = result.data.path
    state.parent = result.data.parent
    state.allEntries = result.data.entries
    state.hideNames = new Set(result.data.hiddenNames)
    // `?? null` covers an answer from a relay that predates the field, so a host
    // still running an older daemon shows no meter rather than an empty one.
    state.disk = result.data.disk ?? null
    // Shift+Space's size order was about the directory being left; the new one
    // gets the sort the pane had before that gesture.
    restoreSizeSort()
    // The status comes before the rows: a deletion's row is git's, not the
    // directory's, so the listing cannot be built without the answer it brings.
    takeListingGit(result.data.git, result.data.gitPending)
    const rows = buildRows()
    state.allRows = rows
    state.entries = rows
    state.itemCount = countRealRows(rows)
    state.cursor = focusPath ? indexOfPath(rows, focusPath) : 0
    state.scrollAlign = 'nearest'
    state.animateScroll = false

    // A filter and the marks belong to the directory they were set in.
    state.searchActive = false
    state.searchQuery = ''
    state.selected.clear()
    state.renaming = null
    state.relinking = null
    sizeRun += 1
    state.dirSizes.clear()
    state.sizing.clear()
    state.sizeSlow.clear()
    state.sizeStale.clear()
    sizePrior.clear()
    clearFresh()
    watchCurrent()
  }

  function indexOfPath(rows: PaneEntry[], target: string): number {
    const index = rows.findIndex((row) => row.path === target)
    return index >= 0 ? index : 0
  }

  /**
   * Re-list the current directory in place. Unlike navigateTo this keeps the
   * cursor on the same entry (matching by path, so it follows a rename-free
   * re-sort) and leaves any active filter alone: a command that adds or removes
   * a file should not also throw away where the user was looking.
   *
   * `focusPath` is for the caller that knows where the entry under the cursor
   * went — a move that renamed it in place, so its old path no longer exists.
   * The cursor lands on that new path instead of falling back to the first row,
   * exactly as navigateTo places it.
   *
   * An entry that simply left the directory — deleted by another program, by a
   * shell command, or by a pane sharing it — takes the cursor with it only as
   * far as the row closest before it (`resolveAnchor`), never to the top.
   */
  async function refresh(focusPath?: string): Promise<void> {
    // A watcher event is about the directory behind the quick cd list, the find
    // results or the commit list; re-listing it would replace the rows on screen
    // with its entries. Ctrl+R over find results re-runs the search instead
    // (App.vue).
    if (state.quickCd || state.find !== null || state.commit !== null) return
    if (state.loading) return

    // Asking for a fresh listing is asking the connection again, which is what a
    // root target needs after its authorisation was dismissed: launching is what
    // raises the system's password dialog, so the connection holds that failure
    // until a gesture like this one (see docs/design.md, "Root asks once, and only
    // when asked"). It is a no-op on a connection that is up, or already dialling
    // — and a watch cannot be the thing that asks, because a connection that is
    // not up has no watch to report through.
    await api.retry()

    // A pane whose first listing never landed has no directory to re-read, so the
    // attempt is made again instead.
    if (!state.path) {
      await init()
      return
    }

    const result = await api.fs.list(state.path)
    if (!result.ok) {
      state.error = `${result.error.code}: ${result.error.message}`
      return
    }

    // Captured before the listing is replaced: `before` is what the diff below
    // compares against, and `beforeVisible` is the order the cursor's fallback
    // reads when the entry under it has gone.
    const before = state.allRows
    const beforeVisible = state.entries
    const beforeHidden = state.hideNames
    const previous = current()
    state.error = null
    state.path = result.data.path
    state.parent = result.data.parent
    state.allEntries = result.data.entries
    state.hideNames = new Set(result.data.hiddenNames)
    // `?? null` covers an answer from a relay that predates the field, so a host
    // still running an older daemon shows no meter rather than an empty one.
    state.disk = result.data.disk ?? null
    // The status is taken before the rows are built, because a deletion's row is
    // git's rather than the directory's: a re-list is exactly where a file the
    // pane deleted a moment ago becomes the struck-through row it now is.
    takeListingGit(result.data.git, result.data.gitPending)
    const rows = buildRows()
    state.allRows = rows
    applyFilter(resolveAnchor(filteredRows(), beforeVisible, previous, focusPath))
    // A `.mchide` edit — the menu's hide, or a write behind the app's back — is a
    // change of what the mode covers, and so one the view shows as rows leaving;
    // an ordinary re-list leaves the tick alone and its new and gone rows sweep
    // as they always have.
    if (!sameNames(beforeHidden, state.hideNames)) state.hideTick += 1
    // An entry the mode now covers carries no mark any more, exactly as one that
    // left the directory does not.
    pruneSelection()
    markFresh(diffEntries(before, rows))
    watchCurrent()
  }

  function reconnect(): Promise<void> {
    // The relay dropped this connection's watchers when it went, but the pane's
    // own bookkeeping still thinks it is watching; clearing it makes the refresh
    // below re-establish both the directory watch and the work-tree watch.
    watchedPath = null
    watchedRepo = null
    // A pane whose first listing never landed — the connect failed outright —
    // has no directory to re-read; it needs its home read again, which is what
    // `init` does. One already showing a directory only needs its listing back.
    return state.path ? refresh() : init()
  }

  async function goUp(): Promise<void> {
    if (!state.parent) return
    // Leaving an archive's root: the parent is the real directory that holds the
    // archive, and the row to land on is the archive file itself — which is not
    // the archive *location* the pane was at, so the cursor is aimed by hand.
    if (inArchive() && !isArchivePath(state.parent)) {
      const { archive } = splitArchivePath(state.path) as { archive: string }
      await navigateTo(state.parent, archive)
      return
    }
    // Park the cursor on the directory we came from.
    await navigateTo(state.parent, state.path)
  }

  function moveCursor(delta: number): void {
    // A navigation in flight still has the old directory on screen, and that
    // listing is about to be replaced: moving its cursor would only be work
    // the answer throws away, and a quick Enter after the move could open the
    // wrong row. The wait freezes the cursor with the rows it is showing.
    if (state.loading) return
    state.scrollAlign = 'nearest'
    state.animateScroll = false
    state.cursor = clampCursorTo(state.cursor + delta)
  }

  function movePage(direction: 1 | -1): void {
    if (state.loading) return
    const last = state.entries.length - 1
    if (last < 0) return

    const target = state.cursor + direction * Math.max(state.pageRows, 1)
    const clamped = clampCursorTo(target)

    state.cursor = clamped

    if (clamped !== target) {
      // Ran past an end: show the final page rather than leaving it off-screen.
      state.scrollAlign = direction > 0 ? 'end' : 'start'
    } else {
      state.scrollAlign = direction > 0 ? 'start' : 'end'
    }
    state.animateScroll = true
  }

  function moveTo(index: number): void {
    if (state.loading) return
    state.scrollAlign = 'nearest'
    state.animateScroll = true
    state.cursor = clampCursorTo(index)
  }

  /**
   * Order the listing by a column, from a click on its header. A column not in
   * use becomes the sort in ascending order; the column already in use flips —
   * ascending to descending, descending back to ascending — so the same header
   * walks the two directions without a third state to pass through. The rows are
   * rebuilt in place and the cursor is kept on the entry it was on, as any other
   * re-order of the same directory does.
   */
  function sortBy(key: SortKey): void {
    // A header click is the user's own order, so Shift+Space's temporary one is
    // not put back over it on the way into the next directory.
    sizeSortUndo = null
    const previous = current()
    const find = state.find
    if (find !== null && !find.ordered) {
      // The results are in discovery order. The first header click gives them an
      // order — ascending, never a toggle of the listing's own sort, which the
      // user was not looking at.
      find.ordered = true
      state.sortKey = key
      state.sortDir = 'asc'
    } else if (state.sortKey === key) {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc'
    } else {
      state.sortKey = key
      state.sortDir = 'asc'
    }
    rebuildRows()
    applyFilter(previous)
  }

  /**
   * Move a column into a gap in the header order — a header dropped where the
   * insertion point was shown. `toIndex` is a gap in the order as it stands
   * before the move (0 before the first column, `length` after the last), so a
   * gap to the right of the dragged column closes up by one once that column is
   * lifted out, which is what `target` corrects for.
   */
  function moveColumn(from: SortKey, toIndex: number): void {
    const order = state.columnOrder
    const fromIndex = order.indexOf(from)
    if (fromIndex < 0) return

    const target = fromIndex < toIndex ? toIndex - 1 : toIndex
    if (target === fromIndex) return
    order.splice(fromIndex, 1)
    order.splice(target, 0, from)
    clampColumnFocus()
  }

  /**
   * Whether the pane is building its columns, so the header knows to draw its
   * editors rather than its labels and sort arrows. Turning it on lands the
   * keyboard on a real column, so the arrows have somewhere to start.
   */
  function toggleColumnEdit(): void {
    // The columns the editor builds are the directory listing's; the quick cd
    // list has only a name column and no header, so there is nothing to build
    // while it is up.
    if (state.quickCd) return
    // A thumbnail wall has no header either, and the columns it would build are
    // the detail listing's, so the gesture brings the listing back rather than
    // doing nothing: where the editor is, the columns are.
    if (state.viewMode !== 'details') state.viewMode = 'details'
    state.columnEdit = !state.columnEdit
    if (state.columnEdit) clampColumnFocus()
  }

  /**
   * How the pane's own rows are drawn. The columns the detail listing is built
   * from, the sort and the cursor are all left as they are, so switching back
   * shows the pane exactly as it was; only the drawing changes. Leaving the
   * column editor is part of it, since a thumbnail wall has no header for it to
   * draw on.
   *
   * The commit list is a mode about *which* rows they are, not how they are
   * drawn, so it takes both drawings: its entries are paths, and a path that
   * still exists has a picture like any other (an image, a clip's frame, a PDF's
   * first page), while a deletion — which has nothing to read — stands as its
   * icon.
   */
  function setViewMode(mode: ViewMode): void {
    if (state.viewMode === mode) return
    state.viewMode = mode
    state.columnEdit = false
    state.scrollAlign = 'nearest'
    state.animateScroll = false
  }

  function toggleViewMode(): void {
    setViewMode(nextViewMode(state.viewMode))
  }

  /**
   * One rung up or down the wall's tile-size ladder. The pane only says where the
   * size is going; the grid watches the rung and animates its own scale toward it,
   * so the pane's own state stays a few discrete rungs like a PDF display's
   * magnifications rather than a continuously moving number.
   */
  function stepTileScale(delta: 1 | -1): void {
    state.thumbStep = stepThumbScale(state.thumbStep, delta)
  }

  /**
   * The rung the title bar's magnifier list picked. It is the same state the
   * keys step, so a pick and a press land on the same ladder.
   */
  function setTileScale(step: number): void {
    state.thumbStep = clampThumbStep(step)
  }

  /** Back to the middle of the ladder — the size a wall is drawn at by default. */
  function resetTileScale(): void {
    state.thumbStep = THUMB_SCALE_DEFAULT_STEP
  }

  /**
   * The quick cd list, as the pane's rows: ordinary `PaneEntry`s of kind
   * `directory`, so every existing cursor move, page jump, scroll and row lookup
   * works on the list unchanged. The name is the directory's own path — a
   * bookmark has no basename worth showing alone, and the full path is what tells
   * two folders of one name apart — and the metadata a bookmark does not carry is
   * left zero, which the view never draws because it shows only the name column
   * in this mode.
   */
  function quickCdRows(): PaneEntry[] {
    const targetId = api.target.id
    return quickCdDirsFor(targetId).map((dir) => ({
      name: quickCdLabel(targetId, dir),
      path: dir,
      kind: 'directory' as const,
      isSymlink: false,
      symlinkTarget: null,
      size: 0,
      mtimeMs: 0,
      atimeMs: null,
      ctimeMs: null,
      links: null,
      mode: 0,
      owner: null,
      group: null
    }))
  }

  /**
   * The listing the pane was showing when a mode that replaces the rows took its
   * place — the quick cd list, Find file's results, or the commit list — so
   * leaving the mode gives it back exactly as it was. Only one such mode is on at
   * a time, so one stash serves all three. It is held here and not in `state`
   * because it is the *previous* listing, never something the view draws. The
   * marks are stashed as a copy because every mode carries marks of its own. The
   * sort is stashed too: quick cd never touches it, but a header click over find
   * results gives *the results* an order, and the listing behind them must come
   * back in the order it had.
   */
  let browseListing: {
    allRows: PaneEntry[]
    entries: PaneEntry[]
    itemCount: number
    cursor: number
    parent: string | null
    sortKey: SortKey
    sortDir: SortDirection
    searchActive: boolean
    searchQuery: string
    selected: Set<string>
  } | null = null

  /** Keep the listing a mode is about to replace, so leaving the mode restores it. */
  function holdListing(): void {
    browseListing = {
      allRows: state.allRows,
      entries: state.entries,
      itemCount: state.itemCount,
      cursor: state.cursor,
      parent: state.parent,
      sortKey: state.sortKey,
      sortDir: state.sortDir,
      searchActive: state.searchActive,
      searchQuery: state.searchQuery,
      selected: new Set(state.selected)
    }
  }

  /** Give back the listing `holdListing` kept, exactly as it was. */
  function restoreListing(): void {
    const held = browseListing
    browseListing = null
    if (held === null) return
    state.allRows = held.allRows
    state.entries = held.entries
    state.itemCount = held.itemCount
    state.cursor = held.cursor
    state.parent = held.parent
    state.sortKey = held.sortKey
    state.sortDir = held.sortDir
    state.searchActive = held.searchActive
    state.searchQuery = held.searchQuery
    state.selected = held.selected
    state.scrollAlign = 'nearest'
    state.animateScroll = false
    // A status read that landed while the mode was up could not rebuild the rows
    // it was covering; now that the listing is back, its deletions are re-derived,
    // so a commit of one is not still on screen as a ghost.
    if (ghostsStale) rebuildGhostRows()
  }

  /**
   * Rebuild the pane's rows from the current quick cd list. `focusPath` keeps the
   * cursor on the same bookmark across a re-list (an add or a remove), and one
   * that is no longer listed leaves the cursor where it was, clamped into range.
   */
  function showQuickCdRows(focusPath?: string): void {
    const previous =
      focusPath === undefined ? current() : state.allRows.find((row) => row.path === focusPath)
    state.allRows = quickCdRows()
    state.parent = null
    // An active filter is re-applied here as well as on a keystroke: the list is
    // an app-wide thing, so a folder added or removed elsewhere must land *in* the
    // rows being shown rather than above the filter that is hiding it.
    applyFilter(previous)
  }

  /**
   * Alt+C: replace the pane's rows with the quick cd directories, or give the
   * listing back. The pane's directory is untouched throughout — the watcher, the
   * title's path and the shell sync all go on referring to it — so leaving the
   * mode is a restore rather than a re-read, and the mode can be entered inside an
   * archive as it can anywhere else.
   */
  function toggleQuickCd(): void {
    // The modes replace the same held listing, so the results and the commit list
    // give it back before the quick cd list takes its place.
    if (state.find !== null) leaveFind()
    if (state.commit !== null) leaveCommit()

    if (state.quickCd) {
      state.quickCd = false
      restoreListing()
      return
    }

    void enterQuickCd()
  }

  /**
   * Open the mode once this pane's target list is in hand. A pane's init has
   * already read it alongside its home directory, so this is normally the same
   * turn; only a retry after a failed read or a toggle that beat init waits on
   * the host's answer, and a read that still fails leaves the listing where it
   * was and says why rather than opening an empty list.
   */
  async function enterQuickCd(): Promise<void> {
    const id = api.target.id
    if (!isQuickCdLoaded(id) && !(await loadQuickCdFor(api))) {
      state.error = 'Could not read the quick cd list'
      return
    }
    if (state.quickCd) return
    if (state.find !== null) leaveFind()
    if (state.commit !== null) leaveCommit()

    holdListing()
    state.quickCd = true
    // The list is meant to be typed into: the incremental search is opened with
    // it, so the folders can be filtered from the moment the mode comes on. The
    // listing's own filter, if it had one, is held with the rest of it and given
    // back on the way out.
    state.searchActive = true
    state.searchQuery = ''
    showQuickCdRows()
  }

  /**
   * Put a bookmark in a gap of the rows as they are drawn. The gap is the index
   * a rendered row carries (`state.entries`' own numbering), so the operation is
   * resolved through the rows themselves: a filter may be hiding bookmarks, and
   * a drop between two of the ones left means "beside this row", not "at this
   * absolute place in the list behind the filter". The dragged entry is taken out
   * before the place is read, since `moveQuickCdTo` counts among the others.
   */
  function moveQuickCdRow(dir: string, gapIndex: number): void {
    const rows = state.entries
    const from = rows.findIndex((row) => row.path === dir)
    // The two gaps beside the row itself change nothing — dropping a row back
    // where it came from is not an edit.
    if (from < 0 || gapIndex === from || gapIndex === from + 1) return

    const rest = quickCdDirsFor(api.target.id).filter((entry) => entry !== dir)
    const anchor = gapIndex >= 0 && gapIndex < rows.length ? rows[gapIndex] : undefined
    const last = rows[rows.length - 1]

    let to: number
    if (anchor !== undefined) {
      // Before the row the gap sits above. It cannot be the dragged row itself,
      // which the check above left out.
      const at = rest.indexOf(anchor.path)
      to = at < 0 ? rest.length : at
    } else if (last !== undefined) {
      // Below the list's last row: just after it, not at the very end of the
      // full list, since bookmarks the filter hides may follow it.
      const at = rest.indexOf(last.path)
      to = at < 0 ? rest.length : at + 1
    } else {
      return
    }

    void moveQuickCdTo(api, dir, to).then((saved) => {
      if (!saved) state.error = 'Could not save the quick cd list'
    })
  }

  // The list belongs to the pane's target, so adding or removing a folder on
  // this host while a pane is showing it must be seen there at once, and the
  // cursor stays on the bookmark it was on wherever that survives. The target's
  // home directory is watched with it, since the `~` a label is shown with
  // depends on it.
  watch(
    [() => quickCdDirsFor(api.target.id), () => quickCdHomeFor(api.target.id)],
    () => {
      if (!state.quickCd) return
      showQuickCdRows(current()?.path)
    }
  )

  /**
   * Find file's results, as the pane's rows. The search runs on the host, so the
   * pane's work is turning each match into a row. A batch arrives in discovery
   * order and is appended: a search starts unsorted, so the list reads as the
   * walk's own trail rather than being re-ordered under the cursor on every
   * batch. Once a header has given the results an order (`FindState.ordered`),
   * each batch is folded in by that column instead. The relative folder is kept
   * on the row (`findDir`) for the name cell to draw dimly after the name, and
   * the listing it came from (`findParent`) is what a reveal navigates to.
   */
  function appendFindHits(hits: FindHit[]): void {
    const find = state.find
    if (find === null || hits.length === 0) return
    const previous = current()
    for (const hit of hits) {
      state.allRows.push({
        ...hit.entry,
        findParent: hit.dir,
        findDir: relativeLocation(find.root, hit.dir)
      })
    }
    if (find.ordered) {
      state.allRows = sortEntries(state.allRows, state.sortKey, state.sortDir, state.dirSizes)
    }
    find.found = Math.max(find.found, state.allRows.length)
    applyFilter(previous)
  }

  /**
   * Drop rows an operation has taken away — a deleted result, or the source of a
   * move. The cursor falls the way a re-list's does (`resolveAnchor`), so removing
   * the row under it lands on the closest row before it rather than on the first.
   */
  function dropFindRows(paths: string[]): void {
    if (state.find === null || paths.length === 0) return
    const gone = new Set(paths)
    const previous = current()
    const beforeVisible = state.entries
    state.allRows = state.allRows.filter((row) => !gone.has(row.path))
    for (const path of paths) state.selected.delete(path)
    applyFilter(resolveAnchor(filteredRows(), beforeVisible, previous, undefined))
    if (state.find !== null) state.find.found = state.allRows.length
  }

  /**
   * Leave the results and give the listing back exactly as it was. A navigation
   * goes through here too, so a read that fails leaves the pane on the listing it
   * came from rather than on rows whose mode has ended.
   */
  function leaveFind(): void {
    const find = state.find
    if (find === null) return
    api.fs.cancelFind(find.id)
    state.find = null
    restoreListing()
  }

  /**
   * Run one search and fold its outcome back in. The id is the guard: a search
   * abandoned for another one, or for a navigation, cannot land in the rows the
   * pane is showing now.
   */
  async function runFind(id: string, options: FindOptions): Promise<void> {
    try {
      const result = await api.fs.find(id, options)
      const find = state.find
      if (find === null || find.id !== id) return

      find.scanning = false
      find.stopping = false
      if (!result.ok) {
        // Only the starting directory can fail the search. Give the listing back
        // with the reason in the pane's notice rather than an empty fake listing.
        state.error = `${result.error.code}: ${result.error.message}`
        leaveFind()
        return
      }

      find.found = result.data.found
      find.dirs = result.data.dirs
      find.files = result.data.files
      find.stopped = result.data.stopped
      find.limit = result.data.limit
    } catch (error) {
      if (state.find?.id !== id) return
      state.error = String(error)
      leaveFind()
    }
  }

  /**
   * Replace the pane's rows with a search of the target's own filesystem. The
   * listing is held aside first, so leaving the mode is a restore; a running
   * search is abandoned, and a quick cd list gives the listing back before the
   * search takes it. An archive has no host-side walk in the backend, so the
   * refusal is said in the pane's notice rather than searched.
   */
  function startFind(options: FindOptions): void {
    if (isArchivePath(options.start)) {
      state.error = 'Not supported inside an archive yet'
      return
    }
    if (state.find !== null) leaveFind()
    if (state.quickCd) toggleQuickCd()
    if (state.commit !== null) leaveCommit()

    holdListing()

    // A search's id is its own across the whole app: two panes can start one in
    // the same millisecond, and a batch must never land in the other's rows.
    const unique =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    const id = `find-${unique}`
    state.find = {
      id,
      root: options.start,
      mask: options.mask,
      content: options.content,
      patterns: options.patterns,
      recursive: options.recursive,
      caseSensitive: options.caseSensitive,
      scanning: true,
      stopping: false,
      stopped: false,
      limit: false,
      ordered: false,
      found: 0,
      dirs: 0,
      files: 0,
      current: options.start,
      startedAt: Date.now()
    }
    state.parent = null
    state.allRows = []
    state.entries = []
    state.itemCount = 0
    state.cursor = 0
    state.searchActive = false
    state.searchQuery = ''
    state.selected.clear()
    state.renaming = null
    state.relinking = null
    state.scrollAlign = 'nearest'
    state.animateScroll = false
    state.error = null

    void runFind(id, options)
  }

  function stopFind(): void {
    const find = state.find
    if (find === null || !find.scanning || find.stopping) return
    find.stopping = true
    api.fs.cancelFind(find.id)
  }

  function restartFind(): void {
    const find = state.find
    if (find === null) return
    const options: FindOptions = {
      start: find.root,
      mask: find.mask,
      content: find.content,
      patterns: find.patterns,
      recursive: find.recursive,
      caseSensitive: find.caseSensitive
    }
    leaveFind()
    startFind(options)
  }

  /**
   * A counter for the commit list's metadata reads: bumping it abandons whatever
   * read is still out, so an answer for a list that was left cannot fill rows the
   * pane is showing now.
   */
  let commitRun = 0

  /**
   * The commit list, as the pane's rows: one row per changed path, named by its
   * work-tree-relative path so two files of one name are told apart, with the
   * status carried by the git dot the row already reads from the pane's view. The
   * metadata is asked for separately (`hydrateCommitRows`) because it is not part
   * of a git status: until it lands — and for a deletion, which has none — the
   * row is marked `absent` and the metadata columns stay blank.
   */
  function commitRows(entries: CommitEntry[], root: string): PaneEntry[] {
    return entries.map((entry) => ({
      name: commitRelPath(root, entry.path),
      path: entry.path,
      kind: entry.directory ? ('directory' as const) : ('file' as const),
      isSymlink: false,
      symlinkTarget: null,
      size: 0,
      mtimeMs: 0,
      atimeMs: null,
      ctimeMs: null,
      links: null,
      mode: 0,
      owner: null,
      group: null,
      absent: true,
      unread: true
    }))
  }

  /**
   * Fill the commit list's rows with what is on disk, through the listing's own
   * reader. A changed path that exists gets its size, date, mode and owner like a
   * listed entry; one git reports as deleted (or that left since) stays `absent`,
   * so the columns it cannot fill are blank instead of zero. The `run` token makes
   * a late answer harmless: leaving the list, or replacing it with a newer list,
   * takes the rows it was read for with it.
   */
  async function hydrateCommitRows(entries: CommitEntry[], run: number): Promise<void> {
    const result = await api.fs.statEntries(entries.map((entry) => entry.path))
    if (!result.ok || run !== commitRun || state.commit === null) return

    const stats = new Map(result.data.map((entry) => [entry.path, entry]))
    const previous = current()
    const rows = state.allRows.map((row) => {
      const stat = stats.get(row.path)
      // The list's own relative path is what the row is called, and the git dot
      // is read from the pane's view, so the stat fills the metadata only. A path
      // the read did not find is a deletion, and that is now known: `unread` goes,
      // and the row takes the strike-through a deleted row is drawn with.
      if (!stat) return { ...row, absent: true, unread: false }
      return { ...stat, name: row.name, absent: false }
    })

    state.allRows = sortEntries(rows, state.sortKey, state.sortDir, state.dirSizes)
    applyFilter(previous)
  }

  /**
   * The changed entries the pane's marks can commit, or null when nothing is
   * marked (which asks for the whole work tree). A mark is a path, and only the
   * row knows whether it is a folder: a marked file is itself, while a marked
   * folder carries every change under it. Reading `allRows` is what makes that
   * work in a find result too, so this must be asked before the mode leaves the
   * rows it is showing.
   */
  function commitSelection(changed: CommitEntry[]): CommitEntry[] | null {
    if (state.selected.size === 0) return null

    const folders: string[] = []
    for (const row of state.allRows) {
      if (row.isParent || !state.selected.has(row.path)) continue
      if (row.kind !== 'directory') continue
      const separator = row.path.includes('\\') && !row.path.includes('/') ? '\\' : '/'
      folders.push(row.path.endsWith(separator) ? row.path : `${row.path}${separator}`)
    }

    return changed.filter(
      (entry) =>
        state.selected.has(entry.path) ||
        folders.some((folder) => entry.path.startsWith(folder))
    )
  }

  /**
   * Replace the pane's rows with the work tree's changed entries. Every entry is
   * marked to begin with: the gesture's common case is "commit what changed", and
   * the user then unmarks what should not go in — which is why the whole list
   * arrives as the selection rather than as a blank one. When the pane already has
   * a selection, the list is the changes *it* holds — a marked file is itself, a
   * deleted row's mark is that deletion, a marked folder includes everything under
   * it — so the marks made on the listing are the scope of the commit; a selection
   * with no changed entry in it is refused with the pane's notice rather than
   * opening an empty list. The pane's own directory is held aside exactly as quick
   * cd's is, so leaving the mode is a restore, and the pane's columns are
   * untouched: the list fills them as the files answer.
   */
  function beginCommit(): void {
    const view = state.git
    if (view === null) {
      state.error = 'Not a git repository'
      return
    }

    const changed = commitEntries(view)
    if (changed.length === 0) {
      state.error = 'Nothing to commit — the work tree is clean'
      return
    }

    // Asked before the mode that is showing the marks is left: a find result's
    // rows are what say which of its marks are folders.
    const selected = commitSelection(changed)
    if (selected !== null && selected.length === 0) {
      state.error = 'The selection contains no changes to commit'
      return
    }
    const entries = selected ?? changed

    if (state.find !== null) leaveFind()
    if (state.quickCd) toggleQuickCd()
    if (state.commit !== null) leaveCommit()
    holdListing()

    state.commit = {
      root: view.root,
      branch: commitBranchLabel(view),
      detached: view.detached,
      upstream: view.upstream,
      entries: new Map(entries.map((entry) => [entry.path, entry])),
      fromSelection: selected !== null
    }
    state.parent = null
    // The list is a listing of its own, so it starts ordered by name whatever the
    // folder behind it was ordered by; the listing's sort is held with the rest of
    // it and given back on the way out.
    state.sortKey = 'name'
    state.sortDir = 'asc'
    state.allRows = sortEntries(commitRows(entries, view.root), 'name', 'asc', state.dirSizes)
    state.entries = state.allRows
    state.itemCount = entries.length
    state.cursor = 0
    state.searchActive = false
    state.searchQuery = ''
    state.selected = new Set(entries.map((entry) => entry.path))
    state.renaming = null
    state.relinking = null
    state.scrollAlign = 'nearest'
    state.animateScroll = false
    state.error = null

    const run = (commitRun += 1)
    void hydrateCommitRows(entries, run)
  }

  /** Leave the commit list and give the listing back exactly as it was. */
  function leaveCommit(): void {
    if (state.commit === null) return
    state.commit = null
    // Whoever was reading this list's metadata has nothing left to fill.
    commitRun += 1
    restoreListing()
  }

  /**
   * The commit list's marked entries, or null while the mode is off. Marks only:
   * the cursor row is not a fallback here, because the list's marks *are* the
   * staging set and a silent one-row commit is not what an empty selection means.
   */
  function commitTargets(): CommitEntry[] | null {
    const mode = state.commit
    if (mode === null) return null

    const picked: CommitEntry[] = []
    for (const row of state.allRows) {
      if (row.isParent || !state.selected.has(row.path)) continue
      const entry = mode.entries.get(row.path)
      if (entry) picked.push(entry)
    }
    return picked
  }

  /**
   * Keep `columnFocus` pointing at a column that is actually in the order.
   */
  function clampColumnFocus(): void {
    const last = Math.max(state.columnOrder.length - 1, 0)
    state.columnFocus = Math.min(Math.max(state.columnFocus, 0), last)
  }

  /** Move the column editor's keyboard focus by `delta` columns, clamped. */
  function focusColumn(delta: number): void {
    state.columnFocus += delta
    clampColumnFocus()
  }

  /** Put the column editor's keyboard focus on the first or last column. */
  function focusColumnEdge(edge: 'start' | 'end'): void {
    state.columnFocus = edge === 'start' ? 0 : state.columnOrder.length - 1
    clampColumnFocus()
  }

  /** Put the column editor's keyboard focus on one column, for a click. */
  function setColumnFocus(index: number): void {
    state.columnFocus = index
    clampColumnFocus()
  }

  /**
   * Re-order the focused column one place left or right — the keyboard's half of
   * dragging the grip. Unlike `moveColumn`, this works in whole steps from the
   * column's own index, so the focus follows the column and the next press moves
   * it again from where it now is.
   */
  function moveFocusedColumn(delta: number): void {
    const order = state.columnOrder
    const from = state.columnFocus
    const target = from + delta
    if (from < 0 || from >= order.length) return
    if (target < 0 || target >= order.length) return

    const [moved] = order.splice(from, 1)
    if (moved === undefined) return
    order.splice(target, 0, moved)
    state.columnFocus = target
  }

  /**
   * Insert a column of the first type not already shown, into a gap in the
   * header. The keyboard lands on the new column, so the picker that follows and
   * the keys after it act on the column just made.
   */
  function addColumn(gapIndex: number): number | null {
    const key = COLUMN_TYPES.find((type) => !state.columnOrder.includes(type))
    // Every type is already on screen, so there is nothing left to add.
    if (key === undefined) return null
    const at = Math.min(Math.max(gapIndex, 0), state.columnOrder.length)
    state.columnOrder.splice(at, 0, key)
    state.columnFocus = at
    return at
  }

  /**
   * Drop one column. The name column is never dropped — a listing without the
   * entry's own name is not a listing — and the sort falls back to the first
   * column left when the column that went was the one ordering the rows,
   * ascending, since the direction belonged to the column that left rather than
   * to the place it was in. The keyboard focus gives way to the column that takes
   * its place — or the one before it, for the column that was last.
   */
  function removeColumn(index: number): void {
    const order = state.columnOrder
    if (index < 0 || index >= order.length) return
    if (order[index] === 'name') return

    const [removed] = order.splice(index, 1)
    if (index < state.columnFocus) state.columnFocus -= 1
    clampColumnFocus()
    if (removed === undefined || state.sortKey !== removed) return

    const previous = current()
    state.sortKey = order[0] ?? 'name'
    state.sortDir = 'asc'
    rebuildRows()
    applyFilter(previous)
  }

  /** Drop the focused column — never the name column. */
  function removeFocusedColumn(): void {
    removeColumn(state.columnFocus)
  }

  /**
   * Change what one column shows. Types are unique among the columns — the picker
   * greys out the ones already on screen — so a type being moved off the sorted
   * column hands the sort to it, and the listing is rebuilt the way any other
   * change of the sort key rebuilds it.
   */
  function setColumnType(index: number, key: SortKey): void {
    const order = state.columnOrder
    if (index < 0 || index >= order.length) return

    const old = order[index]
    if (old === undefined || old === key || order.includes(key)) return

    order[index] = key
    if (state.sortKey !== old) return

    const previous = current()
    state.sortKey = key
    rebuildRows()
    applyFilter(previous)
  }

  /**
   * Start one folder's walk, if it is not already running. The running total
   * lands in `dirSizes` as it arrives, the bar's timer raises `sizeSlow` after
   * `SIZE_BAR_DELAY_MS`, and the final answer overwrites the running one. Each
   * walk carries the run it began under, so one started before a navigation is
   * dropped when its answer comes back for a listing the pane has left.
   *
   * The walk itself waits for one of the app's `SIZE_WALK_LIMIT` slots: the
   * folder is marked as sizing at once (so Space cannot ask twice for it), but
   * neither the request nor the bar's timer starts before a slot is free.
   */
  function startSizeWalk(path: string): void {
    if (state.sizing.has(path)) return

    const run = sizeRun
    const epoch = sizeEpoch
    state.sizing.add(path)
    // Keep what the row showed before the running total overwrites it, so
    // Escape's stop can put it back (`stopSizing`).
    if (!sizePrior.has(path)) sizePrior.set(path, state.dirSizes.get(path) ?? null)
    // A row already showing an answer is stale the moment a recalculation is
    // asked for: the number is the old one until this walk actually starts.
    if (state.dirSizes.has(path)) state.sizeStale.add(path)

    queueSizeWalk(async () => {
      // The pane may have left the listing, or Escape may have stopped the
      // walks, while this waited for a slot: no answer it could bring would
      // belong to the rows on screen any more.
      if (run !== sizeRun || epoch !== sizeEpoch) return

      // The slot is this walk's: the dim old number gives way to the running
      // total that is about to replace it.
      state.sizeStale.delete(path)

      const slowTimer = window.setTimeout(() => {
        if (run !== sizeRun) return
        state.sizeSlow.add(path)
      }, SIZE_BAR_DELAY_MS)

      try {
        const result = await api.fs.dirSize(path)
        if (run !== sizeRun) return
        if (result.ok) {
          state.dirSizes.set(path, result.data.bytes)
        } else {
          state.error = `${result.error.code}: ${result.error.message}`
        }
      } finally {
        // The walk is over before the mark is cleared, so a late progress report
        // can no longer revise the final total and the bar's timer cannot raise
        // a bar for a walk that has ended.
        window.clearTimeout(slowTimer)
        if (run === sizeRun) {
          state.sizing.delete(path)
          state.sizeSlow.delete(path)
          state.sizeStale.delete(path)
          sizePrior.delete(path)
          scheduleSizeSort()
        }
      }
    })
  }

  /**
   * Space on a folder: walk its contents for their total size, in the
   * background, and step to the next row so a column of folders can be asked
   * about in one pass. The answer lands in the row's own size column, exactly
   * where a file's size is; nothing waits for it, since a tree can take a
   * moment and the gesture asks the question rather than waiting for it.
   *
   * Space on the ".." row asks about all of them at once: every folder in the
   * listing is walked, and the cursor is left where it is, since there is no
   * row below to step to that the gesture could mean. Shift+Space asks the same
   * question and orders the answer: the listing is sorted by size, largest first,
   * so the folders that take up the room are at the top while their totals land.
   * That order belongs to this directory — leaving it puts back the sort the
   * gesture found (see `sortBySizeDescending`/`restoreSizeSort`).
   *
   * A bar appears under a number only once its walk has been running for
   * `SIZE_BAR_DELAY_MS`: a small folder is walked in a millisecond or two and a
   * bar that blinked for it would say nothing useful.
   *
   * Answers false for anything Space is not this: a file, an empty directory, a
   * listing with no folder in it. The caller then lets the key go on to the
   * clip's play/pause and to the shell's own space, so nothing a Space did
   * before is taken away.
   */
  function sizeDirectory(sortBySize = false): boolean {
    // The commit list's folders are paths git reported, not entries of the folder
    // on screen; sizing them is a question about a listing it is not showing.
    if (state.quickCd || state.commit !== null) return false
    const entry = current()
    if (!entry) return false

    if (entry.isParent) {
      const folders = state.allRows.filter(
        (row) => !row.isParent && !row.absent && row.kind === 'directory'
      )
      if (folders.length === 0) return false
      for (const folder of folders) startSizeWalk(folder.path)
      if (sortBySize) sortBySizeDescending()
      return true
    }

    // A deleted folder is not there to walk; the key is the shell's space again.
    if (entry.kind !== 'directory' || entry.absent) return false

    startSizeWalk(entry.path)
    moveCursor(1)
    return true
  }

  /**
   * Marks are keyed by absolute path, so they survive a re-sort and a refresh
   * of the same directory — navigating to another directory clears them. The
   * ".." row is never selectable.
   */
  function isSelected(entry: PaneEntry): boolean {
    // Marks are the directory listing's; a bookmark row shows none, so the list
    // can never display a mark that a transfer would then act on.
    if (state.quickCd) return false
    return markable(entry) && state.selected.has(entry.path)
  }

  /**
   * Whether a row can carry a mark. Every row but the `..` can, deleted ones
   * included: a mark on a deleted row is how the commit gesture is narrowed to
   * that deletion, and the transfer gestures refuse a marked set holding one
   * rather than quietly dropping it. `*` and `+` are the exception on purpose —
   * a sweep is for things to transfer, so they leave deletions out when they
   * mark (though they still take a mark away).
   */
  function markable(entry: PaneEntry): boolean {
    return !entry.isParent
  }

  function selectedCount(): number {
    return state.selected.size
  }

  /**
   * What the marked entries add up to, for the footer beside the count. A file's
   * size is its own metadata, and a folder's is the total Space walked it to when
   * it has been walked — the same number its own row shows — while a marked
   * folder no walk has answered for yet is reported as `partial` rather than
   * counted as nothing, so the footer can say "at least" and an unsized folder
   * never passes for an empty one. Read from `allRows` like `selectionTargets`,
   * so a filter cannot hide a mark from the total.
   */
  function selectedSize(): { bytes: number; partial: boolean } {
    let bytes = 0
    let partial = false
    for (const row of state.allRows) {
      if (row.isParent || !state.selected.has(row.path)) continue
      if (row.kind === 'directory') {
        const walked = state.dirSizes.get(row.path)
        if (walked === undefined) {
          partial = true
          continue
        }
        bytes += walked
      } else {
        bytes += row.size
      }
    }
    return { bytes, partial }
  }

  function setSelected(path: string, value: boolean): void {
    // A right-press on a quick cd row is the menu, never a mark: the list is not
    // a selection of things to transfer.
    if (state.quickCd) return
    if (value) state.selected.add(path)
    else state.selected.delete(path)
  }

  function toggleSelection(): void {
    const entry = current()
    if (!entry || !markable(entry)) return

    if (state.selected.has(entry.path)) state.selected.delete(entry.path)
    else state.selected.add(entry.path)

    // Marking advances the cursor so a column of files can be picked in one
    // pass, exactly like the classic dual-pane Insert key.
    moveCursor(1)
  }

  function clearSelection(): void {
    if (state.selected.size === 0) return
    state.selected.clear()
  }

  /**
   * Mark every file in the pane, or unmark them when they are all marked
   * already — the one key that means "all of this". "File" here is every row
   * that is not a folder, which is what the actions downstream can take: a
   * symlink counts even when it dangles (`~/.steampath`), since `lstat` is all
   * the kind it can have, while a link *to* a directory is a directory like any
   * other and is left out. Only files are touched, both ways: a folder is marked
   * by hand when it is wanted (Insert), and a key that swept them up too would
   * drag them into whatever transfer follows. The ".." row is not an entry. Drawn
   * from `allRows` rather than the filtered view, exactly as `selectionTargets`
   * is, so a filter can never hide a mark from the actions.
   *
   * A deleted row is the same kind of thing on the way in — a sweep is for what
   * can be transferred — so a listing marks only the files that are there. The
   * commit list is the exception, because its marks are the staging set and a
   * deletion is a target like any other. Taking marks away is about the marks
   * rather than about what they could be spent on, so it reaches every row, a
   * deletion included: `*` can always put a mixed set down.
   */
  function toggleSelectAll(): void {
    const files = state.allRows.filter((row) => !row.isParent && row.kind !== 'directory')
    const targets = state.commit !== null ? files : files.filter((row) => !row.absent)

    // With nothing to mark — a folder of deletions in a listing, say — the answer
    // is "everything is marked already", so the key puts the marks away.
    const allMarked = targets.length === 0 || targets.every((row) => state.selected.has(row.path))
    for (const row of allMarked ? files : targets) {
      if (allMarked) state.selected.delete(row.path)
      else state.selected.add(row.path)
    }
  }

  /**
   * Mark (or unmark) every entry whose name matches `mask` — the group a
   * commander asks for with `+` and `-`. A folder is left alone while
   * `filesOnly` is on, which is the same answer `*` gives and for the same
   * reason: a group that swept folders up would drag them into whatever transfer
   * followed, and a folder is marked by hand when it is wanted. With it off, a
   * folder is an entry like any other — that is the one thing `*` cannot do.
   *
   * Drawn from `allRows` rather than the filtered view, exactly as `toggleSelectAll`
   * and `selectionTargets` are, so a filter can never hide a mark from the
   * actions. The cursor stays where it is: this is a sweep over a listing, not a
   * per-row mark that walks down it (that is `Insert`). A quick cd row is a
   * bookmark and not a thing to transfer, so the mode has no marks to give.
   *
   * As with `*`, a listing's sweep takes only what is there: a deleted row is not
   * a thing to transfer, so `+` leaves it out there — while the commit list marks
   * it, since its marks are the staging set. Taking marks away is about the
   * marks, so `-` reaches every row in both modes, which is how a set made for the
   * commit is put down again.
   */
  function selectByMask(
    mask: string,
    select: boolean,
    options: { filesOnly: boolean; caseSensitive: boolean }
  ): void {
    if (state.quickCd) return

    const matches = compileMask(mask, options.caseSensitive)
    for (const row of state.allRows) {
      if (!markable(row)) continue
      if (options.filesOnly && row.kind === 'directory') continue
      if (select && row.absent && state.commit === null) continue
      if (!matches(row.name)) continue
      if (select) state.selected.add(row.path)
      else state.selected.delete(row.path)
    }
  }

  /**
   * What a transfer acts on: the marks if any are set, otherwise the entry
   * under the cursor. The ".." row is never a target, and a filter does not
   * hide a mark — every mark in the pane is used, matched in listing order.
   *
   * A deleted row's mark is in that set too, and the caller refuses the whole
   * gesture when one is (`refuseDeleted('marks')`): the footer counts the marks
   * and the menu labels say what they will take, so copying the present half and
   * quietly losing the rest would make both a lie.
   */
  function selectionTargets(): PaneEntry[] {
    if (state.selected.size > 0) {
      return state.allRows.filter((row) => !row.isParent && state.selected.has(row.path))
    }
    const entry = current()
    return entry !== undefined && markable(entry) ? [entry] : []
  }

  function deletionTargets(): PaneEntry[] {
    return selectionTargets()
  }

  /**
   * Copy the pane's targets into `destination`. A relative destination is
   * resolved against this pane's directory, so `sub` means `<pane>/sub` rather
   * than a path next to the app, and a `*` in its last component is a mask for
   * each entry's own name (`*.backup` names the folder it sits in).
   * `transferId` names the transfer main reports
   * progress under and a cancel can reach; the dialog that started it supplies
   * one. Best-effort like delete: entries that collide or cannot be read are
   * reported without aborting the rest, and the source listing is re-read in
   * place. Marks for entries that copied are dropped, as a move's are when it
   * takes them away. Returns the resolved destination directory so the caller
   * can refresh a pane showing it, or null on failure.
   *
   * `into` is the pane whose directory is the destination. When it is on another
   * target the copy cannot be asked of either host — neither sees both — so it
   * goes to main's own bridge, which reads one end and writes the other; the
   * relative destination then belongs to that pane rather than this one.
   */
  async function copyEntries(
    destination: string,
    transferId = '',
    into?: PaneController
  ): Promise<TransferOutcome> {
    const nothing: TransferOutcome = { ok: false, destination: null, failed: 0, skipped: 0 }
    if (refuseInArchive()) return nothing
    const targets = selectionTargets()
    if (targets.length === 0 || !destination) return nothing

    const paths = targets.map((target) => target.path)
    const cross = into !== undefined && into.api.target.id !== api.target.id
    const result = cross
      ? await window.mc.fs.crossCopy(
          transferId,
          api.target.id,
          paths,
          into.api.target.id,
          destination,
          into.state.path
        )
      : await api.fs.copy(transferId, paths, destination, state.path)
    if (!result.ok) {
      // A transfer the user stopped is not an error to announce: the dialog that
      // asked for the stop says so itself. The pane still re-lists, since a
      // partial copy may be sitting in it.
      if (result.error.code === 'EABORTED') {
        await refresh()
        return { ok: false, destination: null, failed: 0, skipped: 0 }
      }
      state.error = `${result.error.code}: ${result.error.message}`
      return { ok: false, destination: null, failed: 1, skipped: 0 }
    }

    // A copy leaves the source in place, so nothing prunes the marks the way a
    // move's departure does — but they have been spent all the same: a mark is
    // the promise about what the *next* F5 acts on, not a record of what the
    // last one did. A source that failed keeps its mark so a retry still knows
    // what the user meant, exactly as `moveEntries` leaves it.
    const failedPaths = new Set(result.data.failed.map((failure) => failure.path))
    for (const target of targets) {
      if (!failedPaths.has(target.path)) state.selected.delete(target.path)
    }

    await refresh()

    if (result.data.failed.length > 0) {
      const [first] = result.data.failed
      if (first) state.error = `${first.error.code}: ${first.error.message}`
    }

    return {
      ok: true,
      destination: result.data.destination,
      failed: result.data.failed.length,
      skipped: result.data.skipped ?? 0
    }
  }

  /**
   * Move the pane's targets into `destination`, mirroring copyEntries. A
   * relative destination resolves against this pane's directory, and a
   * collision or unreadable entry is reported without aborting the rest. Marks
   * for entries that actually left are dropped, then the listing is re-read in
   * place. Returns the resolved destination so the caller can refresh a pane
   * showing it, or null on failure.
   *
   * `into` is the destination pane, as `copyEntries` reads it: on another target
   * the move is a copy that then removes what it copied, since no filesystem
   * here has a rename to the other host's.
   */
  async function moveEntries(
    destination: string,
    transferId = '',
    into?: PaneController
  ): Promise<TransferOutcome> {
    const nothing: TransferOutcome = { ok: false, destination: null, failed: 0, skipped: 0 }
    if (refuseInArchive()) return nothing
    const targets = selectionTargets()
    if (targets.length === 0 || !destination) return nothing

    const paths = targets.map((target) => target.path)
    const cross = into !== undefined && into.api.target.id !== api.target.id
    const result = cross
      ? await window.mc.fs.crossMove(
          transferId,
          api.target.id,
          paths,
          into.api.target.id,
          destination,
          into.state.path
        )
      : await api.fs.move(transferId, paths, destination, state.path)
    if (!result.ok) {
      if (result.error.code === 'EABORTED') {
        await refresh()
        return { ok: false, destination: null, failed: 0, skipped: 0 }
      }
      state.error = `${result.error.code}: ${result.error.message}`
      return { ok: false, destination: null, failed: 1, skipped: 0 }
    }

    // A source that did not fail has left this directory; drop its mark. Marks
    // for entries that failed stay so a retry still knows what the user meant.
    const failedPaths = new Set(result.data.failed.map((failure) => failure.path))
    for (const target of targets) {
      if (!failedPaths.has(target.path)) state.selected.delete(target.path)
    }

    // A find result's row is the entry itself, so one that left its directory
    // leaves the results too; the rest stay where the search put them.
    if (state.find !== null) {
      dropFindRows(
        targets.filter((target) => !failedPaths.has(target.path)).map((target) => target.path)
      )
    }

    // A single entry moved to a name inside this same directory is a rename in
    // place (the F6 dialog's non-directory destination): its old path is gone,
    // so without this refresh would fall back to the first row. Hand the new
    // path in so the cursor follows the entry, as an in-place Shift+F6 does.
    const under = current()
    const renamedTo = result.data.moved.length === 1 ? result.data.moved[0] : undefined
    const movesInPlace =
      under !== undefined &&
      targets.length === 1 &&
      targets[0]?.path === under.path &&
      renamedTo !== undefined &&
      parentDir(renamedTo) === state.path
    await refresh(movesInPlace ? renamedTo : undefined)

    if (result.data.failed.length > 0) {
      const [first] = result.data.failed
      if (first) state.error = `${first.error.code}: ${first.error.message}`
    }

    return {
      ok: true,
      destination: result.data.destination,
      failed: result.data.failed.length,
      skipped: result.data.skipped ?? 0
    }
  }

  /**
   * Make a directory inside this pane's own directory (F7). The name is what the
   * user typed: a plain folder name, or a path — absolute, relative to this
   * pane, exactly as the transfer dialogs read their destination, or `~` for the
   * target's home. Main refuses a name that is already there and answers the
   * resolved directory, which the pane then re-lists onto: the cursor lands on
   * the new folder, the way an in-place rename lands on the renamed entry. A name
   * that cannot be made (a collision, a permission, a missing parent) surfaces
   * through the pane's error line with the directory untouched.
   */
  async function createDirectory(name: string): Promise<string | null> {
    if (refuseInArchive()) return null
    const typed = name.trim()
    if (!typed || !state.path) return null

    const wanted = await expandDialogPath(typed, api)
    const result = await api.fs.mkdir(state.path, wanted)
    if (!result.ok) {
      state.error = `${result.error.code}: ${result.error.message}`
      return null
    }

    state.error = null
    // A filter is closed before the re-list, exactly as an in-place rename closes
    // one: the folder just made is what the cursor is meant to land on, and a
    // query it does not match would hide it the moment it appears.
    if (state.searchActive) closeSearch()
    await refresh(result.data)
    return result.data
  }

  async function deleteEntries(transferId = ''): Promise<TransferOutcome> {
    const nothing: TransferOutcome = { ok: false, destination: null, failed: 0, skipped: 0 }
    if (refuseInArchive()) return nothing
    const targets = deletionTargets()
    if (targets.length === 0) return nothing

    const result = await api.fs.remove(
      transferId,
      targets.map((target) => target.path)
    )
    if (!result.ok) {
      // A delete the user stopped is not an error to announce: the dialog that
      // asked for the stop says so itself. The pane still re-lists, since what it
      // removed is gone whatever the outcome is called.
      if (result.error.code === 'EABORTED') {
        await refresh()
        return { ok: false, destination: null, failed: 0, skipped: 0 }
      }
      state.error = `${result.error.code}: ${result.error.message}`
      return { ok: false, destination: null, failed: 1, skipped: 0 }
    }

    // Drop the marks that are gone, keep any that failed so a retry still
    // knows what the user meant, then re-list in place. The delete spends its
    // marks: a row that comes back as a deletion is unmarked, and marking it
    // again is how it is picked for the commit. In a repository the cursor stays
    // on the row, which is now the struck-through deletion; elsewhere the entry
    // left the listing and `refresh` settles the cursor on the row closest before
    // it, over the rows the filter is showing.
    for (const removed of result.data.deleted) state.selected.delete(removed)
    if (state.find !== null) dropFindRows(result.data.deleted)

    await refresh()

    if (result.data.failed.length > 0) {
      const [first] = result.data.failed
      if (first) state.error = `${first.error.code}: ${first.error.message}`
    }

    return {
      ok: true,
      destination: null,
      failed: result.data.failed.length,
      skipped: 0
    }
  }

  /**
   * Put the row under the cursor back as git has it. This is the one gesture a
   * deleted row carries — its menu's Restore — and it is deliberately the same
   * row the struck-through path is on, so the entry comes back where the user was
   * looking rather than in a commit list they would have to find it in.
   *
   * The deletion is undone rather than merely written over: a path the index
   * still holds is restored from the index (so a staged modification that was
   * then deleted comes back with its staged content), while one the index has
   * already marked deleted is restored from HEAD on both sides. Main reads the
   * status and decides per path, which is also what lets a folder row restore
   * everything under it in one gesture. A conflicted path is refused there:
   * restoring is not a resolution.
   *
   * The cursor lands on the restored entry, as an in-place rename's does, and the
   * status is re-read on the way (main says the repository was written), so the
   * ghost cannot linger over the file it just brought back.
   */
  async function restoreDeleted(): Promise<boolean> {
    const entry = current()
    if (!entry?.absent || state.commit !== null) {
      state.error = 'No deleted entry to restore'
      return false
    }
    const view = state.git
    if (view === null) {
      state.error = 'Not a git repository'
      return false
    }
    if (api.target.kind !== 'local') {
      state.error = 'Restoring is done on the local machine only'
      return false
    }

    const result = await api.git.restore(view.root, [entry.path])
    if (!result.ok) {
      state.error = `${result.error.code}: ${result.error.message}`
      return false
    }

    state.error = null
    await refresh(entry.path)
    return true
  }

  /**
   * The run an open belongs to. A second open started before the first arrives
   * owns the row's hairline and the notice; the older run then drops its answer
   * rather than clearing or overwriting what the newer one is saying.
   */
  let openRun = 0

  /**
   * Open a file through this pane's target. A relay target fetches a copy first
   * and reports its bytes; the row under the cursor draws the same hairline the
   * playing row draws. The bar is up from the first moment and outlives a fast
   * copy by a moment, so the gesture's answer is not a blink; a local open —
   * which resolves at once — shows nothing at all.
   */
  async function openEntry(entry: PaneEntry): Promise<void> {
    const run = ++openRun
    state.error = null
    const showsWait = api.target.kind !== 'local'
    const startedAt = performance.now()
    if (showsWait) state.opening = { run, path: entry.path, loaded: 0, total: entry.size }
    try {
      const message = await api.fs.open(entry.path, (loaded, total) => {
        if (!showsWait || run !== openRun) return
        state.opening = {
          run,
          path: entry.path,
          loaded,
          total: total > 0 ? total : entry.size
        }
      })
      if (message && run === openRun) {
        state.error = message
        state.opening = null
      }
    } catch {
      if (run === openRun) state.error = 'The file could not be opened'
    } finally {
      // The bar belongs to this run: a newer open owns its own, and a local one
      // that started meanwhile must not take a remote run's bar away.
      if (state.opening?.run === run) {
        const left = FILE_BAR_MIN_MS - (performance.now() - startedAt)
        if (left > 0) {
          window.setTimeout(() => {
            if (state.opening?.run === run) state.opening = null
          }, left)
        } else {
          state.opening = null
        }
      }
    }
  }

  /**
   * Whether a gesture has to refuse what it would act on because git reports it
   * as deleted and the directory does not hold it. A deleted row has no bytes to
   * open, copy, move, rename or delete; its mark is how the commit gesture is
   * narrowed to it, and its own menu is where it is committed or restored.
   *
   * `scope` is the rows the gesture would take. The cursor is Enter's, the
   * openers' and a rename's, whatever is marked; a transfer takes the marks when
   * there are any and the cursor otherwise, exactly as `selectionTargets` reads
   * them — so a marked set holding a deleted row is refused whole rather than
   * quietly losing that row from the copy. The commit list is exempt: an absent
   * row there is a changed path like any other.
   *
   * Answers whether it refused, so a key handler can say so and stop.
   */
  function refuseDeleted(scope: 'cursor' | 'marks' = 'cursor'): boolean {
    if (state.commit !== null) return false

    const takesMarks = scope === 'marks' && state.selected.size > 0
    const blocked = takesMarks
      ? state.allRows.some((row) => row.absent === true && state.selected.has(row.path))
      : current()?.absent === true
    if (!blocked) return false

    state.error = takesMarks
      ? 'A marked entry is deleted in git — unmark it, or commit it first'
      : api.target.kind === 'local'
        ? 'Deleted in git — restore it from the row menu'
        : 'Deleted in git — restore or commit it in the terminal on that host'
    return true
  }

  async function activate(force = false): Promise<void> {
    // The listing on screen is the one being left while its replacement is read;
    // Enter on it must not ask for a second navigation to a stale row.
    if (state.loading) return
    const entry = current()
    if (!entry) return
    if (refuseDeleted()) return

    // A commit-list row is a changed path in the work tree, not something the pane
    // is showing: Enter reveals it — a file's folder with the file under the
    // cursor, a changed folder itself — and `navigateTo` leaves the list on the way.
    if (state.commit !== null) {
      if (entry.isParent) return
      if (entry.kind === 'directory') {
        await navigateTo(entry.path)
        return
      }
      await navigateTo(parentDir(entry.path), entry.path)
      return
    }

    // A find result is where the entry is, not something the pane is showing:
    // Enter reveals it — a file's folder with the file under the cursor, a
    // matched folder itself — and `navigateTo` leaves the results on the way.
    if (state.find !== null) {
      if (entry.isParent) return
      if (entry.kind === 'directory') {
        await navigateTo(entry.path)
        return
      }
      await navigateTo(entry.findParent ?? parentDir(entry.path), entry.path)
      return
    }

    // A quick cd row is a directory to go to rather than one to show: Enter takes
    // the pane there and leaves the list, exactly as descending does in a
    // listing. `navigateTo` is what leaves the mode.
    if (state.quickCd) {
      await navigateTo(entry.path)
      return
    }

    // Resolve the target before dropping the filter: closeSearch keeps the
    // cursor on this entry, but activation must act on what was highlighted.
    if (state.searchActive) closeSearch()

    if (entry.isParent) {
      await goUp()
      return
    }

    if (entry.kind === 'directory') {
      await navigateTo(entry.path)
      return
    }

    // Shift+Enter: the system default application, whatever the app would make
    // of the file itself — an image or a video that would have been displayed, a
    // runnable file that would have been started in the shell, an archive that
    // would have been walked into. A file inside an archive is the one thing it
    // cannot do, since it has no path the system could open.
    if (force) {
      if (inArchive()) {
        state.error = 'Extract this entry to open it'
        return
      }
      await openEntry(entry)
      return
    }

    // An archive is a directory you can walk into: Enter descends into it the
    // same way it descends into a folder, and its title says which it was. Only
    // when the backend is there and the pane is not already inside one — a nested
    // archive is an ordinary file for now.
    if (!inArchive() && archiveSupported.value && isEnterableArchiveName(entry.name)) {
      await navigateTo(joinArchivePath(entry.path, ''))
      return
    }

    // A file inside an archive has no real path to run or hand to the system.
    // Reading it (F3) is a read of its bytes and works; starting or opening it
    // needs it extracted first, which is the next phase.
    if (inArchive()) {
      state.error = 'Extract this entry to open it'
      return
    }

    // A file the user can run is a file they meant to run: Enter starts it in
    // the shell rather than handing it to whatever the system opens an unknown
    // type with. A `.desktop` is the exception — it *describes* a program, and
    // the system is the thing that launches those.
    if (shouldExecute(entry)) {
      const started = await options.run(entry)
      if (started !== true) {
        state.error = typeof started === 'string' ? started : 'The shell is busy'
      }
      return
    }

    await openEntry(entry)
  }

  async function init(): Promise<void> {
    // One connect at a time: a pane already reading its first listing has nothing
    // to gain from a second, and a retry's attempt can race the re-list a
    // returning connection asks for.
    if (state.loading) return
    // Only an ssh connect has stages worth showing: it reaches a host, installs
    // the relay there and starts it, which can take seconds. root@localhost is
    // launched locally and is up at once, so a creeping bar there would only say
    // something untrue; the pane stays an ordinary busy listing instead.
    state.loading = true
    state.connectError = null
    const showsConnect = api.target.kind === 'ssh'
    if (showsConnect) {
      state.connectPhase = 'Connecting…'
      state.connectValue = 0.1
      options.noteConnectStep?.('Connecting…')
    }
    const stopProgress = showsConnect
      ? api.onProgress((progress) => {
          state.connectPhase = progress.phase
          state.connectValue = progress.value
          options.noteConnectStep?.(progress.phase)
        })
      : () => {}
    try {
      // The bookmark list and home are read together, in parallel with nothing
      // else blocking: a pane whose quick cd mode is opened before its first
      // listing settles must already have the folders, and the same host's home
      // is what its bookmark labels shorten against.
      const [home] = await Promise.all([api.fs.home(), loadQuickCdFor(api)])
      // The relay is up once the host answers, but the rows are still a read
      // away: the log says so rather than leaving the last connect step looking
      // like it never finished.
      if (showsConnect) options.noteConnectStep?.('Loading the home directory…')
      await navigateTo(home)
    } finally {
      stopProgress()
      state.connectPhase = null
      state.connectValue = null
    }
  }

  return {
    api,
    state,
    init,
    navigateTo,
    refresh,
    reconnect,
    goUp,
    moveCursor,
    movePage,
    moveTo,
    activate,
    current,
    sizeDirectory,
    sortBy,
    moveColumn,
    toggleColumnEdit,
    setViewMode,
    toggleViewMode,
    stepTileScale,
    setTileScale,
    resetTileScale,
    toggleQuickCd,
    moveQuickCdRow,
    startFind,
    stopFind,
    leaveFind,
    restartFind,
    beginCommit,
    leaveCommit,
    commitTargets,
    setColumnType,
    addColumn,
    removeColumn,
    focusColumn,
    focusColumnEdge,
    setColumnFocus,
    moveFocusedColumn,
    removeFocusedColumn,
    isSelected,
    selectedCount,
    selectedSize,
    setSelected,
    toggleSelection,
    toggleSelectAll,
    selectByMask,
    clearSelection,
    selectionTargets,
    deletionTargets,
    copyEntries,
    moveEntries,
    createDirectory,
    deleteEntries,
    refuseDeleted,
    restoreDeleted,
    openSearch,
    updateSearch,
    closeSearch,
    setRowFilter,
    beginRename,
    cancelRename,
    commitRename,
    beginRelink,
    cancelRelink,
    commitRelink,
    beginSelfChange,
    endSelfChange
  }
}
