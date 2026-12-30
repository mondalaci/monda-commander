export type PanelSide = 'left' | 'right'

export type EntryKind =
  | 'directory'
  | 'file'
  | 'symlink'
  | 'socket'
  | 'fifo'
  | 'device'
  | 'unknown'

export interface DirEntry {
  name: string
  path: string
  kind: EntryKind
  isSymlink: boolean
  symlinkTarget: string | null
  size: number
  mtimeMs: number
  /**
   * When the entry was last read and when its inode last changed, in
   * milliseconds — the two timestamps `ls -lu` and `ls -lc` show beside the
   * modified one. Null where the source keeps none: an archive's entries are not
   * files of any filesystem, and a quick cd bookmark is a path rather than an
   * entry.
   */
  atimeMs: number | null
  ctimeMs: number | null
  /** Hard links to the entry; null where the source keeps no count. */
  links: number | null
  mode: number
  /**
   * The names the entry's uid and gid are spelled with, for the status bar. Null
   * where the metadata has no ids to resolve (a platform without them) and on
   * rows that are not files of any filesystem — an archive's entries, a quick cd
   * bookmark — so a reader shows nothing rather than guessing. An id no table
   * names is reported as its own number, so a name that is all digits is a real
   * answer and not a missing one.
   */
  owner: string | null
  group: string | null
}

/**
 * The total size of a folder's contents, in bytes — the answer to "how much is
 * in there", which a listing cannot give without walking the whole tree. Symlinks
 * are counted as the links they are rather than followed, so a link back up its
 * own tree cannot make the walk endless.
 */
export interface DirSize {
  bytes: number
}

/**
 * How full the filesystem holding a path is, for the pane title's occupancy
 * readout. `total` is the filesystem's size, `used` is what is allocated (the
 * total less the free blocks, which is what `df` reports), and `free` is what an
 * unprivileged process may still write (the available blocks). `used + free` can
 * therefore be smaller than `total`: the root-reserved blocks belong to neither.
 */
export interface DiskUsage {
  total: number
  used: number
  free: number
  /**
   * The mount point the path's filesystem is mounted at, or null when it cannot
   * be determined (no `/proc`, or a platform that keeps mounts elsewhere). Read
   * from `/proc/self/mountinfo` and matched by the longest mount point that
   * holds the path, so a nested mount answers with the inner one.
   */
  mount: string | null
}

/**
 * One of the machine's mounted filesystems, for the occupancy chip's dropdown:
 * the same reading `DiskUsage` carries, plus what the mount is and where it comes
 * from. `mount` is always a real path — a filesystem the app cannot say where it
 * is mounted is not one it can offer to go to.
 */
export interface MountUsage extends DiskUsage {
  mount: string
  /** The filesystem's type, e.g. `ext4`, `btrfs`, `nfs4`. */
  fsType: string
  /** What it is mounted from — a device, a network address, a pool. */
  source: string
}

/**
 * A running total from a folder walk, sent while it is still going so the row
 * can fill in as the tree is traversed rather than only when it ends. `path` is
 * the folder the walk was asked about, which is what lets a pane match the
 * report to the row that asked for it.
 */
export interface DirSizeProgress {
  path: string
  bytes: number
}

export interface DirListing {
  path: string
  parent: string | null
  entries: DirEntry[]
  /**
   * The entry names this directory's `.mchide` file lists, one per line, in the
   * order the file gives them. Empty when there is no such file, or none that can
   * be read. Main returns every entry and lets the pane apply the list, because
   * the mode can be switched off and on in the interface without reading the
   * directory again.
   */
  hiddenNames: string[]
  /**
   * The work tree's status, read in the same answer as the listing. A pane asks
   * for both at the same moment (its rows, and the marks on them) and a remote
   * answer costs a round trip each, so they travel together: the dots arrive
   * with the rows instead of a round trip behind them. Null outside a
   * repository, inside an archive, and wherever git cannot be asked.
   */
  git: GitStatus | null
  /**
   * True when a repository was found but its status was still being read when
   * the listing had to be answered — a work tree big enough that a status read is
   * not quick. The pane then asks for it on its own (`git:status`), as it always
   * used to: rows that are waiting on a slow status read are worse than marks
   * that arrive a moment after them.
   */
  gitPending: boolean
  /**
   * How full the filesystem holding this directory is, read alongside the
   * listing for the same reason — the pane's title bar draws it, and it used to
   * be a second request every time the pane landed somewhere or re-listed.
   */
  disk: DiskUsage | null
}

