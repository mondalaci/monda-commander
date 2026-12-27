import type { Target } from './target'
import type { CompressFormat } from './archive'
import type { PickerAnswer, PickerRequest } from './portal'
import type {
  AppearanceState,
  ConflictChoice,
  CopyOutcome,
  DeleteOutcome,
  DirEntry,
  DirListing,
  DirSize,
  DirSizeProgress,
  DiskUsage,
  FileContent,
  FindHit,
  FindHitsEvent,
  FindOptions,
  FindOutcome,
  FindProgress,
  FsChangeEvent,
  GitChangeEvent,
  GitCommitResult,
  GitFileBase,
  GitPushResult,
  GitRestoreResult,
  GitStatus,
  GitWriteProgress,
  HideOutcome,
  ImagePreview,
  MeasureProgress,
  ModelData,
  MountUsage,
  PixelSize,
  MoveOutcome,
  PtyDataEvent,
  PtyExitEvent,
  PtySpawnOptions,
  PtyStateEvent,
  PtyStateSnapshot,
  PdfInfo,
  PdfPageText,
  PdfViewState,
  Result,
  TransferConflict,
  TransferProgress
} from './types'

export interface McFsApi {
  home(): Promise<string>
  list(dir: string): Promise<Result<DirListing>>
  /**
   * Read the metadata of a set of paths the caller already knows — the commit
   * list's changed entries — through the same reader a listing uses (lstat, a
   * symlink followed for kind/size/mode, owner and group). A path that is not on
   * disk any more (a deletion git reported) is simply absent from the answer, so
   * the caller can blank the columns it has nothing to fill rather than showing
   * zeros. Only the local machine answers: the commit gesture is local-only.
   */
  statEntries(paths: string[]): Promise<Result<DirEntry[]>>
  /**
   * Read a regular text file for the viewer. Non-regular files and binary
   * content come back as an error rather than a lossy decode.
   */
  read(target: string): Promise<Result<FileContent>>
  /**
   * The total size of everything under a directory, in bytes. The walk does not
   * follow symlinks — a link back up its own tree would make it endless — and an
   * unreadable entry is skipped rather than failing the whole answer, so a folder
   * holding one protected subdirectory still reports the rest.
   */
  dirSize(target: string): Promise<Result<DirSize>>
  /**
   * What the filesystem holding `path` looks like: its size, what is allocated
   * on it, and what is still available to the user. A path inside an archive is
   * answered for the archive file's own filesystem, since that is what extracting
   * into it would fill.
   */
  diskUsage(target: string): Promise<Result<DiskUsage>>
  /**
   * The machine's mounted filesystems, each with its own occupancy, for the
   * title bar's occupancy chip to drop down into. `target` is the pane's path:
   * the mount holding it is offered even where its type is normally left out
   * (a tmpfs, an AppImage's own image), because that is where the pane is. Sorted
   * by mount point, so `/` leads.
   */
  mounts(target: string): Promise<Result<MountUsage[]>>
  /**
   * Stop every folder walk this window has running. The walks give up at their
   * next batch, so a tree that is still being traversed does not keep the disk
   * busy after the gesture that asked for it has been taken back.
   */
  cancelDirSize(): void
  /**
   * Find file: walk a tree on the machine that owns it and stream the matches
   * back as `onFindHits` batches. `id` names the search, so a stop can reach it
   * and a pane can tell its own batches from a second pane's. The promise settles
   * when the walk ends; a stopped search answers `stopped`, not an error, and only
   * an unreadable starting directory is a failure.
   */
  find(id: string, options: FindOptions): Promise<Result<FindOutcome>>
  /** Ask the search named `id` to stop at its next entry or batch. */
  cancelFind(id: string): void
  /**
   * The matches of a running search, batched as the walk finds them. Every pane
   * listens for the whole window and takes the batches whose id is its own.
   */
  onFindHits(handler: (event: FindHitsEvent) => void): () => void
  /**
   * How far a running search has got, pushed while the host is still walking:
   * the directories and files it has looked at, the matches found, and the folder
   * it is in. A search has no total to report a fraction of — the tree is walked
   * rather than counted first — so this is what a progress indication has to work
   * with.
   */
  onFindProgress(handler: (event: FindProgress) => void): () => void
  /**
   * The running total of a walk still in progress, so the row can show the size
   * as subdirectories are traversed. `path` is the folder the walk was asked
   * about; a pane ignores reports for folders it is not sizing.
   */
  onDirSizeProgress(handler: (event: DirSizeProgress) => void): () => void
  /**
   * Read a regular image file for a pane's status-bar preview, as a `data:`
   * URL. Only decodable formats and files within the preview ceiling come back;
   * anything else is an error the bar simply renders nothing for.
   */
  readImage(target: string): Promise<Result<ImagePreview>>
  /**
   * A picture a document addresses by URL — `![shot](https://…)` — as a `data:`
   * URL, for the same reason a picture beside the document is read that way: the
   * renderer's CSP has no `img-src` for the web, so a document must not be able
   * to widen it. Only `http:` and `https:` are fetched, by main, timed, capped
   * and cached. Read on the local machine whatever the pane's target is: the
   * picture is not on the target's disk.
   */
  docImage(url: string): Promise<Result<ImagePreview>>
  /**
   * The pixel dimensions in an image's header, read without decoding it, so a
   * pane can reserve a preview of the right shape before reading the image
   * itself. Null when the target is not a previewable image, or when its header
   * does not carry the dimensions cheaply — nothing to reserve, not an error.
   */
  imageSize(target: string): Promise<PixelSize | null>
  /**
   * A small tile of a file for a pane's thumbnail view, as a `data:` URL: an
   * image decoded and shrunk to `max` on its longest side, or a single frame of
   * a clip. A format with no thumbnail — a model, a clip with no ffmpeg to cut a
   * frame, anything on a remote target — comes back as an error, and the tile
   * draws the entry's own icon instead. Only the local machine answers.
   */
  thumbnail(target: string, max: number): Promise<Result<ImagePreview>>
  /**
   * Whether main can transcode a clip Chromium has no decoder for or no
   * demuxer for (an old camcorder AVI, a WMV, the HEVC of a phone's `.mp4`).
   * False without ffmpeg on the machine, in which case those files are not
   * previewable and are simply opened instead.
   */
  canTranscode(): Promise<boolean>
  /**
   * Whether main can read archives at all, so a pane knows to offer entering a
   * `.zip` rather than handing it to the system. False without 7z on the
   * machine, which is also the answer while the probe is still running.
   */
  canArchive(): Promise<boolean>
  /**
   * The video codec inside a container Chromium demuxes (`mp4`, `m4v`, `mov`),
   * read from the file's header without decoding anything. Null when the file
   * is not such a container or its header does not say — nothing known against
   * it, so it is served as it stands.
   */
  videoCodec(target: string): Promise<string | null>
  /**
   * How long the clip a preview of this file would play is — its own length, or
   * as much of it as an encode covers — or null when nothing can say. Only a
   * clip Chromium cannot play itself needs this: the element reports its own
   * length as soon as it has one.
   */
  videoDuration(target: string): Promise<number | null>
  /**
   * Whether main can rasterize a PDF page in-app (poppler's `pdftocairo` is
   * present). False on a machine without it, in which case a PDF is not media at
   * all and `Enter` opens it with the system's own viewer instead.
   */
  canRenderPdf(): Promise<boolean>
  /**
   * How many pages a PDF has, and the shape of its first page, read from the
   * document's header without rendering anything. Null when the file is not a
   * PDF or its header could not be read.
   */
  pdfInfo(target: string): Promise<PdfInfo | null>
  /**
   * One page of a PDF, rasterized at `width` pixels wide (the height follows the
   * page's own aspect) and returned as a PNG `data:` URL, for the same reason an
   * image is read that way: the renderer has no URL for a file on disk. `page` is
   * 1-based.
   */
  pdfPage(target: string, page: number, width: number): Promise<Result<ImagePreview>>
  /**
   * One page's text, with each word's box in points, for the invisible layer a
   * selection is made over. Read for the page being looked at rather than the
   * whole document; a page with no text comes back with no words, and a build
   * without poppler's `pdftotext` answers with an error the pane simply does not
   * draw a layer for.
   */
  pdfText(target: string, page: number): Promise<Result<PdfPageText>>
  /**
   * Whether main can convert a CAD document — STEP, IGES, FreeCAD's own
   * `.fcstd` — to a mesh for the preview, which needs FreeCAD's command-line
   * binary (`MC_FREECAD`). False on a machine without it, in which case those
   * files are not models at all and `Enter` opens them with the system. A mesh
   * format (STL, 3MF, OBJ, PLY, glTF) needs no answer: the renderer parses it
   * itself.
   */
  canRenderModel(): Promise<boolean>
  /**
   * A 3D model read for a pane's preview: the bytes of a mesh the renderer can
   * parse, and which parser to use. A mesh format travels as it stands; a CAD
   * document is converted to STL by main first, so `format` is `'stl'` for those
   * however the file was named. Read on the local machine only — a CAD
   * conversion runs a binary main can reach and a mesh travels the bridge whole.
   */
  readModel(target: string, requestId?: string): Promise<Result<ModelData>>
  /**
   * Stop a model read that is no longer wanted — a cursor that moved off a CAD
   * document before FreeCAD finished converting it, for instance. The request
   * id is the one handed to `readModel`.
   */
  cancelModelRead(requestId: string): Promise<void>
  /**
   * Overwrite a regular text file with edited content (the editor's save).
   * Returns the resolved path that was written.
   */
  write(target: string, text: string): Promise<Result<string>>
  /**
   * Hand a file to the system's default application. A relay target fetches a
   * temporary copy first, and reports its bytes through `onProgress` — the pane
   * draws that as a hairline under the row. The local path resolves at once and
   * never calls it. An empty answer is success; anything else is the notice.
   */
  open(target: string, onProgress?: (loaded: number, total: number) => void): Promise<string>
  /**
   * Hand an addressed page to the system's browser — what a link in a
   * typeset document does. Only `http:`, `https:` and `mailto:` are accepted;
   * anything else is refused rather than passed on, so a document cannot make
   * the app launch an arbitrary local handler. Answers whether it was opened.
   */
  openExternal(url: string): Promise<boolean>
  reveal(target: string): Promise<void>
  rename(source: string, target: string): Promise<Result<string>>
  /**
   * Replace the target of an existing symbolic link (Shift+F4). `target` is the
   * text stored in the link, kept exactly as typed — a relative target resolves
   * from the link's own folder, as it always did — and the link is replaced
   * atomically, so a failure leaves the old one in place. The target itself is
   * never touched: this is the one write that must not follow the link.
   */
  relink(link: string, target: string): Promise<Result<string>>
  /**
   * Make a directory (F7). `name` is what the user typed — a folder name, or a
   * path: absolute, or relative to `dir`, which is the pane the gesture was made
   * in. Not recursive, so an existing name and a missing parent each come back as
   * an error rather than being papered over; returns the resolved directory that
   * was made.
   */
  mkdir(dir: string, name: string): Promise<Result<string>>
  /**
   * Copy `sources` into `destination`. A relative destination resolves against
   * `baseDir`, the pane the gesture was made in. A `*` in the destination's last
   * component is a mask for the entry's own name, so `*.backup` copies `a.txt` to
   * `a.txt.backup` and the destination means the folder the mask sits in. `id`
   * names the transfer, so the progress `onTransferProgress` reports and a
   * `cancelTransfer` can be routed to it; an empty id copies with neither.
   * Best-effort like delete: entries that collide or cannot be read are reported
   * without aborting the rest.
   */
  copy(id: string, sources: string[], destination: string, baseDir: string): Promise<Result<CopyOutcome>>
  /** Move `sources` into `destination`, mirroring `copy` and sharing its `id`. */
  move(id: string, sources: string[], destination: string, baseDir: string): Promise<Result<MoveOutcome>>
  /**
   * Extract an archive's entries into a folder. `archive` is the archive file's
   * real path, `inner` the folder inside it the pane is showing, and `names` the
   * inner paths to take (relative to the archive's root; empty means everything
   * at `inner`, which is what `Extract all` on the archive itself asks for).
   * `destination` is always the folder to land in — made if it is not there — and
   * a relative one resolves against the archive's own directory, since the pane
   * is inside the archive and has no directory of its own. `id` names the
   * transfer, so progress, collisions and a stop reach it exactly as a copy's do.
   */
  extract(
    id: string,
    archive: string,
    inner: string,
    names: string[],
    destination: string
  ): Promise<Result<CopyOutcome>>
  /**
   * Write a new archive from `names` — entries of `dir`, given as paths inside it
   * — called `archive` (a plain file name; the format's extension is added or
   * swapped) and put in `dir`. It never edits an archive that exists: a taken
   * name is a collision question, and the old archive is replaced only once the
   * new one is whole. `id` names the transfer, so progress and a stop reach it
   * exactly as they do a copy's. Local only — the 7z that writes is this
   * machine's.
   */
  compress(
    id: string,
    dir: string,
    names: string[],
    archive: string,
    format: CompressFormat
  ): Promise<Result<CopyOutcome>>
  /**
   * Copy `sources` from one target to another — a local pane and a host's, or
   * two hosts'. Neither end sees the other's filesystem, so the app proxies the
   * bytes itself: the source is read through its own target and written through
   * the destination's, one chunk at a time. `sourceTarget`/`destTarget` name the
   * connections, `baseDir` is the destination pane's directory (a relative
   * destination resolves there), and `id` names the transfer exactly as `copy`'s
   * does — progress, collisions and a stop reach it the same way.
   */
  crossCopy(
    id: string,
    sourceTarget: string,
    sources: string[],
    destTarget: string,
    destination: string,
    baseDir: string
  ): Promise<Result<CopyOutcome>>
  /**
   * Move across two targets, which can only mean copy-then-remove: the source
   * entry is taken away once the copy of it has landed whole, and left alone
   * when it was skipped or failed.
   */
  crossMove(
    id: string,
    sourceTarget: string,
    sources: string[],
    destTarget: string,
    destination: string,
    baseDir: string
  ): Promise<Result<MoveOutcome>>
  /**
   * Ask the transfer named `id` to stop. A copy gives up at its next chunk and
   * takes back the entry it was half through; already-copied entries stay. A
   * no-op for an id that is not running, or on a remote target, whose relay
   * cannot be interrupted mid-request.
   */
  cancelTransfer(id: string): void
  /**
   * The byte progress of transfers this window is running, each keyed by the id
   * its `copy`/`move` was called with. A remote relay answers a copy in one
   * piece, so it reports none.
   */
  onTransferProgress(handler: (event: TransferProgress) => void): () => void
  /**
   * How far the walk that weighs a transfer has got — folders read and files and
   * bytes found so far — while it counts a tree before copying it. No total is
   * known yet, so this is a count rather than a fraction. A remote source's walk
   * happens on the host in one request and reports none.
   */
  onMeasureProgress(handler: (event: MeasureProgress) => void): () => void
  /**
   * A name collision a running copy or move has hit, which main is holding open
   * for an answer. The dialog shows the two sides and asks what to do; until
   * `answerTransferConflict` is called the transfer waits where it is.
   */
  onTransferConflict(handler: (event: TransferConflict) => void): () => void
  /**
   * Answer the collision `requestId` on transfer `id`: `overwrite` replaces the
   * file or merges the folder, `skip` leaves it, the `…All` forms decide the rest
   * of that kind silently, and `cancel` stops the transfer.
   */
  answerTransferConflict(id: string, requestId: string, choice: ConflictChoice): void
  /**
   * Delete `targets`. `id` names the transfer, so the progress
   * `onTransferProgress` reports and a `cancelTransfer` can be routed to it.
   * Best-effort like copy: an unreadable entry is reported without aborting the
   * rest. A delete that is stopped stops where it is — what it already removed
   * stays removed, since removal cannot be taken back the way a half-written copy
   * can.
   */
  remove(id: string, targets: string[]): Promise<Result<DeleteOutcome>>
  /**
   * Append entries' names to a directory's `.mchide` file — the pane menu's way
   * of adding to a hide list without the file being opened. The names go in as one
   * set (one read, one write) so hiding a marked selection is one call, and it is
   * idempotent: a name already listed is left where it is. A name that cannot be
   * spelled as one line of the file is reported in `refused` rather than written,
   * and the rest are. Returns the file that was written, or the error that stopped
   * it (a folder in the way, a permission).
   */
  hideAdd(dir: string, names: string[]): Promise<Result<HideOutcome>>
  /**
   * Take entries' names out of a directory's `.mchide` file — the pane menu's way
   * of letting normally hidden entries stop being listed. Only the lines naming
   * them go; the rest of the file is left as it was, names that are not listed
   * leave the file alone, and the file is never created. Returns the file that was
   * looked at, or the error that stopped it.
   */
  hideRemove(dir: string, names: string[]): Promise<Result<HideOutcome>>
  /**
   * Watch a directory for on-disk changes. Refcounted in main, so several
   * callers (both panes, or the same pane twice) may watch one directory.
   */
  watch(dir: string): Promise<void>
  unwatch(dir: string): Promise<void>
  onChanged(handler: (event: FsChangeEvent) => void): () => void
}

