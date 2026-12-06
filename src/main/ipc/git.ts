import { execFile } from 'node:child_process'
import { watch as watchPath, type FSWatcher } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { ipcMain, webContents } from 'electron'
import type {
  FsError,
  GitChangeEvent,
  GitCommitResult,
  GitFileBase,
  GitFileStatus,
  GitPushResult,
  GitRestoreResult,
  GitStatus,
  GitWriteProgress,
  Result
} from '@shared/types'
import { isUnmerged } from '@shared/git'
import { parseStatus } from '../gitStatus'

/**
 * Git is asked, not reimplemented. `status` is index-parse, tree-walk and lstat
 * work that git does in C with the index v4 format, `core.untrackedCache` and
 * `core.fsmonitor` behind it — measured against `isomorphic-git` on this machine
 * the binary answers in 10ms where the JavaScript one takes 380ms on the same
 * 9,409-file work tree, and the gap widens on a repository where the user has
 * enabled those caches. Forking it also costs 0.7ms, which is not what a status
 * read is spending its time on, and it keeps the answer git's own: renames are
 * detected, conflicts have a vocabulary, worktrees and submodules are understood,
 * and every one of those stays right as the user's git, gitattributes and
 * configuration change. Nothing here needs a native module either, so no
 * `electron-rebuild` and no second libgit2 in the package.
 */
const GIT = process.env['MC_GIT'] ?? 'git'

/** How long a single git call may take before it is killed, in milliseconds. */
const TIMEOUT_MS = 5000

/**
 * A commit runs the user's hooks and may rewrite a large index, so it is given
 * room the status reads do not need.
 */
const COMMIT_TIMEOUT_MS = 30000

/**
 * A push is the one call that talks to a network. With `GIT_TERMINAL_PROMPT=0`
 * it can never wait on a prompt, so the only thing this ceiling bounds is a
 * genuinely slow transfer.
 */
const PUSH_TIMEOUT_MS = 120000

/**
 * `execFile`'s default ceiling is 1 MiB, and a status read is exactly the call
 * that outgrows it: a work tree with tens of thousands of changed paths prints
 * far more than that, and the read would fail with `ENOBUFS` rather than
 * truncate. 64 MiB is far past any plausible listing.
 */
const MAX_BUFFER = 64 * 1024 * 1024

/**
 * The ceiling on a baseline the viewer will diff against, matching the viewer's
 * own read limit. A larger HEAD blob is not shipped: the buffer it would be
 * compared with is itself truncated at that size, and the untouched tail of the
 * baseline would read as one enormous deletion.
 */
const BASE_MAX_BYTES = 8 * 1024 * 1024

/**
 * A status read must not write to the repository it is reading. Without this git
 * refreshes the index in place as a side effect, which races the user's own git
 * and every editor open on the same work tree — and rewrites the very file our
 * watcher is watching, for a notification about nothing. `LC_ALL=C` keeps the
 * header lines parseable; `GIT_TERMINAL_PROMPT` keeps a credential prompt from
 * ever holding a call open.
 */
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C'
}

// git reads a repository out of any of these if the shell that launched the app
// happened to have one set — and `npm run dev` is launched from a shell — which
// would quietly make every pane report that one repository's status. The
// directory each call is pointed at is the only thing meant to decide.
delete GIT_ENV['GIT_DIR']
delete GIT_ENV['GIT_WORK_TREE']
delete GIT_ENV['GIT_INDEX_FILE']
delete GIT_ENV['GIT_COMMON_DIR']

const STATUS_ARGS = [
  '--no-optional-locks',
  'status',
  '--porcelain=v2',
  '--branch',
  // A wholly untracked directory is reported as one `/`-suffixed entry rather
  // than as each file inside it: cheaper, and the listing rolls it up as a folder
  // anyway. A directory that holds tracked files still lists them individually,
  // which is what a row marker needs.
  '--untracked-files=normal',
  '-z'
]

const REPO_ARGS = [
  'rev-parse',
  '--show-toplevel',
  '--absolute-git-dir',
  '--path-format=absolute',
  '--git-common-dir'
]

