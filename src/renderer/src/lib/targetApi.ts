import type {
  McGitApi,
  McFsApi,
  McPtyApi,
  McQuickCdApi,
  RelayProgress,
  RelayStatus
} from '@shared/api'
import type { Target, TargetApi } from '@shared/target'

export type { TargetApi } from '@shared/target'
import type {
  CopyOutcome,
  DeleteOutcome,
  DirListing,
  DirSize,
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
  GitRestoreResult,
  GitStatus,
  HideOutcome,
  ImagePreview,
  MountUsage,
  MoveOutcome,
  PtySpawnOptions,
  PtyStateSnapshot,
  Result
} from '@shared/types'

/**
 * The API a workspace uses, scoped to its target. Local is main's own bridge,
 * handed through untouched; root and ssh are the same operations asked of an
 * relay over `remote:request`. The panes and the shell call the same interface
 * either way, so a workspace on a remote host needs no second code path above
 * this file — only the target that built the API differs.
 *
 * See docs/design.md, "One protocol, three transports".
 */

function toResult<T>(response: { ok: boolean; data?: unknown; error?: { code: string; message: string } }): Result<T> {
  if (response.ok) return { ok: true, data: response.data as T }
  return {
    ok: false,
    error: response.error ?? { code: 'EUNKNOWN', message: 'The relay returned no answer' }
  }
}