export interface McPtyApi {
  create(id: string, options: PtySpawnOptions): Promise<void>
  write(id: string, data: string): void
  resize(id: string, cols: number, rows: number): void
  kill(id: string): void
  state(id: string): Promise<PtyStateSnapshot>
  /**
   * A shell whose cwd or prompt state changed. The push is the panel's ordinary
   * way of following the shell; `state` remains for a one-off read and as the
   * fallback a slow poll makes, so a missed event cannot leave the panel behind.
   */
  onState(handler: (event: PtyStateEvent) => void): () => void
  onData(handler: (event: PtyDataEvent) => void): () => void
  onExit(handler: (event: PtyExitEvent) => void): () => void
}

export interface McWindowApi {
  minimize(): Promise<void>
  toggleMaximize(): Promise<boolean>
  close(): Promise<void>
  isMaximized(): Promise<boolean>
  onMaximizedChange(handler: (maximized: boolean) => void): () => void
}

export interface McAppearanceApi {
  /**
   * The remembered appearance — the palette and whether the app's animations are
   * played. Read once before the window mounts, so the first paint is already the
   * right shade rather than a dark frame settling into a light window.
   */
  get(): Promise<AppearanceState>
  /**
   * Replace the remembered appearance whole. Answers what was stored, so the
   * renderer draws exactly what the next launch will.
   */
  set(appearance: AppearanceState): Promise<AppearanceState>
}