/**
 * What a reader of a directory answers: the listing itself. The work-tree status
 * and the disk occupancy are the caller's to add, because a reader of a directory
 * (or of an archive) knows nothing about either.
 */
export type ListingEntries = Omit<DirListing, 'git' | 'gitPending' | 'disk'>

/**
 * Find file's question: where to start, what name to match, optional text a file
 * must contain, and the three choices the dialog's checkboxes make. The search
 * runs on the machine the tree is on — main for a local pane, the relay for a
 * remote one — so this is what travels over the bridge and the protocol.
 */
export interface FindOptions {
  /** The directory the walk begins in, resolved to an absolute path. */
  start: string
  /**
   * The name to match: a shell pattern (`*`, `?`, `[abc]`) or a plain substring
   * when `patterns` is off. An empty mask means every name.
   */
  mask: string
  /** Text a regular file must contain, or empty for a name-only search. */
  content: string
  /** Whether `mask` is a shell pattern rather than a substring. */
  patterns: boolean
  /** Whether the walk descends into subdirectories. */
  recursive: boolean
  /** Whether names and content are compared case-sensitively. */
  caseSensitive: boolean
}

/**
 * One entry a search found, with the listing it was read from. That `dir` is
 * what a reveal navigates to — for an entry inside an archive it is the
 * NUL-joined location, so nothing rebuilds a path by cutting a string.
 */
export interface FindHit {
  entry: DirEntry
  dir: string
}

/** A batch of matches streamed back while the host is still walking. */
export interface FindHitsEvent {
  /** The search the batch belongs to. */
  id: string
  hits: FindHit[]
  /** How many matches the walk has reported so far, this batch included. */
  found: number
}

/**
 * A running search's progress, pushed while the host is still walking. `found`
 * is the matches counted so far and `current` the folder the walk was in when the
 * report was made — a search's progress is a rate and a place, not a fraction:
 * the tree is never counted before it is walked, so there is no total to divide
 * by. The report is throttled by the host, and the counters are exact at the
 * moment it was made.
 */
export interface FindProgress {
  /** The search this report belongs to. */
  id: string
  /** Directories listed so far. */
  dirs: number
  /** Files and other non-directories looked at so far. */
  files: number
  /** Matches found so far. */
  found: number
  /** The folder the walk was in; empty before it has listed one. */
  current: string
}


/** What a search answers when it ends: why it ended, and how far it got. */
export interface FindOutcome {
  /** Matches reported. */
  found: number
  /** Directories listed. */
  dirs: number
  /** Files and other non-directories looked at. */
  files: number
  /** True when the user stopped it. */
  stopped: boolean
  /** True when the result limit ended it rather than the tree. */
  limit: boolean
}

/**
 * One entry a repository's status has something to say about — the mirror of a
 * record in `git status --porcelain=v2`. `index` and `worktree` are git's own two
 * status characters, in git's own order, with `.` left in place for the side that
 * is unmodified, so the pair can be shown as `git status --short` shows it and
 * means exactly what it means there. `path` is the path git printed: relative to
 * the repository root, forward-slashed, and ending in `/` when it names a whole
 * untracked directory rather than a file — porcelain collapses one when nothing
 * inside it is tracked, which is also the cheaper answer for a listing to roll up.
 */
export interface GitFileStatus {
  path: string
  index: string
  worktree: string
  /**
   * For a rename or a copy, the path the entry came from; null for everything
   * else. Only porcelain's rename records carry it, and only a staged rename
   * normally produces one.
   */
  from: string | null
}

/**
 * A repository's status in one read: where its root is, what HEAD is on, how far
 * it has drifted from its upstream, and every path git has something to say
 * about. Read once per repository rather than once per row — porcelain answers
 * for the whole work tree in a single call, which is what makes a per-row marker
 * affordable at all.
 */