const run = promisify(execFile)

async function git(args: string[]): Promise<string> {
  return gitWith(args, TIMEOUT_MS)
}

/**
 * The same call with an explicit ceiling, for the two that outlive a status
 * read: a commit running the user's hooks, and a push crossing the network.
 */
async function gitWith(args: string[], timeoutMs: number): Promise<string> {
  const { stdout } = await run(GIT, args, {
    env: GIT_ENV,
    timeout: timeoutMs,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    encoding: 'utf8'
  })
  return stdout
}

/**
 * The same call, with what git says while it runs. `git push --progress` writes
 * its transfer percentages to stderr as objects go out — the only quantitative
 * progress a push can offer, since the objects are counted as the remote
 * negotiates them — so stderr is watched rather than only collected at the end.
 * The error keeps the whole stderr either way, so `toGitError` reads a failure
 * exactly as it did before.
 */
function gitWatchingStderr(
  args: string[],
  timeoutMs: number,
  onStderr: (text: string) => void
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      GIT,
      args,
      {
        env: GIT_ENV,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (error) {
          // `execFile` sets these itself; assigning them keeps `toGitError`'s
          // one reader honest whatever shape the error arrived in.
          ;(error as { stderr?: string }).stderr = stderr
          reject(error)
          return
        }
        resolve(stdout)
      }
    )
    child.stderr?.on('data', (chunk: string | Buffer) => onStderr(chunk.toString()))
  })
}

/** One step of the commit gesture, as main reports it to the dialog that asked. */
type ProgressReporter = (progress: Omit<GitWriteProgress, 'root'>) => void

/**
 * Whether a `git` binary can be run at all, asked once and remembered. A machine
 * without git is not an error to report — the panes simply show no mark, the way
 * a machine without ffmpeg has no transcode.
 */
let availableProbe: Promise<boolean> | null = null

function gitAvailable(): Promise<boolean> {
  availableProbe ??= git(['--version']).then(
    () => true,
    () => false
  )
  return availableProbe
}

function notARepo<T>(): Result<T> {
  return { ok: false, error: { code: 'ENOTREPO', message: 'Not a git repository' } }
}

/**
 * A path that can have no line diff — a symlink, whose HEAD blob is its target
 * rather than the file the viewer read — answered as no baseline rather than as
 * an empty one, so the gutter is left alone instead of marking the whole file.
 */
function noBaseline(): Result<GitFileBase> {
  return { ok: false, error: { code: 'ENODIFF', message: 'This file has no line diff' } }
}

function toGitError(error: unknown): FsError {
  const err = error as { code?: number | string; message?: string; stderr?: string; stdout?: string }
  if (typeof err.code === 'string') {
    return { code: err.code, message: err.message ?? 'git failed' }
  }
  // git prints its own diagnosis on stderr; the exec error's `message` repeats
  // the whole command line, so the diagnosis is the useful half.
  const detail = (err.stderr || err.stdout || err.message || '').toString().trim()
  // `execFile` reports a non-zero exit as a numeric `code`, and git's 128 covers
  // both "not a repository" and a failed push (no upstream, auth, a rejected
  // refspec). Only the first is the one failure that is not a failure.
  if (err.code === 128 && /not a git repository/i.test(detail)) {
    return { code: 'ENOTREPO', message: 'Not a git repository' }
  }
  return { code: 'EGIT', message: detail || 'git failed' }
}

interface RepoInfo {
  root: string
  /** This work tree's own git directory: the one holding its `index` and `HEAD`. */
  gitDir: string
  /** The shared one, where `refs` live — the same directory outside a worktree. */
  commonDir: string
}

/**
 * Which work tree a directory belongs to, remembered per directory. Only the
 * positive answers are cached: "not a repository" is re-asked every time, so a
 * `git init` behind the app's back is noticed on the next listing rather than
 * being denied for as long as the app runs. A positive answer cannot go stale in
 * a way that matters — a work tree's root is not a thing that moves.
 */