export interface McHideApi {
  /**
   * Whether the hide mode is applied — the choice remembered from the last time
   * it was toggled. A `.mchide` file says *what* a folder hides; this says
   * whether the panes leave those entries out at all.
   */
  get(): Promise<boolean>
  set(enabled: boolean): Promise<void>
}

export interface McKeyBarApi {
  /**
   * Whether the function key bar — the command row under the panes — is shown,
   * the choice remembered from the last time the chevron was pressed. One state
   * for the window, since the row is the window's rather than a pane's.
   */
  get(): Promise<boolean>
  set(shown: boolean): Promise<void>
}

export interface McPdfViewApi {
  /**
   * How a PDF display is sized — the fit (the box's width, or a whole page) and a
   * magnification on top of it. The choice is remembered across launches and
   * shared by every display, as the hide mode is.
   */
  get(): Promise<PdfViewState>
  set(view: PdfViewState): Promise<void>
}

export interface McQuickCdApi {
  /**
   * One target's remembered quick cd directories, one absolute path each, in
   * the order the user put them. Empty before anything has been added. The local
   * target reads the app's `userData/quick-cd.json`; a relay target reads the
   * user's file on that host, so each user@host has its own list.
   */
  get(): Promise<string[]>
  /**
   * Replace that target's remembered list whole. The renderer owns the order
   * and the membership — adding appends, removing filters — and the target only
   * writes down what it is handed. A failed write rejects so the caller can put
   * the previous list back and say so.
   */
  set(directories: string[]): Promise<void>
}