export interface GitStatus {
  /** The work tree's root, absolute, as `rev-parse --show-toplevel` gives it. */
  root: string
  /** The branch HEAD is on; null when detached, or on an unborn branch. */
  branch: string | null
  /** HEAD's commit, or null on an unborn branch — what a detached label needs. */
  oid: string | null
  detached: boolean
  /** Commits the upstream is behind and ahead, both zero with no upstream. */
  ahead: number
  behind: number
  /**
   * The upstream branch HEAD tracks, as git names it (`origin/main`); null when
   * the branch has no upstream. Read from porcelain's `branch.upstream` header,
   * so the commit dialog can name what a push would reach.
   */
  upstream: string | null
  files: GitFileStatus[]
}

/**
 * A commit the app made on the user's behalf — the stage-the-marked-paths-and-
 * commit the commit dialog runs. `oid` is the new commit's full object name,
 * which the dialog does not need to show but which makes the answer a real
 * receipt rather than a bare success.
 */
export interface GitCommitResult {
  oid: string
}

/**
 * A push the app made. `branch` is the local branch that went out — the one the
 * dialog named, so the answer can be said back the way it was asked.
 */
export interface GitPushResult {
  branch: string
}

/**
 * A step of the commit gesture a write can be in: staging the marked paths
 * through `git add`, making the commit itself (whose hooks may run for as long
 * as they like), or pushing it. A commit has no count to divide by, so these are
 * named phases rather than one fraction.
 */
export type GitWritePhase = 'staging' | 'committing' | 'pushing'

/**
 * Progress of a commit or push in flight, pushed to the dialog that started it.
 * While staging, `done` and `total` count the paths handed to `git add` and a
 * batch has just landed — `done` of zero means the batch in flight has not
 * reported yet, so the dialog shows motion rather than a bar sitting at nothing.
 * A push carries the transfer percentage git printed for it in `fraction`, when
 * it printed one; the phases around it have no count at all.
 */
export interface GitWriteProgress {
  /** The work tree, so a dialog only takes news about its own repository. */
  root: string
  phase: GitWritePhase
  done: number
  total: number
  /** A push's own transfer completion, 0–1; null where git reports none. */
  fraction: number | null
}

/**
 * What a restore wrote back. `restored` is the absolute paths the pane asked
 * for — a deleted file, or the folder whose contents it restores.
 */
export interface GitRestoreResult {
  restored: string[]
}

/**
 * What HEAD holds for one path, read for the viewer's changed-line gutter. `text`
 * is the blob decoded as UTF-8; `exists` is false when HEAD has no such path at
 * all — a file that is new, untracked or ignored — in which case `text` is empty
 * and every line of the working copy reads as added. The viewer is only ever
 * handed one of these for a path its own pane already reports as changed, so an
 * ignored path never reaches here.
 */
export interface GitFileBase {
  text: string
  exists: boolean
}

/**
 * Pushed to the renderer when a repository may have changed: a stage, a commit, a
 * checkout, or an ordinary write to a directory of it that main already watches.
 * `root` is the work tree's own path, matching `GitStatus.root`, so a pane can
 * tell whether the news is about the repository it is looking at.
 */
export interface GitChangeEvent {
  root: string
}

export interface FsError {
  code: string
  message: string
}

/**
 * Pushed to the renderer when a watched directory's contents change on disk, so
 * a pane showing that directory can re-list itself instead of polling. `path` is
 * the resolved directory that was watched, matching `DirListing.path`.
 */
export interface FsChangeEvent {
  path: string
}

/**
 * A regular file read for the viewer. `text` is the file decoded as UTF-8, and
 * `truncated` marks one larger than the viewer's read limit whose tail was
 * dropped rather than loaded. Main refuses non-regular files (directories,
 * sockets, FIFOs, devices) and files that look binary, so a successful read is
 * always something the editor can display.
 */
export interface FileContent {
  path: string
  text: string
  truncated: boolean
}