const repos = new Map<string, RepoInfo>()

async function resolveRepo(dir: string): Promise<RepoInfo | null> {
  const cached = repos.get(dir)
  if (cached !== undefined) return cached

  try {
    const stdout = await git(['-C', dir, ...REPO_ARGS])
    const [root, gitDir, commonDir] = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (!root || !gitDir) return null

    const info: RepoInfo = { root, gitDir, commonDir: commonDir || gitDir }
    repos.set(dir, info)
    return info
  } catch {
    return null
  }
}

/**
 * A read a moment ago is worth reusing: both panes refresh together, and a
 * directory change reaches the renderer twice (once as the listing's own
 * notification, once as git's), so the same repository would otherwise be read
 * two or three times to answer the same question. The window is short enough
 * that nothing a user can see is stale behind it, and every write we hear about
 * drops the entry outright.
 */
const FRESH_MS = 200

const statusCache = new Map<string, { at: number; result: Result<GitStatus> }>()
const statusInFlight = new Map<string, Promise<Result<GitStatus>>>()

async function readStatus(repo: RepoInfo): Promise<Result<GitStatus>> {
  try {
    const stdout = await git(['-C', repo.root, ...STATUS_ARGS])
    const result: Result<GitStatus> = { ok: true, data: parseStatus(stdout, repo.root) }
    statusCache.set(repo.root, { at: Date.now(), result })
    return result
  } catch (error) {
    return { ok: false, error: toGitError(error) }
  }
}

/**
 * The work tree's status for a directory, including the cheap negative answers
 * (no git, not a repository). Exported for the listing handler, which carries the
 * answer in the listing itself so a pane's marks cost no round trip of their own.
 */
export async function statusFor(dir: string): Promise<Result<GitStatus>> {
  if (!(await gitAvailable())) return notARepo<GitStatus>()

  const repo = await resolveRepo(dir)
  if (!repo) return notARepo<GitStatus>()

  const cached = statusCache.get(repo.root)
  if (cached !== undefined && Date.now() - cached.at < FRESH_MS) return cached.result

  // Two panes asking at once share one status read rather than starting two.
  const inFlight = statusInFlight.get(repo.root)
  if (inFlight !== undefined) return inFlight

  const promise = readStatus(repo).finally(() => statusInFlight.delete(repo.root))
  statusInFlight.set(repo.root, promise)
  return promise
}

/**
 * The viewer's baseline: what HEAD holds for one path, so the editor can mark
 * the lines the working copy has changed. The blob is returned as it is — no
 * smudge filters — which is what git's own diff compares against; a
 * `core.autocrlf` checkout can differ from it in line endings, and the viewer
 * ignores those because it compares line by line.
 *
 * A path HEAD has no blob for — a file that is new, untracked or ignored — is
 * deliberately not an error: it comes back with `exists` false and empty text,
 * so every line of the working copy reads as added. The caller has already asked
 * the pane's own git view whether the file is changed, so an ignored path never
 * arrives here to be misread.
 */
async function readFileBase(target: string): Promise<Result<GitFileBase>> {
  if (!(await gitAvailable())) return notARepo<GitFileBase>()

  // `git -C` has to be pointed at a directory, so the lookup walks up from the
  // file's own folder; the repository it names is the one the file belongs to.
  const repo = await resolveRepo(dirname(target))
  if (!repo) return notARepo<GitFileBase>()

  const rel = relativeToRoot(repo.root, target)
  if (rel === null) return notARepo<GitFileBase>()

  // A symlink is tracked for what it points at, not for what its target holds, so
  // HEAD's blob for it is the link's text — comparing that with the file the
  // viewer was actually handed would mark nonsense. No baseline is the honest
  // answer, and the gutter simply stays empty.
  try {
    if ((await lstat(target)).isSymbolicLink()) return noBaseline()
  } catch {
    return noBaseline()
  }

  let stdout: string
  try {
    stdout = await git(['-C', repo.root, 'show', `HEAD:${rel}`])
  } catch {
    // No blob in HEAD. An untracked path is new content and reads as all added;
    // an ignored one is not git's to show at all, so it gets no baseline — the
    // same nothing the panes' dots say about it.
    if (await isIgnored(repo.root, rel)) return noBaseline()
    return { ok: true, data: { text: '', exists: false } }
  }

  // A baseline larger than the viewer would ever show cannot be compared against
  // a buffer that was itself truncated: the tail would read as one huge deletion.
  if (Buffer.byteLength(stdout, 'utf8') > BASE_MAX_BYTES) {
    return {
      ok: false,
      error: { code: 'ETOOLARGE', message: 'The HEAD version is too large to diff' }
    }
  }

  return { ok: true, data: { text: stdout, exists: true } }
}

