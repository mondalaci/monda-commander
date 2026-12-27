import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { McApi, McRemoteEvent, RelayProgress } from '@shared/api'
import type { PickerAnswer } from '@shared/portal'
import type { CompressFormat } from '@shared/archive'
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
  ModelData,
  MountUsage,
  PixelSize,
  MoveOutcome,
  PtyDataEvent,
  PtyExitEvent,
  PtySpawnOptions,
  PtyStateEvent,
  PdfInfo,
  PdfPageText,
  PdfViewState,
  Result,
  MeasureProgress,
  TransferConflict,
  TransferProgress
} from '@shared/types'

const api: McApi = {
  platform: process.platform,
  fs: {
    home: () => ipcRenderer.invoke('fs:home'),
    list: (dir: string): Promise<Result<DirListing>> => ipcRenderer.invoke('fs:list', dir),
    statEntries: (paths: string[]): Promise<Result<DirEntry[]>> =>
      ipcRenderer.invoke('fs:stat-entries', paths),
    dirSize: (target: string): Promise<Result<DirSize>> =>
      ipcRenderer.invoke('fs:dir-size', target),
    diskUsage: (target: string): Promise<Result<DiskUsage>> =>
      ipcRenderer.invoke('fs:disk-usage', target),
    mounts: (target: string): Promise<Result<MountUsage[]>> =>
      ipcRenderer.invoke('fs:mounts', target),
    cancelDirSize: () => ipcRenderer.send('fs:dir-size-cancel'),
    onDirSizeProgress: (handler: (event: DirSizeProgress) => void) => {
      const listener = (_event: IpcRendererEvent, payload: DirSizeProgress) => handler(payload)
      ipcRenderer.on('fs:dir-size-progress', listener)
      return () => ipcRenderer.off('fs:dir-size-progress', listener)
    },
    find: (id: string, options: FindOptions): Promise<Result<FindOutcome>> =>
      ipcRenderer.invoke('fs:find', id, options),
    cancelFind: (id: string) => ipcRenderer.send('fs:find-cancel', id),
    onFindHits: (handler: (event: FindHitsEvent) => void) => {
      const listener = (_event: IpcRendererEvent, payload: FindHitsEvent) => handler(payload)
      ipcRenderer.on('fs:find-hits', listener)
      return () => ipcRenderer.off('fs:find-hits', listener)
    },
    onFindProgress: (handler: (event: FindProgress) => void) => {
      const listener = (_event: IpcRendererEvent, payload: FindProgress) => handler(payload)
      ipcRenderer.on('fs:find-progress', listener)
      return () => ipcRenderer.off('fs:find-progress', listener)
    },
    read: (target: string): Promise<Result<FileContent>> => ipcRenderer.invoke('fs:read', target),
    readImage: (target: string): Promise<Result<ImagePreview>> =>
      ipcRenderer.invoke('fs:read-image', target),
    docImage: (url: string): Promise<Result<ImagePreview>> =>
      ipcRenderer.invoke('fs:doc-image', url),
    imageSize: (target: string): Promise<PixelSize | null> =>
      ipcRenderer.invoke('fs:image-size', target),
    thumbnail: (target: string, max: number): Promise<Result<ImagePreview>> =>
      ipcRenderer.invoke('fs:thumbnail', target, max),
    canTranscode: (): Promise<boolean> => ipcRenderer.invoke('fs:can-transcode'),
    canArchive: (): Promise<boolean> => ipcRenderer.invoke('fs:can-archive'),
    videoCodec: (target: string): Promise<string | null> =>
      ipcRenderer.invoke('fs:video-codec', target),
    videoDuration: (target: string): Promise<number | null> =>
      ipcRenderer.invoke('fs:video-duration', target),
    canRenderPdf: (): Promise<boolean> => ipcRenderer.invoke('fs:can-render-pdf'),
    pdfInfo: (target: string): Promise<PdfInfo | null> =>
      ipcRenderer.invoke('fs:pdf-info', target),
    pdfPage: (target: string, page: number, width: number): Promise<Result<ImagePreview>> =>
      ipcRenderer.invoke('fs:pdf-page', target, page, width),
    pdfText: (target: string, page: number): Promise<Result<PdfPageText>> =>
      ipcRenderer.invoke('fs:pdf-text', target, page),
    canRenderModel: (): Promise<boolean> => ipcRenderer.invoke('fs:can-render-model'),
    readModel: (target: string, requestId?: string): Promise<Result<ModelData>> =>
      ipcRenderer.invoke('fs:read-model', target, requestId),
    cancelModelRead: (requestId: string): Promise<void> =>
      ipcRenderer.invoke('fs:cancel-model-read', requestId),
    write: (target: string, text: string): Promise<Result<string>> =>
      ipcRenderer.invoke('fs:write', target, text),
    open: (target: string) => ipcRenderer.invoke('fs:open', target),
    openExternal: (url: string): Promise<boolean> =>
      ipcRenderer.invoke('fs:open-external', url),
    reveal: (target: string) => ipcRenderer.invoke('fs:reveal', target),
    rename: (source: string, target: string): Promise<Result<string>> =>
      ipcRenderer.invoke('fs:rename', source, target),
    relink: (link: string, target: string): Promise<Result<string>> =>
      ipcRenderer.invoke('fs:relink', link, target),
    mkdir: (dir: string, name: string): Promise<Result<string>> =>
      ipcRenderer.invoke('fs:mkdir', dir, name),
    copy: (
      id: string,
      sources: string[],
      destination: string,
      baseDir: string
    ): Promise<Result<CopyOutcome>> =>
      ipcRenderer.invoke('fs:copy', id, sources, destination, baseDir),
    move: (
      id: string,
      sources: string[],
      destination: string,
      baseDir: string
    ): Promise<Result<MoveOutcome>> =>
      ipcRenderer.invoke('fs:move', id, sources, destination, baseDir),
    extract: (
      id: string,
      archive: string,
      inner: string,
      names: string[],
      destination: string
    ): Promise<Result<CopyOutcome>> =>
      ipcRenderer.invoke('fs:extract', id, archive, inner, names, destination),
    compress: (
      id: string,
      dir: string,
      names: string[],
      archive: string,
      format: CompressFormat
    ): Promise<Result<CopyOutcome>> =>
      ipcRenderer.invoke('fs:compress', id, dir, names, archive, format),
    crossCopy: (
      id: string,
      sourceTarget: string,
      sources: string[],
      destTarget: string,
      destination: string,
      baseDir: string
    ): Promise<Result<CopyOutcome>> =>
      ipcRenderer.invoke('fs:cross-copy', id, sourceTarget, sources, destTarget, destination, baseDir),
    crossMove: (
      id: string,
      sourceTarget: string,
      sources: string[],
      destTarget: string,
      destination: string,
      baseDir: string
    ): Promise<Result<MoveOutcome>> =>
      ipcRenderer.invoke('fs:cross-move', id, sourceTarget, sources, destTarget, destination, baseDir),
    cancelTransfer: (id: string) => ipcRenderer.send('fs:transfer-cancel', id),
    onTransferProgress: (handler: (event: TransferProgress) => void) => {
      const listener = (_event: IpcRendererEvent, payload: TransferProgress) => handler(payload)
      ipcRenderer.on('fs:transfer-progress', listener)
      return () => ipcRenderer.off('fs:transfer-progress', listener)
    },
    onMeasureProgress: (handler: (event: MeasureProgress) => void) => {
      const listener = (_event: IpcRendererEvent, payload: MeasureProgress) => handler(payload)
      ipcRenderer.on('fs:measure-progress', listener)
      return () => ipcRenderer.off('fs:measure-progress', listener)
    },
    onTransferConflict: (handler: (event: TransferConflict) => void) => {
      const listener = (_event: IpcRendererEvent, payload: TransferConflict) => handler(payload)
      ipcRenderer.on('fs:transfer-conflict', listener)
      return () => ipcRenderer.off('fs:transfer-conflict', listener)
    },
    answerTransferConflict: (id: string, requestId: string, choice: ConflictChoice) =>
      ipcRenderer.send('fs:transfer-conflict-answer', { id, requestId, choice }),
    remove: (id: string, targets: string[]): Promise<Result<DeleteOutcome>> =>
      ipcRenderer.invoke('fs:delete', id, targets),
    hideAdd: (dir: string, names: string[]): Promise<Result<HideOutcome>> =>
      ipcRenderer.invoke('fs:hide-add', dir, names),
    hideRemove: (dir: string, names: string[]): Promise<Result<HideOutcome>> =>
      ipcRenderer.invoke('fs:hide-remove', dir, names),
    watch: (dir: string): Promise<void> => ipcRenderer.invoke('fs:watch', dir),
    unwatch: (dir: string): Promise<void> => ipcRenderer.invoke('fs:unwatch', dir),
    onChanged: (handler: (event: FsChangeEvent) => void) => {
      const listener = (_event: IpcRendererEvent, payload: FsChangeEvent) => handler(payload)
      ipcRenderer.on('fs:changed', listener)
      return () => ipcRenderer.off('fs:changed', listener)
    }
  },
  pty: {
    create: (id: string, options: PtySpawnOptions) =>
      ipcRenderer.invoke('pty:create', id, options),
    write: (id: string, data: string) => ipcRenderer.send('pty:write', id, data),
    resize: (id: string, cols: number, rows: number) =>
      ipcRenderer.send('pty:resize', id, cols, rows),
    kill: (id: string) => ipcRenderer.send('pty:kill', id),
    state: (id: string) => ipcRenderer.invoke('pty:state', id),
    onState: (handler: (event: PtyStateEvent) => void) => {
      const listener = (_event: IpcRendererEvent, payload: PtyStateEvent) => handler(payload)
      ipcRenderer.on('pty:state', listener)
      return () => ipcRenderer.off('pty:state', listener)
    },
    onData: (handler: (event: PtyDataEvent) => void) => {
      const listener = (_event: IpcRendererEvent, payload: PtyDataEvent) => handler(payload)
      ipcRenderer.on('pty:data', listener)
      return () => ipcRenderer.off('pty:data', listener)
    },
    onExit: (handler: (event: PtyExitEvent) => void) => {
      const listener = (_event: IpcRendererEvent, payload: PtyExitEvent) => handler(payload)
      ipcRenderer.on('pty:exit', listener)
      return () => ipcRenderer.off('pty:exit', listener)
    }
  },
  win: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
    onMaximizedChange: (handler: (maximized: boolean) => void) => {
      const listener = (_event: IpcRendererEvent, maximized: boolean) => handler(maximized)
      ipcRenderer.on('window:maximized-change', listener)
      return () => ipcRenderer.off('window:maximized-change', listener)
    }
  },
  hide: {
    get: (): Promise<boolean> => ipcRenderer.invoke('hide:get'),
    set: (enabled: boolean): Promise<void> => ipcRenderer.invoke('hide:set', enabled)
  },
  appearance: {
    get: (): Promise<AppearanceState> => ipcRenderer.invoke('appearance:get'),
    set: (appearance: AppearanceState): Promise<AppearanceState> =>
      ipcRenderer.invoke('appearance:set', appearance)
  },
  keyBar: {
    get: (): Promise<boolean> => ipcRenderer.invoke('keybar:get'),
    set: (shown: boolean): Promise<void> => ipcRenderer.invoke('keybar:set', shown)
  },
  quickCd: {
    get: (): Promise<string[]> => ipcRenderer.invoke('quickcd:get'),
    set: (directories: string[]): Promise<void> => ipcRenderer.invoke('quickcd:set', directories)
  },
  pdfView: {
    get: (): Promise<PdfViewState> => ipcRenderer.invoke('pdf:view-get'),
    set: (view: PdfViewState): Promise<void> => ipcRenderer.invoke('pdf:view-set', view)
  },
  git: {
    status: (dir: string): Promise<Result<GitStatus>> => ipcRenderer.invoke('git:status', dir),
    fileBase: (path: string): Promise<Result<GitFileBase>> =>
      ipcRenderer.invoke('git:file-base', path),
    commit: (root: string, message: string, paths: string[]): Promise<Result<GitCommitResult>> =>
      ipcRenderer.invoke('git:commit', root, message, paths),
    push: (root: string): Promise<Result<GitPushResult>> =>
      ipcRenderer.invoke('git:push', root),
    restore: (root: string, paths: string[]): Promise<Result<GitRestoreResult>> =>
      ipcRenderer.invoke('git:restore', root, paths),
    watch: (root: string): Promise<void> => ipcRenderer.invoke('git:watch', root),
    unwatch: (root: string): Promise<void> => ipcRenderer.invoke('git:unwatch', root),
    onChanged: (handler: (event: GitChangeEvent) => void) => {
      const listener = (_event: IpcRendererEvent, payload: GitChangeEvent) => handler(payload)
      ipcRenderer.on('git:changed', listener)
      return () => ipcRenderer.off('git:changed', listener)
    },
    onProgress: (handler: (event: GitWriteProgress) => void) => {
      const listener = (_event: IpcRendererEvent, payload: GitWriteProgress) => handler(payload)
      ipcRenderer.on('git:progress', listener)
      return () => ipcRenderer.off('git:progress', listener)
    }
  },
  targets: {
    localUser: process.env.USER ?? 'me',
    list: () => ipcRenderer.invoke('targets:list'),
    add: (input) => ipcRenderer.invoke('targets:add', input),
    remove: (id: string) => ipcRenderer.invoke('targets:remove', id),
    onProgress: (handler: (progress: RelayProgress) => void) => {
      const listener = (_event: IpcRendererEvent, progress: RelayProgress) => handler(progress)
      ipcRenderer.on('targets:progress', listener)
      return () => ipcRenderer.off('targets:progress', listener)
    }
  },
  remote: {
    request: (targetId: string, op: string, args: Record<string, unknown>, blob?: Uint8Array) =>
      ipcRenderer.invoke('remote:request', targetId, op, args, blob),
    retry: (targetId: string) => ipcRenderer.invoke('remote:retry', targetId),
    openCopy: (targetId: string, path: string) =>
      ipcRenderer.invoke('remote:open-copy', targetId, path),
    imageSize: (targetId: string, path: string) =>
      ipcRenderer.invoke('remote:image-size', targetId, path),
    pdfInfo: (targetId: string, path: string) =>
      ipcRenderer.invoke('remote:pdf-info', targetId, path),
    pdfPage: (targetId: string, path: string, page: number, width: number) =>
      ipcRenderer.invoke('remote:pdf-page', targetId, path, page, width),
    pdfText: (targetId: string, path: string, page: number) =>
      ipcRenderer.invoke('remote:pdf-text', targetId, path, page),
    readModel: (targetId: string, path: string, requestId?: string) =>
      ipcRenderer.invoke('remote:read-model', targetId, path, requestId),
    onEvent: (handler: (event: McRemoteEvent) => void) => {
      const listener = (_event: IpcRendererEvent, payload: McRemoteEvent) => handler(payload)
      ipcRenderer.on('remote:event', listener)
      return () => ipcRenderer.off('remote:event', listener)
    }
  },
  portal: {
    current: () => ipcRenderer.invoke('portal:current'),
    answer: (answer: PickerAnswer) => ipcRenderer.invoke('portal:answer', answer),
    cancel: () => ipcRenderer.invoke('portal:cancel')
  }
}

contextBridge.exposeInMainWorld('mc', api)