/**
 * An image read for a pane's status-bar preview, already encoded as a `data:`
 * URL so the renderer can drop it straight into an `<img>` without touching the
 * filesystem itself (the renderer CSP allows `img-src data:`). Main refuses
 * non-regular files, formats Chromium cannot decode, and files past the preview
 * ceiling, so a successful read is always something the bar can show.
 */
export interface ImagePreview {
  dataUrl: string
}

/**
 * A picture's pixel dimensions, read from its header rather than by decoding
 * it, so a pane can reserve a preview of the right shape before the picture
 * arrives. Nullable everywhere it is returned: a format whose header does not
 * carry them cheaply simply has no shape to reserve.
 */
export interface PixelSize {
  width: number
  height: number
}

/**
 * The mesh formats a 3D model preview is parsed from, one per parser the
 * renderer reaches for. `gltf` covers both the JSON `.gltf` and its binary
 * `.glb` sibling, which one loader reads either way.
 */
export type ModelFormat = 'stl' | '3mf' | 'obj' | 'ply' | 'gltf'

/**
 * A 3D model read for a pane's preview: the bytes of a mesh the renderer parses
 * itself, and which parser to use. A mesh format travels as it stands; a CAD
 * document (STEP, IGES, FreeCAD's `.fcstd`) is a boundary representation no mesh
 * loader can open, so main converts it to STL first — `format` is `'stl'` for
 * those however the file was named, exactly as a PDF page arrives as a PNG.
 */
export interface ModelData {
  format: ModelFormat
  bytes: Uint8Array
}

/**
 * What a pane needs to show a PDF: how many pages it has, and the shape of each
 * so the pages can be stacked without rendering anything first. `sizes` is in
 * points, as `pdfinfo` reports it, with each page's own rotation folded in so it
 * is the orientation the page is drawn in; it may be shorter than `pages` when
 * the header stopped early — the first entry then stands for the rest — and is
 * empty when nothing could be read, in which case a page keeps a default shape
 * until it is rendered.
 */
export interface PdfInfo {
  pages: number
  sizes: PixelSize[]
}

/**
 * Which palette the app draws in. `system` is not a palette of its own: it says
 * the window follows the desktop's light/dark preference, and stops following it
 * the moment the user names one.
 */
export type ThemePreference = 'system' | 'light' | 'dark'

/**
 * How the app looks, as the one answer the whole window shares: the palette, and
 * whether the app's transitions and visual motion are played at all. Remembered
 * across launches, because both are deliberate answers rather than a state of the
 * session.
 */
export interface AppearanceState {
  theme: ThemePreference
  /**
   * Whether transitions, sweeps and mode morphs are played. Off makes every one
   * of them instant — the same surface, without the movement between two states.
   */
  animations: boolean
}

/**
 * How a PDF display is sized: `width` fills the box's width and scrolls a page at
 * a time; `page` scales a whole page to fit the box, so the page's own aspect
 * decides how much of the width is used.
 */
export type PdfFitMode = 'width' | 'page'

/**
 * A viewer's own quarter-turn rotation, clockwise from the page's stored
 * orientation. The document's pages are turned together in the display; the file
 * itself is never rewritten.
 */
export type PdfRotation = 0 | 90 | 180 | 270

/**
 * How a PDF display is sized, remembered across launches and shared by every
 * display. Either a *fit* — the page keeps filling the box as the box changes, and
 * the magnification shown follows the box — or a scale of the page's own, which is
 * the same size whatever the box does. The rotation belongs to the same viewing
 * state.
 */
export interface PdfViewState {
  mode: PdfFitMode | 'free'
  /** The magnification for `free` mode: 1 is the page at its own size. */
  scale: number
  rotation: PdfRotation
}

/**
 * One word of a page's text, with its box in the page's own points and its origin
 * at the page's top-left — the coordinates a text layer is laid over the rendered
 * page with. The box is what makes a selection land on the glyphs: the text is
 * drawn transparently and the browser selects the boxes. `block` is the text block
 * the word fell in, poppler's own grouping — the nearest thing to a paragraph a
 * triple-click can offer.
 */
export interface PdfWord {
  text: string
  x: number
  y: number
  width: number
  height: number
  block: number
  /** The line it sits in, indexing `PdfPageText.lines` — what a highlight is drawn per. */
  line: number
}