/**
 * Whether git ignores a path. `check-ignore` answers with its exit code alone,
 * so resolution means ignored and a rejection is the ordinary "not ignored"; an
 * error it cannot answer with is read the same as not ignored, which only ever
 * means the file is taken as new content.
 */
async function isIgnored(root: string, rel: string): Promise<boolean> {
  try {
    await git(['-C', root, 'check-ignore', '-q', '--', rel])
    return true
  } catch {
    return false
  }
}

/**
 * A path relative to the work tree's root, forward-slashed for the `HEAD:<rel>`
 * revision git takes. Null when the path is not under the root the way the two
 * spellings have to line up — which should not happen, but is better answered
 * than guessed past.
 */
function relativeToRoot(root: string, target: string): string | null {
  const base = root.replace(/[\\/]+$/, '')
  const separator = base.includes('\\') ? '\\' : '/'
  if (!target.startsWith(base + separator)) return null
  return target.slice(base.length + 1).replace(/\\/g, '/')
}

/**
 * The debounce the directory watch uses, to the same purpose: one action — a
 * `git switch`, which rewrites the index, HEAD and half the work tree — is a
 * burst of events, and each notification costs a status read.
 */
const DEBOUNCE_MS = 200
const MAX_WAIT_MS = 750

interface RepoWatch {
  watchers: FSWatcher[]
  /** Per-webContents subscription count, exactly as the directory watch has. */
  refs: Map<number, number>
}

const watchedRepos = new Map<string, RepoWatch>()
const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; startedAt: number }>()
const hooked = new Set<number>()

function closeRepo(root: string): void {
  const entry = watchedRepos.get(root)
  if (!entry) return
  watchedRepos.delete(root)

  const timer = pending.get(root)
  if (timer !== undefined) {
    clearTimeout(timer.timer)
    pending.delete(root)
  }

  for (const watcher of entry.watchers) {
    try {
      watcher.close()
    } catch {
      // Already closed.
    }
  }
}

function notify(root: string): void {
  const entry = watchedRepos.get(root)
  if (!entry) return

  const payload: GitChangeEvent = { root }
  for (const id of entry.refs.keys()) {
    const target = webContents.fromId(id)
    if (target && !target.isDestroyed()) target.send('git:changed', payload)
  }
}

function fire(root: string): void {
  pending.delete(root)
  notify(root)
}

function scheduleNotify(root: string): void {
  const now = Date.now()
  const existing = pending.get(root)

  if (existing) {
    clearTimeout(existing.timer)
    const elapsed = now - existing.startedAt
    const delay = Math.max(0, Math.min(DEBOUNCE_MS, MAX_WAIT_MS - elapsed))
    existing.timer = setTimeout(() => fire(root), delay)
    return
  }

  pending.set(root, { startedAt: now, timer: setTimeout(() => fire(root), DEBOUNCE_MS) })
}

function watchTargets(repo: RepoInfo): string[] {
  // The work tree's own git directory carries `index` and `HEAD`, which is what a
  // stage, a commit and a checkout touch; the shared one carries the refs, and
  // `refs/heads` is where a branch ref is rewritten without either of those
  // moving. Watching a directory is not recursive, so each is named.
  return [...new Set([repo.gitDir, repo.commonDir, join(repo.commonDir, 'refs', 'heads')])]
}