function toBase64(bytes: Uint8Array): string {
  // btoa takes a binary string; chunking keeps a large file from blowing the
  // argument limit on String.fromCharCode.
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/**
 * The home directory, asked once per target and remembered here. It does not
 * change under the app, and on a remote it is a round trip: the second pane of a
 * workspace, and every later tab on the same host, would otherwise pay for the
 * same answer again. A failure is not remembered — an empty answer is what a
 * dropped connection looks like, and the next ask should try again.
 */
const homes = new Map<string, Promise<string>>()

function cachedHome(id: string, ask: () => Promise<string>): Promise<string> {
  const known = homes.get(id)
  if (known !== undefined) return known
  const pending = ask().then((home) => {
    if (home === '') homes.delete(id)
    return home
  })
  homes.set(id, pending)
  return pending
}

function remoteFs(target: Target): McFsApi {
  const id = target.id
  const request = window.mc.remote.request

  return {
    home: () =>
      cachedHome(id, async () => {
        const response = await request(id, 'fs:home', {})
        return response.ok ? String(response.data ?? '') : ''
      }),
    list: async (dir) => toResult<DirListing>(await request(id, 'fs:list', { path: dir })),
    // The commit list is local-only, and a relay has no op for reading a set of
    // known paths: a remote pane never asks, and answering ENOTSUP keeps it so.
    statEntries: async () => ({
      ok: false,
      error: { code: 'ENOTSUP', message: 'The commit list is local only' }
    }),
    find: async (findId: string, options: FindOptions) =>
      toResult<FindOutcome>(
        await request(id, 'find:run', {
          id: findId,
          path: options.start,
          mask: options.mask,
          content: options.content,
          patterns: options.patterns,
          recursive: options.recursive,
          caseSensitive: options.caseSensitive
        })
      ),
    cancelFind: (findId: string) => {
      void request(id, 'find:cancel', { id: findId }).catch(() => {})
    },
    onFindHits: (handler: (event: FindHitsEvent) => void) => {
      return window.mc.remote.onEvent((event) => {
        if (event.targetId !== id || event.type !== 'find:hit') return
        if (typeof event.id !== 'string' || !Array.isArray(event.hits)) return
        handler({
          id: event.id,
          hits: event.hits as FindHit[],
          found: typeof event.found === 'number' ? event.found : event.hits.length
        })
      })
    },
    onFindProgress: (handler: (event: FindProgress) => void) => {
      return window.mc.remote.onEvent((event) => {
        if (event.targetId !== id || event.type !== 'find:progress') return
        if (typeof event.id !== 'string') return
        handler({
          id: event.id,
          dirs: typeof event.dirs === 'number' ? event.dirs : 0,
          files: typeof event.files === 'number' ? event.files : 0,
          found: typeof event.found === 'number' ? event.found : 0,
          current: typeof event.current === 'string' ? event.current : ''
        })
      })
    },
    dirSize: async (path) => toResult<DirSize>(await request(id, 'fs:dirSize', { path })),
    diskUsage: async (path) => toResult<DiskUsage>(await request(id, 'fs:diskUsage', { path })),
    mounts: async (path) => toResult<MountUsage[]>(await request(id, 'fs:mounts', { path })),
    cancelDirSize: () => {
      // A remote walk is one request; there is no in-flight walk to cancel from
      // here. The pane's own epoch still stops it waiting for the answer.
    },
    onDirSizeProgress: () => () => {
      // The relay answers a size walk in one piece rather than streaming it.
    },
    read: async (path) => {
      const response = await request(id, 'fs:read', { path })
      if (!response.ok) {
        return { ok: false, error: response.error ?? { code: 'EUNKNOWN', message: 'read failed' } }
      }
      const meta = (response.data ?? {}) as { path?: string; truncated?: boolean }
      const text = new TextDecoder().decode(response.blob ?? new Uint8Array())
      return {
        ok: true,
        data: { path: meta.path ?? path, text, truncated: Boolean(meta.truncated) } satisfies FileContent
      }
    },
    readImage: async (path) => {
      const response = await request(id, 'fs:readImage', { path })
      if (!response.ok) {
        return { ok: false, error: response.error ?? { code: 'EUNKNOWN', message: 'read failed' } }
      }
      const meta = (response.data ?? {}) as { mime?: string }
      const base64 = toBase64(response.blob ?? new Uint8Array())
      return {
        ok: true,
        data: { dataUrl: `data:${meta.mime ?? 'application/octet-stream'};base64,${base64}` } satisfies ImagePreview
      }
    },
    // A picture a document names by URL is not on the target's disk, so main
    // fetches it here, as it does for a local pane.
    docImage: (url) => window.mc.fs.docImage(url),
    imageSize: async (path) => {
      // The relay has no header reader of its own; main takes a small prefix and
      // reads the shape here, where the footer's measurement matters.
      return await window.mc.remote.imageSize(id, path)
    },
    thumbnail: async () => ({
      // A remote relay has no resize step, so a tile cannot be cut there. The
      // pane draws the entry's icon instead, which is a smaller loss than
      // shipping whole pictures over the wire for every cell of a wall.
      ok: false,
      error: { code: 'ENOTSUP', message: 'Thumbnails are drawn on the local machine only' }
    }),
    canTranscode: async () => {
      const response = await request(id, 'fs:canTranscode', {})
      return response.ok ? Boolean(response.data) : false
    },
    canArchive: async () => {
      const response = await request(id, 'fs:canArchive', {})
      return response.ok ? Boolean(response.data) : false
    },
    videoCodec: async (path) => {
      const response = await request(id, 'fs:videoCodec', { path })
      return response.ok ? ((response.data as string | null) ?? null) : null
    },
    videoDuration: async (path) => {
      const response = await request(id, 'fs:videoDuration', { path })
      return response.ok ? ((response.data as number | null) ?? null) : null
    },
    // A PDF is rendered by poppler on this machine, from a copy main fetched, so
    // whether it can be rendered is the local probe's answer whatever the host.
    canRenderPdf: async () => window.mc.fs.canRenderPdf(),
    pdfInfo: async (path) => window.mc.remote.pdfInfo(id, path),
    pdfPage: async (path, page, width) => window.mc.remote.pdfPage(id, path, page, width),
    pdfText: async (path, page) => window.mc.remote.pdfText(id, path, page),
    // A model is parsed here too, and a CAD document is meshed by the local
    // FreeCAD; the bytes are fetched over the relay when the display asks.
    canRenderModel: async () => window.mc.fs.canRenderModel(),
    readModel: async (path, requestId) => window.mc.remote.readModel(id, path, requestId),
    cancelModelRead: async (requestId) => window.mc.fs.cancelModelRead(requestId),
    write: async (path, text) => {
      const response = await request(id, 'fs:write', { path }, new TextEncoder().encode(text))
      return toResult<string>(response)
    },
    open: async (path, onProgress) => {
      const stop = onProgress
        ? window.mc.remote.onEvent((event) => {
            if (event.targetId !== id || event.type !== 'open:progress' || event.path !== path) return
            onProgress(
              typeof event.loaded === 'number' ? event.loaded : 0,
              typeof event.total === 'number' ? event.total : 0
            )
          })
        : () => {}
      try {
        return await window.mc.remote.openCopy(id, path)
      } catch (error) {
        return error instanceof Error ? error.message : 'The file could not be opened'
      } finally {
        stop()
      }
    },
    openExternal: (url) => window.mc.fs.openExternal(url),
    reveal: async (path) => {
      const response = await request(id, 'fs:reveal', { path })
      if (!response.ok) throw new Error(response.error?.message ?? 'reveal failed')
    },
    rename: async (source, next) =>
      toResult<string>(await request(id, 'fs:rename', { source, target: next })),
    relink: async (link, next) =>
      toResult<string>(await request(id, 'fs:relink', { path: link, target: next })),
    mkdir: async (dir, name) => toResult<string>(await request(id, 'fs:mkdir', { dir, name })),
    copy: async (_id, sources, destination, baseDir) =>
      toResult<CopyOutcome>(await request(id, 'fs:copy', { sources, destination, baseDir })),
    move: async (_id, sources, destination, baseDir) =>
      toResult<MoveOutcome>(await request(id, 'fs:move', { sources, destination, baseDir })),
    // Reading an archive is this machine's job — the relay has no 7z and no
    // archive ops — so a pane on a host cannot extract from one at all.
    extract: async () => ({
      ok: false,
      error: { code: 'ENOTSUP', message: 'Archives are read on the local machine only' }
    }),
    // The writer is the same local 7z, so a host's pane has none either.
    compress: async () => ({
      ok: false,
      error: { code: 'ENOTSUP', message: 'Archives are written on the local machine only' }
    }),
    // A cross-target transfer is the window's, not a host's: neither end can
    // answer for the other, so these go to main's own bridge, which can reach
    // both. See `runCrossTransfer` in main.
    crossCopy: (transferId, sourceTarget, sources, destTarget, destination, baseDir) =>
      window.mc.fs.crossCopy(transferId, sourceTarget, sources, destTarget, destination, baseDir),
    crossMove: (transferId, sourceTarget, sources, destTarget, destination, baseDir) =>
      window.mc.fs.crossMove(transferId, sourceTarget, sources, destTarget, destination, baseDir),
    cancelTransfer: () => {
      // A relay copy is one request; there is no in-flight copy to interrupt
      // from here. The dialog's own stop still takes the transfer off screen.
    },
    onTransferProgress: () => () => {
      // The relay answers a copy in one piece rather than streaming it.
    },
    onMeasureProgress: () => () => {
      // A remote source is weighed on the host in one request, so there is no
      // count to stream back while it runs.
    },
    onTransferConflict: () => () => {
      // A remote transfer cannot be asked mid-copy: the relay does not hold one
      // open for an answer. A collision there fails its entry, as it always did.
    },
    answerTransferConflict: () => {},
    remove: async (_id, targets) => toResult<DeleteOutcome>(await request(id, 'fs:delete', { targets })),
    hideAdd: async (dir, names) =>
      toResult<HideOutcome>(await request(id, 'fs:hideAdd', { dir, names })),
    hideRemove: async (dir, names) =>
      toResult<HideOutcome>(await request(id, 'fs:hideRemove', { dir, names })),
    watch: async (dir) => {
      await request(id, 'fs:watch', { path: dir })
    },
    unwatch: async (dir) => {
      await request(id, 'fs:unwatch', { path: dir })
    },
    onChanged: (handler: (event: FsChangeEvent) => void) => {
      return window.mc.remote.onEvent((event) => {
        if (event.targetId !== id || event.type !== 'fs:changed') return
        if (typeof event.path === 'string') handler({ path: event.path })
      })
    }
  }
}

function remotePty(target: Target): McPtyApi {
  const id = target.id
  const request = window.mc.remote.request

  return {
    create: async (ptyId, options: PtySpawnOptions) => {
      await request(id, 'pty:create', {
        id: ptyId,
        path: options.cwd,
        cols: options.cols,
        rows: options.rows,
        ...(options.view ? { view: options.view } : {})
      })
    },
    write: (ptyId, data) => {
      void request(id, 'pty:write', { id: ptyId, data })
    },
    resize: (ptyId, cols, rows) => {
      void request(id, 'pty:resize', { id: ptyId, cols, rows })
    },
    kill: (ptyId) => {
      void request(id, 'pty:kill', { id: ptyId })
    },
    state: async (ptyId) => {
      const response = await request(id, 'pty:state', { id: ptyId })
      if (!response.ok) return { cwd: null, idle: false, mux: false } satisfies PtyStateSnapshot
      const data = (response.data ?? {}) as { cwd?: string | null; idle?: boolean; mux?: boolean }
      return {
        cwd: data.cwd ?? null,
        idle: Boolean(data.idle),
        mux: Boolean(data.mux)
      } satisfies PtyStateSnapshot
    },
    onState: (handler) => {
      return window.mc.remote.onEvent((event) => {
        if (event.targetId !== id || event.type !== 'pty:state') return
        if (typeof event.id !== 'string') return
        handler({
          id: event.id,
          cwd: typeof event.cwd === 'string' ? event.cwd : null,
          idle: Boolean(event.idle),
          mux: Boolean(event.mux)
        })
      })
    },
    onData: (handler) => {
      return window.mc.remote.onEvent((event) => {
        if (event.targetId !== id || event.type !== 'pty:data') return
        if (typeof event.id === 'string' && typeof event.data === 'string') {
          handler({
            id: event.id,
            data: event.data,
            view: typeof event.view === 'string' ? event.view : undefined
          })
        }
      })
    },
    onExit: (handler) => {
      return window.mc.remote.onEvent((event) => {
        if (event.targetId !== id || event.type !== 'pty:exit') return
        if (typeof event.id === 'string') {
          handler({
            id: event.id,
            exitCode: typeof event.exitCode === 'number' ? event.exitCode : 0,
            signal: typeof event.signal === 'number' ? event.signal : undefined
          })
        }
      })
    }
  }
}

/**
 * The host's own quick cd bookmarks, read and written where the paths mean
 * something: a relay target's list lives under `~/.config/monda/` on that host
 * for that user, so the laptop and the server never share a `/home/...` list.
 * Answers come back as the relay's `Result`; this wrapper throws on failure so
 * `useQuickCd` can put the previous list back.
 */
function remoteQuickCd(target: Target): McQuickCdApi {
  const id = target.id
  const request = window.mc.remote.request

  return {
    get: async () => {
      const response = await request(id, 'quickcd:get', {})
      if (!response.ok) {
        throw new Error(response.error?.message ?? 'The host did not answer with its quick cd list')
      }
      const data = response.data
      if (!Array.isArray(data)) return []
      return data.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    },
    set: async (directories) => {
      const response = await request(id, 'quickcd:set', { directories })
      if (!response.ok) {
        throw new Error(response.error?.message ?? 'The host could not save the quick cd list')
      }
    }
  }
}

function remoteGit(target: Target): McGitApi {
  const id = target.id
  const request = window.mc.remote.request

  return {
    status: async (dir) => toResult<GitStatus>(await request(id, 'git:status', { dir })),
    fileBase: async (path) => toResult<GitFileBase>(await request(id, 'git:fileBase', { path })),
    // Committing and pushing run on the machine the work tree is on, and the
    // relay has no such ops to ask for. A remote repository is browsed and
    // marked like a local one; it is written to in the terminal the relay runs.
    commit: async (
      _root: string,
      _message: string,
      _paths: string[]
    ): Promise<Result<GitCommitResult>> => ({
      ok: false,
      error: { code: 'ENOTSUP', message: 'Committing is done on the local machine only' }
    }),
    push: async () => ({
      ok: false,
      error: { code: 'ENOTSUP', message: 'Pushing is done on the local machine only' }
    }),
    restore: async (): Promise<Result<GitRestoreResult>> => ({
      ok: false,
      error: { code: 'ENOTSUP', message: 'Restoring is done on the local machine only' }
    }),
    watch: async (root) => {
      await request(id, 'git:watch', { path: root })
    },
    unwatch: async (root) => {
      await request(id, 'git:unwatch', { path: root })
    },
    onChanged: (handler: (event: GitChangeEvent) => void) => {
      return window.mc.remote.onEvent((event) => {
        if (event.targetId !== id || event.type !== 'git:changed') return
        if (typeof event.path === 'string') handler({ root: event.path })
      })
    },
    // Nothing on a host writes repository history through the app, so nothing
    // reports progress for it.
    onProgress: () => () => {}
  }
}

export function createTargetApi(target: Target): TargetApi {
  if (target.kind === 'local') {
    return {
      target,
      fs: window.mc.fs,
      pty: window.mc.pty,
      git: window.mc.git,
      quickCd: window.mc.quickCd,
      onProgress: () => () => {},
      onStatus: () => () => {},
      retry: async () => {}
    }
  }
  return {
    target,
    fs: remoteFs(target),
    pty: remotePty(target),
    git: remoteGit(target),
    quickCd: remoteQuickCd(target),
    onProgress: remoteProgress(target),
    onStatus: remoteStatus(target),
    retry: async () => {
      try {
        await window.mc.remote.retry(target.id)
      } catch {
        // The window is going away; there is nothing left to ask again.
      }
    }
  }
}

function remoteProgress(target: Target): (handler: (progress: RelayProgress) => void) => () => void {
  const id = target.id
  return (handler) =>
    window.mc.remote.onEvent((event) => {
      if (event.targetId !== id || event.type !== 'target:progress') return
      if (typeof event.phase === 'string') {
        handler({ phase: event.phase, value: typeof event.value === 'number' ? event.value : 0 })
      }
    })
}

/**
 * The connection's own state, as the workspace paints it. A dropped link is not
 * an error here: the app re-dials and replays, and the pane only needs to know
 * to show it is waiting and to re-list when it is back.
 */
function remoteStatus(target: Target): (handler: (status: RelayStatus) => void) => () => void {
  const id = target.id
  return (handler) =>
    window.mc.remote.onEvent((event) => {
      if (event.targetId !== id || event.type !== 'target:status') return
      const state = event.state
      if (state !== 'connecting' && state !== 'reconnecting' && state !== 'connected' && state !== 'failed') return
      handler({ state, message: typeof event.message === 'string' ? event.message : undefined })
    })
}