/**
 * A page's text, as `pdftotext -bbox-layout` reports it: the page's size in points,
 * every word in reading order, and each line's own band. Read for the page being
 * looked at, so a document is never all extracted at once.
 */
export interface PdfPageText {
  width: number
  height: number
  words: PdfWord[]
  /** Every line's band, indexed by `PdfWord.line`. */
  lines: { y: number; height: number }[]
}

/**
 * A document an app pane is editing in place. The file is read once, before the
 * pane turns into an editor, and the text it holds is what the other pane
 * previews until the first keystroke arrives; `base` is what HEAD holds, for the
 * editor's changed-line view (null when there is nothing to compare against).
 */
export interface PaneEditor {
  path: string
  content: FileContent
  base: string | null
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: FsError }

export interface DeleteFailure {
  path: string
  error: FsError
}

/**
 * Deleting a set of paths is best-effort: one unwritable entry must not abort
 * the rest, so the call reports what went through and what did not.
 */
export interface DeleteOutcome {
  deleted: string[]
  failed: DeleteFailure[]
}

/**
 * What a `.mchide` write did. The names are one set — the pane menu hides a
 * marked selection in one call — so the file is read and written once rather than
 * once per name. A name that cannot be spelled as one line of the file (empty, or
 * spanning lines) is refused instead of written, because writing it would hide a
 * different entry or nothing at all; the rest still go in, exactly as a delete
 * leaves the entries it could remove removed. `file` is the `.mchide` that was
 * written, or, for a removal, the one that was looked at.
 */
export interface HideOutcome {
  file: string
  refused: string[]
}

export interface CopyFailure {
  path: string
  error: FsError
}

/**
 * Copying a set of paths is best-effort for the same reason: a collision or an
 * unreadable entry must not abort the rest, so the call reports `copied`
 * destinations and the `failed` sources with why they did not go through.
 * `destination` is the resolved destination directory, so callers can compare
 * it against a pane's path (a relative destination resolves against the pane
 * that was copied from, not the process working directory).
 */
export interface CopyOutcome {
  copied: string[]
  failed: CopyFailure[]
  destination: string
  /** Entries the user chose to leave alone at a name collision. */
  skipped?: number
}

/**
 * A file a transfer has started, as the dialog's log of individual progress bars
 * records it: the name a report shows for it (`copyCurrent`'s path under the
 * entry being handled) and its size, so the row can be complete from the moment
 * it appears — a small file may start and finish between two reports.
 */
export interface TransferFileStart {
  name: string
  total: number
}

/**
 * A file being written right now, and its own bytes. A transfer writes one at a
 * time, except a copy between two hosts, which keeps `CROSS_CONCURRENCY` of them
 * in flight — so a report carries a list, oldest first.
 */
export interface TransferFileProgress {
  name: string
  copied: number
  total: number
}

/**
 * One report of a transfer's progress. Sent while `fs:copy` — or the copy a
 * cross-device `fs:move` falls back to, or a `fs:delete` — runs, so the dialog
 * and the title-bar pill can draw how far it has got. `id` names the transfer the
 * caller started; `total` is 0 until the source has been measured, which the bar
 * reads as "unknown" and slides for. `copied` is bytes written, or removed for a
 * delete; `files`/`totalFiles` count the regular files the same way.
 */
export interface TransferProgress {
  id: string
  copied: number
  total: number
  /**
   * The files that started since the previous report, oldest first. Reports are
   * throttled, so a fast walk starts several between two of them — the dialog
   * appends a bar for each rather than only ever seeing the one that happened to
   * be in flight when the report was sent. The reporter keeps the most recent few,
   * which is what a log can show.
   */
  started: TransferFileStart[]
  /**
   * The files being written now, oldest first: one for a walk, up to
   * `CROSS_CONCURRENCY` for a copy between two hosts. Every other started file
   * has finished.
   */
  inFlight: TransferFileProgress[]
  /** Regular files done so far, and how many the transfer holds. */
  files: number
  totalFiles: number
}