function addRepoRef(root: string, repo: RepoInfo, owner: number): void {
  let entry = watchedRepos.get(root)

  if (!entry) {
    const watchers: FSWatcher[] = []
    for (const target of watchTargets(repo)) {
      try {
        watchers.push(watchPath(target, { persistent: false }, () => scheduleNotify(root)))
      } catch {
        // A directory that is not there is simply not watched; the panes still
        // read the status they asked for.
      }
    }
    if (watchers.length === 0) return

    entry = { watchers, refs: new Map() }
    watchedRepos.set(root, entry)
  }

  entry.refs.set(owner, (entry.refs.get(owner) ?? 0) + 1)
}

function releaseRepoRef(root: string, owner: number): void {
  const entry = watchedRepos.get(root)
  if (!entry) return

  const count = (entry.refs.get(owner) ?? 0) - 1
  if (count > 0) entry.refs.set(owner, count)
  else entry.refs.delete(owner)

  if (entry.refs.size === 0) closeRepo(root)
}

function hookOwner(owner: number): void {
  if (hooked.has(owner)) return
  const target = webContents.fromId(owner)
  if (!target) return

  hooked.add(owner)
  target.once('destroyed', () => {
    hooked.delete(owner)
    for (const root of [...watchedRepos.keys()]) {
      const entry = watchedRepos.get(root)
      if (!entry || !entry.refs.has(owner)) continue
      entry.refs.delete(owner)
      if (entry.refs.size === 0) closeRepo(root)
    }
  })
}

/**
 * A directory the app already watches changed on disk, and it is inside a known
 * work tree — so that repository's answer is now wrong, whether or not the pane
 * looking at it is the pane that changed. The cache entry goes, and every pane
 * watching that work tree is told, which is what keeps the *other* pane's markers
 * honest when a file is edited in one of them.
 */
export function noteDirectoryChanged(dir: string): void {
  const repo = repos.get(dir)
  if (!repo) return

  statusCache.delete(repo.root)
  scheduleNotify(repo.root)
}

/**
 * A write of our own to a repository. The status a moment ago is now wrong, so
 * its cached answer goes and every pane watching the work tree is told — the
 * same path a directory write takes, since a commit or a push is exactly that
 * from a reader's point of view. The `.git` watcher would usually fire on its
 * own (the index, HEAD and the refs all move), but telling the panes here means
 * the answer does not wait on a debounce it did not need to earn.
 */
function noteRepoWritten(root: string): void {
  statusCache.delete(root)
  scheduleNotify(root)
}

/**
 * How many pathspecs one `git add` call takes. A whole work tree's first commit
 * can mark tens of thousands of entries, and an argv of that many paths would run
 * into the system's argument limit — so the selection is staged in batches. Each
 * call is a few milliseconds, and the entries are independent, so a batch is
 * just as faithful as one call over all of them.
 */
const ADD_BATCH = 1000

/**
 * The paths whose deletion is already in the index and gone from the work tree.
 * `git add -A` cannot be pointed at one — it matches no index entry and no file,
 * so git refuses the whole batch with `pathspec ... did not match any files` —
 * and nothing needs staging for it either: the commit takes the deletion from the
 * index. A path's last status record wins, as it does in the pane's own view, so
 * a deleted file that has since been written again is not one of these (its
 * untracked record is what the row shows). The paths are git's own,
 * forward-slashed and relative, which is how a spec is looked up.
 */
function stagedDeletedPaths(status: GitStatus): Set<string> {
  const latest = new Map<string, GitFileStatus>()
  for (const file of status.files) latest.set(file.path, file)

  const paths = new Set<string>()
  for (const [path, file] of latest) {
    if (file.index === 'D' && file.worktree === '.') paths.add(path)
  }
  return paths
}