export interface McGitApi {
  /**
   * A repository's status, read from `git status --porcelain=v2` for the whole
   * work tree in one call. `dir` is any directory; the answer names the work
   * tree that holds it. A directory outside one comes back as an `ENOTREPO`
   * error rather than an empty status, so a pane can tell a folder with nothing
   * to report from one git does not know about — which is also how a machine
   * with no git at all answers, so nothing has to ask whether one is there.
   * `MC_GIT` names the binary when it is not the one on `PATH`, as `MC_FFMPEG`
   * does for transcoding.
   */
  status(dir: string): Promise<Result<GitStatus>>
  /**
   * What HEAD holds for one path, for the viewer's changed-line gutter: the blob
   * the working copy is compared against. `path` is the file itself rather than a
   * directory, and the answer names the work tree that holds it. A path HEAD has
   * no blob for — a new, untracked or ignored file — comes back with `exists`
   * false and empty text rather than as an error, so the viewer can mark the whole
   * working copy as added.
   */
  fileBase(path: string): Promise<Result<GitFileBase>>
  /**
   * Stage the entries the user picked and commit them. `root` is the
   * `GitStatus.root`, and every path in `paths` is absolute, inside that work
   * tree. The message's first line is the subject and the rest the body; the
   * answer carries the new commit's oid. This is the only write the app makes to
   * a repository's *history*: the selected entries are staged (`git add -A`) and
   * the index is then committed, so nothing the user did not select is staged by
   * this gesture.
   */
  commit(root: string, message: string, paths: string[]): Promise<Result<GitCommitResult>>
  /**
   * Push the current branch to the one it already tracks. Not offered with no
   * upstream and on a detached HEAD; a failure — no upstream, a rejected
   * refspec, a credential git cannot answer with prompts off — comes back as
   * git's own message.
   */
  push(root: string): Promise<Result<GitPushResult>>
  /**
   * Put deleted paths back as git has them. `root` is the `GitStatus.root`; every
   * path is absolute and inside that work tree, and a folder restores everything
   * deleted under it. A path the index still holds is restored from the index, so
   * a staged modification that was then deleted comes back with its content; one
   * the index already marks deleted is restored from HEAD on both sides. A
   * conflicted path is refused — restoring is not a resolution. Local only: the
   * relay has no restore op, so `remoteGit` answers `ENOTSUP`.
   */
  restore(root: string, paths: string[]): Promise<Result<GitRestoreResult>>
  /**
   * Watch a work tree for changes to what git thinks. `root` is the
   * `GitStatus.root`, not an arbitrary directory, because a pane keeps one
   * watcher per repository: it re-targets the watch only when it moves to a
   * different work tree, so walking between folders of one repository does not
   * close and reopen the watchers. Refcounted in main like the directory watch.
   */
  watch(root: string): Promise<void>
  unwatch(root: string): Promise<void>
  onChanged(handler: (event: GitChangeEvent) => void): () => void
  /**
   * The progress of a commit or push this window asked for: which step the
   * gesture is in and what it has staged, so the commit dialog can show a bar
   * rather than a still form. Only the local machine writes repository history,
   * so a remote target never emits one; the dialog only takes the events that
   * name its own work tree.
   */
  onProgress(handler: (event: GitWriteProgress) => void): () => void
}

