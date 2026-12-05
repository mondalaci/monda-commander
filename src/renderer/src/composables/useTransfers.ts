import { computed, reactive, ref, type ComputedRef, type Ref } from 'vue'
import type {
  ConflictChoice,
  MeasureProgress,
  MeasureTally,
  TransferConflict,
  TransferProgress
} from '@shared/types'
import type { PaneEntry } from '@renderer/composables/useDirectory'

/**
 * The transfers the app is running, as the dialogs and the title bar draw them.
 *
 * A transfer outlives the dialog that started it: a copy of a large file runs for
 * minutes, so it is one *task* the app owns — a progress dialog while it is in
 * front, a pill in the title bar once it is backgrounded, and either way the same
 * record. Main reports its bytes against the id the task carries
 * (`TransferProgress`), and a stop is routed back by the same id.
 *
 * The state is the app's rather than a pane's because a transfer belongs to the
 * window: switching tabs, or navigating both panes away, must not take the
 * dialog, the pill or the progress with it.
 */

export type TransferMode = 'copy' | 'move' | 'extract' | 'compress' | 'delete'

/**
 * Where a transfer sits. `done` and `cancelled` are a moment rather than an end —
 * the last state is read, then the dialog or pill removes itself; `error` is the
 * one that waits, because a failure is something the user has to answer.
 */
export type TransferStatus = 'running' | 'done' | 'cancelled' | 'error'

/**
 * One file a transfer has named, as the dialog's own log draws it: a progress bar
 * of its own, appended as the file starts and left at its end when the next one
 * begins.
 */
export interface TransferFileRow {
  /** Unique for the row's life, so the log's keys never repeat. */
  key: number
  /** The report's name for the file: its path under the entry being handled. */
  name: string
  copied: number
  total: number
  /** Whether its transfer has moved past it — or it never had a size to show. */
  done: boolean
}

/**
 * How many rows the log keeps. A copy of a tree can name hundreds of thousands of
 * files, and the container is a window onto the stream rather than a record of
 * it: the newest are the ones on screen, and the ones above them go.
 */
const TRANSFER_ROW_LIMIT = 200

/** One file the weighing walk found, as the measuring log draws it. */
export interface MeasureFileRow {
  key: number
  name: string
  size: number
}

export interface TransferTask {
  id: string
  mode: TransferMode
  /** What it acts on, for the title and the count. */
  entries: PaneEntry[]
  /** The pane directory the transfer was made from, and the destination the user
   * named (the resolved one below once main has answered). */
  source: string
  destination: string
  /** The host each end of the transfer lives on, for the tooltip's two paths. */
  sourceHost: string | null
  destHost: string | null
  resolvedDestination: string | null
  /** Bytes copied so far, and the total to copy (0 while still unknown). */
  copied: number
  total: number
  /** The files this transfer has named, oldest first: the dialog's log of
   * individual progress bars, capped at `TRANSFER_ROW_LIMIT`. */
  fileRows: TransferFileRow[]
  /** What the weighing walk has found so far, or null before it says anything. */
  measure: MeasureTally | null
  /** The files the weighing walk has found, oldest first: the measuring log. */
  measureRows: MeasureFileRow[]
  /** Regular files written so far, and how many the transfer holds. */
  files: number
  totalFiles: number
  /** When the task was made and when it ended, for the elapsed time and the ETA. */
  startedAt: number
  finishedAt: number | null
  status: TransferStatus
  error: string | null
  /** Entries left alone at a collision, and entries that failed. */
  skipped: number
  failed: number
  /** The collision main is waiting on, or null when there is none. */
  conflict: TransferConflict | null
  /** Whether the dialog is parked in the title bar rather than shown modally. */
  backgrounded: boolean
  /**
   * Whether the user asked to stop it. The promise's answer is then read as
   * `cancelled` rather than a failure, since the user caused it.
   */
  stopRequested: boolean
  /**
   * Whether a stop is offered at all: only a local transfer can be interrupted —
   * a relay answers a copy in one piece, with nothing to break into.
   */
  cancellable: boolean
}

export interface TransferInput {
  mode: TransferMode
  entries: PaneEntry[]
  source: string
  destination: string
  cancellable: boolean
  /** The hosts the two ends are on; only the tooltip reads them. */
  sourceHost?: string
  destHost?: string
}

/** The verb a transfer's state is spelled with, for the dialog and the pill. */
const VERBS: Record<TransferMode, { running: string; done: string; failed: string }> = {
  copy: { running: 'Copying', done: 'Copied', failed: 'Copy failed' },
  move: { running: 'Moving', done: 'Moved', failed: 'Move failed' },
  extract: { running: 'Extracting', done: 'Extracted', failed: 'Extract failed' },
  compress: { running: 'Compressing', done: 'Compressed', failed: 'Compress failed' },
  delete: { running: 'Deleting', done: 'Deleted', failed: 'Delete failed' }
}