/**
 * Stage the entries the user picked and commit them, in one gesture. The commit
 * list on the pane is what picks them: every path handed here was a changed
 * entry the user left marked, so `add -A` is run against exactly those paths
 * rather than the whole tree. `-A` is what lets a selected deletion and a
 * selected new folder be staged by the same call as an ordinary modification.
 * A path whose deletion is already staged is left out of the add — `git add`
 * refuses a pathspec that matches no index entry and no file — and the commit
 * takes that deletion from the index, which is where it already is.
 *
 * The paths are turned into work-tree-relative ones because that is what git
 * prints and what its pathspec is written in on every platform; a path outside
 * the work tree is refused rather than silently dropped, since committing less
 * than the user marked would be worse than a refusal.
 *
 * The message is passed as a single `-m` argument rather than on stdin: a
 * multi-line string is one argv element, git takes its first line as the
 * subject and the rest as the body, and nothing has to be shell-quoted. The
 * new commit's oid is read back rather than parsed out of the commit's own
 * output, which is meant for a human.
 */
async function commitPaths(
  root: string,
  message: string,
  paths: string[],
  report: ProgressReporter
): Promise<Result<GitCommitResult>> {
  if (!(await gitAvailable())) return notARepo<GitCommitResult>()

  const specs: string[] = []
  for (const path of paths) {
    const rel = relative(root, path)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
      return {
        ok: false,
        error: { code: 'EINVAL', message: `${path} is outside the work tree` }
      }
    }
    specs.push(rel)
  }
  if (specs.length === 0) {
    return {
      ok: false,
      error: { code: 'EINVAL', message: 'Select at least one changed entry to commit' }
    }
  }

  try {
    // A deletion that is already staged has nothing left for `git add` to take —
    // naming it would fail the whole batch with `pathspec ... did not match any
    // files` — so it is left to the commit, which takes it from the index. The
    // status is the git answer to "is it still in the index", so nothing here has
    // to guess from the filesystem.
    const staged = await statusFor(root)
    const alreadyStaged = staged.ok ? stagedDeletedPaths(staged.data) : new Set<string>()
    const toAdd = specs.filter((spec) => !alreadyStaged.has(spec.split(sep).join('/')))

    // A staged path is the one count this gesture can honestly report: the add
    // batches are known, and the commit after them has nothing to divide by. A
    // deletion already in the index counts as done — it needs no add. A `done` of
    // zero says the first batch is still in flight, so the dialog shows motion
    // rather than a determinate line that has not moved.
    const doneBefore = specs.length - toAdd.length
    if (toAdd.length > 0) {
      report({ phase: 'staging', done: doneBefore, total: specs.length, fraction: null })
      for (let at = 0; at < toAdd.length; at += ADD_BATCH) {
        await gitWith(
          ['-C', root, 'add', '-A', '--', ...toAdd.slice(at, at + ADD_BATCH)],
          COMMIT_TIMEOUT_MS
        )
        report({
          phase: 'staging',
          done: doneBefore + Math.min(at + ADD_BATCH, toAdd.length),
          total: specs.length,
          fraction: null
        })
      }
    }
    report({ phase: 'committing', done: specs.length, total: specs.length, fraction: null })
    await gitWith(['-C', root, 'commit', '-m', message], COMMIT_TIMEOUT_MS)
    const oid = (await gitWith(['-C', root, 'rev-parse', 'HEAD'], TIMEOUT_MS)).trim()
    noteRepoWritten(root)
    return { ok: true, data: { oid } }
  } catch (error) {
    return { ok: false, error: toGitError(error) }
  }
}

/**
 * Put deleted paths back as git has them. Read by the pane's deleted row, whose
 * one gesture this is: a path the index still holds is restored from the index
 * (so a modification that was staged and then deleted comes back with the content
 * that was staged), while one the index has already marked deleted is restored
 * from HEAD on both sides — which undoes the staged deletion as well. A folder
 * restores every deleted record under it, from the status this reads once, and an
 * unmerged path is refused: restoring is not a resolution.
 *
 * The records are what decide, not the paths the user named, because a folder's
 * deletions can be a mix of the two sides. A status that already matches the
 * classification is the one that produced the row, so the answer is consistent
 * with what the user was looking at; anything else under the path is left alone.
 */