/**
 * The file dialog the system portal asked the app to show, from the picker
 * window's side. One window, one request: it asks which one it was opened for and
 * sends the one answer it can send. Closing the window is a cancellation and
 * needs no call — main hears it go.
 */
export interface McPortalApi {
  /** The request this window is showing, or null if it was not opened for one. */
  current(): Promise<PickerRequest | null>
  /** The user's choice. The window is closed by main once it lands. */
  answer(answer: PickerAnswer): Promise<void>
  /** The user backed out: Escape, the close button, or the dialog's Cancel. */
  cancel(): Promise<void>
}

export interface McApi {
  /**
   * The host platform's `process.platform` — `linux`, `darwin`, `win32`. A pane's
   * rules that are the platform's own (what a name means as a program, how a
   * path is quoted for the command line) read it here rather than guessing from
   * a path's shape.
   */
  platform: string
  fs: McFsApi
  pty: McPtyApi
  win: McWindowApi
  appearance: McAppearanceApi
  hide: McHideApi
  keyBar: McKeyBarApi
  quickCd: McQuickCdApi
  pdfView: McPdfViewApi
  git: McGitApi
  targets: McTargetsApi
  remote: McRemoteApi
  portal: McPortalApi
}

/**
 * One operation in a target's relay coming up. Each report is a *step*, named
 * when it starts — opening the ssh channel, checking the host's relay,
 * uploading a stale one, starting it — so the pane can show the connect as the
 * log of what is being done rather than as a label replaced by another. `value`
 * is the step's place in the whole connect, for a fill that eases between steps.
 */