/**
 * What a transfer calls itself: what it acts on while it runs (`Copying
 * report.pdf`), and only its outcome once it is over (`Copied`, `Cancelled`).
 */
export function transferPhrase(task: TransferTask): string {
  if (task.status === 'cancelled') return 'Cancelled'
  if (task.status === 'error') return VERBS[task.mode].failed
  // Stopping is shown the moment it is asked for, not when main confirms it: the
  // abort takes a round trip through the copy, and a dialog that sits still until
  // then reads as a key that did not register.
  if (task.status === 'running' && task.stopRequested) return 'Cancelling…'

  const verbs = VERBS[task.mode]
  const verb = task.status === 'done' ? verbs.done : verbs.running
  const [first] = task.entries
  const what =
    task.entries.length === 1 && first
      ? first.name
      : `${task.entries.length.toLocaleString()} items`
  return `${verb} ${what}`
}

/**
 * A transfer's hover text, one fact per line: what it is, where it came from and
 * where it is going. The pill is a percent and an icon, so this is where the
 * paths a transfer is really about are readable — the entry's own path for a
 * single one, the pane it was taken from when there are many, and the resolved
 * destination once main has answered (the named one until then).
 */
export function transferTooltip(task: TransferTask): string {
  const [first] = task.entries
  // An extraction's entries live inside the archive, whose NUL-joined location is
  // internal, so the tooltip names the archive (and the folder in it) instead —
  // `task.source` is that readable form.
  const from =
    task.mode === 'extract'
      ? task.source
      : task.entries.length === 1 && first
        ? first.path
        : task.source
  const to = task.resolvedDestination ?? task.destination
  const lines = [transferPhrase(task)]
  // The two panes can be on different machines, where two paths alone would not
  // say which is which — so each side names its host.
  lines.push(`From: ${from}${task.sourceHost ? `  (${task.sourceHost})` : ''}`)
  if (to) lines.push(`To: ${to}${task.destHost ? `  (${task.destHost})` : ''}`)
  lines.push('Click to show')
  return lines.join('\n')
}

export interface Transfers {
  tasks: Ref<TransferTask[]>
  /** The tasks whose dialog is shown, in the order they were started. */
  foregroundTasks: ComputedRef<TransferTask[]>
  /** The tasks parked as title-bar pills, leftward of the window buttons. */
  backgroundTasks: ComputedRef<TransferTask[]>
  /** The tasks held on a name collision, which the conflict dialog answers. */
  conflictingTasks: ComputedRef<TransferTask[]>
  create(input: TransferInput): TransferTask
  /** Fold one byte-progress report into its task, if it is still running. */
  applyProgress(event: TransferProgress): void
  /** Fold one weighing-walk report into its task, if it is still running. */
  applyMeasure(event: MeasureProgress): void
  /** Record a collision a task has hit, so its dialog can ask about it. */
  applyConflict(event: TransferConflict): void
  /** Answer the collision a task is held on, and let its transfer go on. */
  answerConflict(task: TransferTask, choice: ConflictChoice): void
  finish(task: TransferTask, status: TransferStatus, error?: string | null, failed?: number, skipped?: number): void
  /** Take a task off screen now — the error dialog's Close, or a timer's ending. */
  dismiss(task: TransferTask): void
  /** Ask main to stop the transfer; its promise then finishes as `cancelled`. */
  stop(task: TransferTask): void
  /** Park the dialog as a title-bar pill. */
  background(task: TransferTask): void
  /** Bring a parked task's dialog back. */
  restore(task: TransferTask): void
}

let sequence = 0
let fileRowSequence = 0