async function restorePaths(root: string, paths: string[]): Promise<Result<GitRestoreResult>> {
  if (!(await gitAvailable())) return notARepo<GitRestoreResult>()

  const status = await statusFor(root)
  if (!status.ok) return { ok: false, error: status.error }

  // Work-tree-relative the way git prints them, so a status record and a path the
  // user named can be compared the same way on every platform.
  const wanted: string[] = []
  for (const path of paths) {
    const rel = relative(root, path)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
      return {
        ok: false,
        error: { code: 'EINVAL', message: `${path} is outside the work tree` }
      }
    }
    wanted.push(rel.split(sep).join('/'))
  }
  const under = (rel: string): boolean =>
    wanted.some((base) => rel === base || rel.startsWith(`${base}/`))

  const fromHead: string[] = []
  const fromIndex: string[] = []
  const conflicted: string[] = []

  for (const file of status.data.files) {
    // A `/`-suffixed record is a wholly untracked directory, which is no deletion.
    if (file.path.endsWith('/') || !under(file.path)) continue
    const index = file.index === '.' ? ' ' : file.index
    const worktree = file.worktree === '.' ? ' ' : file.worktree
    if (isUnmerged(index, worktree)) conflicted.push(file.path)
    else if (index === 'D') fromHead.push(file.path)
    else if (worktree === 'D') fromIndex.push(file.path)
  }

  if (conflicted.length > 0) {
    return {
      ok: false,
      error: {
        code: 'EGIT',
        message: `${conflicted[0]} is unmerged — resolve the conflict to restore it`
      }
    }
  }
  if (fromHead.length + fromIndex.length === 0) {
    return {
      ok: false,
      error: { code: 'ENOENT', message: 'Nothing to restore — the path is not deleted' }
    }
  }

  try {
    for (let at = 0; at < fromHead.length; at += ADD_BATCH) {
      await gitWith(
        [
          '-C',
          root,
          'restore',
          '--source=HEAD',
          '--staged',
          '--worktree',
          '--',
          ...fromHead.slice(at, at + ADD_BATCH)
        ],
        COMMIT_TIMEOUT_MS
      )
    }
    for (let at = 0; at < fromIndex.length; at += ADD_BATCH) {
      await gitWith(
        ['-C', root, 'restore', '--worktree', '--', ...fromIndex.slice(at, at + ADD_BATCH)],
        COMMIT_TIMEOUT_MS
      )
    }
    noteRepoWritten(root)
    return { ok: true, data: { restored: paths } }
  } catch (error) {
    return { ok: false, error: toGitError(error) }
  }
}

/**
 * Push the current branch to its upstream. No refspec is named: `git push` with
 * none is exactly "the branch I am on goes where it already goes", which is the
 * only thing the dialog offers. A branch with no upstream is the caller's to
 * refuse, so the failure comes back as git's own words rather than a second
 * guess at them. `GIT_TERMINAL_PROMPT=0` means a credential that is not already
 * cached fails fast instead of hanging on a prompt nobody can answer.
 */