export interface RelayProgress {
  /** The operation now under way, e.g. "Uploading the relay (4.2 MB)…". */
  phase: string
  /** How far through the connect this step starts, 0..1. */
  value: number
}

/**
 * What a target's connection is doing now, for the pane's bar: coming up for the
 * first time, dropped and being re-established, back — or stopped for an answer
 * only the user can give. `reconnecting` is the mosh-like half — the link went
 * away and the app is restoring it — and the pane paints it the way it paints a
 * first connect. `failed` is not a wait at all: the privileged relay's
 * authorisation was dismissed, nothing is being retried, and asking again is a
 * gesture (`Ctrl+R`). See docs/design.md, "The connection is long-lived; the
 * protocol is its guest" and "Root asks once, and only when asked".
 */
export interface RelayStatus {
  state: 'connecting' | 'reconnecting' | 'connected' | 'failed'
  /** A short human reason, when the connection has one. */
  message?: string
}

/**
 * The targets a workspace can run on. Local and root are always present; ssh
 * targets are the ones the user saved. `add` takes what the picker's dialog
 * collects and returns the stored target, id included.
 */
export interface McTargetsApi {
  /**
   * The local user's name, read synchronously so the app can open its first
   * workspace on localhost before the async target list has arrived. The rest of
   * the list — local, root and saved remotes — is loaded by `list`.
   */
  readonly localUser: string
  list(): Promise<Target[]>
  add(input: { user: string; host: string; port?: number; relayPath?: string }): Promise<Target>
  remove(id: string): Promise<void>
  /**
   * Live steps of an in-flight `add`: opening the ssh channel, checking the
   * host's relay, uploading a stale one, starting it. Sent while the promise is
   * pending so the dialog can tell a slow ssh handshake from an upload from a
   * hang, each with a fraction of the connect done for a determinate bar.
   */
  onProgress(handler: (progress: RelayProgress) => void): () => void
}