/**
 * What the walk that weighs a transfer has found so far. There is no total to
 * draw a fraction against — the walk is what finds it — so the dialog shows these
 * numbers themselves while it runs.
 */
export interface MeasureTally {
  /** Folders read, regular files found and their bytes, so far. */
  directories: number
  files: number
  bytes: number
}

/** One file the weighing walk found, for the measuring log's rows. */
export interface MeasureFound {
  name: string
  size: number
}

/**
 * One report of a weighing walk, against the transfer id it belongs to. `found`
 * carries the files found since the previous report — the same batching the copy's
 * `started` uses — so the measuring log can stream like the copy log rather than
 * show a fixed window.
 */
export interface MeasureProgress extends MeasureTally {
  id: string
  found: MeasureFound[]
}

/** The kind of entry a collision is about: a file is replaced, a folder merged. */
export type ConflictKind = 'file' | 'directory'

/**
 * How a collision is answered. `overwrite` replaces a file or merges a folder;
 * the `…All` forms do the same for every later collision of that kind without
 * asking again; `cancel` stops the whole transfer.
 */
export type ConflictChoice = 'overwrite' | 'overwriteAll' | 'skip' | 'skipAll' | 'cancel'

/**
 * A collision a copy or move has hit — the two paths and their metadata — that
 * main is waiting on, so the dialog can name both sides and ask. The renderer
 * answers it by `requestId`; main holds the transfer there until it does.
 */
export interface TransferConflict {
  id: string
  requestId: string
  kind: ConflictKind
  source: string
  target: string
  /** Sizes and mtimes for the two sides, for a file; null for a folder. */
  sourceSize: number | null
  sourceMtime: number | null
  targetSize: number | null
  targetMtime: number | null
}

export interface MoveFailure {
  path: string
  error: FsError
}

/**
 * Moving a set of paths is best-effort like copy: a collision or an unreadable
 * entry is reported without aborting the rest. `moved` lists the destination
 * paths that now hold the entries, `failed` the source paths with why they did
 * not go through, and `destination` is the resolved destination directory (a
 * relative destination resolves against the pane moved from).
 */
export interface MoveOutcome {
  moved: string[]
  failed: MoveFailure[]
  destination: string
  /** Entries the user chose to leave alone at a name collision. */
  skipped?: number
}

export interface PtySpawnOptions {
  cwd: string
  cols: number
  rows: number
  /**
   * A token naming the view that asked for this shell. It matters only for a
   * *shared* shell — one host's, which a second tab can attach to: the bytes
   * replayed to reconstruct its screen on attach go to the view that asked, not
   * to every view of that session, so an already-open tab does not see the
   * history a second time.
   */
  view?: string
}

export interface PtyDataEvent {
  id: string
  data: string
  /** Set on a replayed catch-up for one view; absent on live output. */
  view?: string
}

export interface PtyExitEvent {
  id: string
  exitCode: number
  signal: number | undefined
}

export interface PtyStateSnapshot {
  cwd: string | null
  idle: boolean
  /**
   * Whether the pty's child is a multiplexer's client. It changes what `idle`
   * and the screen mean: the client owns the alternate screen for its whole
   * life, so the screen says nothing about a prompt — while `idle` is the *pane's*
   * shell's answer, since that pty is the command line on show. The panel already
   * follows the pane's directory through this flag; the terminal's busy rule
   * needs it to ignore the client's screen.
   */
  mux: boolean
  /**
   * Whether the platform could read the shell's own state at all. Windows cannot
   * — there is no `/proc` and no foreground process group to ask — so it answers
   * `cwd: null` and an optimistic `idle`, and this says not to believe either:
   * with no answer there is no `cd` to type into the prompt and no busy rule to
   * draw. Absent means yes, which is how a remote relay's answer arrives.
   */
  sync?: boolean
}

/**
 * A shell's state as it changes, pushed rather than asked for: a command started,
 * a prompt came back, a `cd` took effect. The panel follows the shell on these,
 * so following it across a network costs no polling — a remote poll is a round
 * trip per shell every tick, and its answer is already stale when it lands.
 */
export interface PtyStateEvent extends PtyStateSnapshot {
  id: string
}