async function pushBranch(root: string, report: ProgressReporter): Promise<Result<GitPushResult>> {
  if (!(await gitAvailable())) return notARepo<GitPushResult>()

  try {
    const branch = (
      await gitWith(['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], TIMEOUT_MS)
    ).trim()
    report({ phase: 'pushing', done: 0, total: 0, fraction: null })
    // git rewrites one stderr line with `\r` as objects go out, so the last
    // "Writing objects: N%" in what has been said is the one in flight. Until it
    // says anything the push has no number, and the dialog shows motion.
    let said = ''
    let fraction: number | null = null
    await gitWatchingStderr(['-C', root, 'push', '--progress'], PUSH_TIMEOUT_MS, (chunk) => {
      said += chunk
      const matches = [...said.matchAll(/Writing objects:\s*(\d+)%/g)]
      const last = matches[matches.length - 1]
      if (!last) return
      const percent = Number(last[1])
      if (!Number.isFinite(percent) || percent < 0) return
      const next = Math.min(1, percent / 100)
      if (fraction !== null && next <= fraction) return
      fraction = next
      report({ phase: 'pushing', done: 0, total: 0, fraction })
    })
    noteRepoWritten(root)
    return { ok: true, data: { branch } }
  } catch (error) {
    // A push that failed part-way through still has its progress updates on
    // stderr, written as carriage-return lines. The diagnosis is what the user
    // needs, so those are dropped before git's words reach the dialog.
    const failure = error as { stderr?: string }
    if (typeof failure.stderr === 'string') failure.stderr = failure.stderr.replace(/[^\n]*\r/g, '')
    return { ok: false, error: toGitError(failure) }
  }
}

export function registerGitHandlers(): void {
  ipcMain.handle('git:status', (_event, dir: string): Promise<Result<GitStatus>> => {
    if (typeof dir !== 'string' || dir.length === 0) return Promise.resolve(notARepo<GitStatus>())
    return statusFor(dir)
  })

  ipcMain.handle(
    'git:file-base',
    (_event, path: string): Promise<Result<GitFileBase>> => {
      if (typeof path !== 'string' || path.length === 0) {
        return Promise.resolve({
          ok: false,
          error: { code: 'EINVAL', message: 'No path to look up' }
        })
      }
      return readFileBase(path)
    }
  )

  ipcMain.handle('git:watch', async (event, root: string) => {
    if (typeof root !== 'string' || root.length === 0) return
    if (!(await gitAvailable())) return
    const repo = await resolveRepo(root)
    if (!repo) return
    hookOwner(event.sender.id)
    addRepoRef(repo.root, repo, event.sender.id)
  })

  ipcMain.handle('git:unwatch', async (event, root: string) => {
    if (typeof root !== 'string' || root.length === 0) return
    const repo = await resolveRepo(root)
    if (!repo) return
    releaseRepoRef(repo.root, event.sender.id)
  })

  // The two write paths. They take the work tree's root (`GitStatus.root`)
  // rather than an arbitrary directory, because that is what the pane's own git
  // view carries and what every cache and watcher here is keyed by.
  ipcMain.handle(
    'git:commit',
    (
      event,
      root: string,
      message: string,
      paths: string[]
    ): Promise<Result<GitCommitResult>> => {
      if (typeof root !== 'string' || root.length === 0) return Promise.resolve(notARepo<GitCommitResult>())
      const text = typeof message === 'string' ? message.trim() : ''
      if (text.length === 0) {
        return Promise.resolve({
          ok: false,
          error: { code: 'EINVAL', message: 'A commit message is required' }
        })
      }
      if (
        !Array.isArray(paths) ||
        paths.some((path) => typeof path !== 'string' || path.length === 0)
      ) {
        return Promise.resolve({
          ok: false,
          error: { code: 'EINVAL', message: 'Select at least one changed entry to commit' }
        })
      }
      return commitPaths(root, text, paths, (progress) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('git:progress', { root, ...progress })
        }
      })
    }
  )

  ipcMain.handle(
    'git:push',
    (event, root: string): Promise<Result<GitPushResult>> => {
      if (typeof root !== 'string' || root.length === 0) return Promise.resolve(notARepo<GitPushResult>())
      return pushBranch(root, (progress) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('git:progress', { root, ...progress })
        }
      })
    }
  )

  ipcMain.handle(
    'git:restore',
    (_event, root: string, paths: string[]): Promise<Result<GitRestoreResult>> => {
      if (typeof root !== 'string' || root.length === 0) {
        return Promise.resolve(notARepo<GitRestoreResult>())
      }
      if (
        !Array.isArray(paths) ||
        paths.length === 0 ||
        paths.some((path) => typeof path !== 'string' || path.length === 0)
      ) {
        return Promise.resolve({
          ok: false,
          error: { code: 'EINVAL', message: 'Select a deleted entry to restore' }
        })
      }
      return restorePaths(root, paths)
    }
  )
}

export function closeAllGitWatchers(): void {
  for (const root of [...watchedRepos.keys()]) closeRepo(root)
}