/** The raw answer from a relay, before a target API turns it into a domain value. */
export interface McRemoteResult {
  ok: boolean
  data?: unknown
  error?: { code: string; message: string }
  blob?: Uint8Array
}

/**
 * An event a relay pushed: a directory changed, git changed, a pty produced
 * output or ended. `targetId` says which connection it belongs to, so a pane or
 * a shell filters for its own.
 */
export interface McRemoteEvent {
  targetId: string
  type?: string
  path?: string
  id?: string
  data?: string
  exitCode?: number
  signal?: number
  /** For a `target:progress` event: the connect step now under way. */
  phase?: string
  /** For a `target:progress` event: where that step sits in the connect, 0..1. */
  value?: number
  /** For a `target:status` event: the connection's state. */
  state?: string
  /** For a `target:status` event: a short reason, when there is one. */
  message?: string
  /** For a `pty:data` event replayed on attach: the view it is meant for. */
  view?: string
  /** For a `pty:state` event: the shell's directory, absent when it has none. */
  cwd?: string
  /** For a `pty:state` event: whether the shell owns the terminal's foreground. */
  idle?: boolean
  /** For a `pty:state` event: whether the pty's child is a multiplexer's client. */
  mux?: boolean
  /** For an `open:progress` event: the bytes of a remote open copied so far. */
  loaded?: number
  /** For an `open:progress` event: the file's size, as far as it was known. */
  total?: number
  /** For a `preview:done` event: whether the copy could not be made. */
  failed?: boolean
  /** For a `find:hit` event: the batch of matches, and how many so far. */
  hits?: FindHit[]
  found?: number
  /** For a `find:progress` event: the walk's counters and the folder it is in. */
  dirs?: number
  files?: number
  current?: string
}