export function useTransfers(): Transfers {
  const tasks = ref<TransferTask[]>([])
  const foregroundTasks = computed(() => tasks.value.filter((task) => !task.backgrounded))
  const backgroundTasks = computed(() => tasks.value.filter((task) => task.backgrounded))
  const conflictingTasks = computed(() => tasks.value.filter((task) => task.conflict !== null))

  function create(input: TransferInput): TransferTask {
    sequence += 1
    const task = reactive<TransferTask>({
      id: `transfer-${Date.now()}-${sequence}`,
      mode: input.mode,
      entries: input.entries,
      source: input.source,
      destination: input.destination,
      sourceHost: input.sourceHost ?? null,
      destHost: input.destHost ?? null,
      resolvedDestination: null,
      copied: 0,
      total: 0,
      fileRows: [],
      measure: null,
      measureRows: [],
      files: 0,
      totalFiles: 0,
      startedAt: Date.now(),
      finishedAt: null,
      status: 'running',
      error: null,
      skipped: 0,
      failed: 0,
      conflict: null,
      backgrounded: false,
      stopRequested: false,
      cancellable: input.cancellable
    })
    tasks.value.push(task)
    return task
  }

  /**
   * One report's files, folded into the log. A started file gets a row of its own;
   * a file in flight then carries its bytes into that row; and every row the
   * report does not name as in flight has been finished by it. The log is a
   * window rather than a record: once it is full, the oldest rows go.
   */
  function applyProgress(event: TransferProgress): void {
    const task = tasks.value.find((entry) => entry.id === event.id)
    if (!task || task.status !== 'running') return
    task.copied = event.copied
    task.total = event.total
    task.files = event.files
    task.totalFiles = event.totalFiles

    const rows = task.fileRows
    for (const start of event.started) {
      rows.push({
        key: ++fileRowSequence,
        name: start.name,
        copied: 0,
        total: start.total,
        done: false
      })
    }

    for (const file of event.inFlight) {
      // A file started in an earlier report keeps the row it was given; one whose
      // start the reporter had to drop from a batch is appended as it is seen.
      let row = rows.findLast((entry) => entry.name === file.name && !entry.done)
      if (!row) {
        row = {
          key: ++fileRowSequence,
          name: file.name,
          copied: 0,
          total: file.total,
          done: false
        }
        rows.push(row)
      }
      row.copied = file.copied
      row.total = file.total
    }

    const active = new Set(event.inFlight.map((file) => file.name))
    for (const row of rows) {
      if (row.done || active.has(row.name)) continue
      row.done = true
      if (row.total > 0) row.copied = row.total
    }

    if (rows.length > TRANSFER_ROW_LIMIT) {
      rows.splice(0, rows.length - TRANSFER_ROW_LIMIT)
    }
  }

  /** Fold one weighing-walk report into its task: the count the Measuring design shows. */
  function applyMeasure(event: MeasureProgress): void {
    const task = tasks.value.find((entry) => entry.id === event.id)
    if (!task || task.status !== 'running') return
    task.measure = {
      directories: event.directories,
      files: event.files,
      bytes: event.bytes
    }
    const rows = task.measureRows
    for (const file of event.found ?? []) {
      rows.push({ key: ++fileRowSequence, name: file.name, size: file.size })
    }
    if (rows.length > TRANSFER_ROW_LIMIT) {
      rows.splice(0, rows.length - TRANSFER_ROW_LIMIT)
    }
  }

  function applyConflict(event: TransferConflict): void {
    const task = tasks.value.find((entry) => entry.id === event.id)
    if (!task || task.status !== 'running') return
    task.conflict = event
  }

  function answerConflict(task: TransferTask, choice: ConflictChoice): void {
    const conflict = task.conflict
    if (conflict === null) return
    task.conflict = null
    window.mc.fs.answerTransferConflict(task.id, conflict.requestId, choice)
  }

  function finish(
    task: TransferTask,
    status: TransferStatus,
    error: string | null = null,
    failed = 0,
    skipped = 0
  ): void {
    if (task.status !== 'running') return
    task.status = status
    task.finishedAt = Date.now()
    task.error = error
    task.failed = failed
    task.skipped = skipped
    task.conflict = null

    // Nothing is in flight any more, so no row may keep sliding under a dialog
    // that stays up to be read — the one a failure leaves behind.
    for (const row of task.fileRows) {
      row.done = true
      if (row.total > 0) row.copied = row.total
    }

    // Nothing lingers: the dialog is gone the moment the operation is over. A
    // failure is the one exception — it waits to be read and dismissed.
    if (status === 'done' || status === 'cancelled') {
      dismiss(task)
    }
  }

  function dismiss(task: TransferTask): void {
    const index = tasks.value.findIndex((entry) => entry.id === task.id)
    if (index >= 0) tasks.value.splice(index, 1)
  }

  function stop(task: TransferTask): void {
    if (task.status !== 'running' || task.stopRequested) return
    task.stopRequested = true
    if (task.cancellable) window.mc.fs.cancelTransfer(task.id)
  }

  function background(task: TransferTask): void {
    task.backgrounded = true
  }

  function restore(task: TransferTask): void {
    task.backgrounded = false
  }

  return {
    tasks,
    foregroundTasks,
    backgroundTasks,
    conflictingTasks,
    create,
    applyProgress,
    applyMeasure,
    applyConflict,
    answerConflict,
    finish,
    dismiss,
    stop,
    background,
    restore
  }
}