/**
 * The door to the relays. One generic request rather than one method per
 * operation: the relay's protocol is the operation table, so a new operation is
 * taught to the relay and the target API wrapper, not wired into another IPC
 * handler. The one method beside it is work the app does *for* a target rather
 * than through the relay — opening a copy of a remote file here.
 */
export interface McRemoteApi {
  request(
    targetId: string,
    op: string,
    args: Record<string, unknown>,
    blob?: Uint8Array
  ): Promise<McRemoteResult>
  /**
   * Ask a target's connection to dial again after a failure that was waiting on
   * the user — the privileged relay's authorisation was dismissed or refused.
   * Nothing else retries that: launching is what raises the password dialog, so
   * the app only does it when the user says so.
   */
  retry(targetId: string): Promise<void>
  /**
   * Fetch a file from the target and open a local copy of it with the system's
   * default application. A relay target has no desktop of ours, so the bytes
   * come over the same connection the panes use. Answers an empty string on
   * success, or what the pane's notice should say; progress arrives as
   * `open:progress` events, keyed by the remote path.
   */
  openCopy(targetId: string, path: string): Promise<string>
  /**
   * The shape of a remote image, read from its header so a footer can reserve
   * the box before the picture arrives. Null when the header does not say.
   */
  imageSize(targetId: string, path: string): Promise<PixelSize | null>
  /**
   * A remote PDF's page count and shapes, rendered page rasters and page text:
   * poppler cannot read over the relay, so main copies the document to the
   * session's temp tree once and points the local reader at it.
   */
  pdfInfo(targetId: string, path: string): Promise<PdfInfo | null>
  pdfPage(targetId: string, path: string, page: number, width: number): Promise<Result<ImagePreview>>
  pdfText(targetId: string, path: string, page: number): Promise<Result<PdfPageText>>
  /**
   * A remote model's bytes, or a CAD document meshed here. The copy is fetched
   * over the same connection; the renderer parses a mesh, as it does locally.
   */
  readModel(targetId: string, path: string, requestId?: string): Promise<Result<ModelData>>
  onEvent(handler: (event: McRemoteEvent) => void): () => void
}
