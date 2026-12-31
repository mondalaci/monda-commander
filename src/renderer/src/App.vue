<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue'
import FilePanel from '@renderer/components/FilePanel.vue'
import ConfirmTransfer from '@renderer/components/ConfirmTransfer.vue'
import CompressDialog from '@renderer/components/CompressDialog.vue'
import ConfirmMkdir from '@renderer/components/ConfirmMkdir.vue'
import SelectGroup from '@renderer/components/SelectGroup.vue'
import ConfirmCommit from '@renderer/components/ConfirmCommit.vue'
import ConfirmDelete from '@renderer/components/ConfirmDelete.vue'
import ConfirmDiscard from '@renderer/components/ConfirmDiscard.vue'
import FindFile from '@renderer/components/FindFile.vue'
import TerminalPane from '@renderer/components/TerminalPane.vue'
import KeyBar from '@renderer/components/KeyBar.vue'
import WorkspaceTabs from '@renderer/components/WorkspaceTabs.vue'
import TitleBar from '@renderer/components/TitleBar.vue'
import FileViewer from '@renderer/components/FileViewer.vue'
import PaneContextMenu from '@renderer/components/PaneContextMenu.vue'
import MountMenu from '@renderer/components/MountMenu.vue'
import TileScaleMenu from '@renderer/components/TileScaleMenu.vue'
import TransferDialog from '@renderer/components/TransferDialog.vue'
import TransferPill from '@renderer/components/TransferPill.vue'
import ConflictDialog from '@renderer/components/ConflictDialog.vue'
import ConnectLog from '@renderer/components/ConnectLog.vue'
import HelpOverlay from '@renderer/components/HelpOverlay.vue'
import AppearanceSettings from '@renderer/components/AppearanceSettings.vue'
import { buildHelpEntries } from '@renderer/lib/help'
import { expandDialogPath, parentDir } from '@renderer/lib/paths'
import { closeDirectory, shellQuote } from '@renderer/lib/quote'
import { isWindows } from '@renderer/lib/platform'
import { hideMode, toggleHideMode } from '@renderer/composables/useHideMode'
import { keyBarLoaded, keyBarShown, loadKeyBar, toggleKeyBar } from '@renderer/composables/useKeyBar'
import { keyBarKeyEvent } from '@renderer/lib/keyBar'
import {
  addQuickCd,
  isQuickCd,
  quickCdDirsFor,
  removeQuickCd,
  reorderQuickCd
} from '@renderer/composables/useQuickCd'
import { loadPaneState } from '@renderer/lib/paneState'
import { loadPdfView, rotatePdf, setPdfFit } from '@renderer/composables/usePdfView'
import { useConnectFill } from '@renderer/composables/useConnectFill'
import { createWorkspace, type Workspace } from '@renderer/composables/useWorkspace'
import { stopAllSizeWalks, type PaneController, type PaneEntry } from '@renderer/composables/useDirectory'
import {
  loadPreviewSupport,
  previewKeyFor,
  previewTargetFor,
  type PlaybackClock,
  type PreviewTarget,
  type StageRequest
} from '@renderer/lib/preview'
import type { TargetApi } from '@renderer/lib/targetApi'
import {
  shortcutMatches,
  type PaneMenuChoice,
  type PaneMenuItem,
  type PaneMenuRequest
} from '@renderer/lib/paneMenu'
import { defaultCommitMessage, type CommitEntry } from '@renderer/lib/commit'
import { isMountMenuKey, type MountMenuRequest } from '@renderer/lib/mountMenu'
import { NEW_WORKSPACE_KEY, PANE_HOST_KEY } from '@renderer/lib/hostPicker'
import type { TileScaleMenuRequest } from '@renderer/lib/tileScaleMenu'
import { COMMIT_KEY } from '@shared/git'
import {
  archiveDisplay,
  defaultArchiveName,
  defaultExtractDir,
  isArchivePath,
  isEnterableArchiveName,
  splitArchivePath,
  type CompressFormat
} from '@shared/archive'
import { docFormatFor, docParentDir } from '@shared/doc'
import { isSheetName } from '@shared/sheet'
import { CENTER_PANES_TOOLTIP } from '@shared/panes'
import { targetHostLabel, targetLabel, type Target } from '@shared/target'
import { targetApiKey } from '@renderer/lib/targetContext'
import type { McGitApi } from '@shared/api'
import { HIDE_MARKER } from '@shared/hide'
import {
  TRANSFER_BACKGROUND_KEY,
  TRANSFER_CLOSE_KEY,
  TRANSFER_MEASURE_KEY,
  TRANSFER_PILLS_KEY
} from '@shared/transfer'
import { archiveSupported, loadArchiveSupport } from '@renderer/lib/archive'
import { useTransfers, type TransferTask } from '@renderer/composables/useTransfers'
import { cycleGhostStyle } from '@renderer/composables/useTransferStyles'
import { withViewTransition } from '@renderer/lib/viewTransition'
import { untrackedAbove } from '@renderer/lib/gitMark'
import { playSwapAnimation } from '@renderer/lib/swapAnimation'
import type {
  ConflictChoice,
  FileContent,
  FindOptions,
  FsError,
  GitWriteProgress,
  PaneEditor,
  PanelSide
} from '@shared/types'

/**
 * The app is a stack of workspaces — one tab each. A workspace owns its own
 * pair of file panes and its own shell, so switching tabs switches sessions
 * rather than just moving the cursor. Only the active workspace is rendered;
 * the others keep their state in their controllers and shells, and their
 * terminal view is recreated (replaying the session buffer) when they come
 * back, exactly as a reload does.
 */
let workspaceSeq = 0

/**
 * The connection the app opens on. It is local — the one target that needs no
 * relay and no auth — and its user is read synchronously from the preload so the
 * first tab exists before the async target list has arrived. The registry's own
 * local target is the same one; only the label's source differs.
 */
const localTarget: Target = {
  id: 'local',
  kind: 'local',
  user: window.mc.targets.localUser,
  host: 'localhost'
}

/**
 * The exit-watch stops, one per workspace. The watch cannot live in the
 * workspace's own effect scope: answering a dead shell is the app's job — it is
 * the app that owns the tab strip the tab has to leave — so it is created here
 * and stopped here.
 */
const exitStops = new Map<Workspace, () => void>()

function makeWorkspace(target: Target): Workspace {
  workspaceSeq += 1
  // The tab names the connection it is on — `user@host` — so two tabs are told
  // apart by where they are, not by an ordinal that says nothing about the host.
  const label = targetLabel(target)
  const workspace = createWorkspace(`ws-${workspaceSeq}`, label, target)

  // Watched per workspace, not just the active one: a shell that ends while its
  // tab is in the background must not be found dead only once it is revisited.
  exitStops.set(
    workspace,
    watch(workspace.shell.exitCode, (code) => {
      if (code !== null) closeExitedWorkspace(workspace)
    })
  )

  return workspace
}

const workspaces = shallowRef<Workspace[]>([makeWorkspace(localTarget)])
const activeIndex = ref(0)

/** Retire a workspace: stop watching its shell, then tear it down. */
function releaseWorkspace(workspace: Workspace): void {
  exitStops.get(workspace)?.()
  exitStops.delete(workspace)
  workspace.dispose()
}

const activeWorkspace = computed(() => workspaces.value[activeIndex.value] ?? workspaces.value[0]!)

// The components that call the bridge themselves — the viewer, a preview, the
// hide gesture — take the *active pane's* target from here rather than the
// workspace's: the two panes can be on different hosts, and a file read for the
// pane under the keyboard has to be read from that pane's machine. A FilePanel
// provides its own pane's API over this for its subtree, so anything drawn
// inside a pane — its wall, a model, a footer — is answered by that pane's host.
provide(
  targetApiKey,
  computed(() => activePane.value.api)
)

/**
 * The active workspace's bindings, surfaced as plain computeds so the rest of
 * the component (and the template) reads them the way the old single-workspace
 * code did. They re-evaluate when the active workspace, or one of its refs,
 * changes. `left` and `right` are the two panes themselves rather than the
 * columns they are drawn in: a Ctrl+U exchange does not re-bind them, it only
 * asks for them to be drawn in the other order (`columnsSwapped`).
 */
const left = computed(() => activeWorkspace.value.left.value)
const right = computed(() => activeWorkspace.value.right.value)
const activeSide = computed(() => activeWorkspace.value.activeSide.value)
const columnsSwapped = computed(() => activeWorkspace.value.columnsSwapped.value)
const activePane = computed(() => activeWorkspace.value.activePane.value)
const inactivePane = computed(() => activeWorkspace.value.inactivePane.value)
/**
 * Each pane's host, as the pane's own — the tab's label speaks for the shell, so
 * a pane that has been pointed elsewhere has to name its own. These are what the
 * FilePanel keys carry: a re-pointed pane is a new pane, and its view state (its
 * scroll, its wall's cells) belongs to the listing it was showing.
 */
const leftPaneTarget = computed(() => activeWorkspace.value.paneTarget('left'))
const rightPaneTarget = computed(() => activeWorkspace.value.paneTarget('right'))
const leftPaneApi = computed(() => activeWorkspace.value.paneApi('left'))
const rightPaneApi = computed(() => activeWorkspace.value.paneApi('right'))
const activePanePath = computed(() => activeWorkspace.value.activePanePath.value)
const terminalExpanded = computed(() => activeWorkspace.value.terminalExpanded.value)
const terminalFocused = computed(() => activeWorkspace.value.terminalFocused.value)

/**
 * The active workspace's relay connect, read from its panes. A tab opened on a
 * host brings both panes up on that one connection, so their two titles would
 * repeat the same stage; while they do, the two titles are drawn as one bar
 * across the whole pane row instead (the overlay in the template). `null` once
 * the relay is up, and null too when only one pane is connecting — a pane
 * re-pointed on its own waits in its own box, where the gesture was made.
 * It takes the two panes sharing the *same* target API, not merely naming the
 * same host: two panes each re-pointed to that host are two gestures and each
 * waits in its own pane, even while both are connecting.
 */
const connectShared = computed(
  () =>
    left.value.state.connectPhase !== null &&
    right.value.state.connectPhase !== null &&
    leftPaneApi.value === rightPaneApi.value &&
    leftPaneTarget.value.id === rightPaneTarget.value.id
)
const connectPhase = computed(() =>
  connectShared.value ? (left.value.state.connectPhase ?? right.value.state.connectPhase) : null
)
const connectStage = computed(() =>
  connectShared.value ? (left.value.state.connectValue ?? right.value.state.connectValue) : null
)

/**
 * The operations a *shared* connect has gone through so far, in order — the one
 * overlay that covers both panes, and only while both of them are coming up on
 * the tab's one connection. A pane connecting on its own has its log drawn in
 * itself (`FilePanel`), so nothing here may show it: an unaffected pane must not
 * be covered by the other's wait.
 */
const connectSteps = computed(() => {
  if (!connectShared.value) return []
  const leftSteps = activeWorkspace.value.connectLog('left').value
  const rightSteps = activeWorkspace.value.connectLog('right').value
  return leftSteps.length >= rightSteps.length ? leftSteps : rightSteps
})

/** Each pane's own connect log, for the pane that is connecting on its own. */
const leftConnectSteps = computed(() => activeWorkspace.value.connectLog('left').value)
const rightConnectSteps = computed(() => activeWorkspace.value.connectLog('right').value)

/**
 * The single bar is painted straight onto its element by `useConnectFill`, so a
 * frame's worth of motion never re-renders the app around it.
 */
const connectHost = ref<HTMLElement | null>(null)
useConnectFill(() => connectStage.value, connectHost)

/**
 * Whether the active pane is inside an archive. A shell cannot follow a pane
 * there, so the terminal is disabled while this is true (see TerminalPane): the
 * refusal is shown rather than leaving the shell silently out of sync with the
 * pane it is supposed to mirror.
 */
const archiveMode = computed(() => isArchivePath(activePanePath.value))

/**
 * Where the shell is started when the terminal first mounts. Inside an archive
 * the pane's location is not a path a shell can be spawned in, so the archive's
 * own directory is used — the closest real place, and the one the sync anchors
 * the shell to anyway.
 */
const terminalCwd = computed(() => {
  const inside = splitArchivePath(activePanePath.value)
  return inside ? parentDir(inside.archive) : activePanePath.value
})

const shell = computed(() => activeWorkspace.value.shell)
const shellInput = computed(() => shell.value.inputLine.value)

/**
 * The file shown in the Monaco viewer, or null when it is closed. The viewer is
 * an overlay over the panes and terminal, so a non-null value is what "the
 * viewer is open" means — exactly like the staged dialogs below. `viewerMode`
 * is whether it was opened read-only (F3) or for editing (F4).
 *
 * The read is done before the viewer is opened, so a file the editor could
 * never show — a binary, or one that is not a regular file — is answered by the
 * pane's own notice instead of an overlay the user has to dismiss; the viewer is
 * opened only for content that can be displayed, and is handed what was read
 * rather than reading it again.
 */
const viewerPath = ref<string | null>(null)
const viewerMode = ref<'view' | 'edit'>('view')
const viewerContent = ref<FileContent | null>(null)
/**
 * What HEAD holds for the file the viewer is showing, when App.vue already knows
 * the file is changed — the head start that puts the diff on screen from the
 * first paint. Null leaves it to the viewer, which fetches its own baseline the
 * first time the buffer is edited (a clean file opened and changed must show its
 * diff without being closed and reopened, and a file nobody edits pays for no
 * `git show`).
 */
const viewerBase = ref<string | null>(null)
const viewerRef = ref<InstanceType<typeof FileViewer> | null>(null)

/**
 * A document being edited in place, or null when none is. The session's pane is
 * the editor (an embedded Monaco over its listing) and the *other* pane is the
 * live preview: `text` is the buffer as the editor last handed it over, and the
 * display typesets that instead of reading the file. A non-null value is what
 * "the pane editor is open" means, and it is as modal as the viewer above.
 */
interface DocEditSession extends PaneEditor {
  side: PanelSide
  name: string
  text: string
  /** The entry's size and mtime when the session began, keeping its identity steady. */
  size: number
  mtimeMs: number
}
const docEdit = ref<DocEditSession | null>(null)

/**
 * The spreadsheet displayed in the other pane is the editor itself, so its
 * unsaved state lives there and is reported here. While it is dirty the display
 * is held on that file even if the asking pane's cursor moves — an edit is not
 * silently lost because someone clicked the listing behind it — and leaving
 * asks the same discard question as an editor overlay.
 */
const sheetDirty = ref(false)
const sheetHold = ref<{ target: PreviewTarget; api: TargetApi } | null>(null)

/**
 * Whether the viewer or the in-pane editor is being closed with unsaved edits.
 * Closing a dirty buffer stages this dialog instead of discarding outright, so
 * the app confirms with its own popup the way the copy and delete dialogs do
 * rather than handing the question to an OS window. The name shown is the file's.
 */
const discardOpen = ref(false)
const discardSheet = ref(false)
const discardName = computed(() =>
  baseName(
    viewerPath.value ??
      docEdit.value?.path ??
      (discardSheet.value ? (sheetHold.value?.target.path ?? '') : '')
  )
)

/**
 * F8 never deletes on its own: it stages the pane's targets here and the
 * dialog confirms them. A non-empty list is what "the dialog is open" means.
 */
const deleteTargets = ref<PaneEntry[]>([])

/**
 * Whether the pane the delete was asked in is inside a work tree, captured with
 * the targets. It is what the dialog's wording turns on: a deletion git tracks
 * leaves a struck-through row until it is committed, and can be restored until
 * then, while one git knows nothing about is gone for good.
 */
const deleteInRepo = ref(false)

/**
 * F5 stages the active pane's targets and the other pane's directory here. Like
 * the delete dialog, a non-null value is what "the copy dialog is open" means.
 * The destination is only the field's initial value: the dialog can edit it,
 * and whatever it emits on confirm is what is copied. `source` is the pane
 * directory the gesture was made in, kept for the transfer's tooltip.
 */
const copyJob = ref<{ entries: PaneEntry[]; source: string; destination: string } | null>(null)

/**
 * F6 stages the same thing for a move: the active pane's targets and the other
 * pane's directory, which the dialog can edit before confirming.
 */
const moveJob = ref<{ entries: PaneEntry[]; source: string; destination: string } | null>(null)

/**
 * F5 inside an archive stages an extraction. `entries` are the rows it takes —
 * the marks if any, otherwise the cursor's — and `archive`/`inner` are the two
 * halves of the pane's location, which is where the rows live. `names` are their
 * inner paths (empty means the whole archive, which is what the archive file's
 * own `Extract all…` asks for). The destination is the folder the dialog starts
 * with: the archive's name without its extension, beside it. `source` is the
 * readable location the transfer's tooltip names, since an archive entry's own
 * path is the internal NUL-joined form.
 */
const extractJob = ref<{
  entries: PaneEntry[]
  archive: string
  inner: string
  names: string[]
  source: string
  destination: string
} | null>(null)

/**
 * The compress dialog's job: the marks (or the cursor's row), the folder they are
 * in — which is where the archive is written — and the name and format the dialog
 * starts with. It is a new archive every time; nothing here edits one.
 */
const compressJob = ref<{
  entries: PaneEntry[]
  dir: string
  name: string
  format: CompressFormat
} | null>(null)

/**
 * Whether one of the app's own modal dialogs is up. Each one holds the keyboard
 * while it is, so nothing may take it back: `focusPanes` stands down for as long
 * as this is true, or a menu handing the keyboard back a tick after it asked for
 * a dialog would take it from the field the dialog had just focused.
 */
const dialogOpen = computed(
  () =>
    mkdirOpen.value ||
    selectGroup.value !== null ||
    deleteTargets.value.length > 0 ||
    copyJob.value !== null ||
    moveJob.value !== null ||
    extractJob.value !== null ||
    compressJob.value !== null ||
    commitJob.value !== null
)

/**
 * The transfers this window is running, and the dialogs and title-bar pills that
 * show them. One app-wide store, because a transfer belongs to the window rather
 * than to the pane or the tab that started it: switching tabs, or navigating both
 * panes away, must not take the progress with it. Main reports each transfer's
 * bytes against its id, which is what `applyTransferProgress` folds back in.
 */
const {
  foregroundTasks,
  backgroundTasks,
  conflictingTasks,
  create: createTransfer,
  applyProgress: applyTransferProgress,
  applyMeasure: applyTransferMeasure,
  applyConflict: applyTransferConflict,
  answerConflict: answerTransferConflict,
  finish: finishTransfer,
  dismiss: dismissTransfer,
  stop: stopTransfer,
  background: parkTransfer,
  restore: restoreTransfer
} = useTransfers()

/**
 * Whether a transfer's stop is offered. Only a local copy can be interrupted
 * mid-chunk, because a relay answers its own copy in one piece — but a transfer
 * between two targets is walked by the app itself, so it can always be stopped.
 */
function transferCancellable(pane: PaneController = activePane.value): boolean {
  return pane.api.target.kind === 'local'
}

/** Whether a transfer's two ends are different hosts, and so needs the bridge. */
function crossHost(source: PaneController, target: PaneController): boolean {
  return source.api.target.id !== target.api.target.id
}

/**
 * Park a transfer's dialog as a title-bar pill, or bring it back, as a *morph*:
 * the dialog's card and the pill carry the same `view-transition-name`, so the
 * browser flies the one box to the other while the rest of the window holds
 * still. The state change runs inside the transition's callback, a tick before
 * the snapshot, exactly as a view mode switch does (`withViewTransition`).
 */
function parkTransferDialog(task: TransferTask): void {
  withViewTransition(async () => {
    parkTransfer(task)
    await nextTick()
  })
}

function restoreTransferDialog(task: TransferTask): void {
  withViewTransition(async () => {
    restoreTransfer(task)
    await nextTick()
  })
}

/** Answer the collision a transfer is held on, and let it go on. */
function chooseConflict(task: TransferTask, choice: ConflictChoice): void {
  answerTransferConflict(task, choice)
}

/**
 * The title-bar pills, in the order they are drawn, for the keyboard: `Ctrl+B`
 * jumps to the first, the arrows then move between them, and Enter chooses the
 * focused one — its own button does that, so a picked pill is restored exactly as
 * a clicked one is. The elements are found in the document rather than held in a
 * ref array, since the list grows and shrinks as transfers start and finish.
 */
function pillElements(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-transfer-pill]'))
}

/** Focus the pill at `index` (negative counts from the end). False when none are up. */
function focusPillAt(index: number): boolean {
  const pills = pillElements()
  if (pills.length === 0) return false
  const target = index < 0 ? pills[pills.length - 1] : pills[Math.min(index, pills.length - 1)]
  target?.focus()
  return true
}

/** Move the keyboard to the next/previous pill, wrapping around. */
function stepPillFocus(delta: number): void {
  const pills = pillElements()
  if (pills.length === 0) return
  const current = pills.findIndex((pill) => pill === document.activeElement)
  const from = current < 0 ? 0 : current
  pills[(from + delta + pills.length) % pills.length]?.focus()
}

/**
 * F7 stages the name of a directory to make in the active pane. Like the other
 * dialogs, a true value is what "the dialog is open" means — the pane being
 * browsed is `activePane`, which cannot change while the dialog holds the
 * keyboard, so it is read when the name is confirmed rather than captured.
 */
const mkdirOpen = ref(false)

/**
 * The mask dialog `+` and `-` open: which pane it is about, whether it selects
 * or unselects, and the last answer it was given. The two keys are one question
 * asked twice — add these rows to the marks, take these away — so the dialog
 * remembers the mask and its two options for the session rather than starting
 * from `*` every time, while a fresh launch starts from the plain ones.
 */
const selectGroup = ref<{
  pane: PaneController
  mode: 'select' | 'unselect'
  mask: string
  filesOnly: boolean
  caseSensitive: boolean
} | null>(null)

const selectGroupMemory = { mask: '*', filesOnly: true, caseSensitive: true }

/**
 * The Find file dialog (Alt+?). It asks a question about the active pane's own
 * folder; the pane is where the answer appears. The dialog is modal, so the pane
 * it was opened over cannot move under the question.
 */
const findOpen = ref(false)

function requestFind(): void {
  if (findOpen.value) return
  // A pane that has not read its first listing has no folder to ask about.
  if (!activePane.value.state.path) return
  findOpen.value = true
}

function closeFind(): void {
  if (!findOpen.value) return
  findOpen.value = false
  focusPanes()
}

/**
 * Start the search the dialog asked for. The matches take the active pane's
 * listing — the pane is the results panel — so the dialog closes here and the
 * pane's own title and notice report how the search stands.
 */
function runFind(options: FindOptions): void {
  findOpen.value = false
  activePane.value.startFind(options)
  focusPanes()
}

/**
 * The pane that is displaying another pane's media, or null when none is. Enter
 * on an image or a video puts the app in this mode: the cursor stays where it
 * is — in the pane that asked — and the *other* pane becomes a display for
 * whatever that cursor is on, following it from row to row until Escape.
 */
const stageSide = ref<PanelSide | null>(null)

/**
 * Whether the display fills the whole window rather than the pane it belongs to
 * — the full-screen viewing mode, which Ctrl+Enter and a triple-click on a
 * media file's name open. It is the *same* display, presented over everything
 * (the tab strip, both panes and the terminal) instead of in one pane: the pane
 * that asked goes on driving it, so the arrow keys still browse the folder and
 * the media follows the cursor as before.
 */
const stageFullscreen = ref(false)

/** The pane being navigated while a display is up: always the one that asked for it. */
const stageSource = computed<PanelSide | null>(() =>
  stageSide.value === null ? null : stageSide.value === 'left' ? 'right' : 'left'
)

/**
 * The media the display is showing, derived from the source pane's cursor — so
 * navigating updates it without anything having to be told, and leaving media
 * for an ordinary file empties the display rather than freezing the last one.
 */
const stageTarget = computed(() => {
  // An edit session is the display's subject, not the cursor's: the pane that
  // is editing has an editor over its listing, so there is no row to follow.
  const edit = docEdit.value
  if (edit !== null) {
    return {
      kind: 'doc' as const,
      encode: false,
      path: edit.path,
      name: edit.name,
      // The session keeps the entry's identity from when it opened, so the same
      // document typed into is still the same display.
      size: edit.size,
      mtimeMs: edit.mtimeMs
    }
  }

  // A spreadsheet with unsaved edits holds the display on its file until the
  // edits are saved or discarded, so moving the asking pane's cursor cannot
  // unmount the grid and take the work with it.
  const held = sheetHold.value
  if (held !== null) return held.target

  const side = stageSource.value
  if (side === null) return null
  const target = previewTargetFor((side === 'left' ? left.value : right.value).current())
  // Audio has no picture to enlarge: it plays where its row is, in the pane's
  // own status bar, so a display has nothing to show for it.
  if (target && target.kind === 'audio') return null
  // A clip that needs an encode runs from a local file, so a remote one has no
  // display; the pane opens it here instead. The rest are read through the
  // asking pane's API (`stageRequest.api`), so a foreign pane's media shows
  // correctly even when the displaying pane is on another host.
  if (
    target &&
    target.kind === 'video' &&
    target.encode &&
    (side === 'left' ? left.value : right.value).api.target.kind !== 'local'
  ) {
    return null
  }
  return target
})

/**
 * F1 is the interface's own help: instead of opening a manual beside the app, it
 * annotates what is on screen — the tabs, the terminal, the divider, the active
 * pane from its title down to its footer, and whatever mode those are in. The
 * overlay owns only the drawing; `buildHelpEntries` reads the live state and
 * decides which callouts the surface actually affords. While it is up it holds
 * every key, so the surface cannot change under the cards.
 */
const helpOpen = ref(false)

function closeHelp(): void {
  helpOpen.value = false
}

/**
 * Help is one mode with two doors — `F1` and the title bar's help button — so
 * both ask this one question: close where it is up, open only where the surface
 * affords the callouts. A press that lands on the veil is the overlay's own
 * dismissal.
 */
function toggleHelp(): void {
  if (helpOpen.value) closeHelp()
  else if (canOpenHelp()) {
    // The settings popover is one surface too many beside the callouts.
    settingsOpen.value = false
    helpOpen.value = true
  }
}

/**
 * The settings popover, dropped from the title bar's gear. It is deliberately
 * *not* the help screen: the gear is where a pointer looks for a setting, so it
 * answers with the settings and nothing else — the callouts are F1's. It is a
 * popover rather than a modal layer, like the host picker and the filesystems
 * menu: a press elsewhere puts it away and still lands where it was aimed.
 */
const settingsOpen = ref(false)
const settingsCard = ref<HTMLElement | null>(null)
const SETTINGS_WIDTH = 288
const SETTINGS_EDGE = 8
const settingsAnchor = ref<{ left: number; top: number; caret: number }>({
  left: 0,
  top: 0,
  caret: SETTINGS_WIDTH / 2
})

function closeSettings(): void {
  if (!settingsOpen.value) return
  settingsOpen.value = false
  // The panel took the keyboard by focusing its first control (so Tab and Enter
  // work without a second gesture); leaving it puts the keyboard back where the
  // app keeps it.
  void nextTick(() => focusPanes())
}

/**
 * The gear's gesture. It hangs *under* the gear with its right edge against it,
 * since the gear is the last control before the window buttons: the caret is
 * aimed at the button's centre, pulled inside the card at the window's edge.
 */
function toggleSettings(event?: MouseEvent): void {
  if (settingsOpen.value) {
    closeSettings()
    return
  }
  const target = event?.currentTarget
  if (!(target instanceof HTMLElement)) return

  const anchor = target.getBoundingClientRect()
  const left = Math.max(
    SETTINGS_EDGE,
    Math.min(anchor.right - SETTINGS_WIDTH, window.innerWidth - SETTINGS_WIDTH - SETTINGS_EDGE)
  )
  const caret = anchor.left + anchor.width / 2 - left
  settingsAnchor.value = {
    left,
    top: anchor.bottom + 6,
    caret: Math.max(16, Math.min(caret, SETTINGS_WIDTH - 16))
  }
  // The help screen is the settings' other home; only one of them is up.
  helpOpen.value = false
  settingsOpen.value = true
  // The popover takes the keyboard without pressing a setting: focus goes to the
  // card itself, so Tab steps into the controls and a stray Space chooses nothing.
  void nextTick(() => settingsCard.value?.focus())
}

/**
 * A press outside the popover puts it away and is otherwise left to do what it
 * would have done. A press on the gear itself is left to the gear, whose own
 * click is what toggles the popover shut.
 */
function onPointerDownOutsideSettings(event: PointerEvent): void {
  if (!settingsOpen.value) return
  const target = event.target
  if (!(target instanceof Node)) return
  if (settingsCard.value?.contains(target)) return
  if (target instanceof Element && target.closest('[data-settings-anchor]')) return
  settingsOpen.value = false
}

/**
 * Tab's step inside a settings panel — the help screen's, or the title bar's
 * popover. It is the one interactive part of either surface, so the key walks its
 * controls and wraps at the ends rather than let the focus reach a control the
 * window behind is covering.
 */
function focusInSettings(backwards: boolean): void {
  const panel =
    settingsOpen.value && settingsCard.value !== null
      ? settingsCard.value.querySelector<HTMLElement>('[data-help-settings]')
      : document.querySelector<HTMLElement>('[data-help-settings]')
  if (panel === null) return
  const controls = Array.from(panel.querySelectorAll<HTMLElement>('button'))
  if (controls.length === 0) return
  const active = document.activeElement
  const index = active instanceof HTMLElement ? controls.indexOf(active) : -1
  const next =
    index === -1
      ? backwards
        ? controls.length - 1
        : 0
      : (index + (backwards ? -1 : 1) + controls.length) % controls.length
  controls[next]?.focus()
}

/**
 * The state the help content is a function of. It is read from the active pane
 * because the keys are the active pane's, and from the display and the viewer
 * because those are drawn by the other pane or over everything.
 */
const helpContext = computed(() => {
  const pane = activePane.value
  const preview = previewTargetFor(pane.current())
  return {
    terminalExpanded: terminalExpanded.value,
    archiveMode: archiveMode.value,
    quickCd: pane.state.quickCd,
    findActive: pane.state.find !== null,
    findScanning: pane.state.find?.scanning ?? false,
    commitList: pane.state.commit !== null,
    thumbnails: pane.state.viewMode === 'thumbnails',
    columnEdit: pane.state.columnEdit,
    searchActive: pane.state.searchActive,
    hideListed: pane.state.hideNames.size > 0,
    // A commit is a local write, and the relay has no commit op: the chip — and
    // so the key the help offers — exists only on a pane this app can write.
    hasGit: pane.state.git !== null && pane.api.target.kind === 'local',
    cursorDeleted: pane.state.commit === null && pane.current()?.absent === true,
    hasDisk: pane.state.disk !== null,
    previewKind: preview?.kind ?? null,
    displayActive: stageSide.value !== null,
    displayKind: stageTarget.value?.kind ?? null,
    displayFullscreen: stageFullscreen.value,
    viewerMode: viewerPath.value !== null ? viewerMode.value : null,
    editingDoc: docEdit.value !== null
  }
})

const helpEntries = computed(() => buildHelpEntries(helpContext.value))

/**
 * The reveal is for arriving in the mode, not for every row the cursor crosses
 * while one is up: this counts the times a display is asked for, so that the
 * media growing out of its thumbnail is the gesture of entering the mode — and
 * of the cursor coming back onto a file that has something to show, where
 * nothing grew out of a thumbnail in the first place.
 */
/**
 * The text last selected in a displayed document — a PDF page's text layer or a
 * typeset markdown page — remembered so that `Ctrl+C` does not depend on the
 * selection still being intact when it arrives: a press in a pane drops the
 * keyboard, and any focus change — the focus model's own answer to that, or a
 * typed key handed back to the shell — folds a document selection away. It is
 * dropped when a press lands outside a selectable document (the user saying they
 * are done with it), when a key goes to the shell, and when the display is left
 * or moves to another file.
 */
let documentSelectionText = ''

const stageAnimation = ref(0)

watch(stageSide, (side) => {
  if (side !== null) stageAnimation.value += 1
  else {
    documentSelectionText = ''
    restorePreviewSplit()
  }
})

// A remembered selection belongs to the file it was made in, and to the display
// being up at all: another file's text is not what a copy should bring.
watch(stageTarget, () => {
  documentSelectionText = ''
})

const leftPanel = ref<InstanceType<typeof FilePanel> | null>(null)
const rightPanel = ref<InstanceType<typeof FilePanel> | null>(null)

/**
 * What the displaying pane is asked to show. It reaches back through the source
 * pane's own footer box at the moment it is about to be revealed, rather than
 * holding a rectangle that would be stale as soon as the cursor moved.
 */
const stageRequest = computed<StageRequest | null>(() => {
  const target = stageTarget.value
  const side = stageSource.value
  if (target === null || side === null) return null

  const asking = side === 'left' ? leftPanel : rightPanel
  const pane = side === 'left' ? left.value : right.value
  const held = stageResume.value

  return {
    target,
    // The asking pane's API, so the display reads the media where it actually
    // is — the showing pane may be on another host. A held spreadsheet keeps
    // the API it was opened with, so the same host saves it while held.
    api: sheetHold.value !== null ? sheetHold.value.api : pane.api,
    // A live document carries its own text: the display typesets the buffer
    // rather than reading a file, and a changed text on the same target is what
    // re-typesets it in place.
    text: docEdit.value !== null ? docEdit.value.text : undefined,
    animation: stageAnimation.value,
    resumeAt: held !== null && held.key === previewKeyFor(target) ? held.time : null,
    from: () => asking.value?.previewRect() ?? null,
    barFrom: () => asking.value?.previewBarRect() ?? null
  }
})

/**
 * Where the enlarged clip has got to, as the display reports it. The pane that
 * asked for the display no longer plays that clip itself, so this is what its
 * play bar is drawn from.
 */
const displayedClock = ref<PlaybackClock | null>(null)

/**
 * The pane whose cursor media a display has taken over: it is the one being
 * navigated, and the one that gives up its own copy of the clip.
 */
const transferredSide = computed<PanelSide | null>(() =>
  stageSide.value === null ? null : stageSource.value
)

/**
 * Where the clip was playing in the pane that asked for the display, taken when
 * it asked. It has to be taken *then* rather than read later: the ask is what
 * takes the element that was playing it away.
 */
const stageResume = ref<{ key: string; time: number } | null>(null)

/**
 * A position belongs to the clip it was taken from and to the request that took
 * it: once the display has moved on to another clip, it is not carried back.
 */
watch(stageTarget, (target) => {
  const held = stageResume.value
  if (held !== null && previewKeyFor(target) !== held.key) stageResume.value = null
})

/**
 * Open the row under `side`'s cursor — Enter, and a double-click on the row. An
 * image or a video is displayed in the *other* pane rather than handed to
 * whatever the system opens it with; anything else — a directory, an ordinary
 * file — opens exactly as it did.
 *
 * `again` is Enter's own extra: pressed once more on what a display is already
 * showing, it takes the display away. A double-click only ever asks for one,
 * since leaving the mode has gestures of its own (Escape, and a right-click on
 * the pane showing it).
 *
 * `force` is Shift+Enter: hand the file to the system default application even
 * when the app has a native way of its own (the display, an archive, the shell).
 */
function activateRow(side: PanelSide, again: boolean, force = false): void {
  const pane = side === 'left' ? left.value : right.value

  // A find result is not a preview: Enter (or a double-click) reveals the folder
  // the entry is in, the way mc's results panel does, rather than opening media
  // in the other pane. `activate` is the reveal, and navigating leaves the mode.
  // A commit-list row is the same kind of thing — a path in the work tree, not a
  // row of the folder on screen — so it reveals rather than enlarging.
  if (pane.state.find !== null || pane.state.commit !== null) {
    void pane.activate(force)
    return
  }

  // A row git reports as deleted is not something to open: there are no bytes
  // behind it. The one gesture it has is its menu's Restore, and the notice says
  // so rather than handing a missing path to the display or the system.
  if (pane.refuseDeleted()) return

  // Shift+Enter is the escape hatch from every native handling: the file goes to
  // the system default application whether the app would have displayed it,
  // walked into it as an archive, or run it in the shell. The display is left
  // alone rather than exited — this is not a gesture about the display.
  if (force) {
    void pane.activate(true)
    return
  }

  const target = previewTargetFor(pane.current())
  if (target === null) {
    void pane.activate()
    return
  }

  // Audio has no picture to enlarge: Enter is its play/pause, in the pane's own
  // status bar. A relay target streams it through the same ranged proxy a local
  // one uses, so it plays here too; an element that cannot decode it falls back
  // to opening the file locally.
  if (target.kind === 'audio') {
    if (stageSide.value !== null) {
      if (sheetDirty.value) {
        leaveDisplay()
        return
      }
      exitStage()
    }
    const panel = side === 'left' ? leftPanel : rightPanel
    if (panel.value?.togglePreviewPlayback() === true) return
    // The element could not decode the file, so there is nothing to play here:
    // hand it to the system's own player instead.
    void pane.activate()
    return
  }

  // A clip only ffmpeg can make playable needs a local file to encode from, so a
  // remote one is fetched and opened here rather than displayed with nothing.
  if (target.kind === 'video' && target.encode && pane.api.target.kind !== 'local') {
    void pane.activate()
    return
  }

  if (!again) {
    showStage(side)
    return
  }

  if (stageSide.value !== null) leaveDisplay()
  else showStage(side)
}

/**
 * Step the pane a display is showing for, by `delta` rows — the wheel in the
 * display, outside the media it is showing. The display follows the cursor it is
 * showing for on its own, so this is the whole of it: a way of flicking through a
 * folder without leaving the mode, or taking a hand off the keyboard.
 */
function stepShownPane(delta: number): void {
  const side = stageSource.value
  if (side === null) return

  const pane = side === 'left' ? left.value : right.value
  pane.moveCursor(delta)
}

/**
 * A relative link inside a displayed document. The display follows the asking
 * pane's cursor, so the answer is to move that cursor: the pane goes to the
 * linked file's own folder with the file focused (or into it, when the link ends
 * in a slash and so names a folder), and the display swaps to whatever that row
 * is. That keeps a link between two documents inside the app, and makes a link
 * to a picture or a PDF show that instead, which is what following a link in a
 * document should mean.
 */
function followDocLink(path: string): void {
  // The buffer is the subject of an edit session: a link inside it cannot move
  // the hidden listing and so cannot change what is being edited.
  if (docEdit.value !== null) return
  const side = stageSource.value
  if (side === null) return
  const pane = side === 'left' ? left.value : right.value
  // The resolver works in URLs, so its answer is `/`-separated; a Windows
  // listing's entries are not, and the cursor is looked up by path.
  const local = isWindows ? path.replaceAll('/', '\\') : path
  if (path.endsWith('/')) {
    void pane.navigateTo(local)
    return
  }
  void pane.navigateTo(docParentDir(local), local)
}

/**
 * Put `side`'s preview up in the other pane — clicking its thumbnail, or
 * double-clicking the row, the mouse's ways of the gesture Enter makes. Only ever
 * turns the display on: one already up is left alone, since leaving the mode has
 * its own gestures (Escape, or a right-click on the pane showing it).
 */
function showStage(side: PanelSide): void {
  if (stageSide.value !== null) return

  const pane = side === 'left' ? left.value : right.value
  const target = previewTargetFor(pane.current())
  if (target === null || target.kind === 'audio') return
  if (target.kind === 'video' && target.encode && pane.api.target.kind !== 'local') {
    void pane.activate()
    return
  }

  const asking = side === 'left' ? leftPanel : rightPanel
  // Taken before the display exists, because the display is what takes the
  // element that was playing the clip away.
  stageResume.value = asking.value?.previewPosition() ?? null
  stageSide.value = side === 'left' ? 'right' : 'left'
}

/**
 * Ctrl+Alt+Enter: open the preview pane on the cursor's media and shrink the
 * asking pane, easing the divider so the preview gets the larger share of the
 * row. A preview that is already up — from Enter, or from an earlier press — is
 * widened rather than reopened. Closing the preview eases the split back to what
 * it was, unless the divider was moved in the meantime.
 */
function openPreviewPane(side: PanelSide): void {
  const pane = side === 'left' ? left.value : right.value
  const target = previewTargetFor(pane.current())
  if (target === null || target.kind === 'audio') return
  if (stageSide.value !== null && stageSource.value !== side) return
  if (stageSide.value === null) {
    showStage(side)
    if (stageSide.value === null) return
  }

  if (previewSplitRestore === null) previewSplitRestore = splitRatio.value
  // `splitRatio` is the left *column's* share, and a Ctrl+U exchange moves the
  // pane to the other column, so the ratio follows where the asking pane is
  // drawn rather than which pane it is.
  const askingLeft = (side === 'left') !== columnsSwapped.value
  animateSplit(askingLeft ? PREVIEW_SPLIT : 1 - PREVIEW_SPLIT)
}

function exitStage(): void {
  stageSide.value = null
  stageFullscreen.value = false
  displayedClock.value = null
  stageResume.value = null
  sheetDirty.value = false
  sheetHold.value = null
  discardSheet.value = false
}

/** The pane drawing the current display, or null when no display is up. */
function showingPanel(): InstanceType<typeof FilePanel> | null {
  return stageSide.value === 'left'
    ? leftPanel.value
    : stageSide.value === 'right'
      ? rightPanel.value
      : null
}

/** The pane the display's file was chosen in, or null when there is none. */
function askingPane(): PaneController | null {
  return stageSource.value === 'left' ? left.value : stageSource.value === 'right' ? right.value : null
}

/**
 * The displayed spreadsheet's unsaved state. The first edit pins the display to
 * that file and keeps the asking pane's API for saving; a successful save lets
 * the display follow the cursor again.
 */
function onSheetDirty(state: {
  dirty: boolean
  target: PreviewTarget | null
  api: TargetApi | null
}): void {
  sheetDirty.value = state.dirty
  if (state.dirty) {
    if (sheetHold.value !== null) return
    if (
      stageSide.value !== null &&
      state.target?.kind === 'sheet' &&
      state.api !== null
    ) {
      sheetHold.value = { target: state.target, api: state.api }
    }
    return
  }
  sheetHold.value = null
}

/** A spreadsheet save landed: re-list its folder so the row's size and time follow. */
function onSheetSaved(): void {
  const pane = askingPane()
  if (pane !== null) void pane.refresh()
}

/**
 * Ctrl+Enter: the full-screen viewing mode. With no display up it starts one on
 * the row under the cursor and opens it over the whole window; with a display
 * already up — in a pane, or full screen — it toggles the presentation, so
 * Enter and then Ctrl+Enter is the natural "bigger". Escape (and a right-click
 * on the display) still leaves the mode outright.
 *
 * Nothing happens on a row there is nothing to show for while no display is up:
 * the gesture belongs to media, and an ordinary file or a directory is not one
 * to fill a screen with.
 */
function toggleFullscreen(side: PanelSide): void {
  if (stageSide.value === null) {
    const pane = side === 'left' ? left.value : right.value
    const target = previewTargetFor(pane.current())
    if (target === null || target.kind === 'audio') return
    showStage(side)
    if (stageSide.value === null) return
  } else if (stageTarget.value === null) {
    return
  }

  stageFullscreen.value = !stageFullscreen.value
}

/**
 * A triple-click on a media file's name: like Ctrl+Enter, but always *into* the
 * full-screen mode rather than a toggle — the mouse gesture means "view this
 * big", so a display that is already up is enlarged rather than shrunk. The
 * double-click that came before it has already asked for the pane display, so
 * this only ever confirms the last step of the escalation.
 */
function openFullscreen(side: PanelSide): void {
  if (stageSide.value === null) {
    const pane = side === 'left' ? left.value : right.value
    const target = previewTargetFor(pane.current())
    if (target === null || target.kind === 'audio') return
    showStage(side)
    if (stageSide.value === null) return
  } else if (stageTarget.value === null) {
    return
  }

  stageFullscreen.value = true
}

/**
 * A double left-click on the video being displayed: the same switch Ctrl+Enter
 * makes, but made on the picture itself — the pane and the whole window trade
 * places. It only ever arrives from a display that is already up, so there is
 * nothing to start; a double-click is not a way into the mode.
 */
function toggleDisplayFullscreen(): void {
  if (stageSide.value === null) return
  stageFullscreen.value = !stageFullscreen.value
}

/**
 * How far the arrow keys step through a clip while the command line is empty.
 */
const SEEK_SECONDS = 10

/**
 * How far the coarser playback keys step: Ctrl+J/Ctrl+L a minute back and
 * forward, Ctrl+H/Ctrl+; ten. Keyed by the lower-cased `event.key` that fires
 * each, so `;` needs no special case.
 */
const SEEK_STEPS: Readonly<Record<string, number>> = {
  j: -60,
  l: 60,
  h: -600,
  ';': 600
}

/**
 * Step through the clip being previewed: the one under the cursor of the pane
 * being navigated, and — when a display is up — the same clip as the other pane
 * is showing, so the two never drift apart.
 */
function seekPreview(delta: number): void {
  const active = activeSide.value === 'left' ? leftPanel : rightPanel
  active.value?.seekPreview(delta)

  if (stageSide.value === null) return
  const showing = stageSide.value === 'left' ? leftPanel : rightPanel
  showing.value?.seekStage(delta)
}

/**
 * Pause or resume the clip being watched: the display's when one is up, since
 * its pane no longer plays a copy of its own, and the footer's otherwise.
 * Answers whether there was a clip to toggle, so Space can stay the shell's
 * space when there is nothing to pause.
 */
function togglePlayback(): boolean {
  if (stageSide.value !== null) {
    const showing = stageSide.value === 'left' ? leftPanel : rightPanel
    return showing.value?.toggleStagePlayback() ?? false
  }

  const active = activeSide.value === 'left' ? leftPanel : rightPanel
  return active.value?.togglePreviewPlayback() ?? false
}

const panelHost = ref<HTMLElement | null>(null)
const terminalRef = ref<InstanceType<typeof TerminalPane> | null>(null)

/**
 * Where the two panes meet, as the left pane's share of the row. The line
 * between them is a handle rather than a fixed border, so dragging it moves the
 * boundary; it belongs to the window's layout and not to a workspace, so it
 * survives a tab switch like the title bar does. Both panes are `flex-1` (an
 * equal basis of zero), so weighting their grow is the whole of the sizing.
 */
const DEFAULT_SPLIT = 0.5

/** Keep a sliver of either pane, so the handle can always be found again. */
const MIN_SPLIT = 0.15
const MAX_SPLIT = 0.85

/** A drag that ends this near the middle reads as centred, so the handle snaps. */
const SPLIT_SNAP = 0.02

/**
 * The asking pane's share of the row while Ctrl+Alt+Enter has widened the
 * preview pane: enough to go on navigating the listing, leaving the preview two
 * thirds of the window.
 */
const PREVIEW_SPLIT = 0.3

const splitRatio = ref(DEFAULT_SPLIT)

/**
 * Whether the panes carry the flex-grow transition that eases a re-centre.
 * Dragging must track the pointer without a lag, so the transition is armed
 * only for the gesture that restores the split to the middle.
 */
const splitAnimating = ref(false)
let splitAnimationTimer: ReturnType<typeof setTimeout> | null = null

/**
 * The split to ease back to when the widened preview is left, or null when no
 * preview is holding one — including after the user has moved the divider
 * themselves, which makes the new split theirs to keep.
 */
let previewSplitRestore: number | null = null

/** Off-centre is what puts the re-centre button on the handle. */
const splitCentered = computed(() => splitRatio.value === DEFAULT_SPLIT)

/**
 * Where each pane sits in the row. A Ctrl+U exchange is drawn by reordering the
 * two rather than by rebuilding either (see `swapPanels` in `useWorkspace.ts`),
 * so this is the whole of it: `order` moves the boxes, and the growth is given
 * to whichever pane is drawn on the left so that it is the *columns* that keep
 * the sizes they had — the divider stays where the user put it.
 */
const leftPaneStyle = computed(() => ({
  order: columnsSwapped.value ? 2 : 0,
  flexGrow: columnsSwapped.value ? 1 - splitRatio.value : splitRatio.value
}))

const rightPaneStyle = computed(() => ({
  order: columnsSwapped.value ? 0 : 2,
  flexGrow: columnsSwapped.value ? splitRatio.value : 1 - splitRatio.value
}))

function clampSplit(ratio: number): number {
  return Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, ratio))
}

function animateSplit(ratio: number): void {
  if (splitRatio.value === ratio) return
  if (splitAnimationTimer !== null) clearTimeout(splitAnimationTimer)
  splitAnimating.value = true
  splitRatio.value = ratio
  splitAnimationTimer = setTimeout(() => {
    splitAnimating.value = false
    splitAnimationTimer = null
  }, 200)
}

function centerSplit(): void {
  if (splitRatio.value === DEFAULT_SPLIT) return
  // The re-centre is a split the user chose, so the preview must not undo it.
  previewSplitRestore = null
  animateSplit(DEFAULT_SPLIT)
}

/**
 * Ease the divider back to what it was before the preview widened it. A drag
 * while the preview was up cleared the saved ratio, so the panes stay where the
 * user put them.
 */
function restorePreviewSplit(): void {
  const restore = previewSplitRestore
  previewSplitRestore = null
  if (restore !== null) animateSplit(restore)
}

/**
 * Drag the boundary. The move is measured against the row's width rather than
 * the pane's, so the handle keeps up with the pointer wherever the split
 * currently is. The listeners are on the window, not the handle: the pointer
 * leaves a one-pixel line immediately, and it is the drag — not the element —
 * that owns the gesture until the button is released.
 */
function startSplitDrag(event: PointerEvent): void {
  if (event.button !== 0) return
  const host = panelHost.value
  if (!host) return
  const span = host.getBoundingClientRect().width
  if (span <= 0) return

  event.preventDefault()
  if (splitAnimationTimer !== null) {
    clearTimeout(splitAnimationTimer)
    splitAnimationTimer = null
  }
  splitAnimating.value = false
  const startX = event.clientX
  const startRatio = splitRatio.value

  const move = (moveEvent: PointerEvent): void => {
    // A drag is the user taking the split into their own hands: the preview's
    // leave must not put it back.
    previewSplitRestore = null
    const ratio = clampSplit(startRatio + (moveEvent.clientX - startX) / span)
    splitRatio.value = Math.abs(ratio - DEFAULT_SPLIT) <= SPLIT_SNAP ? DEFAULT_SPLIT : ratio
  }

  const finish = (): void => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', finish)
    window.removeEventListener('pointercancel', finish)
    document.body.style.cursor = ''
  }

  document.body.style.cursor = 'col-resize'
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', finish)
  window.addEventListener('pointercancel', finish)
}

function setActive(side: PanelSide): void {
  activeWorkspace.value.activeSide.value = side
}

function swapPanels(): void {
  const host = panelHost.value
  const leftPane = leftPanel.value?.$el as HTMLElement | undefined
  const rightPane = rightPanel.value?.$el as HTMLElement | undefined

  if (!host || !leftPane || !rightPane) {
    activeWorkspace.value.swapPanels()
    return
  }

  playSwapAnimation({
    host,
    left: leftPane,
    right: rightPane,
    contents: [leftPanel.value?.contentEl() ?? null, rightPanel.value?.contentEl() ?? null],
    apply: () => activeWorkspace.value.swapPanels()
  })
}

function setTerminalFocused(value: boolean): void {
  activeWorkspace.value.terminalFocused.value = value
}

/**
 * Collapsed, the strip is the command line and holds focus so typing reaches
 * the shell. Expanded, it is a real terminal and owns the keyboard outright.
 */
function focusPanes(): void {
  // A dialog is holding the keyboard: the field it focused is where typing goes,
  // and putting it back on the command line would take the path the user is about
  // to edit away from them.
  if (dialogOpen.value) return
  // A disabled terminal takes no keyboard, and an expanded one has left the panes
  // no room: both leave the focus on the panes' own host.
  if (terminalExpanded.value || archiveMode.value) {
    panelHost.value?.focus()
    return
  }
  terminalRef.value?.focusTerminal()
}

// Entering an archive disables the terminal, so the command line can no longer be
// the focus target: hand the keyboard to the panes at once. Leaving restores it,
// since the command line is where typing goes whenever the terminal is collapsed.
watch(archiveMode, () => {
  void nextTick(() => focusPanes())
})

/**
 * Whether the element holding focus belongs to nothing the app cares about: the
 * document body, which is where a click on non-focusable chrome (the title bar,
 * a pane border, a footer strip) leaves it, or the panel host once the terminal
 * is collapsed and the command line is the default target again.
 */
function focusIsUnclaimed(): boolean {
  const active = document.activeElement
  if (!active || active === document.body) return true
  return active === panelHost.value && !terminalExpanded.value
}

/**
 * The command line is the app's default focus target, but DOM focus can fall to
 * an unclaimed element and stay there: clicking non-interactive chrome moves it
 * to `<body>`, and when the window manager reactivates the window with a click
 * it consumed for activation, nothing inside the app ever learns it happened.
 * The command line then renders its hollow, unfocused cursor and typing has
 * nowhere to go — the state a user can only escape by toggling the terminal,
 * which re-runs the focus path.
 *
 * Re-assert the focus model whenever focus lands on an unclaimed element.
 * Anything that legitimately owns the keyboard — the terminal, the search box,
 * a rename, the viewer, a dialog — is the active element, so it is never
 * disturbed, and the viewer and dialogs are excluded outright.
 */
function restoreFocus(): void {
  // A selection being dragged, or one already made, is not the focus model's to
  // take back: refocusing the command line would fold it away.
  if (selectingText || hasTextSelected()) return
  if (viewerPath.value !== null) return
  // An in-pane editor is a text input of its own: the command line must not take
  // the keyboard back from it when the window is focused again.
  if (docEdit.value !== null) return
  if (paneMenu.value !== null) return
  if (mountMenu.value?.focused) return
  if (tileScaleMenu.value !== null) return
  if (findOpen.value) return
  if (dialogOpen.value || foregroundTasks.value.length > 0) return
  // The help screen and the settings popover are modes of their own, and their
  // controls are where the focus belongs while they are up: pulling the keyboard
  // to the command line behind them would take a press aimed at a control away.
  if (helpOpen.value || settingsOpen.value) return
  if (!focusIsUnclaimed()) return
  focusPanes()
}

// A focus change is one synchronous burst, so the check is deferred a macrotask:
// by then a real new target has taken focus and only a genuine drop is restored.
function onFocusDrop(): void {
  window.setTimeout(restoreFocus, 0)
}

function toggleTerminal(): void {
  if (terminalExpanded.value) {
    collapseTerminal()
    return
  }
  activeWorkspace.value.terminalExpanded.value = true
}

function collapseTerminal(): void {
  activeWorkspace.value.terminalExpanded.value = false
  void nextTick(() => terminalRef.value?.focusTerminal())
}

/**
 * A key bar slot was pressed. The slot is the keyboard's, so the press is the key:
 * the same `keydown` is dispatched where the app's capture listener hears it, and
 * whatever surface is in front answers it exactly as it would a real key.
 */
function pressKeyBarEntry(chord: string): void {
  window.dispatchEvent(keyBarKeyEvent(chord))
}

function toggleSearch(): void {
  const pane = activePane.value
  // The quick cd list has no filter of its own; Alt+S is the listing's gesture.
  if (pane.state.quickCd) return
  if (pane.state.searchActive) pane.closeSearch()
  else pane.openSearch()
}


/**
 * The command line is the tab's shell, on the tab's host. A path — or a name —
 * from a pane pointed elsewhere would be typed into a shell where it means
 * another file or nothing, so the paste is refused in that pane's notice instead.
 */
function foreignPaneRefusesPaste(): boolean {
  const pane = activePane.value
  if (pane.api.target.id === activeWorkspace.value.target.id) return false
  pane.state.error = `The command line is on ${targetHostLabel(activeWorkspace.value.target)} — this pane is on ${targetHostLabel(pane.api.target)}`
  return true
}

/**
 * Alt+Enter puts the entry under the cursor on the command line, followed by a
 * space, and Alt+A the directory holding it, closed with a separator. Both are
 * typed into the shell's own line (the collapsed strip), exactly as if the user
 * had typed them, so the shell's echo, history and editing keys all see a real
 * line rather than a value set behind its back. The trailing space after a
 * pasted name is what lets the next argument be typed straight away, without
 * the user first reaching past the end of the name to separate it.
 *
 * The directory rather than the entry's own path, because the line is where a
 * command is typed and a folder is what a command is usually handed: the
 * cursor on a file is a way of saying where that file lives. The closing
 * separator is what keeps a pasted path a folder — the shell reads a path
 * closed this way as one it can go on completing *inside*, while the same path
 * bare could be taken for the entry itself and leave Tab nothing to offer.
 * The directory is the pane's own (the resolved one the entries were listed
 * from), so the entry's path only differs from it by the name.
 */
function pasteEntryName(): void {
  // The terminal is disabled inside an archive, so there is no command line to
  // paste onto.
  if (archiveMode.value) return
  if (foreignPaneRefusesPaste()) return
  // The quick cd rows are bookmarks, not the listing's entries; pasting one would
  // put a directory's path where a name is meant.
  if (activePane.value.state.quickCd) return
  const entry = activePane.value.current()
  if (!entry || entry.isParent) return
  shell.value.sendInput(`${shellQuote(entry.name)} `)
}

function pasteEntryPath(): void {
  if (archiveMode.value) return
  if (foreignPaneRefusesPaste()) return
  if (activePane.value.state.quickCd) return
  const entry = activePane.value.current()
  if (!entry || entry.isParent) return
  // A find result's folder is the listing it came from, not the search's root.
  const dir = entry.findParent ?? activePane.value.state.path
  shell.value.sendInput(shellQuote(closeDirectory(dir)))
}

/**
 * Ctrl+C's copy: the *name* of the entry under the cursor, or its path when
 * `kind` is `'path'` (Ctrl+Shift+C) — the file manager's own pair, the second on
 * Explorer's "Copy as path". The name is what the row shows, since a name is
 * what a file is called where it sits; the path is the entry's own absolute one,
 * which is what naming it from its pane gives. Inside an archive nothing is a
 * real path, so the path copy takes the readable form the pane title draws — the
 * archive, then the entry inside it — rather than the NUL-joined location the
 * app uses internally, which is never handed out. On the `..` row, or below the
 * last one, there is nothing to copy and it does nothing.
 */
function copyEntryChoice(kind: 'name' | 'path'): void {
  const pane = activePane.value
  // The quick cd rows are bookmarks whose name is the path shown with `~`; the
  // mode's filter holds the keyboard, so the key never reaches here for them.
  if (pane.state.quickCd) return
  const entry = pane.current()
  if (!entry || entry.isParent) return

  let text = entry.name
  if (kind === 'path') {
    const display = archiveDisplay(entry.path)
    text = display ? (display.inner ? `${display.full}/${display.inner}` : display.full) : entry.path
  }

  copyToClipboard(text)
}

/**
 * Put text on the clipboard, saying so in the pane when it cannot be done. One
 * place for both copies — a row's name or path, and a PDF page's selected text —
 * so neither pretends a copy that did not happen.
 */
function copyToClipboard(text: string): void {
  try {
    void navigator.clipboard.writeText(text).catch(() => {
      activePane.value.state.error = 'Could not write to the clipboard'
    })
  } catch {
    // No `navigator.clipboard` at all (an insecure context, say): say so rather
    // than pretending the copy happened.
    activePane.value.state.error = 'Could not write to the clipboard'
  }
}

/**
 * Alt+O is midnight commander's PanelOtherCd: the *other* pane is pointed at
 * what the cursor is on — a directory entry (the `..` row included) loads that
 * directory, and anything else loads the directory holding it, which is the
 * pane's own — and the cursor then steps on, so a column of folders can be
 * walked into the other pane one key at a time. The pane being browsed is not
 * left, and it keeps its cursor's place otherwise; only the other pane moves.
 */
function revealInOtherPane(): void {
  const pane = activePane.value
  const entry = pane.current()
  if (!entry) return
  // A path is only a place on the host it belongs to. With the other pane on a
  // different machine, `cd`ing it to this path would land it in whatever happens
  // to sit at that address there — or nowhere — so the gesture says why it
  // cannot, and the cursor does not step on.
  if (pane.api.target.id !== inactivePane.value.api.target.id) {
    pane.state.error = `The other pane is on ${targetHostLabel(inactivePane.value.api.target)} — this path is ${targetHostLabel(pane.api.target)}'s`
    return
  }
  // A find result's folder is the listing it came from, not the search's root.
  const target =
    entry.kind === 'directory'
      ? entry.path
      : (entry.findParent ?? pane.state.path)
  void inactivePane.value.navigateTo(target)
  pane.moveCursor(1)
}

/**
 * Workspace tabs. Ctrl+T opens a new terminal — a fresh pair of panes at home
 * plus a new shell — at the right of the strip and focuses it; Ctrl+W closes
 * the active one; Ctrl+PageDown / Ctrl+PageUp step to the next and previous
 * tab. The last workspace is never closed, so the app always has somewhere to
 * be.
 */
function addWorkspace(): void {
  void openTargetPicker()
}

/**
 * The target picker. A new tab is a new connection, so a host is chosen before
 * the workspace exists: local and root are always offered, the saved remotes
 * follow, and a remote can be added right here. Choosing one opens the tab on
 * that target.
 */
const targetPickerOpen = ref(false)
const targetChoices = ref<Target[]>([])
const targetError = ref('')
/** The list's own width (`w-96`) and the margin it keeps from the window's edge. */
const PICKER_WIDTH = 384
const PICKER_EDGE = 8
/**
 * Where the list opens, in client coordinates. It hangs under the widget the
 * gesture came from — the pane's own host chip, or the tab strip's "+" — the way
 * a select opens over the control it belongs to, instead of as a dialog in the
 * middle of the window. Both of those live in the title area, so the list always
 * drops downward and only its left edge has to be pulled inside the window.
 * `caret` is the pointer's centre across the list, so it stays aimed at the
 * widget even when the list is pulled in from the window's edge.
 */
const pickerAnchor = ref<{ left: number; top: number; caret: number }>({
  left: 0,
  top: 0,
  caret: PICKER_WIDTH / 2
})
/** The tab strip, so a new tab's picker is anchored under its "+". */
const workspaceTabs = ref<InstanceType<typeof WorkspaceTabs> | null>(null)
/** The list itself, for telling a press inside it from one that dismisses it. */
const pickerCard = ref<HTMLElement | null>(null)
/**
 * The picker's incremental search. It holds the keyboard from the moment the
 * list opens — the field is focused, so a printable key narrows the targets and
 * the arrows move the cursor over what is left — exactly as the panes' own search
 * does. Focus never leaves the field, so the arrows are the cursor's alone.
 */
const pickerQuery = ref('')
const pickerIndex = ref(0)
const pickerInput = ref<HTMLInputElement | null>(null)
const pickerConnecting = ref(false)
/** The connect's operations, one per line — the same log the pane row draws. */
const pickerSteps = ref<string[]>([])
const pickerValue = ref(0)

/**
 * The picker's connecting row is its own progress bar; useConnectFill paints it
 * straight onto the row and keeps it creeping between steps. It idles — and
 * resets — whenever no connect is in flight.
 */
const pickerHost = ref<HTMLElement | null>(null)
useConnectFill(() => (pickerConnecting.value ? pickerValue.value : null), pickerHost)

/** Append a step unless it is the line already shown — a repeated report is the same operation. */
function notePickerStep(phase: string): void {
  const steps = pickerSteps.value
  if (steps[steps.length - 1] === phase) return
  pickerSteps.value = [...steps, phase]
}

const pickerFiltered = computed(() => {
  const query = pickerQuery.value.trim().toLowerCase()
  if (!query) return targetChoices.value
  return targetChoices.value.filter((target) => {
    const label = targetLabel(target).toLowerCase()
    return label.includes(query) || target.kind.includes(query)
  })
})

/**
 * The typed query as a target, for the "type a host that is not in the list" path:
 * `user@host`, `user@host:port`, or a bare `host`, which borrows the local user
 * the way ssh would. Null when it is not a host-shaped string, so a stray letter
 * is not turned into a connection attempt.
 */
function parseTargetQuery(query: string): { user: string; host: string; port?: number } | null {
  const value = query.trim()
  if (!value) return null
  const at = value.indexOf('@')
  const user = at >= 0 ? value.slice(0, at).trim() : window.mc.targets.localUser
  let host = at >= 0 ? value.slice(at + 1).trim() : value
  if (!user || !host) return null
  let port: number | undefined
  const colon = host.lastIndexOf(':')
  if (colon > 0) {
    const candidate = Number(host.slice(colon + 1))
    if (Number.isInteger(candidate) && candidate > 0 && candidate < 65536) {
      port = candidate
      host = host.slice(0, colon).trim()
    }
  }
  if (!host) return null
  return port ? { user, host, port } : { user, host }
}

const pickerParsed = computed(() => parseTargetQuery(pickerQuery.value))

/**
 * A rejected IPC call arrives wrapped — "Error invoking remote method 'x':
 * Error:" — and the reason inside is already short (see `sshReason` in main), so
 * this only strips the wrapper rather than the explanation.
 */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

// A narrower list no longer holds the old cursor's row, so the cursor goes home.
watch(pickerQuery, () => {
  pickerIndex.value = 0
})

function movePicker(delta: number): void {
  const count = pickerFiltered.value.length
  if (count === 0) return
  pickerIndex.value = (pickerIndex.value + delta + count) % count
}

/**
 * The picker's own keys: arrows move the cursor over the filtered targets and
 * Enter opens the one under it. A key aimed at the add form's inputs is left to
 * that form, so Enter there submits rather than opening whatever the list is
 * highlighting. Escape is the window handler's.
 */
function onPickerKey(event: KeyboardEvent): void {
  const element = event.target as HTMLElement | null
  if (element && element.tagName === 'INPUT' && element !== pickerInput.value) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    movePicker(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    movePicker(-1)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    if (pickerConnecting.value) return
    const choice = pickerFiltered.value[pickerIndex.value]
    if (choice) {
      void chooseTarget(choice)
    } else if (pickerParsed.value) {
      // Nothing in the list matches what was typed, so the field is the way to a
      // host that is not saved yet: connect, and add it only if it answers.
      void submitTypedTarget()
    }
  }
}

/** The picker is choosing a new tab's host, or re-pointing one of this tab's. */
const pickerScope = ref<'workspace' | 'pane'>('workspace')
const pickerSide = ref<PanelSide>('right')

/**
 * The box the gesture came from. A pane's chip is the control itself; when it is
 * not drawn (find mode, quick cd) the pane's title bar stands in, so Alt+H still
 * opens the list where the pane is rather than in the middle of the window.
 */
function pickerRectFor(scope: 'workspace' | 'pane', side: PanelSide): DOMRect | null {
  if (scope === 'pane') {
    const panel = side === 'left' ? leftPanel.value : rightPanel.value
    const chip = panel?.hostAnchor()
    if (chip) return chip
    const root = panel?.$el as HTMLElement | undefined
    if (!root) return null
    const box = root.getBoundingClientRect()
    return new DOMRect(box.left + 12, box.top + 8, 0, 0)
  }
  return workspaceTabs.value?.createAnchor() ?? null
}

/**
 * Under the anchor and inside the window: the left edge follows the widget but
 * never past it, and the list always opens downward, both anchors being in the
 * title area. The caret is aimed at the widget's centre, clamped inside the
 * list's rounded corners when the widget sits at the window's edge. With no
 * anchor at all it falls back to the middle of the top edge, which is the title
 * bar's own place rather than a dialog's centre.
 */
function pickerPlacement(anchor: DOMRect | null): {
  left: number
  top: number
  caret: number
} {
  const width = PICKER_WIDTH
  const wanted = anchor ? anchor.left : window.innerWidth / 2 - width / 2
  const left = Math.max(PICKER_EDGE, Math.min(wanted, window.innerWidth - width - PICKER_EDGE))
  const top = anchor ? anchor.bottom + 8 : 48
  const centre = anchor ? anchor.left + anchor.width / 2 - left : width / 2
  return { left, top, caret: Math.max(16, Math.min(centre, width - 16)) }
}

/**
 * A press outside the list puts it away, and is otherwise left to do what it
 * would have done — the list is a select rather than a modal layer, so clicking
 * a pane row dismisses it *and* acts on the row. A press on the widget the list
 * came from is left alone: that widget's own handler is what toggles it shut.
 */
function onPointerDownOutsidePicker(event: PointerEvent): void {
  if (!targetPickerOpen.value) return
  const target = event.target
  if (!(target instanceof Node)) return
  if (pickerCard.value?.contains(target)) return
  if (target instanceof Element && target.closest('[data-host-anchor]')) return
  targetPickerOpen.value = false
}

async function openTargetPicker(
  scope: 'workspace' | 'pane' = 'workspace',
  side: PanelSide = 'right'
): Promise<void> {
  // A connect is in flight and owns the list's progress; asking for another host
  // would reset the steps and the bar under it.
  if (pickerConnecting.value) return
  // The host picker and the filesystems menu are each other's competition: only
  // one popover is up at a time.
  mountMenu.value = null
  tileScaleMenu.value = null
  // The same widget clicked again is the list's own toggle — a select closes
  // when its control is pressed a second time, and so does this one.
  if (targetPickerOpen.value && pickerScope.value === scope && pickerSide.value === side) {
    targetPickerOpen.value = false
    return
  }
  pickerScope.value = scope
  pickerSide.value = side
  targetError.value = ''
  pickerQuery.value = ''
  pickerIndex.value = 0
  pickerAnchor.value = pickerPlacement(pickerRectFor(scope, side))
  try {
    targetChoices.value = await window.mc.targets.list()
  } catch {
    targetChoices.value = [localTarget]
  }
  targetPickerOpen.value = true
  await nextTick()
  pickerInput.value?.focus()
}

/**
 * The picker's choice. A workspace's is a new tab on that host; a pane's is the
 * same pane re-pointed, so the two can be compared side by side — a local folder
 * on one side and a host's on the other.
 */
async function chooseTarget(target: Target): Promise<void> {
  if (pickerScope.value === 'pane') {
    const side = pickerSide.value
    // A re-pointed pane is a new pane: its listing, its cursor and whatever the
    // old one was showing go with it. An in-pane editor on that side would go
    // too, so a dirty buffer keeps the host until it is saved or discarded.
    if (docEdit.value !== null && docEdit.value.side === side) {
      if (docEditPanel()?.editorIsDirty()) return
      dismissDocEdit()
    }
    if (sheetDirty.value) return
    targetPickerOpen.value = false
    exitStage()
    await activeWorkspace.value.setPaneTarget(side, target)
    await nextTick(() => focusPanes())
    return
  }
  await createWorkspaceFor(target)
}

/** What the picker is for, said in its own heading. */
const pickerTitle = computed(() =>
  pickerScope.value === 'pane'
    ? `Host for the ${pickerSide.value} pane`
    : 'New workspace'
)

/**
 * The key that opens this list, named in its own top-right corner: the picker
 * opened by a click still says how to reach it from the keyboard, and each scope
 * has its own door — Alt+H re-points a pane, Ctrl+T asks for a tab.
 */
const pickerKey = computed(() =>
  pickerScope.value === 'pane' ? PANE_HOST_KEY : NEW_WORKSPACE_KEY
)

/**
 * Connect to the target the search field spells and, only if the relay answers,
 * remember it and open a workspace on it. A host that cannot be reached leaves the
 * dialog open with the reason, so a typo never becomes a saved target.
 */
async function submitTypedTarget(): Promise<void> {
  const parsed = pickerParsed.value
  if (!parsed || pickerConnecting.value) return
  pickerConnecting.value = true
  targetError.value = ''
  pickerSteps.value = ['Connecting…']
  pickerValue.value = 0.1
  // The operations the relay's install goes through, straight from main, so a
  // slow ssh handshake, an upload and a hang do not look the same, and the bar
  // has a real eta.
  const stopProgress = window.mc.targets.onProgress((progress) => {
    pickerValue.value = progress.value
    notePickerStep(progress.phase)
  })
  try {
    const target = await window.mc.targets.add(parsed)
    await chooseTarget(target)
  } catch (error) {
    targetError.value = errorText(error)
  } finally {
    stopProgress()
    pickerConnecting.value = false
  }
}

/**
 * An in-pane edit session owns its tab: the editor lives inside the pane, so a
 * workspace change would unmount the buffer with it. A clean session steps aside
 * (and its display goes with it); a dirty one keeps the tab, and Escape is the
 * way out — as it is for the viewer overlay, whose edits are the tab's work too.
 */
function editSessionBlocksWorkspaceChange(): boolean {
  if (sheetDirty.value) return true
  if (docEdit.value === null) return false
  if (docEditPanel()?.editorIsDirty()) return true
  dismissDocEdit()
  return false
}

async function createWorkspaceFor(target: Target): Promise<void> {
  targetPickerOpen.value = false
  if (editSessionBlocksWorkspaceChange()) return
  exitStage()
  const workspace = makeWorkspace(target)
  workspaces.value = [...workspaces.value, workspace]
  activeIndex.value = workspaces.value.length - 1
  await workspace.init()
  await nextTick(() => focusPanes())
}

function selectWorkspace(index: number): void {
  if (index === activeIndex.value) {
    toggleTerminal()
    return
  }
  if (editSessionBlocksWorkspaceChange()) return
  exitStage()
  activeIndex.value = index
  void nextTick(() => focusPanes())
}

function closeWorkspace(index: number): void {
  if (workspaces.value.length <= 1) return
  if (editSessionBlocksWorkspaceChange()) return
  exitStage()
  const workspace = workspaces.value[index]
  if (!workspace) return

  const next = workspaces.value.filter((_, i) => i !== index)
  workspaces.value = next

  if (index < activeIndex.value) activeIndex.value -= 1
  else if (index === activeIndex.value) activeIndex.value = Math.min(index, next.length - 1)

  releaseWorkspace(workspace)
  void nextTick(() => focusPanes())
}

/**
 * A shell the user ended — `exit`, or Ctrl+D — takes its own tab with it: the
 * tab *is* that terminal, and a prompt-less session leaves the command line
 * useless. Unlike Ctrl+W the last tab is not spared: it is replaced by a fresh
 * workspace, so the app is never left with nothing but a dead terminal to come
 * back to.
 */
function closeExitedWorkspace(workspace: Workspace): void {
  const index = workspaces.value.indexOf(workspace)
  if (index === -1) return
  // An in-pane edit session keeps its tab, dead shell or not: closing it would
  // take the unsaved buffer with it. The session's Escape is the way out.
  if (editSessionBlocksWorkspaceChange()) return

  exitStage()
  const remaining = workspaces.value.filter((_, i) => i !== index)

  if (remaining.length === 0) {
    const fresh = makeWorkspace(localTarget)
    workspaces.value = [fresh]
    activeIndex.value = 0
    void fresh.init()
  } else {
    workspaces.value = remaining
    if (index < activeIndex.value) activeIndex.value -= 1
    else if (index === activeIndex.value)
      activeIndex.value = Math.min(index, remaining.length - 1)
  }

  releaseWorkspace(workspace)
  void nextTick(() => focusPanes())
}

function switchWorkspace(delta: number): void {
  const count = workspaces.value.length
  if (count <= 1) return
  if (editSessionBlocksWorkspaceChange()) return
  exitStage()
  activeIndex.value = (activeIndex.value + delta + count) % count
  void nextTick(() => focusPanes())
}

/**
 * Move a tab to another position in the strip, keeping it active. The list is a
 * shallowRef, so a splice has to go through a fresh array for the change to be
 * seen. Used by both Shift+Ctrl+PageUp/PageDown and drag-and-drop.
 */
function moveWorkspace(from: number, to: number): void {
  const count = workspaces.value.length
  if (from === to || from < 0 || from >= count || to < 0 || to >= count) return
  const next = [...workspaces.value]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  workspaces.value = next
  activeIndex.value = to
  void nextTick(() => focusPanes())
}

/**
 * The pending viewer read, so a stale one cannot open the viewer over a newer
 * request. Incremented when one starts, and when the viewer is closed.
 */
let viewerRequest = 0

/**
 * The last segment of a path. The renderer has no `node:path`, and the notice a
 * refused open leaves only needs the name to point at.
 */
function baseName(target: string): string {
  const slash = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'))
  return slash >= 0 ? target.slice(slash + 1) : target
}

/**
 * What the pane says when a file cannot be opened in the viewer. A binary file
 * is the one refusal worth explaining rather than quoting: the code and main's
 * diagnostic (`EBINARY: "x" looks binary`) say what the machine found, not what
 * the user asked for and did not get.
 */
function viewerRefusal(target: string, mode: 'view' | 'edit', error: FsError): string {
  if (error.code === 'EBINARY') {
    const wanted = mode === 'edit' ? 'editing' : 'viewing'
    return `"${baseName(target)}" looks binary — cannot be opened for ${wanted}`
  }
  return `${error.code}: ${error.message}`
}

/**
 * F3 opens a regular file read-only in the Monaco viewer, F4 opens it for
 * editing. Directories keep their previous F3 meaning (descend), and anything
 * that is not a regular file — a socket, FIFO or device — is left alone rather
 * than fed to a text editor.
 *
 * The read happens first, so what the editor cannot show is never opened at all:
 * a binary file (main refuses it) or a read that fails is reported in the pane's
 * own notice, the way a failed copy is, instead of an overlay whose only content
 * is that message. Escape dismisses that notice.
 */
async function openViewer(
  pane: PaneController,
  target: string,
  mode: 'view' | 'edit'
): Promise<void> {
  // A read is async, so the cursor can move — and another F3/F4 can start —
  // while this one is in flight. The token keeps a stale read from opening the
  // viewer over a newer request.
  const request = (viewerRequest += 1)
  // The pane's own target is taken once, so the file and the baseline it is
  // diffed against are read from the same host even if the pane is re-pointed
  // while the reads are in flight.
  const api = pane.api

  const result = await api.fs.read(target)
  if (request !== viewerRequest) return

  if (!result.ok) {
    pane.state.error = viewerRefusal(target, mode, result.error)
    return
  }

  pane.state.error = null
  discardOpen.value = false

  // A CSV or TSV is edited in the preview pane itself, as a spreadsheet: F4
  // puts the grid up in the other pane and gives it the keyboard. The read
  // above already proved the file is there and is text. No HEAD baseline is
  // needed for a sheet, so this is answered before git is asked for one.
  if (mode === 'edit' && isSheetName(baseName(target))) {
    if (result.data.truncated) {
      pane.state.error = 'Too large to edit safely — only the first 8 MiB was read'
      return
    }
    if (sheetDirty.value && sheetHold.value?.target.path !== target) {
      pane.state.error = 'Save or discard the spreadsheet edits first'
      return
    }
    const side = sideOfPane(pane)
    if (stageSide.value === null) showStage(side)
    if (stageSide.value !== null) {
      const showing = side === 'left' ? rightPanel : leftPanel
      showing.value?.sheetFocusWhenReady()
    }
    return
  }

  // The changed-line view compares the buffer against what HEAD holds. When the
  // pane's own git view already says the file is changed, the baseline is read
  // here — before the viewer exists, like the file itself — so the diff is on
  // screen from the first paint. A clean, ignored or outside-a-repo file is left
  // to the viewer, which fetches a baseline only if and when the buffer is
  // actually edited. A truncated read is given none either: the part it could
  // not show would read as one huge deletion against the whole baseline.
  const view = pane.state.git
  const changed =
    view !== null &&
    !result.data.truncated &&
    (view.files.has(target) || untrackedAbove(view, target) !== null)

  let base: string | null = null
  if (changed) {
    const head = await api.git.fileBase(target)
    if (request !== viewerRequest) return
    if (head.ok) base = head.data.text
  }

  // A markdown or mermaid document is edited where it is, not in the overlay:
  // its pane becomes an editor and the other pane its live preview. The read and
  // the baseline above are exactly what that session needs.
  if (mode === 'edit' && docFormatFor(baseName(target)) !== null) {
    if (result.data.truncated) {
      pane.state.error = 'Too large to edit safely — only the first 8 MiB was read'
      return
    }
    if (sheetDirty.value) {
      pane.state.error = 'Save or discard the spreadsheet edits first'
      return
    }
    beginDocEdit(pane, target, result.data, base)
    return
  }

  viewerContent.value = result.data
  viewerBase.value = base
  viewerMode.value = mode
  viewerPath.value = target
}

/** Which pane a controller belongs to, for the sessions keyed by side. */
function sideOfPane(pane: PaneController): PanelSide {
  return pane === left.value ? 'left' : 'right'
}

/** The pane an edit session belongs to, or null when no session is open. */
function docEditPanel(): InstanceType<typeof FilePanel> | null {
  const edit = docEdit.value
  if (edit === null) return null
  return edit.side === 'left' ? leftPanel.value : rightPanel.value
}

/**
 * Start editing a document in its own pane, with the other pane showing it.
 *
 * The session takes over the display the app already has: the editing pane is
 * the asking side, the other pane is the display, and `stageTarget`/`stageRequest`
 * are overridden to the session's live text. The overlay viewer is not used at
 * all — it would cover the very preview it is meant to sit beside.
 */
function beginDocEdit(
  pane: PaneController,
  path: string,
  content: FileContent,
  base: string | null
): void {
  const side = sideOfPane(pane)
  setActive(side)
  // The entry the session was opened on, so the display's identity matches the
  // one a plain Enter-display of the same row would use: opening the editor on a
  // document already being shown then re-typesets it instead of reloading it.
  const entry = pane.current()
  const opened = entry !== undefined && entry.path === path ? entry : null
  docEdit.value = {
    side,
    path,
    name: baseName(path),
    text: content.text,
    content,
    base,
    size: opened?.size ?? 0,
    mtimeMs: opened?.mtimeMs ?? 0
  }
  discardOpen.value = false
  stageFullscreen.value = false
  stageResume.value = null
  displayedClock.value = null
  // The display belongs to the other pane; the animation counter is bumped so
  // the document is revealed rather than swapped in over whatever was there.
  stageAnimation.value += 1
  stageSide.value = side === 'left' ? 'right' : 'left'
}

/** The edit session's buffer as the editor last saw it, for the live preview. */
function onDocEditChange(side: PanelSide, text: string): void {
  const edit = docEdit.value
  if (edit === null || edit.side !== side || edit.text === text) return
  docEdit.value = { ...edit, text }
}

/**
 * Leaving the in-pane editor with unsaved work stages the same discard question
 * the overlay viewer uses. A clean buffer goes straight back to the panes, and
 * so does the display that was showing it.
 */
function closeDocEdit(): void {
  if (docEditPanel()?.editorIsDirty()) {
    discardSheet.value = false
    discardOpen.value = true
    return
  }
  dismissDocEdit()
}

/** Close the in-pane editor outright — the confirmed discard, or a clean buffer. */
function dismissDocEdit(): void {
  discardOpen.value = false
  docEdit.value = null
  exitStage()
  focusPanes()
}

/** Save the edit session's buffer, wherever the keyboard happens to be. */
function saveDocEdit(): void {
  docEditPanel()?.editorSave()
}

/**
 * The display pane's own leave gestures (Escape is handled globally, but a
 * right-click on the preview asks the same question): an edit session leaves
 * through its discard check, an ordinary display through `exitStage`.
 */
function leaveDisplay(): void {
  if (docEdit.value !== null) {
    closeDocEdit()
    return
  }
  if (sheetDirty.value) {
    discardSheet.value = true
    discardOpen.value = true
    return
  }
  const source = stageSource.value
  exitStage()
  if (source !== null) setActive(source)
  focusPanes()
}

/**
 * Closing a viewer with unsaved edits stages the app's own discard dialog; the
 * viewer is the only thing that knows whether the buffer is dirty, so it is
 * asked rather than the close being decided here.
 */
function closeViewer(): void {
  if (viewerRef.value?.isDirty()) {
    discardSheet.value = false
    discardOpen.value = true
    return
  }
  dismissViewer()
}

/** Close the viewer outright — the confirmed discard, or a clean buffer. */
function dismissViewer(): void {
  discardOpen.value = false
  viewerRequest += 1
  viewerPath.value = null
  viewerContent.value = null
  viewerBase.value = null
  focusPanes()
}

/** Cancel the discard: the buffer is untouched, so the editor takes focus back. */
function cancelDiscard(): void {
  discardOpen.value = false
  if (discardSheet.value) {
    discardSheet.value = false
    showingPanel()?.sheetFocus()
    return
  }
  if (docEdit.value !== null) docEditPanel()?.editorFocus()
  else viewerRef.value?.focusEditor()
}

/** The discard was confirmed: close whichever editor asked the question. */
function confirmDiscard(): void {
  if (discardSheet.value) {
    discardSheet.value = false
    const source = stageSource.value
    exitStage()
    if (source !== null) setActive(source)
    focusPanes()
    return
  }
  if (docEdit.value !== null) dismissDocEdit()
  else dismissViewer()
}

/**
 * The commit list's marks are the staging set, not a transfer's: refusing the
 * file operations there is what keeps one gesture from meaning two things while
 * the list is up. The pane's notice says where to go first.
 */
function inCommitList(pane: PaneController): boolean {
  if (pane.state.commit === null) return false
  pane.state.error = 'Leave the commit list to copy, move or delete'
  return true
}

function requestDelete(): void {
  if (inCommitList(activePane.value)) return
  // A marked set holding a deleted row is refused whole — nothing can remove a
  // path that is not there — and with nothing marked, a deleted row under the
  // cursor is what the notice is about.
  if (activePane.value.refuseDeleted('marks')) return
  // Capture the targets now: the pane can refresh under the dialog, but what is
  // shown (and what is deleted on confirm) must be what was highlighted.
  const targets = activePane.value.deletionTargets()
  if (targets.length === 0) return
  deleteInRepo.value = activePane.value.state.git !== null
  deleteTargets.value = targets
}

function cancelDelete(): void {
  deleteTargets.value = []
  focusPanes()
}

/**
 * Run the delete the dialog confirmed. As with a copy, the dialog becomes the
 * transfer's own progress dialog: a folder of many files can take a while, so it
 * is watchable and can be parked in the title bar rather than blocking the
 * window. A delete has no destination, so the tooltip's `To` is left off, and a
 * stop leaves whatever it already removed removed — a path git tracks is still
 * restorable from its struck-through row until the deletion is committed, but
 * nothing else can put it back.
 */
async function confirmDelete(): Promise<void> {
  const pane = activePane.value
  const targets = deleteTargets.value
  deleteTargets.value = []
  if (targets.length === 0) return

  const task = createTransfer({
    mode: 'delete',
    entries: targets,
    source: pane.state.path,
    destination: '',
    cancellable: transferCancellable(),
    sourceHost: targetHostLabel(pane.api.target)
  })

  try {
    const outcome = await pane.deleteEntries(task.id)
    const status = outcome.ok ? 'done' : task.stopRequested ? 'cancelled' : 'error'
    finishTransfer(task, status, pane.state.error, outcome.failed, outcome.skipped)
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  }
  if (foregroundTasks.value.length === 0) focusPanes()
}

/**
 * Put a deleted row back as git has it: the row menu's Restore, and the only
 * gesture a struck-through row carries. The menu has already moved the cursor to
 * the row and closed itself; the pane re-lists onto the restored path, so the
 * cursor lands on the entry that came back rather than on its neighbour.
 */
async function restoreDeleted(pane: PaneController): Promise<void> {
  if (await pane.restoreDeleted()) focusPanes()
}

/**
 * F5 copies into the other pane, so the source is the active pane and the
 * destination is the inactive one. Capture both now: the dialog is modal, but
 * the panes can still refresh under it.
 */
function requestCopy(): void {
  if (inCommitList(activePane.value)) return
  if (activePane.value.refuseDeleted('marks')) return
  const targets = activePane.value.selectionTargets()
  const destination = inactivePane.value.state.path
  if (targets.length === 0 || !destination) return
  copyJob.value = { entries: targets, source: activePane.value.state.path, destination }
}

function cancelCopy(): void {
  copyJob.value = null
  focusPanes()
}

/**
 * The panes a transfer's new entries can appear in. The target always gains
 * them; the source does too when the destination field names something main
 * will resolve inside it — a relative path like `sub` becomes `<source>/sub`,
 * so a folder appears in the source pane. Both are marked as making the change
 * themselves, so neither sweeps what the user just copied or moved in.
 */
function transferPanes(
  source: PaneController,
  target: PaneController,
  destination: string
): PaneController[] {
  // Another host's directory can never be inside this pane's, so a cross-target
  // copy adds its entries only where it wrote them.
  if (crossHost(source, target)) return [target]
  return destination.startsWith('/') ? [target] : [source, target]
}

async function confirmCopy(destination: string): Promise<void> {
  const source = activePane.value
  const target = inactivePane.value
  const job = copyJob.value
  copyJob.value = null
  if (job === null) return

  const cross = crossHost(source, target)
  const resolvedDestination = await expandDialogPath(destination, target.api)

  // The dialog is replaced by the transfer's own progress dialog, which is the
  // same job continued rather than a new one: a large copy has to be watchable,
  // and one that should not block the window is parked in the title bar rather
  // than dismissed.
  const task = createTransfer({
    mode: 'copy',
    entries: job.entries,
    source: job.source,
    destination: resolvedDestination,
    cancellable: cross || transferCancellable(source),
    sourceHost: targetHostLabel(source.api.target),
    destHost: targetHostLabel(target.api.target)
  })

  const panes = transferPanes(source, target, resolvedDestination)
  for (const pane of panes) pane.beginSelfChange()
  try {
    // The handler resolves a relative destination against the destination pane
    // when the two are on different hosts (the path must mean something there),
    // and against the source pane otherwise; either way the resolved directory is
    // what a pane showing it must be compared against.
    const outcome = await source.copyEntries(resolvedDestination, task.id, target)
    if (outcome.destination) task.resolvedDestination = outcome.destination
    if (outcome.destination && target.state.path === outcome.destination) await target.refresh()
    // A finished copy is `done` even if a stop was asked for a moment too late;
    // only one that came back empty is the stop's — or a failure's.
    const status = outcome.ok ? 'done' : task.stopRequested ? 'cancelled' : 'error'
    finishTransfer(task, status, source.state.error, outcome.failed, outcome.skipped)
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  } finally {
    for (const pane of panes) pane.endSelfChange()
  }
  if (foregroundTasks.value.length === 0) focusPanes()
}

/**
 * F6 moves into the other pane, mirroring F5: the source is the active pane and
 * the destination is the inactive one. Capture both now, since the dialog is
 * modal but the panes can still refresh under it.
 */
function requestMove(): void {
  if (inCommitList(activePane.value)) return
  if (activePane.value.refuseDeleted('marks')) return
  const targets = activePane.value.selectionTargets()
  const destination = inactivePane.value.state.path
  if (targets.length === 0 || !destination) return
  moveJob.value = { entries: targets, source: activePane.value.state.path, destination }
}

function cancelMove(): void {
  moveJob.value = null
  focusPanes()
}

async function confirmMove(destination: string): Promise<void> {
  const source = activePane.value
  const target = inactivePane.value
  const job = moveJob.value
  moveJob.value = null
  if (job === null) return

  const cross = crossHost(source, target)
  const resolvedDestination = await expandDialogPath(destination, target.api)

  const task = createTransfer({
    mode: 'move',
    entries: job.entries,
    source: job.source,
    destination: resolvedDestination,
    cancellable: cross || transferCancellable(source),
    sourceHost: targetHostLabel(source.api.target),
    destHost: targetHostLabel(target.api.target)
  })

  const panes = transferPanes(source, target, resolvedDestination)
  for (const pane of panes) pane.beginSelfChange()
  try {
    const outcome = await source.moveEntries(resolvedDestination, task.id, target)
    if (outcome.destination) task.resolvedDestination = outcome.destination
    if (outcome.destination && target.state.path === outcome.destination) await target.refresh()
    // A finished move is `done` even if a stop was asked for a moment too late.
    const status = outcome.ok ? 'done' : task.stopRequested ? 'cancelled' : 'error'
    finishTransfer(task, status, source.state.error, outcome.failed, outcome.skipped)
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  } finally {
    for (const pane of panes) pane.endSelfChange()
  }
  if (foregroundTasks.value.length === 0) focusPanes()
}

/**
 * F5 inside an archive extracts rather than copies: there is no other pane a
 * zip's entries could be copied *to*, and what the gesture means there is "take
 * these out". The destination the dialog starts with is the other pane's
 * directory — the same place every other F5 puts things, and the folder the user
 * was already looking at — because a selection is something *taken out* to
 * wherever the panes are working. When the other pane cannot receive it (another
 * host's path, or a pane inside another archive), the archive's own name without
 * its extension is the fallback (`foo.zip` → `foo`, beside it), which is where
 * the contents were before they were packed.
 *
 * `archiveFile` is the gesture's other door: `Extract all…` on an archive file in
 * a real folder asks for the whole archive without entering it. That one is the
 * whole archive, so its folder is the archive's name without its extension, as
 * the unpack dialog of every archive tool offers.
 */
function requestExtract(pane: PaneController = activePane.value, archiveFile?: PaneEntry): void {
  // Archives are read by this machine's own 7z, so only a local pane has one to
  // take anything out of — and only a local destination to put it in.
  if (pane.api.target.kind !== 'local') return

  if (archiveFile !== undefined) {
    if (!archiveSupported.value) return
    extractJob.value = {
      entries: [archiveFile],
      archive: archiveFile.path,
      inner: '',
      names: [],
      source: archiveFile.path,
      destination: defaultExtractDir(archiveFile.path)
    }
    return
  }

  const location = splitArchivePath(pane.state.path)
  if (location === null) return
  const targets = pane.selectionTargets()
  if (targets.length === 0) return

  // A row's location is `<archive>\0<inner>`; 7z is given the inner halves.
  const names = targets
    .map((target) => splitArchivePath(target.path)?.inner ?? '')
    .filter((name) => name !== '')
  if (names.length === 0) return

  const other = pane === activePane.value ? inactivePane.value : activePane.value
  const intoOther =
    other.api.target.kind === 'local' && !isArchivePath(other.state.path) && other.state.path !== ''

  const shown = archiveDisplay(pane.state.path)
  extractJob.value = {
    entries: targets,
    archive: location.archive,
    inner: location.inner,
    names,
    source:
      shown === null || shown.inner === ''
        ? location.archive
        : `${location.archive}/${shown.inner}`,
    destination: intoOther ? other.state.path : defaultExtractDir(location.archive)
  }
}

function cancelExtract(): void {
  extractJob.value = null
  focusPanes()
}

/**
 * Run the extraction the dialog confirmed. It is a transfer like a copy — the
 * same dialog, bars, stop and collision questions — but the destination is a
 * folder, so every collision is settled before 7z starts (see `fs:extract`).
 * The panes showing the folder it lands in, or the folder holding that one, are
 * re-read: nothing else announces an extraction in a listing.
 */
async function confirmExtract(destination: string): Promise<void> {
  const job = extractJob.value
  extractJob.value = null
  if (job === null) return

  const pane = activePane.value
  const other = inactivePane.value
  const destinationPath = await expandDialogPath(destination, pane.api)
  // The job lives in a `ref`, so its array is a Vue proxy — and a proxy cannot be
  // structured-cloned across the bridge. The names are handed over as a plain
  // array, or the invoke fails before main is ever reached.
  const names = [...job.names]
  const task = createTransfer({
    mode: 'extract',
    entries: job.entries,
    source: job.source,
    destination: destinationPath,
    // 7z is a local child this app owns, so a stop kills it and the take-back
    // removes what it had written.
    cancellable: true,
    sourceHost: targetHostLabel(pane.api.target),
    destHost: targetHostLabel(pane.api.target)
  })

  const panes = [pane, other]
  let resolved = destinationPath
  for (const target of panes) target.beginSelfChange()
  try {
    const outcome = await pane.api.fs.extract(task.id, job.archive, job.inner, names, destinationPath)
    resolved = outcome.ok ? outcome.data.destination : destinationPath
    task.resolvedDestination = resolved

    const touched = new Set([resolved, parentDir(resolved)])
    for (const target of panes) {
      if (touched.has(target.state.path)) await target.refresh()
    }

    if (!outcome.ok) {
      if (outcome.error.code === 'EABORTED') {
        finishTransfer(task, 'cancelled')
        return
      }
      pane.state.error = `${outcome.error.code}: ${outcome.error.message}`
      finishTransfer(task, 'error', pane.state.error)
      return
    }

    if (outcome.data.failed.length > 0) {
      const [first] = outcome.data.failed
      if (first) pane.state.error = `${first.error.code}: ${first.error.message}`
    }

    // A mark is the promise about what the *next* F5 takes, not a record of what
    // the last one did — the same rule a copy follows. The archive's rows are
    // still there, so nothing else would ever retire them.
    for (const row of job.entries) pane.setSelected(row.path, false)

    finishTransfer(task, 'done', pane.state.error, outcome.data.failed.length, outcome.data.skipped ?? 0)
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  } finally {
    for (const target of panes) target.endSelfChange()
    if (foregroundTasks.value.length === 0) focusPanes()
  }
}

/**
 * The row menu's `Compress…`: a new archive of the marks (or the cursor's row),
 * made in the pane's own folder — compressing is a "make this here" gesture, like
 * every other row operation, so there is no other-pane destination to ask about.
 * The name proposed is the single entry's own, or the folder's for a set.
 */
function requestCompress(pane: PaneController = activePane.value): void {
  // The 7z that writes is this machine's, so a host's pane has none — and a
  // machine without 7z can write none of the formats either.
  if (pane.api.target.kind !== 'local' || !archiveSupported.value) return
  if (isArchivePath(pane.state.path) || pane.state.quickCd) return
  if (pane.refuseDeleted('marks')) return
  const targets = pane.selectionTargets()
  if (targets.length === 0) return
  compressJob.value = {
    entries: targets,
    dir: pane.state.path,
    name: defaultArchiveName(pane.state.path, targets.map((target) => target.name)),
    format: 'zip'
  }
}

function cancelCompress(): void {
  compressJob.value = null
  focusPanes()
}

/**
 * Run the compression the dialog confirmed. It is a transfer like a copy — the
 * same dialog, bars and stop — but its output is one new file in the pane's
 * folder, so a name collision is settled first and the archive is only replaced
 * once the new one is whole (see `fs:compress`).
 */
async function confirmCompress(name: string, format: CompressFormat): Promise<void> {
  const job = compressJob.value
  compressJob.value = null
  if (job === null) return

  const pane = activePane.value
  const other = inactivePane.value
  const dir = job.dir.replace(/[\\/]+$/, '')
  const output = dir === '' ? `/${name}` : `${dir}/${name}`

  const task = createTransfer({
    mode: 'compress',
    entries: job.entries,
    source: job.dir,
    destination: output,
    // The 7z child is this app's, so a stop kills it and the temporary goes.
    cancellable: true,
    sourceHost: targetHostLabel(pane.api.target),
    destHost: targetHostLabel(pane.api.target)
  })

  const panes = [pane, other]
  for (const target of panes) target.beginSelfChange()
  try {
    const outcome = await pane.api.fs.compress(
      task.id,
      job.dir,
      job.entries.map((entry) => entry.path),
      name,
      format
    )
    task.resolvedDestination = outcome.ok ? (outcome.data.copied[0] ?? output) : output

    for (const target of panes) {
      if (target.state.path === job.dir) await target.refresh()
    }

    if (!outcome.ok) {
      if (outcome.error.code === 'EABORTED') {
        finishTransfer(task, 'cancelled')
        return
      }
      pane.state.error = `${outcome.error.code}: ${outcome.error.message}`
      finishTransfer(task, 'error', pane.state.error)
      return
    }

    // The marks are spent, as a copy's are: the new archive is what the gesture
    // was about.
    for (const row of job.entries) pane.setSelected(row.path, false)

    finishTransfer(task, 'done', null, outcome.data.failed.length, outcome.data.skipped ?? 0)
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  } finally {
    for (const target of panes) target.endSelfChange()
    if (foregroundTasks.value.length === 0) focusPanes()
  }
}

/**
 * F7 stages the create-directory dialog for the active pane. The pane itself is
 * read when the name is confirmed, since the dialog only asks for the name.
 */
function requestMkdir(): void {
  if (!activePane.value.state.path) return
  // The pane is showing a tree's matches, not a folder; a folder made in the
  // search's root would not appear among them. Leave the results first.
  if (activePane.value.state.find !== null) {
    activePane.value.state.error = 'Leave the find results to create a directory'
    return
  }
  // The commit list is the work tree's changed entries, held still while the
  // selection is made: a folder made now would not be on it.
  if (activePane.value.state.commit !== null) {
    activePane.value.state.error = 'Leave the commit list to create a directory'
    return
  }
  mkdirOpen.value = true
}

function cancelMkdir(): void {
  mkdirOpen.value = false
  focusPanes()
}

/**
 * `+` and `-` ask for a mask and mark or unmark every name it matches. The pane
 * is passed rather than read from `activePane` so the row menu's items act on
 * the pane they were opened over; a bookmark row has no marks, so the quick cd
 * mode has no group to select.
 */
function requestSelectGroup(
  mode: 'select' | 'unselect',
  pane: PaneController = activePane.value
): void {
  if (pane.state.quickCd) return
  selectGroup.value = { pane, mode, ...selectGroupMemory }
}

function cancelSelectGroup(): void {
  selectGroup.value = null
  focusPanes()
}

/**
 * Apply the mask to the pane that asked, and keep the answer for the next time
 * either key is pressed. Marking a group does not move the cursor — unlike
 * `Insert`, which walks down the listing — so the group can be built from any
 * row it reaches, and nothing is opened or transferred by the gesture itself.
 */
function confirmSelectGroup(
  mask: string,
  filesOnly: boolean,
  caseSensitive: boolean
): void {
  const job = selectGroup.value
  if (job === null) return
  selectGroup.value = null
  selectGroupMemory.mask = mask
  selectGroupMemory.filesOnly = filesOnly
  selectGroupMemory.caseSensitive = caseSensitive
  job.pane.selectByMask(mask, job.mode === 'select', { filesOnly, caseSensitive })
  focusPanes()
}

/**
 * Make the directory the dialog named. The folder appears in every pane showing
 * the directory it was made in — both panes can show one — and it is the user's
 * own `mkdir`, so none of them sweeps it: they are told the change is the app's
 * own for its length, exactly as a hide-list write is (`hideEntries`). The pane
 * re-lists and lands its cursor on the new folder.
 */
async function confirmMkdir(name: string): Promise<void> {
  const pane = activePane.value
  mkdirOpen.value = false

  const showing = [left.value, right.value].filter((other) => other.state.path === pane.state.path)
  for (const other of showing) other.beginSelfChange()
  try {
    await pane.createDirectory(name)
  } finally {
    for (const other of showing) other.endSelfChange()
  }
  focusPanes()
}

/**
 * The commit dialog's subject: the pane that asked, the work tree it belongs to,
 * and the entries the pane's marks picked — captured when the dialog opens, so
 * nothing under it moving can change what is committed. `api` is captured with
 * it, so the commit and the push go to the same host the status came from.
 */
const commitJob = ref<{
  pane: PaneController
  api: McGitApi
  root: string
  branch: string
  detached: boolean
  upstream: string | null
  /** The marked entries of the pane's commit list, in its own order. */
  entries: CommitEntry[]
  /** The generated starting message, selected on open. */
  defaultMessage: string
  conflicted: number
} | null>(null)

/** A commit or push in flight, and why the last one failed. */
const commitRunning = ref(false)
const commitError = ref<string | null>(null)
/** What that write is doing, as main reports it; null when nothing is running. */
const commitProgress = ref<GitWriteProgress | null>(null)

/**
 * Ctrl+G — and the pane title bar's git chip — is the commit gesture, in two
 * steps: it first puts the work tree's changed entries on the pane as a commit
 * list, where they are selected with the listing's own marks (every one of them
 * marked to begin with), and the same key again asks for the message of what is
 * still marked. That is what makes a partial commit a matter of unmarking rows
 * rather than of staging paths behind a dialog.
 *
 * The first step is offered only where there is something to write to: a work
 * tree on the local machine, because a remote repository is the relay's and the
 * relay has no commit op. The controller says a clean tree, or a pane outside a
 * repository, in the pane's own notice.
 */
function requestCommit(): void {
  if (commitJob.value !== null || commitRunning.value) return

  const pane = activePane.value
  if (pane.api.target.kind !== 'local') {
    pane.state.error = 'Committing is done on the local machine only'
    return
  }

  // The second half of the gesture: the message dialog is about what is marked.
  if (pane.state.commit !== null) {
    const entries = pane.commitTargets() ?? []
    if (entries.length === 0) {
      pane.state.error = 'Mark the changed entries to commit'
      return
    }
    commitError.value = null
    commitJob.value = {
      pane,
      api: pane.api.git,
      root: pane.state.commit.root,
      branch: pane.state.commit.branch,
      detached: pane.state.commit.detached,
      upstream: pane.state.commit.upstream,
      entries,
      defaultMessage: defaultCommitMessage(pane.state.commit.root, entries),
      conflicted: entries.filter((entry) => entry.letter === 'U').length
    }
    return
  }

  // The first half: the changed entries take the pane's rows, every one marked.
  pane.beginCommit()
}

/**
 * The title bar's git chip: a pointer door to the same gesture `Ctrl+G` is. The
 * pane it was clicked in becomes the active one first, so the commit is asked of
 * the work tree *that* pane is in rather than of whichever pane happened to hold
 * the keyboard.
 */
function requestCommitFrom(side: PanelSide): void {
  setActive(side)
  requestCommit()
}

function cancelCommit(): void {
  if (commitRunning.value) return
  commitJob.value = null
  commitError.value = null
  focusPanes()
}

/**
 * Commit what the dialog collected, then push when it asked. A failed commit
 * keeps the dialog open with the reason in it — nothing was written, so the
 * message is still there to fix. A commit that succeeded and a push that did not
 * closes the dialog all the same: the commit is done and its failure is the
 * push's, which belongs in the pane's notice like any other failed operation.
 */
async function confirmCommit(message: string, push: boolean): Promise<void> {
  const job = commitJob.value
  if (!job || commitRunning.value) return

  commitRunning.value = true
  commitError.value = null
  // The dialog shows the gesture's progress. The first phase is known before the
  // add's first round trip lands, so the bar is up at once rather than after it.
  commitProgress.value = {
    root: job.root,
    phase: 'staging',
    done: 0,
    total: job.entries.length,
    fraction: null
  }
  const stopProgress = job.api.onProgress((event) => {
    if (event.root === job.root) commitProgress.value = event
  })

  try {
    const committed = await job.api.commit(
      job.root,
      message,
      job.entries.map((entry) => entry.path)
    )
    if (!committed.ok) {
      commitError.value = `${committed.error.code}: ${committed.error.message}`
      commitRunning.value = false
      return
    }

    // The commit landed, so the list of changed entries it was built from is spent:
    // the pane goes back to its listing, where the git dots refresh from the
    // watcher's own read. A partial commit leaves the rest there to ask for again.
    job.pane.leaveCommit()
    // The listing's marks were the commit's scope — `beginCommit` narrowed the list
    // to them — and a commit spends what it took: the rows come back unmarked, so a
    // gold band cannot linger over an entry whose question has just been answered.
    job.pane.clearSelection()

    if (push) {
      const pushed = await job.api.push(job.root)
      if (!pushed.ok) {
        commitRunning.value = false
        commitJob.value = null
        job.pane.state.error = `Committed, but the push failed — ${pushed.error.message}`
        focusPanes()
        return
      }
    }

    commitRunning.value = false
    commitJob.value = null
    focusPanes()
  } finally {
    stopProgress()
    commitProgress.value = null
  }
}

watch(
  () => left.value.state.searchActive || right.value.state.searchActive,
  (anyActive, wasActive) => {
    if (!wasActive || anyActive) return
    if (!terminalExpanded.value) terminalRef.value?.focusTerminal()
  }
)

/**
 * The pane menu, while one is up: what it is about, and where. The row is
 * captured as the delete and copy dialogs capture their targets — the panes go on
 * watching their directories, and a refresh under the menu must not change what
 * its items say they will act on.
 */
const paneMenu = ref<{ side: PanelSide; target: PaneEntry; x: number; y: number } | null>(null)

/** The menu as a component, for the one question the app has to ask it: whose key is this. */
const paneMenuRef = ref<InstanceType<typeof PaneContextMenu> | null>(null)

function paneOf(side: PanelSide): PaneController {
  return side === 'left' ? left.value : right.value
}

/**
 * Open the menu for one of `side`'s rows, at a point in client coordinates. The
 * cursor moves to that row first, because the items are the keys' own operations —
 * `F5`, `F8`, `F3` — and those act on the cursor or on the marks, so the row the
 * menu is *about* has to be the row they would act on. A menu that opened on one
 * file and deleted another would be a trap rather than a shortcut.
 */
function openPaneMenu(side: PanelSide, request: PaneMenuRequest): void {
  const pane = paneOf(side)
  const index = pane.state.entries.findIndex((row) => row.path === request.path)
  const target = pane.state.entries[index]
  if (!target || target.isParent) return

  setActive(side)
  pane.moveTo(index)
  paneMenu.value = { side, target, x: request.x, y: request.y }
}

function closePaneMenu(): void {
  if (paneMenu.value === null) return
  paneMenu.value = null
  focusPanes()
}

/**
 * A pick: the menu goes, and the action runs without the menu handing the
 * keyboard back first. A dialog or an in-place input the item opens claims it
 * itself, and `focusPanes` defers to the next tick — so a hand-back here would
 * arrive *after* the dialog's own focus and take the field it had just filled
 * away from the user. An item that claims nothing (a mark, a quick cd re-order)
 * is answered by the focus model's own restore, which runs when the menu's
 * removal drops the focus.
 */
function choosePaneMenuItem(choice: PaneMenuChoice): void {
  if (paneMenu.value === null) return
  paneMenu.value = null
  choice.run()
}

/**
 * The filesystems dropdown, while one is up: the pane that asked, the chip it
 * hangs from, and the directory that pane is in — the mount list is read for that
 * path, so the mount the pane is on is always offered. `focused` is whether the
 * menu engaged the keyboard (a click) or is only peeking under the pointer (a
 * hover). The menu is the app's, as the row menu is: it is a surface the keyboard
 * model has to know about.
 */
const mountMenu = ref<{
  side: PanelSide
  anchor: MountMenuRequest['anchor']
  path: string
  current: string | null
  focused: boolean
} | null>(null)

/** The menu as a component, for the two questions the app has to ask it. */
const mountMenuRef = ref<InstanceType<typeof MountMenu> | null>(null)

function openMountMenu(side: PanelSide, request: MountMenuRequest): void {
  const open = mountMenu.value
  if (open !== null && open.side === side) {
    // A click while this menu is up escalates it: a hover peek takes the
    // keyboard on the first click, and a second click puts the menu away.
    if (!request.focus) return
    if (open.focused) {
      closeMountMenu()
      return
    }
    open.focused = true
    mountMenuRef.value?.focusPanel()
    return
  }
  const pane = paneOf(side)
  // The two popovers are each other's competition: only one is up at a time.
  targetPickerOpen.value = false
  tileScaleMenu.value = null
  mountMenu.value = {
    side,
    anchor: request.anchor,
    path: pane.state.path,
    current: pane.state.disk?.mount ?? null,
    focused: request.focus
  }
}

/**
 * Put the menu away. `returnFocus` is the gestures that were the menu's own —
 * Escape, or the chip clicked a second time — which hand the keyboard back to the
 * command line. A press elsewhere, or a pointer that has left a hover peek, must
 * not: the press is about to land on something that claims the keyboard itself.
 */
function closeMountMenu(returnFocus = true): void {
  const menu = mountMenu.value
  if (menu === null) return
  mountMenu.value = null
  if (returnFocus && menu.focused) focusPanes()
}

/**
 * Ask for the filesystems menu from the keyboard — Alt+M. It is the chip's click
 * without a pointer: anchored to the active pane's own chip, and engaged, so the
 * arrows and Enter pick as they do after a click and a second Alt+M puts it away.
 * A pane whose chip is not drawn has no filesystem reading to drop a menu from,
 * so the key does nothing there; a full-screen display covers the title bar the
 * chip lives in, and offers nothing to point at either.
 */
function requestMountMenu(): void {
  if (stageFullscreen.value) return
  const side = activeSide.value
  const host = side === 'left' ? leftPanel : rightPanel
  const anchor = host.value?.mountAnchor() ?? null
  if (anchor === null) return
  openMountMenu(side, { anchor, focus: true })
}

/**
 * A pick is a place: the asking pane goes there. The menu goes first, so the
 * pane's own wait is not drawn under it, and the pick makes that pane the active
 * one — a hover peek can open on the pane that is not under the keyboard.
 */
function chooseMount(mount: string): void {
  const menu = mountMenu.value
  if (menu === null) return
  mountMenu.value = null
  setActive(menu.side)
  void paneOf(menu.side).navigateTo(mount)
}

/**
 * The thumbnail wall's tile-size list, while one is up: the pane that asked and
 * the magnifier it hangs from. It is the app's, as the filesystems menu is, so
 * the keyboard model knows about it.
 */
const tileScaleMenu = ref<{
  side: PanelSide
  anchor: TileScaleMenuRequest['anchor']
} | null>(null)

/** The list as a component, for the question the app has to ask it. */
const tileScaleMenuRef = ref<InstanceType<typeof TileScaleMenu> | null>(null)

function openTileScaleMenu(side: PanelSide, request: TileScaleMenuRequest): void {
  const open = tileScaleMenu.value
  // A second click on the same magnifier puts the list away; the trigger's own
  // click is what toggles it, the pointerdown outside being exempt.
  if (open !== null && open.side === side) {
    closeTileScaleMenu()
    return
  }
  // The popovers are each other's competition: only one is up at a time.
  targetPickerOpen.value = false
  mountMenu.value = null
  tileScaleMenu.value = { side, anchor: request.anchor }
}

/**
 * Put the list away. `returnFocus` is the gestures that were the list's own —
 * Escape, or the magnifier clicked a second time — which hand the keyboard back
 * to the command line. A press elsewhere must not: the press is about to land on
 * something that claims the keyboard itself.
 */
function closeTileScaleMenu(returnFocus = true): void {
  const menu = tileScaleMenu.value
  if (menu === null) return
  tileScaleMenu.value = null
  if (returnFocus) focusPanes()
}

/** A picked rung is the asked pane's, on the same ladder the keys move it along. */
function chooseTileScale(step: number): void {
  const menu = tileScaleMenu.value
  if (menu === null) return
  tileScaleMenu.value = null
  setActive(menu.side)
  paneOf(menu.side).setTileScale(step)
}

/**
 * Ask for the menu on the active pane's cursor row — F2, or the keyboard's
 * own menu key. Nothing is pointed at, so the pane works the anchor out from the
 * row's place in the listing (see `cursorMenuAnchor`).
 */
function requestPaneMenuAtCursor(): void {
  // The full-screen presentation is the one with no listing to point at: the
  // panes are covered by the display, so a menu about a cursor nobody can see is
  // not a thing to offer. A display *in a pane* leaves the asking pane's own
  // listing where it was, and a menu there is that pane's business like any other.
  if (stageFullscreen.value) return

  const side = activeSide.value
  const host = side === 'left' ? leftPanel : rightPanel
  const anchor = host.value?.cursorMenuAnchor() ?? null
  if (anchor === null) return
  openPaneMenu(side, anchor)
}

/**
 * Re-list a folder whose `.mchide` file was just written, with every pane showing
 * it told the change is the app's own: the names come from the listing rather than
 * from a read of the file, so the folder has to be listed again for them to be in
 * hand, and the watcher reports the write like any other — the row the user just
 * asked about must not sweep as though something had happened behind the app's
 * back.
 */
async function relistForHideChange(pane: PaneController): Promise<void> {
  const showing = [left.value, right.value].filter((other) => other.state.path === pane.state.path)
  for (const other of showing) other.beginSelfChange()
  try {
    await pane.refresh()
  } finally {
    for (const other of showing) other.endSelfChange()
  }
}

/**
 * Put the rows' names in their folder's `.mchide` file — the menu's answer to "I
 * do not want to keep seeing these". It takes the rows the menu's file operations
 * take, so a marked set is hidden as one gesture and the row the menu was opened
 * on is the fallback, and the names go to main as one list: the file is read and
 * appended to once, which is also the one round trip a remote pane pays. The mode
 * is switched on with it, because the file only says what to leave out and the
 * mode is what leaves it out: writing a name into a list nothing is applying would
 * read as the item having done nothing. Alt+. is the way back, and the pane's
 * title bar carries the mode's own icon either way.
 */
async function hideEntries(pane: PaneController, entries: PaneEntry[]): Promise<void> {
  if (entries.length === 0) return
  const result = await pane.api.fs.hideAdd(
    pane.state.path,
    entries.map((entry) => entry.name)
  )
  if (!result.ok) {
    pane.state.error = `${result.error.code}: ${result.error.message}`
    return
  }

  // Every name was outside the format, so the file did not change: switching the
  // mode on over a list nothing was added to would read as the item having
  // worked, and there is nothing new for a re-list to show.
  if (result.data.refused.length === entries.length) {
    reportHideRefusal(pane, result.data.refused)
    return
  }

  if (!hideMode.value) await toggleHideMode()

  await relistForHideChange(pane)
  reportHideRefusal(pane, result.data.refused)
}

/**
 * Take the rows' names out of their folder's `.mchide` file — the menu's answer to
 * "these were put on the list by mistake", offered for rows that are only on
 * screen because the mode is off. Like the add, it takes the marked set when there
 * is one, the menu's own row otherwise, and hands the names over as one list.
 *
 * The mode is left exactly as it is. It is off, and switching it on over a name
 * that has just stopped being covered would hide every *other* covered row
 * instead of leaving the user where they were; what the write says is that this
 * name is no longer one of them, which is a change they will see the next time
 * the mode goes on. A remove that failed is the pane's notice like any other.
 */
async function unhideEntries(pane: PaneController, entries: PaneEntry[]): Promise<void> {
  if (entries.length === 0) return
  const result = await pane.api.fs.hideRemove(
    pane.state.path,
    entries.map((entry) => entry.name)
  )
  if (!result.ok) {
    pane.state.error = `${result.error.code}: ${result.error.message}`
    return
  }

  await relistForHideChange(pane)
  reportHideRefusal(pane, result.data.refused)
}

/**
 * Say which names the folder's list could not spell. The write is best-effort —
 * the names that can be listed are — so what could not is the pane's notice, said
 * after the re-list, since a refresh clears it. A name outside the format is the
 * one case left: a write that failed outright is the call's own error.
 */
function reportHideRefusal(pane: PaneController, refused: string[]): void {
  const [first] = refused
  if (first === undefined) return
  pane.state.error =
    refused.length === 1
      ? `EINVAL: "${first}" cannot be listed in ${HIDE_MARKER}`
      : `EINVAL: ${refused.length} names cannot be listed in ${HIDE_MARKER}`
}

/**
 * Make a quick cd change and say so when it could not be written. The pane's
 * notice is where a failed write belongs, exactly as a failed copy or delete
 * reports there: a list that is not remembered must not look like one that was.
 */
async function changeQuickCd(
  pane: PaneController,
  change: () => Promise<boolean>
): Promise<void> {
  if (await change()) return
  pane.state.error = 'Could not save the quick cd list'
}

/**
 * What the menu offers for the row it was opened on: the operations that are not
 * already one gesture away in the listing itself. Opening the row is deliberately
 * absent — `Enter`, or a double-click on it, is the row's own gesture, and a menu
 * that repeats what the pointer has just done is a longer way to the same place —
 * so what is left is what the listing cannot say with one click: the viewer, the
 * editor, the full-screen mode, the transfers, rename, delete, the mark, and the
 * folder's own hide list. Each item carries the key that runs it, since being where
 * those are found is half of what the menu is for — the gesture's own key where it
 * has one, and a letter the menu gives it where it does not (the hide list and the
 * quick cd bookmarks are written no other way). Those keys are live while the menu
 * is up, which is what makes the right-hand column a shortcut list rather than a
 * caption.
 *
 * The items that take a *set* — the transfers, delete and the hide list — take the
 * pane's marks when there are any and the row the menu was opened on otherwise,
 * which is the answer F5/F6/F8 give, and each says how many rows it will take. The
 * rest are about the row itself and say so by naming it.
 *
 * The groups are built first and the separators put *between* the ones that came
 * out with something in them: what the menu can offer depends on the row (a folder
 * has no view, edit or full-screen to offer), and a divider with nothing on one
 * side of it is a line the menu has nothing to say. There are four of them — what
 * is read, what is done, what is marked, and what the menu remembers about the
 * folder (its `.mchide` list and its quick cd bookmark) — so the folder's notes
 * stand apart from the selection's operations rather than trailing them.
 */
const paneMenuItems = computed<PaneMenuItem[]>(() => {
  const menu = paneMenu.value
  if (menu === null) return []

  const entry = menu.target
  const pane = paneOf(menu.side)

  // While the pane is showing the quick cd list, a row is a bookmark rather than
  // a file: the list is the user's order, so the menu can re-order it, and the one
  // other thing it can do is take the row off it. A move that would go off an end
  // is left out rather than offered as a press that does nothing.
  if (pane.state.quickCd) {
    const items: PaneMenuItem[] = []
    const dirs = quickCdDirsFor(pane.api.target.id)
    const at = dirs.indexOf(entry.path)
    const last = dirs.length - 1
    if (at > 0) {
      items.push({
        kind: 'action',
        label: 'Move up',
        key: 'Alt+Up',
        run: () => void changeQuickCd(pane, () => reorderQuickCd(pane.api, entry.path, -1))
      })
    }
    if (at >= 0 && at < last) {
      items.push({
        kind: 'action',
        label: 'Move down',
        key: 'Alt+Down',
        run: () => void changeQuickCd(pane, () => reorderQuickCd(pane.api, entry.path, 1))
      })
    }
    if (items.length > 0) items.push({ kind: 'separator' })
    items.push({
      kind: 'action',
      label: 'Remove from quick cd',
      key: 'R',
      run: () => void changeQuickCd(pane, () => removeQuickCd(pane.api, entry.path))
    })
    return items
  }

  // The commit list's rows are changed paths and its marks are the staging set,
  // so the menu is the commit's own: asking for the message, and marking the row
  // it was opened on (Insert's gesture). The file operations are deliberately
  // absent — an F8 over a list that starts with the whole tree marked is exactly
  // the accident this menu is here to avoid.
  if (pane.state.commit !== null) {
    const marked = pane.selectedCount()
    const items: PaneMenuItem[] = [
      {
        kind: 'action',
        label:
          marked === 0
            ? 'Commit…'
            : `Commit ${marked === 1 ? '1 entry' : `${marked} entries`}…`,
        key: COMMIT_KEY,
        run: () => requestCommitFrom(menu.side)
      },
      { kind: 'separator' },
      {
        kind: 'action',
        label: pane.isSelected(entry) ? 'Unmark this entry' : 'Mark this entry',
        key: 'Insert',
        run: () => pane.setSelected(entry.path, !pane.isSelected(entry))
      }
    ]
    if (entry.kind !== 'directory' && !entry.absent) {
      items.push({
        kind: 'action',
        label: 'View',
        key: 'F3',
        run: () => void openViewer(pane, entry.path, 'view')
      })
    }
    return items
  }

  // A path git reports as deleted is on the listing only to be seen: it has no
  // bytes to read, transfer, rename or delete, and F5/F6/F8 refuse it by name.
  // The menu is therefore the two things that can move it on — put it back as git
  // has it, or take the commit list where the deletion is committed — and nothing
  // that would act on a file that is not there.
  if (entry.absent) {
    const items: PaneMenuItem[] = []
    if (pane.api.target.kind === 'local') {
      items.push({
        kind: 'action',
        label: 'Restore',
        key: 'R',
        run: () => void restoreDeleted(pane)
      })
      items.push({ kind: 'separator' })
    }
    items.push({
      kind: 'action',
      label: 'Commit…',
      key: COMMIT_KEY,
      run: () => requestCommitFrom(menu.side)
    })
    return items
  }

  const insideArchive = isArchivePath(pane.state.path)
  const folder = entry.kind === 'directory'
  const media = !folder && previewTargetFor(entry) !== null

  const reading: PaneMenuItem[] = []
  if (!folder) {
    // A row that is a link to a file is shown by what it points at, so these two
    // say so: the target file is what F3/F4 open, not the link.
    reading.push({
      kind: 'action',
      label: entry.isSymlink ? 'View target' : 'View',
      key: 'F3',
      run: () => void openViewer(pane, entry.path, 'view')
    })
    reading.push({
      kind: 'action',
      label: entry.isSymlink ? 'Edit target' : 'Edit',
      key: 'F4',
      run: () => void openViewer(pane, entry.path, 'edit')
    })
  }
  // A link to a folder is a `directory` row and a broken link is a `symlink` row,
  // so this is offered before that kind split: those rows are exactly the ones
  // F3/F4 never reach. A find result's folder is somewhere else and an archive is
  // read-only, so neither is the place an in-place write can land.
  if (
    entry.isSymlink &&
    entry.symlinkTarget !== null &&
    pane.state.find === null &&
    !insideArchive
  ) {
    reading.push({
      kind: 'action',
      label: 'Edit link…',
      key: 'Shift+F4',
      run: () => pane.beginRelink()
    })
  }
  if (media) {
    reading.push({
      kind: 'action',
      label: 'Full screen',
      key: 'Ctrl+Enter',
      run: () => openFullscreen(menu.side)
    })
  }

  // The rows the menu's file operations act on: the marks when any are set,
  // otherwise the row it was opened on. That is the pane's own answer — the one
  // F5/F6/F8 act on — so the menu cannot promise something the key would not do,
  // and the labels below count what they will take. The items that are about the
  // row itself (View, Edit, Rename, the mark) keep naming the row.
  const targets = pane.selectionTargets()
  const several = targets.length > 1

  // An archive file in a real folder is a container the row itself can empty in
  // one gesture — the only extraction a real folder offers. It has no key of its
  // own because F5 on that row copies the file.
  const canExtractAll =
    !insideArchive &&
    !folder &&
    pane.api.target.kind === 'local' &&
    archiveSupported.value &&
    isEnterableArchiveName(entry.name)

  // Inside an archive there is nowhere for a copy or move to go and nothing that
  // can be renamed or deleted, so the whole group is one item: take the marks (or
  // the row) out to a folder.
  const acting: PaneMenuItem[] = insideArchive
    ? [
        {
          kind: 'action',
          label: several ? `Extract ${targets.length} items…` : 'Extract…',
          key: 'F5',
          run: () => requestExtract(pane)
        }
      ]
    : [
        {
          kind: 'action',
          label: several
            ? `Copy ${targets.length} items to the other pane…`
            : 'Copy to the other pane…',
          key: 'F5',
          run: requestCopy
        },
        {
          kind: 'action',
          label: several
            ? `Move ${targets.length} items to the other pane…`
            : 'Move to the other pane…',
          key: 'F6',
          run: requestMove
        },
        // Compressing writes one new archive in the pane's own folder, so it is a
        // row operation rather than a transfer between panes — and only a local
        // pane can do it, since the 7z that writes is this machine's.
        ...(pane.api.target.kind === 'local' && archiveSupported.value
          ? [
              {
                kind: 'action' as const,
                label: several ? `Compress ${targets.length} items…` : 'Compress…',
                key: 'C',
                run: () => requestCompress(pane)
              }
            ]
          : []),
        // A find result is not a row of the pane's folder, so an in-place rename
        // has no listing to land in; F6's dialog still renames by moving.
        ...(pane.state.find === null
          ? [
              {
                kind: 'action' as const,
                label: 'Rename',
                key: 'Shift+F6',
                run: () => pane.beginRename()
              }
            ]
          : []),
        {
          kind: 'action',
          label: several ? `Delete ${targets.length} items…` : 'Delete…',
          key: 'F8',
          run: requestDelete
        },
        ...(canExtractAll
          ? [
              {
                kind: 'action' as const,
                label: 'Extract all…',
                key: 'E',
                run: () => requestExtract(pane, entry)
              }
            ]
          : [])
      ]

  const marked = pane.isSelected(entry)
  const belonging: PaneMenuItem[] = [
    {
      kind: 'action',
      label: marked ? 'Unmark' : 'Mark',
      key: 'Insert',
      run: () => pane.setSelected(entry.path, !marked)
    },
    // The group keys are pane-wide rather than about this row, but they are
    // marks like the item above and the menu is where a key without a pointer
    // is found. They ask about the pane the menu was opened over, not whichever
    // pane happens to hold the keyboard when the item runs.
    {
      kind: 'action',
      label: 'Select group…',
      key: '+',
      run: () => requestSelectGroup('select', pane)
    },
    {
      kind: 'action',
      label: 'Unselect group…',
      key: '-',
      run: () => requestSelectGroup('unselect', pane)
    }
  ]

  /**
   * What the menu remembers about a folder rather than what it does to the row:
   * the folder's own `.mchide` list and the quick cd bookmarks. The two are one
   * group of their own — a section away from the mark operations above, since
   * they are the folder's notes rather than the selection's — and neither is
   * written by any gesture outside this menu.
   */
  const remembering: PaneMenuItem[] = []

  // A folder's list may already cover a name — it is on screen only because the
  // mode is off, and the pane's own title bar says so with its dim icon — in
  // which case there is nothing to add for it, and what the menu can offer instead
  // is to take it back out of the list: it was hidden by mistake, or hidden long
  // ago and is wanted back. That is the mode-off case by construction, since a
  // covered row has no place in the listing to open a menu on while the mode is
  // on; the check is what says so rather than leaving it to be inferred.
  //
  // The list is about names in *this* folder, so the rows the item writes are the
  // menu's targets — the marked set, or the row itself — and a marked set can hold
  // names on both sides of the list at once: those it covers have nothing to add
  // and those it does not are what the add writes. Each half is offered for what it
  // holds, which is why one marked set can offer both.
  //
  // A find result's folder is not the pane's folder, and the pane only holds the
  // listing's own hide names, so the list is not offered over results: the item
  // would write the name into the wrong directory. An archive has no `.mchide`
  // of its own either — the mode refuses to write one there.
  if (pane.state.find === null && !insideArchive) {
    const listed = targets.filter((row) => pane.state.hideNames.has(row.name))
    const unlisted = targets.filter((row) => !pane.state.hideNames.has(row.name))

    if (unlisted.length > 0) {
      remembering.push({
        kind: 'action',
        label:
          unlisted.length > 1
            ? `Hide ${unlisted.length} items (add to ${HIDE_MARKER})`
            : `Hide (add to ${HIDE_MARKER})`,
        // Nothing outside the menu writes this list, so the key is the menu's own.
        key: 'H',
        run: () => void hideEntries(pane, unlisted)
      })
    }
    if (listed.length > 0 && !hideMode.value) {
      remembering.push({
        kind: 'action',
        label:
          listed.length > 1
            ? `Remove ${listed.length} from ${HIDE_MARKER}`
            : `Remove from ${HIDE_MARKER}`,
        key: 'U',
        run: () => void unhideEntries(pane, listed)
      })
    }
  }

  /**
   * The quick cd bookmark joins the hide list in the group above. The target is
   * the row's own folder when it is a folder and the pane's directory otherwise,
   * offered as an add, or as a remove when it is already listed. An archive
   * location is no directory a shell could go back to, so it is left out.
   */
  const quickCdTarget = folder
    ? entry.path
    : (pane.state.find !== null && entry.findParent) || pane.state.path
  if (quickCdTarget && !isArchivePath(quickCdTarget)) {
    if (isQuickCd(pane.api.target.id, quickCdTarget)) {
      remembering.push({
        kind: 'action',
        label: 'Remove from quick cd',
        key: 'R',
        run: () => void changeQuickCd(pane, () => removeQuickCd(pane.api, quickCdTarget))
      })
    } else {
      remembering.push({
        kind: 'action',
        label: folder ? 'Add to quick cd' : 'Add this folder to quick cd',
        key: 'A',
        run: () => void changeQuickCd(pane, () => addQuickCd(pane.api, quickCdTarget))
      })
    }
  }

  const items: PaneMenuItem[] = []
  for (const group of [reading, acting, belonging, remembering]) {
    if (group.length === 0) continue
    if (items.length > 0) items.push({ kind: 'separator' })
    items.push(...group)
  }

  return items
})

/**
 * Claim a key for the app. `preventDefault` is not enough on its own: xterm
 * handles keys from a capture listener on its own textarea and does not consult
 * `defaultPrevented`, so without stopping propagation it would also forward the
 * key to the shell (Up recalling history, Home moving the line cursor).
 */
function consume(event: KeyboardEvent): void {
  event.preventDefault()
  event.stopPropagation()
}

function isPlainCtrl(event: KeyboardEvent): boolean {
  return event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey
}

/** Ctrl+Alt+0 — the divider button's keyboard door, on either zero key. */
function isCenterPanesKey(event: KeyboardEvent): boolean {
  return (
    event.ctrlKey &&
    event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    (event.code === 'Digit0' || event.code === 'Numpad0')
  )
}

function isCtrlShift(event: KeyboardEvent): boolean {
  return event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
}

/**
 * Keys that are only a modifier — never a key the shell has anything to do with,
 * and never worth taking the keyboard for. Handing a bare `Ctrl` to the command
 * line would focus it and fold away the selection a `Ctrl+C` is about to copy.
 * The lock keys are the same nothing.
 */
const MODIFIER_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'AltGraph',
  'Meta',
  'CapsLock',
  'NumLock',
  'ScrollLock'
])

/**
 * The document selection when it is text the panes own — a PDF page's layer or
 * a typeset document — or null for none, a collapsed one, or the terminal's own,
 * which xterm's DOM renderer mirrors into the document selection and which is
 * not the panes' to copy. The terminal is excluded rather than a document layer
 * required, so a selection whose spans were re-rendered under it — leaving its
 * anchor detached — is still recognised.
 */
function documentSelection(): Selection | null {
  const selection = document.getSelection()
  if (selection === null || selection.isCollapsed) return null

  const node = selection.anchorNode
  const element = node instanceof Element ? node : node?.parentElement ?? null
  if (element !== null && element.closest('.xterm') !== null) return null
  return selection
}

/** Whether a document's text is selected, which is the panes' copy to stand aside for. */
function hasTextSelected(): boolean {
  return documentSelection() !== null
}

/** The text a document's selection holds, or null when there is none. */
function selectedDocumentText(): string | null {
  const live = documentSelection()?.toString() ?? ''
  if (live.length > 0) return live
  return documentSelectionText.length > 0 ? documentSelectionText : null
}

/**
 * Whether the pointer is down on selectable document text. A selection is drawn
 * by dragging, and a click in a pane drops the keyboard to the body, so
 * `restoreFocus` would put it back on the command line — which folds the
 * selection away in the same breath. So the gesture, and the selection it
 * leaves, stand `restoreFocus` down; the command line comes back on the next
 * click anywhere else. The scroll boxes are focusable (`tabindex="-1"`) for the
 * same reason: a press inside one leaves the keyboard there rather than on the
 * body.
 */
let selectingText = false

function onPointerDownSelect(event: PointerEvent): void {
  if (event.button !== 0) return
  const target = event.target
  const inLayer =
    target instanceof Element && target.closest('[data-pdf-text], [data-doc-text]') !== null
  selectingText = inLayer
  if (!inLayer) documentSelectionText = ''
}

function onPointerUpSelect(): void {
  selectingText = false
}

/** Remember what a document selection holds, while it holds it. */
function onSelectionChange(): void {
  const selection = documentSelection()
  if (selection !== null) documentSelectionText = selection.toString()
}

/**
 * Whether the keyboard is on a displayed document's scroll box rather than on a
 * real input. Those boxes are the only such elements (they are `data-pdf-scroll`
 * and `data-doc-scroll`, focusable for the selection's sake), so this is what
 * tells an unclaimed key to go back to the shell instead of dying on a div.
 */
function documentHasKeyboard(): boolean {
  const active = document.activeElement
  return (
    active instanceof Element &&
    (active.hasAttribute('data-pdf-scroll') || active.hasAttribute('data-doc-scroll'))
  )
}

/** Whether a key is being handed to the terminal, so its echo is not re-handled. */
let forwardingToShell = false

function handlePaneKey(event: KeyboardEvent): void {
  const pane = activePane.value
  const searching = pane.state.searchActive
  // The model only sees what was typed, so a line readline drew itself — a
  // history entry recalled with Up or Ctrl+P, a completion — is asked of the
  // terminal, which knows where its prompt ends. Inside an archive the terminal
  // is disabled, so nothing on the command line is live and the keys are the
  // panes' again.
  const hasInput =
    !archiveMode.value &&
    (shellInput.value.length > 0 || (terminalRef.value?.lineHasContent() ?? false))

  // An in-place rename hands the keyboard to its input, exactly like search:
  // printable characters, Backspace and the arrow keys edit the text, and
  // Enter/Escape are the input's to commit or cancel.
  if (pane.state.renaming !== null || pane.state.relinking !== null) return

  // The quick cd list is a mode of the pane, and the incremental search is opened
  // with it: the rows can be filtered the moment the mode comes on. The arrows
  // and the page/end keys move the list's cursor, Enter goes to the directory,
  // and every other key belongs to the filter's input — which is why the
  // listing's own gestures (marks, transfers, the viewer, Space's size walks)
  // never reach the rows here. Escape is the way back to the listing (Alt+C
  // toggles it too), which takes the opened filter with it.
  if (pane.state.quickCd) {
    if (event.key === 'Escape') {
      consume(event)
      pane.toggleQuickCd()
      return
    }
    if (event.key === 'Tab') {
      consume(event)
      setActive(activeSide.value === 'left' ? 'right' : 'left')
      return
    }

    // Alt+Up / Alt+Down re-order the bookmark under the cursor. The list is the
    // user's, so this is how its order is changed; claimed before the plain
    // arrows below, which move the cursor through the list.
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown')
    ) {
      consume(event)
      const row = pane.current()
      if (row) {
        void changeQuickCd(pane, () =>
          reorderQuickCd(pane.api, row.path, event.key === 'ArrowUp' ? -1 : 1)
        )
      }
      return
    }

    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        // The filter's own input owns the caret: left/right edit the query.
        return
      case 'ArrowDown':
        consume(event)
        pane.moveCursor(1)
        return
      case 'ArrowUp':
        consume(event)
        pane.moveCursor(-1)
        return
      case 'PageDown':
        consume(event)
        pane.movePage(1)
        return
      case 'PageUp':
        consume(event)
        pane.movePage(-1)
        return
      case 'Home':
        consume(event)
        pane.moveTo(0)
        return
      case 'End':
        consume(event)
        pane.moveTo(pane.state.entries.length - 1)
        return
      case 'Enter':
        // A typed command line keeps its Enter, exactly as it does in a listing.
        if (hasInput) return
        consume(event)
        void pane.activate()
        return
      default:
        // Everything else is the filter's input (printable keys, Backspace) or
        // the shell's.
        return
    }
  }

  // The column editor is a mode of the pane, and while it is on its own keys
  // drive it — the mode is explicit, so they are claimed even over a typed
  // command line. The arrows move between the columns, Enter opens the one in
  // focus, Insert adds a column after it and Delete drops it, and Alt+Left/Right
  // re-order it (the keyboard's half of dragging the grip). Escape is left to its
  // usual place below, which already leaves the mode. A search box keeps its
  // keys, since its input is the thing with the caret.
  if (pane.state.columnEdit && !searching) {
    const panel = activeSide.value === 'left' ? leftPanel : rightPanel

    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        consume(event)
        pane.moveFocusedColumn(event.key === 'ArrowLeft' ? -1 : 1)
        return
      }
    }

    if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      switch (event.key) {
        case 'ArrowLeft':
          consume(event)
          pane.focusColumn(-1)
          return
        case 'ArrowRight':
          consume(event)
          pane.focusColumn(1)
          return
        case 'Home':
          consume(event)
          pane.focusColumnEdge('start')
          return
        case 'End':
          consume(event)
          pane.focusColumnEdge('end')
          return
        case 'Enter':
          consume(event)
          panel.value?.openColumnPicker()
          return
        case 'Insert':
          consume(event)
          panel.value?.addColumnAtFocus()
          return
        case 'Delete':
          consume(event)
          pane.removeFocusedColumn()
          return
        default:
          break
      }
    }
  }

  if (event.key === 'Tab') {
    consume(event)
    setActive(activeSide.value === 'left' ? 'right' : 'left')
    return
  }

  // Ctrl+U swaps the panels. It is claimed here rather than beside Ctrl+O and
  // Ctrl+R so that an expanded, focused terminal keeps its own Ctrl+U
  // (kill-line): this function only runs once the terminal has been ruled out
  // as the owner of the keyboard.
  if (
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    event.key.toLowerCase() === 'u'
  ) {
    consume(event)
    swapPanels()
    return
  }

  // Ctrl+C copies the cursor entry's name and Ctrl+Shift+C its path. It is the
  // panes' own while the panes are the thing in front, and it is claimed
  // outright: the collapsed strip is a real command line whose Ctrl+C readline
  // would read as the interrupt, but interrupting belongs to the *terminal* —
  // Ctrl+O expands it, and an expanded, focused terminal never reaches this
  // function — so a Ctrl+C with the panes in front is always the copy, whatever
  // the shell is doing. A search box keeps the key, since it is a text field
  // with a selection of its own, and so does text selected in a displayed
  // document: there the copy is the *text*, made here rather than left to the
  // browser, so the row's name can never land on the clipboard in its place.
  if ((isPlainCtrl(event) || isCtrlShift(event)) && event.code === 'KeyC' && !searching) {
    const selected = selectedDocumentText()
    if (selected !== null) {
      copyToClipboard(selected)
      consume(event)
      return
    }
    copyEntryChoice(event.shiftKey ? 'path' : 'name')
    consume(event)
    return
  }

  // Ctrl+Alt+Enter opens the preview pane and gives it the room: the asking
  // pane shrinks to a third while the preview takes the rest, and leaving the
  // preview eases the split back to what it was. Like Ctrl+Enter it is claimed
  // only with an empty command line and no search box up.
  if (
    event.ctrlKey &&
    event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    event.key === 'Enter' &&
    !searching &&
    !hasInput
  ) {
    consume(event)
    openPreviewPane(activeSide.value)
    return
  }

  // Ctrl+Enter is the full-screen viewing mode for the row under the cursor —
  // Enter's own "bigger", and the keyboard half of the gesture a triple-click on
  // the name makes with the mouse. It is claimed only with an empty command line
  // and no search box up, like the other media keys: a typed line, or a search
  // in progress, owns its keys.
  if (isPlainCtrl(event) && event.key === 'Enter' && !searching && !hasInput) {
    consume(event)
    toggleFullscreen(activeSide.value)
    return
  }

  // The coarser companions to the ten-second arrows: Ctrl+J/Ctrl+L step the
  // clip being previewed by a minute, Ctrl+H/Ctrl+; by ten. Like the arrows
  // they are the clip's only while the command line has nothing typed in it —
  // Ctrl+H is the line editor's backspace, Ctrl+L clears the terminal screen
  // and Ctrl+J accepts the line — and an expanded, focused terminal never
  // reaches here at all.
  if (isPlainCtrl(event) && !searching && !hasInput) {
    const step = SEEK_STEPS[event.key.toLowerCase()]
    if (step !== undefined) {
      consume(event)
      seekPreview(step)
      return
    }
  }

  if (event.ctrlKey || event.altKey || event.metaKey) return

  // Space is the clip's play/pause while the command line is empty — the
  // display's clip, or the footer preview under the cursor. With nothing to
  // play it asks about the folder under the cursor instead: its contents are
  // walked and the row's size column says how much is in there, and the cursor
  // steps on so a column of folders can be sized in one pass — or, from the
  // ".." row, every folder in the listing at once. Shift+Space on ".." also
  // orders that listing by size, largest first, an order the pane forgets when
  // it leaves the directory. With none of that, it stays a space for the shell,
  // so a command can still start with one.
  if (event.key === ' ' && !event.repeat && !searching && !hasInput) {
    if (togglePlayback() || pane.sizeDirectory(event.shiftKey)) {
      consume(event)
      return
    }
  }

  if (event.key === 'Escape') {
    consume(event)
    if (searching) {
      pane.closeSearch()
      return
    }
    if (hasInput) {
      shell.value.clearInputLine()
      return
    }
    if (terminalExpanded.value) {
      collapseTerminal()
      return
    }
    // The column editor is a mode of the pane, drawn over nothing else, so
    // Escape leaves it before the background work and the notice below.
    if (pane.state.columnEdit) {
      pane.toggleColumnEdit()
      return
    }
    // A sound playing in either pane's status bar is stopped and its row put back
    // as it was before Enter was pressed — a "stop", not a "pause" — so Escape
    // leaves the row as it found it. Either pane, because a clip keeps playing
    // while the keyboard moves to the other one.
    const stoppedLeft = leftPanel.value?.stopPreviewPlayback() ?? false
    const stoppedRight = rightPanel.value?.stopPreviewPlayback() ?? false
    if (stoppedLeft || stoppedRight) return
    // A folder walk is the other thing still working in the background, and
    // Escape is the gesture that takes back whatever is running. Stopping it
    // first keeps the notice below as the last thing Escape has to leave.
    if (stopAllSizeWalks()) return
    // Find results are a mode with a walk behind them: the first Escape stops
    // the walk and keeps what it found, the next gives the listing back.
    if (pane.state.find !== null) {
      if (pane.state.find.scanning) pane.stopFind()
      else pane.leaveFind()
      return
    }
    // The commit list gives the listing back the same way, unless the dialog it
    // asked for is the thing in front — then the dialog's own Escape answers
    // first, above this handler.
    if (pane.state.commit !== null) {
      pane.leaveCommit()
      return
    }
    // The pane's notice is the last thing Escape has to leave: a refused F3/F4
    // (a binary file), a failed copy or a directory that would not list. It
    // stays until dismissed or replaced, and this is the way to put it away.
    if (pane.state.error !== null) pane.state.error = null
    return
  }

  // Backspace belongs to whichever input owns the text — the shell's line
  // editor or the search box. It deliberately does not navigate the panel.
  if (event.key === 'Backspace' || event.key === 'Delete') return

  if (event.repeat && event.key === 'Enter') {
    consume(event)
    return
  }

  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowRight': {
      // With nothing typed on the command line the arrows have no line to edit,
      // so they step through the clip being previewed instead — back or forward
      // by ten seconds. A typed line, or an open search box, takes them back:
      // there they belong to the text, not to the clip. In a thumbnail wall they
      // step the cursor a cell instead, as up and down step it a row: the wall is
      // a grid, and a horizontal arrow that scrubbed a clip rather than reaching
      // the cell beside it would be the one key that cannot move sideways. The
      // clip's own seek stays with the display, the footer's transport and the
      // coarser Ctrl steps.
      if (searching || hasInput) return
      consume(event)
      if (pane.state.viewMode === 'thumbnails') {
        pane.moveCursor(event.key === 'ArrowLeft' ? -1 : 1)
      } else {
        seekPreview(event.key === 'ArrowLeft' ? -SEEK_SECONDS : SEEK_SECONDS)
      }
      break
    }
    case 'ArrowDown':
      consume(event)
      pane.moveCursor(pane.state.viewMode === 'thumbnails' ? Math.max(1, pane.state.cellsPerRow) : 1)
      break
    case 'ArrowUp':
      consume(event)
      pane.moveCursor(
        pane.state.viewMode === 'thumbnails' ? -Math.max(1, pane.state.cellsPerRow) : -1
      )
      break
    case 'PageDown':
      consume(event)
      pane.movePage(1)
      break
    case 'PageUp':
      consume(event)
      pane.movePage(-1)
      break
    case 'Home':
      consume(event)
      pane.moveTo(0)
      break
    case 'End':
      consume(event)
      pane.moveTo(pane.state.entries.length - 1)
      break
    case 'Insert':
      consume(event)
      pane.toggleSelection()
      break
    case '+':
    case '-': {
      // The commander's group selection: `+` asks for a mask to mark with, `-`
      // for one to unmark. Claimed only while the command line holds nothing —
      // a typed `-` is an option for the shell, and a search box is where a
      // printable key belongs — and only on the first press, since holding the
      // key would otherwise open the dialog again the moment it closed.
      if (searching || hasInput) return
      consume(event)
      if (!event.repeat) requestSelectGroup(event.key === '+' ? 'select' : 'unselect')
      break
    }
    case '*': {
      // With nothing typed on the command line the star is "all of this pane":
      // it marks every file — or unmarks them when they are all marked already,
      // so one key answers both — and "file" is every row that is not a folder.
      // A folder is left alone either way, marked by hand when it is wanted,
      // while a symlink counts even when it dangles, since that is exactly what
      // the pane shows it as. A typed line keeps its star — that one is a glob
      // for the shell — and so does an open search box, which is where a star
      // typed with one up belongs. Held down, a repeat would only flip the pane
      // back and forth, so only the first press counts.
      if (searching || hasInput) return
      consume(event)
      if (!event.repeat) pane.toggleSelectAll()
      break
    }
    case 'F3': {
      consume(event)
      if (pane.refuseDeleted()) break
      const entry = pane.current()
      if (!entry) break
      if (entry.isParent || entry.kind === 'directory') void pane.activate()
      else if (entry.kind === 'file') void openViewer(pane, entry.path, 'view')
      break
    }
    case 'F4': {
      consume(event)
      if (pane.refuseDeleted()) break
      const entry = pane.current()
      if (event.shiftKey) {
        if (entry && !entry.isParent) pane.beginRelink()
        break
      }
      if (entry && !entry.isParent && entry.kind === 'file') {
        void openViewer(pane, entry.path, 'edit')
      }
      break
    }
    case 'F5':
      consume(event)
      // Inside an archive, F5 is the only way out for the entries: it extracts
      // them to a folder rather than copying them to the other pane.
      if (archiveMode.value) requestExtract()
      else requestCopy()
      break
    case 'F8':
      consume(event)
      requestDelete()
      break
    case 'F6':
      consume(event)
      if (event.shiftKey) pane.beginRename()
      else requestMove()
      break
    case 'F7':
      consume(event)
      requestMkdir()
      break
    case 'Enter':
      // With a line typed, fall through to the shell and leave the terminal
      // exactly as the user left it.
      if (hasInput) return
      consume(event)
      // Shift+Enter forces the system default application — Enter's own "I know
      // better than the app does" for the file under the cursor.
      activateRow(activeSide.value, true, event.shiftKey)
      break
    default:
      break
  }
}

/**
 * Whether F1 may open the help. A menu or a picker is a surface the help does
 * not annotate — its cards would point at panes the list is covering — so the
 * key is not taken as a request to open it there. The viewer is not on this list:
 * it is annotated as itself (`buildHelpEntries` returns its one card).
 */
function canOpenHelp(): boolean {
  return !(
    targetPickerOpen.value ||
    findOpen.value ||
    paneMenu.value !== null ||
    mountMenu.value !== null ||
    tileScaleMenu.value !== null ||
    discardOpen.value ||
    foregroundTasks.value.length > 0 ||
    conflictingTasks.value.length > 0 ||
    dialogOpen.value
  )
}

/**
 * Whether a key is aimed at Monaco's find widget. Escape there belongs to the
 * widget — it closes the field and returns the keyboard to its editor — not to
 * the app's capture handler, which would otherwise close the whole viewer or
 * in-pane editor before Monaco saw the key.
 */
function inFindWidget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.find-widget') !== null
}

function onKeydown(event: KeyboardEvent): void {
  // A key handed to the terminal is re-dispatched as a synthetic event, which the
  // capture listener here would otherwise see as a second key and hand on again.
  if (forwardingToShell) return

  // A column's type picker is a list of its own while it is open. It is drawn in
  // the page — the platform's customizable select — so its keys arrive here, and
  // the arrows, Enter, Escape and type-ahead are the list's: it drives itself from
  // them and the platform's own picker behaviour comes after this listener. Every
  // claim below would otherwise take them, with the editor's arrows moving between
  // columns behind an open list and Enter opening the picker it is already in.
  if (
    event.target instanceof Element &&
    event.target.closest('select.column-select')?.matches(':open') === true
  ) {
    return
  }

  // F1 annotates the interface rather than opening a manual: it is a mode of its
  // own, and while it is up it holds every key so the surface cannot move under
  // the callouts. It is claimed above the dialogs because it has to be able to
  // close itself wherever the keyboard is, but it only *opens* where there is a
  // surface the callouts know about.
  if (event.key === 'F1') {
    consume(event)
    // Holding F1 must not flip the mode open and shut once per repeat.
    if (event.repeat) return
    toggleHelp()
    return
  }
  if (helpOpen.value) {
    // The settings panel is the one interactive surface of this mode: its buttons
    // take Enter and Space themselves (the keyboard is on them after a click or
    // Tab), so a press aimed at one is left to it.
    const onSettings =
      event.target instanceof Element &&
      event.target.closest('[data-help-settings]') !== null
    if (event.key === 'Escape') {
      consume(event)
      closeHelp()
      return
    }
    // Tab walks the panel's controls and nothing behind the veil. The mode holds
    // the rest of the keyboard, so a stray Tab can never put the focus on a
    // control the overlay is covering.
    if (event.key === 'Tab') {
      consume(event)
      focusInSettings(event.shiftKey)
      return
    }
    if (onSettings) return
    consume(event)
    return
  }

  // The settings popover holds the keyboard while it is up, as the pickers do:
  // Escape puts it away, Tab walks its controls, and a key aimed at a button
  // (Enter, Space) is the button's own. Anything else is not meant for it, so it
  // closes and the key carries on to the app.
  if (settingsOpen.value) {
    const onSettings =
      event.target instanceof Element &&
      (event.target.closest('[data-help-settings]') !== null ||
        event.target === settingsCard.value)
    if (event.key === 'Escape') {
      consume(event)
      closeSettings()
      return
    }
    if (event.key === 'Tab') {
      consume(event)
      focusInSettings(event.shiftKey)
      return
    }
    if (onSettings && (event.key === 'Enter' || event.key === ' ')) return
    closeSettings()
  }

  // The target picker holds the keyboard while it is up: Escape closes it, and
  // the arrows and Enter are handled on the list itself. Nothing below — a tab
  // shortcut, a pane's cursor — should run behind it.
  if (targetPickerOpen.value) {
    if (event.key === 'Escape') {
      consume(event)
      targetPickerOpen.value = false
    }
    return
  }

  // Find file is as modal as the target picker: its fields and checkboxes own the
  // keys, and Escape closes it. Nothing below — a pane's cursor, a tab shortcut —
  // runs behind it.
  if (findOpen.value) {
    if (event.key === 'Escape') {
      consume(event)
      closeFind()
    }
    return
  }

  // The pane menu holds the keyboard while it is up: Escape closes it, and its own
  // keys — the arrows, Home/End, Enter — are the menu's, which drives itself from
  // them because it is what is focused. The keys it writes beside its items are the
  // menu's too: `F5` there is the copy, `H` the hide-list write, and every one of
  // them picks the item it is spelled on rather than being dropped, which is what
  // makes the right-hand column a shortcut instead of a caption to read and then
  // hunt for behind the menu. A key that is none of those is dropped here rather
  // than left to drive whatever else happens to hold the focus: the shell's line
  // editor would take the arrows as history, and the panes as cursor moves, behind
  // a menu that is supposed to be the only thing listening.
  if (paneMenu.value !== null) {
    if (event.key === 'Escape') {
      consume(event)
      closePaneMenu()
      return
    }
    // Shift+F4 is the link gesture and has no loose reading here: a link row
    // carries the exact item, while every other row must still be the gesture and
    // its "not a link" notice rather than the plain F4 edit that the loose Shift
    // rule would otherwise let F4 answer. A pick is closed without the menu's
    // hand-back, because the gesture opens an in-place input that claims focus.
    if (
      event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      event.key === 'F4'
    ) {
      consume(event)
      const pane = paneOf(paneMenu.value.side)
      paneMenu.value = null
      pane.beginRelink()
      return
    }
    const choices = paneMenuItems.value.filter(
      (item): item is PaneMenuChoice => item.kind === 'action'
    )
    // The exact shifted chord is tried before the loose reading, so the menu's
    // `Shift+F6` rename is not shadowed by its own `F6` move.
    const shortcut =
      choices.find((item) => shortcutMatches(event, item.key, true)) ??
      choices.find((item) => shortcutMatches(event, item.key))
    if (shortcut) {
      consume(event)
      choosePaneMenuItem(shortcut)
      return
    }
    if (!paneMenuRef.value?.ownsKey(event.target)) consume(event)
    return
  }

  // The filesystems dropdown holds the keyboard only when it was engaged — a
  // click. A hover peek opens under the pointer without taking the keyboard from
  // the shell, so only Escape (its dismissal) is claimed; every other key is the
  // shell's, as it was before the menu peeked out.
  if (mountMenu.value !== null) {
    if (event.key === 'Escape') {
      consume(event)
      closeMountMenu()
      return
    }
    // Alt+M again is the chip clicked a second time: an engaged menu goes. A
    // peeked one is not in the way — the gesture below engages it in place.
    if (mountMenu.value.focused && isMountMenuKey(event)) {
      consume(event)
      closeMountMenu()
      return
    }
    if (mountMenu.value.focused) {
      if (!mountMenuRef.value?.ownsKey(event.target)) consume(event)
      return
    }
  }

  // The wall's tile-size list is a menu of the app's too: Escape puts it away,
  // and the arrows, Home/End and Enter are the list's own because it is what is
  // focused. A key that reached the app from anywhere else is dropped rather
  // than left to drive the pane behind the list.
  if (tileScaleMenu.value !== null) {
    if (event.key === 'Escape') {
      consume(event)
      closeTileScaleMenu()
      return
    }
    if (!tileScaleMenuRef.value?.ownsKey(event.target)) consume(event)
    return
  }

  // The discard dialog sits over the viewer, so it is answered before the
  // viewer's own keys: Escape cancels it and hands the editor back its focus,
  // and every other key belongs to the dialog (its default button is focused,
  // arrows move between the buttons, Enter activates the focused one).
  if (discardOpen.value) {
    if (event.key === 'Escape') {
      consume(event)
      cancelDiscard()
    }
    return
  }

  // A document being edited in its own pane is as modal as the viewer: Monaco
  // owns its keys, Escape leaves through the discard question, and Ctrl+S saves
  // wherever the keyboard is — on the preview as readily as in the buffer.
  if (docEdit.value !== null) {
    if (event.key === 'Escape') {
      if (inFindWidget(event.target)) return
      consume(event)
      closeDocEdit()
      return
    }
    // The panes still exchange columns here, as they do elsewhere: the editor
    // and its preview are the two panes, so Ctrl+U is what puts the editor on
    // the other side — with the same card shuffle the gesture has everywhere.
    if (
      event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      event.key.toLowerCase() === 'u'
    ) {
      consume(event)
      swapPanels()
      return
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.code === 'KeyS'
    ) {
      consume(event)
      saveDocEdit()
      return
    }
    return
  }

  // The viewer owns the keyboard while it is open — Monaco handles Ctrl+F and
  // the rest itself — so nothing here consumes keys except Escape, which closes
  // it. This also covers the error state, where no editor was created to close.
  if (viewerPath.value !== null) {
    if (event.key === 'Escape') {
      if (inFindWidget(event.target)) return
      consume(event)
      closeViewer()
    }
    return
  }

  // A collision is the dialog in front: `Escape` — the close of every dialog, and
  // closing a transfer held on a collision cancels it — stops the transfer; every
  // other key belongs to the conflict's own buttons (Enter activates the focused
  // one).
  const conflicts = conflictingTasks.value
  if (conflicts.length > 0) {
    if (event.key === TRANSFER_CLOSE_KEY) {
      consume(event)
      const first = conflicts[0]
      if (first) answerTransferConflict(first, 'cancel')
    }
    return
  }

  // A transfer running in front. `Escape` is the close of every dialog, and this
  // one is no exception: a transfer that has already finished it dismisses, and a
  // running one it stops — a job whose dialog is gone has nowhere left to be
  // shown, so it cannot be left running unseen. A transfer that cannot be
  // interrupted (a relay answers a copy in one piece) is parked instead, since
  // there is nothing to stop. Backgrounding is the other half: `Ctrl+B` parks the
  // dialog in the title bar, where the transfer keeps running as a pill and can be
  // brought back, and a finished one it dismisses as any key does.
  const shownTransfers = foregroundTasks.value
  if (shownTransfers.length > 0) {
    const last = shownTransfers[shownTransfers.length - 1]
    if (event.key === TRANSFER_CLOSE_KEY) {
      consume(event)
      if (last) {
        if (last.status !== 'running') dismissTransfer(last)
        else if (last.cancellable) stopTransfer(last)
        else parkTransferDialog(last)
      }
      return
    }
    if (isPlainCtrl(event) && event.code === TRANSFER_BACKGROUND_KEY) {
      consume(event)
      if (last) {
        if (last.status === 'running') parkTransferDialog(last)
        else dismissTransfer(last)
      }
      return
    }
    // The ghost-row comparison: `Ctrl+Shift+M` steps the measuring phase through
    // its four presentations. Claimed once here, so one press cannot step per open
    // dialog.
    if (
      event.ctrlKey &&
      event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      event.code === TRANSFER_MEASURE_KEY
    ) {
      consume(event)
      cycleGhostStyle()
      return
    }
    return
  }

  // The dialogs are modal. Escape cancels; every other key is left to the
  // dialog (its default button is focused, arrows move between the buttons,
  // Enter activates the focused one) instead of reaching the panes or shell.
  if (dialogOpen.value) {
    if (event.key === 'Escape') {
      consume(event)
      if (mkdirOpen.value) cancelMkdir()
      else if (selectGroup.value !== null) cancelSelectGroup()
      else if (deleteTargets.value.length > 0) cancelDelete()
      else if (moveJob.value !== null) cancelMove()
      else if (extractJob.value !== null) cancelExtract()
      else if (compressJob.value !== null) cancelCompress()
      else if (commitJob.value !== null) cancelCommit()
      else cancelCopy()
    }
    return
  }

  // A focused spreadsheet is a real editing surface: its own keys navigate and
  // edit cells, Escape cancels the cell editor or leaves the display, and
  // Ctrl+S saves — the app claims only those two chords before handing the rest
  // to the grid's own handler, rather than letting pane shortcuts steal them.
  if (
    event.target instanceof Element &&
    event.target.closest('[data-sheet-root]') !== null
  ) {
    const showing = showingPanel()
    if (event.key === 'Escape') {
      consume(event)
      if (showing?.sheetCancelEdit() === true) return
      leaveDisplay()
      return
    }
    if (isCenterPanesKey(event)) {
      consume(event)
      centerSplit()
      return
    }
    if (event.key === 'Tab') {
      consume(event)
      // Commit any in-progress cell edit through the blur, then hand the
      // keyboard back to the pane that owns the file list.
      const source = stageSource.value
      setActive(source ?? (activeSide.value === 'left' ? 'right' : 'left'))
      focusPanes()
      return
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.code === 'KeyS'
    ) {
      consume(event)
      showing?.sheetSave()
      return
    }
    return
  }

  // A display *over the whole window* is the one presentation that is not the
  // panes' any more: it is drawn over everything, so it owns its keys wherever
  // the keyboard is, exactly like the viewer — a terminal nobody can see must not
  // be the thing that answers them. The presentation inside a pane is a mode of
  // the panes and keeps its keys below, with the rest of them.
  if (stageFullscreen.value) {
    if (event.key === 'Escape') {
      consume(event)
      leaveDisplay()
      return
    }
    if (event.key === 'Tab') {
      consume(event)
      if (stageTarget.value?.kind === 'sheet' && stageSide.value !== null) {
        setActive(stageSide.value)
        showingPanel()?.sheetFocusWhenReady()
      }
      return
    }
  }

  const isTerminalToggle =
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    event.key.toLowerCase() === 'o'

  if (isTerminalToggle) {
    event.preventDefault()
    event.stopPropagation()
    toggleTerminal()
    return
  }

  // Shift+Ctrl+PageUp/PageDown reorder the active tab rather than stepping to
  // another one. Claimed globally, like the plain-Ctrl tab keys below.
  if (isCtrlShift(event) && (event.key === 'PageUp' || event.key === 'PageDown')) {
    consume(event)
    moveWorkspace(activeIndex.value, activeIndex.value + (event.key === 'PageUp' ? -1 : 1))
    return
  }

  // Workspace tabs are the app's own chrome rather than a pane's, so they are
  // claimed like Ctrl+O, above the terminal: a new terminal is wanted from
  // inside the one that is running, and a tab that could not be closed while it
  // was in front would be a tab the terminal owns.
  if (isPlainCtrl(event)) {
    const key = event.key.toLowerCase()
    if (key === 't') {
      consume(event)
      addWorkspace()
      return
    }
    if (key === 'w') {
      consume(event)
      closeWorkspace(activeIndex.value)
      return
    }
    if (event.key === 'PageDown') {
      consume(event)
      switchWorkspace(1)
      return
    }
    if (event.key === 'PageUp') {
      consume(event)
      switchWorkspace(-1)
      return
    }
  }

  // Expanded and focused means it is a real terminal, and that is the whole of
  // what decides the keys below: every one of them is a gesture for a *pane* —
  // its listing, the row under its cursor, the mode it is in — and an expanded
  // terminal leaves the panes no height to be seen in, so they have no claim on
  // the key. Handing it over is not a small thing either, because the programs
  // running there want these keys: midnight commander binds Alt+S to Search,
  // Alt+A to PutCurrentPath, Alt+Enter to PutCurrentSelected, Alt+O to
  // PanelOtherCd, Ctrl+R to Reread and Alt+. to ShowHidden, and a plain shell's
  // readline binds Ctrl+R to
  // reverse-search and Alt+. to yank-last-arg. What is claimed *above* this line
  // is the app's own chrome — the overlays, Ctrl+O, the tab keys, a display over
  // the whole window — which has to work wherever the keyboard is.
  if (terminalExpanded.value && terminalFocused.value) return

  // Ctrl+Alt+0 centres the panes again when the split is off-centre — the
  // divider's button is the pointer's half of the gesture. It cancels a
  // preview's remembered split too, so leaving the preview keeps the centre.
  if (isCenterPanesKey(event)) {
    consume(event)
    centerSplit()
    return
  }

  // A title-bar pill holds the keyboard while it is focused — `Ctrl+B` jumps to
  // it. The arrows move between the pills, Home/End to the first and last, and
  // Escape comes back to the panes. Enter and Space are the button's own, so the
  // focused pill is chosen exactly as clicking it would be.
  if (event.target instanceof HTMLElement && event.target.closest('[data-transfer-pill]')) {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      consume(event)
      stepPillFocus(-1)
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      consume(event)
      stepPillFocus(1)
      return
    }
    if (event.key === 'Home') {
      consume(event)
      focusPillAt(0)
      return
    }
    if (event.key === 'End') {
      consume(event)
      focusPillAt(-1)
      return
    }
    if (event.key === TRANSFER_CLOSE_KEY) {
      consume(event)
      focusPanes()
      return
    }
    return
  }

  // A display *inside a pane* is a mode of the panes rather than an overlay of
  // their own: the cursor stays in the pane that asked for it, so Tab must not
  // move the keyboard — and with it which cursor is being displayed — to the
  // other pane, and Escape is what leaves.
  if (stageSide.value !== null) {
    if (event.key === 'Escape') {
      consume(event)
      leaveDisplay()
      return
    }
    if (event.key === 'Tab') {
      consume(event)
      if (stageTarget.value?.kind === 'sheet' && stageSide.value !== null) {
        setActive(stageSide.value)
        showingPanel()?.sheetFocusWhenReady()
      }
      return
    }
    if (
      stageTarget.value?.kind === 'sheet' &&
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.code === 'KeyS'
    ) {
      consume(event)
      showingPanel()?.sheetSave()
      return
    }
  }

  // Alt+S starts an incremental search in the pane being browsed, over the
  // listing the pane is showing — which is what makes it the panes' rather than
  // the shell's.
  const isSearchToggle =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === 'KeyS'

  if (isSearchToggle) {
    consume(event)
    toggleSearch()
    return
  }

  // Alt+Enter and Alt+A paste the cursor's entry onto the command line: its
  // name, and the directory holding it closed with a separator. They are the
  // pane's own too — the entry they paste is the row under a cursor nobody can
  // see once the terminal has the room.
  const isPasteName =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.key === 'Enter'

  if (isPasteName) {
    consume(event)
    pasteEntryName()
    return
  }

  const isPastePath =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === 'KeyA'

  if (isPastePath) {
    consume(event)
    pasteEntryPath()
    return
  }

  // Alt+O points the *other* pane at the cursor's entry — mc's PanelOtherCd:
  // a directory loads there, a file loads the folder holding it — and steps the
  // cursor on. A gesture for the other pane and the row under this one's cursor,
  // so it is the panes' own, claimed below the expanded terminal like the rest;
  // the mc running there keeps its own Alt+O.
  const isOtherPaneCd =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === 'KeyO'

  if (isOtherPaneCd) {
    consume(event)
    revealInOtherPane()
    return
  }

  // Alt+H points *this* pane at another host, which is what makes two hosts
  // comparable side by side: the pane is re-pointed and everything about it —
  // its listing, its git, its previews — starts coming from there. The tab and
  // its shell stay where they were. It is the panes' own gesture, claimed here
  // below the expanded terminal, so a real terminal keeps its Alt+H.
  const isHostPicker =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === 'KeyH'

  if (isHostPicker) {
    consume(event)
    void openTargetPicker('pane', activeSide.value)
    return
  }

  // Ctrl+G is the commit gesture: on a listing it puts the work tree's changed
  // entries on the pane as a commit list (all of them marked), and on that list it
  // asks for the message of what is still marked, stages exactly those paths and
  // commits them. It is the panes' own gesture (the work tree is the pane's own
  // location) and is claimed here, below the expanded terminal, so a real terminal
  // keeps its Ctrl+G (readline's abort), exactly as it keeps Ctrl+R below. It is a
  // chord rather than a function key because F9 is the menu bar in every orthodox
  // file manager and the file-operation keys stop at F8.
  if (isPlainCtrl(event) && event.code === 'KeyG') {
    consume(event)
    requestCommit()
    return
  }

  // Ctrl+B jumps the keyboard to the background-transfer pills in the title bar:
  // the first pill takes focus, the arrows then move between them and Enter
  // restores one, exactly as clicking it does (see the pill block above). Claimed
  // here with the panes' keys, below the expanded terminal, so a real terminal
  // keeps its own Ctrl+B (readline's backward-char), as it keeps Ctrl+R below.
  if (isPlainCtrl(event) && event.code === TRANSFER_PILLS_KEY) {
    if (focusPillAt(0)) consume(event)
    return
  }

  // Ctrl+R re-lists the pane being browsed (mc's Reread), rather than clearing
  // the shell's screen, which is what Ctrl+L is for.
  const isRefresh =
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    event.key.toLowerCase() === 'r'

  if (isRefresh) {
    consume(event)
    // Ctrl+R over find results asks the same question again; over a listing it
    // re-reads the directory.
    if (activePane.value.state.find !== null) activePane.value.restartFind()
    else void activePane.value.refresh()
    return
  }

  // F2 — and the keyboard's own menu key — ask for the pane menu: the
  // keyboard's half of the long right-press, on the cursor row. F2 is free of
  // the terminal programs' own keys (F10 would not be: it is mc's quit and vim's
  // menu), and the menu key carries no modifier because it *is* the gesture:
  // nothing else means it. Both act on a row of the pane's listing, so they are
  // claimed here with the rest of the panes' keys.
  const isPaneMenu =
    event.key === 'ContextMenu' ||
    (event.key === 'F2' &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey)

  if (isPaneMenu) {
    consume(event)
    requestPaneMenuAtCursor()
    return
  }

  // Alt+. switches the hide mode off and on: the panes' own gesture, for the
  // panes' own listing — and readline's yank-last-arg in a real terminal, which
  // is why it is claimed here rather than anywhere above.
  const isHideToggle =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    (event.code === 'Period' || event.key === '.')

  if (isHideToggle) {
    consume(event)
    void toggleHideMode()
    return
  }

  // Alt+C replaces the pane's rows with the quick cd directories — the folders
  // the user has bookmarked, which the row menu adds to and removes from. The
  // panes' own gesture for the panes' own content, claimed down here so a real
  // terminal keeps its Alt+C (readline's capitalize-word), exactly as it keeps
  // Alt+S and Alt+. above.
  const isQuickCdToggle =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === 'KeyC'

  if (isQuickCdToggle) {
    consume(event)
    activePane.value.toggleQuickCd()
    return
  }

  // Alt+T cycles the pane's view: the detail listing, a wall of thumbnails, and
  // back. It is mc's listing-format key (Alt+T walks Full, Brief, Long and User),
  // which is the same idea — how the pane's own rows are drawn — and it is the
  // panes' own in the same way Alt+S and Alt+. are: readline binds M-t to
  // transpose-words, and a real terminal keeps it, exactly as it keeps those.
  const isViewModeToggle =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === 'KeyT'

  if (isViewModeToggle) {
    consume(event)
    // The pane owns the switch: it hides the model wall's canvas first — the one
    // thing the morph cannot carry — and runs the change inside a view transition
    // where the browser can make one (`FilePanel.toggleView`).
    const panel = activeSide.value === 'left' ? leftPanel.value : rightPanel.value
    panel?.toggleView()
    return
  }

  // Alt+E builds the pane's columns: the header swaps its labels for type
  // pickers and draws the add and remove controls, so the pane's layout is
  // composed from the interface rather than only rearranged by dragging. The
  // panes' own gesture for the panes' own chrome — and, claimed down here, a
  // real terminal keeps its Alt+E, exactly as it keeps Alt+S and Alt+. above.
  const isColumnEditToggle =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === 'KeyE'

  if (isColumnEditToggle) {
    consume(event)
    activePane.value.toggleColumnEdit()
    return
  }

  // Alt+M drops the mounted filesystems from the active pane's occupancy chip —
  // the keyboard's half of a click on that chip, anchored to the chip's own box.
  // It is the panes' own gesture, for the pane's own filesystem, and claimed down
  // here so a real terminal keeps its Alt+M, exactly as it keeps the other Alt
  // keys above.
  if (isMountMenuKey(event)) {
    consume(event)
    requestMountMenu()
    return
  }

  // Alt+? is midnight commander's own Find file (its man page's `Alt-?`): a
  // search of the pane's folder by name, and by content when one is given. It is
  // the panes' gesture — the folder it searches is the one under them — and,
  // claimed down here with the other Alt keys, a real terminal keeps its own
  // Alt+? for the mc running in it.
  const isFindFile =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    (event.key === '?' || (event.code === 'Slash' && event.shiftKey))

  if (isFindFile) {
    consume(event)
    requestFind()
    return
  }

  // Alt+W and Alt+P fit a displayed PDF to the box's width or to a whole page,
  // Alt+=/Alt+- magnify it, and Alt+R (with Shift for the other way) turns the
  // pages a quarter turn. They are the display's own keys — a PDF has to be
  // on screen for them to mean anything — and, claimed down here with the rest of
  // the panes' Alt keys, a real terminal keeps them (readline's Alt+W is
  // copy-region-as-kill).
  const isPdfViewKey =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    ((!event.shiftKey &&
      (event.code === 'KeyW' ||
        event.code === 'KeyP' ||
        event.code === 'KeyR' ||
        event.code === 'Equal' ||
        event.code === 'Minus')) ||
      (event.shiftKey && event.code === 'KeyR'))

  if (isPdfViewKey && stageTarget.value?.kind === 'pdf') {
    consume(event)
    if (event.code === 'KeyW') void setPdfFit('width')
    else if (event.code === 'KeyP') void setPdfFit('page')
    else if (event.code === 'KeyR') void rotatePdf(event.shiftKey ? -1 : 1)
    else {
      // The step is the *displaying* pane's, because it is the pane that knows the
      // page's own size and what the box is making of it: a fitted page's scale is
      // one of those two, and the step is the rung above it.
      const showing = stageSide.value === 'left' ? leftPanel : rightPanel
      void showing.value?.stepPdfZoom(event.code === 'Equal' ? 1 : -1)
    }
    return
  }

  // Alt+P and Alt+N put the previous/next command from the shell's history on
  // the command line. While the panels are visible, Up and Down belong to the
  // listing, so this is the collapsed strip's history walk: readline's
  // Ctrl+P/Ctrl+N, sent through the terminal. Claimed below the PDF display's
  // Alt+P so a PDF keeps its page fit, and below the expanded terminal, where a
  // real readline keeps its own Alt chords.
  const isHistoryNav =
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    (event.code === 'KeyP' || event.code === 'KeyN')

  if (isHistoryNav) {
    consume(event)
    terminalRef.value?.recallHistory(event.code === 'KeyP' ? -1 : 1)
    return
  }

  // The wall's tiles are sized with the chord every app uses for zoom — Ctrl with
  // `=`, `-` and `0` — rather than the display's own Alt+W/Alt+P/Alt+=/Alt+-, which
  // are a *PDF page's* fit and magnification. A step, not a free scale: the ladder
  // is in `shared/viewMode.ts` and the grid animates toward the rung. The panes'
  // own key, claimed only where there is a wall to size — in the listing Ctrl+= is
  // left alone.
  //
  // The *character* is what is matched, not the physical key: on the Hungarian
  // layout `=` is Shift+7 and `+` is Shift+3, so `event.code` would say `Digit7`
  // for a chord the user typed as `Ctrl+=`. The numpad's own keys report the same
  // characters, so nothing is lost by leaving the codes behind.
  const tileZoom = event.ctrlKey && !event.altKey && !event.metaKey ? event.key : null
  const isTileZoomKey =
    tileZoom === '=' || tileZoom === '+' || tileZoom === '-' || tileZoom === '0'

  if (isTileZoomKey && activePane.value.state.viewMode === 'thumbnails') {
    consume(event)
    if (tileZoom === '0') activePane.value.resetTileScale()
    else if (tileZoom === '-') activePane.value.stepTileScale(-1)
    else activePane.value.stepTileScale(1)
    return
  }

  handlePaneKey(event)

  // The keyboard can be sitting on a PDF page rather than on the command line: a
  // press in the document focuses its scroll box, so that a text selection can be
  // made without the focus model folding it away. A key the panes did not claim is
  // still a key for the shell — that is where it would have gone with the command
  // line focused — so it is handed back: the keyboard returns there and xterm is
  // given the keystroke to encode as if it had been typed. (A copy with a selection
  // up never arrives here: it was claimed above and copied as text.)
  if (event.defaultPrevented || !documentHasKeyboard()) return

  // A bare modifier is not a key for the shell — xterm sends nothing for one — and
  // handing it over would focus the command line and fold the selection away,
  // which is exactly the selection a `Ctrl+C` is about to copy: the modifier is
  // the first half of that gesture. The lock keys are the same nothing, and are
  // left where they are too.
  if (MODIFIER_KEYS.has(event.key)) return

  consume(event)
  // The keyboard goes back where typing belongs — the command line itself, not
  // `focusPanes` (which leaves it on the pane host while the terminal is
  // expanded) — and the key is handed over to be encoded there. A typed key is
  // also the end of the selection's usefulness: the text is only remembered for
  // the copy that is no longer coming.
  documentSelectionText = ''
  terminalRef.value?.focusTerminal()
  forwardingToShell = true
  try {
    terminalRef.value?.forwardKey(event)
  } finally {
    forwardingToShell = false
  }
}

/**
 * Registered in setup, before any child mounts, so it runs ahead of xterm's own
 * capture listener. `stopPropagation` in `consume` is what actually keeps
 * navigation keys away from the shell.
 */
window.addEventListener('keydown', onKeydown, { capture: true })

// The selection gesture is watched window-wide rather than in the pane: the press
// lands on a PDF text layer, and what must not answer it is the app's own focus
// restore.
window.addEventListener('pointerdown', onPointerDownSelect, { capture: true })
window.addEventListener('pointerup', onPointerUpSelect, { capture: true })
window.addEventListener('pointercancel', onPointerUpSelect, { capture: true })
// The host list is not modal, so it is put away by a press anywhere else — and
// that press goes on to do what it would have done.
window.addEventListener('pointerdown', onPointerDownOutsidePicker)
// The settings popover is dismissed the same way, and for the same reason.
window.addEventListener('pointerdown', onPointerDownOutsideSettings)
// The selection itself is watched too, so its text is in hand before any focus
// change can fold it away.
document.addEventListener('selectionchange', onSelectionChange)

// Focus can be lost to an element that owns nothing — a click on chrome, or the
// window manager's activation click — so the command line is re-asserted on both
// a window focus and any focus change that lands on an unclaimed element.
window.addEventListener('focus', restoreFocus)
document.addEventListener('focusout', onFocusDrop)

/**
 * The transfer-progress subscription, held so it can be released when the app is
 * torn down. `null` until `onMounted` has subscribed.
 */
let stopTransferProgress: (() => void) | null = null
let stopTransferMeasure: (() => void) | null = null
let stopTransferConflict: (() => void) | null = null

onMounted(async () => {
  // The remembered hide mode and quick cd list are the app's, asked for before
  // the panes walk their first directory — a folder with a `.mchide` file is
  // listed the way the mode was left rather than showing everything and hiding
  // it a moment later, and a pane opened on quick cd already has the folders.
  // The file dialog asks the same state through the same door (`paneState.ts`).
  await loadPaneState()
  // Whether the function key bar was left showing. The row is the window's own
  // state rather than a pane's, so it is asked for here with the rest; it is drawn
  // once the answer is in (`keyBarLoaded`), at the height it was left at.
  void loadKeyBar()
  for (const workspace of workspaces.value) void workspace.init()
  // What a file is previewable as depends on the machine's own tools — ffmpeg
  // for a clip Chromium cannot decode, poppler for a PDF page, FreeCAD for a CAD
  // document — so the answers are asked for before any cursor lands.
  loadPreviewSupport()
  // Whether Enter on a `.zip` enters it or opens it with the system.
  void loadArchiveSupport()
  // How a PDF display is fitted and magnified, the way it was left.
  void loadPdfView()
  // The byte progress of any transfer this window runs, folded into its task as
  // it arrives. Subscribed once for the app: a transfer is the window's, not a
  // pane's, so nothing about the store depends on which tab is in front.
  stopTransferProgress = window.mc.fs.onTransferProgress(applyTransferProgress)
  // How far the weighing walk has got, which the dialog's Measuring design reads.
  stopTransferMeasure = window.mc.fs.onMeasureProgress(applyTransferMeasure)
  // A collision a transfer has hit, which its dialog then asks about.
  stopTransferConflict = window.mc.fs.onTransferConflict(applyTransferConflict)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, { capture: true })
  window.removeEventListener('pointerdown', onPointerDownSelect, { capture: true })
  window.removeEventListener('pointerup', onPointerUpSelect, { capture: true })
  window.removeEventListener('pointercancel', onPointerUpSelect, { capture: true })
  window.removeEventListener('pointerdown', onPointerDownOutsidePicker)
  window.removeEventListener('pointerdown', onPointerDownOutsideSettings)
  document.removeEventListener('selectionchange', onSelectionChange)
  window.removeEventListener('focus', restoreFocus)
  document.removeEventListener('focusout', onFocusDrop)
  stopTransferProgress?.()
  stopTransferMeasure?.()
  stopTransferConflict?.()
  for (const workspace of workspaces.value) releaseWorkspace(workspace)
})
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden bg-bg text-fg select-none">
    <TitleBar @help="toggleHelp" @settings="toggleSettings">
      <WorkspaceTabs
        ref="workspaceTabs"
        data-help="tabs"
        :tabs="workspaces"
        :active-index="activeIndex"
        :terminal-expanded="terminalExpanded"
        @select="selectWorkspace"
        @close="closeWorkspace"
        @create="addWorkspace"
        @reorder="moveWorkspace"
        @toggle-terminal="toggleTerminal"
      />
      <!-- Backgrounded transfers: one pill each, leftward of the window buttons. -->
      <template #tasks>
        <TransferPill
          v-for="task in backgroundTasks"
          :key="task.id"
          :task="task"
          @restore="restoreTransferDialog(task)"
        />
      </template>
    </TitleBar>

    <!-- The settings, dropped from the title bar's gear. It is the settings and
         nothing else — the callouts are F1's — and a popover rather than a modal
         layer, so a press elsewhere puts it away and still lands where it was
         aimed. -->
    <div
      v-if="settingsOpen"
      ref="settingsCard"
      tabindex="-1"
      class="fixed z-50 rounded-md border border-border bg-surface text-ui-sm shadow-xl"
      :style="{ left: `${settingsAnchor.left}px`, top: `${settingsAnchor.top}px` }"
    >
      <span
        class="absolute -top-[5px] h-2.5 w-2.5 rotate-45 rounded-[2px] border-l border-t border-border bg-surface"
        :style="{ left: `${settingsAnchor.caret - 5}px` }"
        aria-hidden="true"
      ></span>
      <AppearanceSettings />
    </div>

    <!-- A host is chosen in place. The list is anchored under the widget the
         gesture came from — the pane's title-bar chip, or the tab strip's "+" —
         so it reads as a select opening over its own control rather than a
         dialog in the middle of the window. It is not modal either: a press
         anywhere else puts it away and still lands where it was aimed. -->
    <div
      v-if="targetPickerOpen"
      ref="pickerCard"
      class="fixed z-50 flex max-h-[70vh] w-96 flex-col rounded-md border border-border bg-surface p-2 text-ui-sm shadow-xl"
      :style="{ left: `${pickerAnchor.left}px`, top: `${pickerAnchor.top}px` }"
      @keydown="onPickerKey"
    >
      <!-- The select's pointer: a diamond straddling the top edge, aimed at the
           widget's centre so the list visibly belongs to that control rather
           than floating near it. -->
      <span
        class="absolute -top-[5px] h-2.5 w-2.5 rotate-45 rounded-[2px] border-l border-t border-border bg-surface"
        :style="{ left: `${pickerAnchor.caret - 5}px` }"
        aria-hidden="true"
      ></span>
      <!-- The heading says what the list is for; the chip in its top-right corner
           says how it was asked for, so the keyboard's own door is on the surface
           the key opens — as the filesystems menu does with Alt+M. -->
      <div class="mb-1.5 flex items-center justify-between gap-2">
        <span class="text-fg-bright">{{ pickerTitle }}</span>
        <kbd
          class="shrink-0 rounded border border-border bg-bg-alt px-1 py-0.5 font-mono text-2xs leading-none text-fg-dim"
        >
          {{ pickerKey }}
        </kbd>
      </div>
      <input
        ref="pickerInput"
        v-model="pickerQuery"
        class="mb-1.5 w-full rounded border border-border bg-bg px-2 py-1 text-fg outline-none"
        placeholder="Search targets"
        spellcheck="false"
        autocomplete="off"
      />
      <div class="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
        <button
          v-for="(choice, index) in pickerFiltered"
          :key="choice.id"
          type="button"
          tabindex="-1"
          class="flex items-center justify-between rounded px-2 py-1 text-left outline-none"
          :class="index === pickerIndex ? 'bg-cursor-band text-fg-bright' : 'text-fg hover:bg-hover'"
          @mouseenter="pickerIndex = index"
          @click="chooseTarget(choice)"
        >
          <span class="truncate">{{ targetLabel(choice) }}</span>
          <span
            class="ml-2 shrink-0"
            :class="index === pickerIndex ? 'text-fg-bright/70' : 'text-fg-dim'"
          >
            {{ choice.kind }}
          </span>
        </button>
        <div
          v-if="pickerConnecting"
          ref="pickerHost"
          class="connect-title relative rounded px-2 py-1 text-accent"
        >
          <ConnectLog :steps="pickerSteps" />
        </div>
        <div
          v-else-if="pickerFiltered.length === 0 && pickerParsed"
          class="px-2 py-1 text-fg-dim"
        >
          Press Enter to connect to {{ pickerParsed.user }}@{{ pickerParsed.host }}
        </div>
        <div v-else-if="pickerFiltered.length === 0" class="px-2 py-1 text-fg-dim">
          No matching target
        </div>
      </div>
      <div v-if="targetError" class="mt-2 text-danger">{{ targetError }}</div>
    </div>

    <!-- The wrapper is the positioning context for the viewer overlay, which
         covers the panes and the terminal but leaves the title bar visible.
         `grow` keeps the panes' terminal-driven flex behaviour. -->
    <div class="relative flex min-h-0 grow flex-col">
      <!-- `isolate` keeps the panes' own z-ranks inside the row, but that also
           confines the full-screen display (`fixed inset-0 z-50` inside a pane):
           as a non-positioned element the row would be painted *before* the
           terminal that follows it, so the display could not cover the command
           line. `relative z-10` makes the row one positioned stacking context
           that paints over the terminal, while staying under the viewer (`z-20`,
           a later sibling) and the dialogs (`z-50`). -->
      <main
        ref="panelHost"
        tabindex="-1"
        class="relative isolate z-10 flex min-h-0 shrink basis-0 overflow-hidden outline-none transition-[flex-grow] duration-150 ease-out"
        :class="terminalExpanded ? 'grow-0' : 'grow'"
      >
        <FilePanel
          :key="`${activeWorkspace.id}:left:${leftPaneTarget.id}`"
          ref="leftPanel"
          :class="splitAnimating ? 'transition-[flex-grow] duration-150 ease-out' : ''"
          :controller="left"
          :tab-target="activeWorkspace.target"
          :connect-steps="leftConnectSteps"
          :shared-connect="connectShared"
          :active="activeSide === 'left'"
          :stage="stageSide === 'left' ? stageRequest : null"
          :displaying="stageSide === 'left'"
          :fullscreen="stageFullscreen"
          :transferred="transferredSide === 'left'"
          :displayed-clock="transferredSide === 'left' ? displayedClock : null"
          :editor="docEdit && docEdit.side === 'left' ? docEdit : null"
          :style="leftPaneStyle"
          @select="setActive('left')"
          @pointer-down="focusPanes"
          @activate="activateRow('left', false)"
          @fullscreen="openFullscreen('left')"
          @toggle-fullscreen="toggleDisplayFullscreen()"
          @step="stepShownPane"
          @stage-clock="displayedClock = $event"
          @stage-on="showStage('left')"
          @stage-off="leaveDisplay()"
          @context-menu="openPaneMenu('left', $event)"
          @commit="requestCommitFrom('left')"
          @change-host="openTargetPicker('pane', 'left')"
          @mounts="openMountMenu('left', $event)"
          @tile-scale-menu="openTileScaleMenu('left', $event)"
          @doc-link="followDocLink"
          @editor-close="closeDocEdit"
          @editor-change="onDocEditChange('left', $event)"
          @sheet-dirty="onSheetDirty"
          @sheet-saved="onSheetSaved"
        />
        <!-- The boundary between the panes, and the handle that moves it: the
             line stays a pixel, while an invisible band around it is what the
             pointer actually grabs. The re-centre button hangs off its bottom
             once the split has been dragged off-centre. The handle rides above
             the panes (`z-30`) because half the button overhangs one of them,
             and that pane's own overlays are `z-20` layers: under them, only the
             half hanging over the empty side took a click. A display counts
             itself `z-40` for the length of its travel between its pane and the
             window, since it hangs over both panes on the way and the divider
             would otherwise be drawn across the picture. `isolate` on the row
             above keeps that rank inside the row, so the viewer and the dialogs,
             which are outside it, still cover everything. It is drawn between
             the two panes whichever column each is in — `order` is what puts it
             back in the middle when a Ctrl+U exchange has moved them. -->
        <div
          data-help="divider"
          class="relative z-30 w-px shrink-0 bg-border"
          :style="{ order: 1 }"
        >
          <div
            class="absolute inset-y-0 -left-1 -right-1 z-10 cursor-col-resize"
            @pointerdown="startSplitDrag"
          ></div>
          <button
            v-if="!splitCentered"
            type="button"
            class="absolute bottom-1 left-1/2 z-20 flex h-5 w-5 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-surface text-fg-dim shadow transition-colors hover:bg-hover hover:text-fg"
            :title="CENTER_PANES_TOOLTIP"
            aria-label="Center the panes"
            @click="centerSplit"
          >
            <svg
              viewBox="0 0 24 24"
              class="h-3 w-3"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M12 3v18" />
              <path d="M5 9.5 8.5 12 5 14.5" />
              <path d="M19 9.5 15.5 12 19 14.5" />
            </svg>
          </button>
        </div>
        <FilePanel
          :key="`${activeWorkspace.id}:right:${rightPaneTarget.id}`"
          ref="rightPanel"
          :class="splitAnimating ? 'transition-[flex-grow] duration-150 ease-out' : ''"
          :controller="right"
          :tab-target="activeWorkspace.target"
          :connect-steps="rightConnectSteps"
          :shared-connect="connectShared"
          :active="activeSide === 'right'"
          :stage="stageSide === 'right' ? stageRequest : null"
          :displaying="stageSide === 'right'"
          :fullscreen="stageFullscreen"
          :transferred="transferredSide === 'right'"
          :displayed-clock="transferredSide === 'right' ? displayedClock : null"
          :editor="docEdit && docEdit.side === 'right' ? docEdit : null"
          :style="rightPaneStyle"
          @select="setActive('right')"
          @pointer-down="focusPanes"
          @activate="activateRow('right', false)"
          @fullscreen="openFullscreen('right')"
          @toggle-fullscreen="toggleDisplayFullscreen()"
          @step="stepShownPane"
          @stage-clock="displayedClock = $event"
          @stage-on="showStage('right')"
          @stage-off="leaveDisplay()"
          @context-menu="openPaneMenu('right', $event)"
          @commit="requestCommitFrom('right')"
          @change-host="openTargetPicker('pane', 'right')"
          @mounts="openMountMenu('right', $event)"
          @tile-scale-menu="openTileScaleMenu('right', $event)"
          @doc-link="followDocLink"
          @editor-close="closeDocEdit"
          @editor-change="onDocEditChange('right', $event)"
          @sheet-dirty="onSheetDirty"
          @sheet-saved="onSheetSaved"
        />
        <!-- The tab was opened on a host, so both panes are coming up on the one
             connection and their two titles would repeat the same step. While
             they do, this bar spans the whole pane row instead: one step label
             and one fill across both titles, drawn over them (the panes' own
             titles are underneath and covered). A pane re-pointed on its own is
             not this — that wait is drawn in that pane (`FilePanel`), which is
             where the gesture was made. It is `pointer-events-none` because the
             strip is not a control, and it leaves when the relay is up.
             `top-0 h-[29px]` covers the panes' 1px top border and the full 28px
             title, so nothing of the per-pane title peeks out at the seam. The
             divider between the panes is a flex item with `order: 1`, so the bar
             takes `order-last` and a rank above the divider's `z-30`; with an
             equal rank the divider painted over the bar and scratched a seam down
             its middle. -->
        <div
          v-if="connectPhase !== null"
          ref="connectHost"
          class="connect-title pointer-events-none absolute inset-x-0 top-0 z-40 order-last flex h-[29px] items-center border-b border-border-subtle bg-cursor-band px-3 text-ui-sm text-fg-bright"
        >
          <span class="min-w-0 flex-1 truncate">{{ connectPhase }}</span>
        </div>
        <!-- The shared connect's operations, one per line, each named when it
             starts: the ssh channel opening, the host's relay being checked, a
             stale one uploaded (with its size), it being started, then the home
             directory read. The bar above says how far; this says what is
             actually being done, so a slow upload is told apart from a slow
             handshake. It sits over the pane bodies, which have nothing to show
             yet, and leaves the moment both panes have their listing — the same
             time the bar does. `connectSteps` is empty unless both panes are
             coming up on the one connection, so a single pane's wait can never
             cover the pane that is not waiting: that log is drawn in its own
             pane. `pointer-events-none` because it is a record, not a control. -->
        <div
          v-if="connectSteps.length > 0"
          class="pointer-events-none absolute inset-x-0 bottom-0 top-[29px] z-40 order-last overflow-hidden bg-bg px-4 py-3"
        >
          <ConnectLog :steps="connectSteps" />
        </div>
      </main>

      <TerminalPane
        ref="terminalRef"
        data-help="terminal"
        :key="activeWorkspace.id"
        :shell="activeWorkspace.shell"
        :expanded="terminalExpanded"
        :cwd="terminalCwd"
        :disabled="archiveMode"
        @focused-change="setTerminalFocused"
      />

      <!-- The commander's command row, under the command line: the panes' own
           function keys written out as slots. It is chrome of the window rather
           than of a pane, so it stays while the tabs change, and it is away while
           the terminal has the room — there the panes' keys are the program's.
           It sits inside this wrapper (before the viewer) at no z-rank of its
           own, so a full-screen display, which is the pane row's `z-10`, still
           covers it. -->
      <KeyBar
        v-if="!terminalExpanded && keyBarLoaded"
        :shown="keyBarShown"
        @run="pressKeyBarEntry"
        @toggle="toggleKeyBar"
      />

      <FileViewer
        v-if="viewerPath !== null && viewerContent !== null"
        ref="viewerRef"
        data-help="viewer"
        :key="`${viewerMode}:${viewerPath}`"
        :path="viewerPath"
        :mode="viewerMode"
        :content="viewerContent"
        :base="viewerBase"
        @close="closeViewer"
      />
    </div>

    <PaneContextMenu
      v-if="paneMenu"
      ref="paneMenuRef"
      :title="paneMenu.target.name"
      :items="paneMenuItems"
      :x="paneMenu.x"
      :y="paneMenu.y"
      @choose="choosePaneMenuItem"
      @close="closePaneMenu"
    />

    <!-- The machine's filesystems, dropped down from a pane title's occupancy
         chip. The list is read when it opens — a disk fills between one look and
         the next — and a row is a place: picking one moves the asking pane there. -->
    <MountMenu
      v-if="mountMenu"
      ref="mountMenuRef"
      :anchor="mountMenu.anchor"
      :api="mountMenu.side === 'left' ? left.api : right.api"
      :path="mountMenu.path"
      :current="mountMenu.current"
      :focused="mountMenu.focused"
      @choose="chooseMount"
      @close="closeMountMenu(false)"
    />

    <!-- A thumbnail wall's tile sizes, dropped down from the magnifier beside
         the view switch. The list is the same ladder the keys walk, and a pick
         is a rung of it: the asking pane's wall animates to that size. -->
    <TileScaleMenu
      v-if="tileScaleMenu"
      ref="tileScaleMenuRef"
      :anchor="tileScaleMenu.anchor"
      :current="paneOf(tileScaleMenu.side).state.thumbStep"
      @choose="chooseTileScale"
      @close="closeTileScaleMenu(false)"
    />

    <!-- Find file (Alt+?): the commander's own dialog, asked of the active pane's
         folder. Starting a search closes it and puts the matches in that pane,
         which is the results panel from then on. -->
    <FindFile
      v-if="findOpen"
      :key="activeWorkspace.id"
      :start="activePanePath"
      @run="runFind"
      @cancel="closeFind"
    />

    <!-- The transfers in front, each its own dialog: a copy or move the user
         confirmed, showing how far it has got. Parking one (`Background`) swaps
         its card for the title-bar pill of the same `view-transition-name`, so
         the browser flies it up; clicking the pill brings it back. -->
    <TransferDialog
      v-for="task in foregroundTasks"
      :key="task.id"
      :task="task"
      @background="parkTransferDialog(task)"
      @stop="stopTransfer(task)"
      @dismiss="dismissTransfer(task)"
    />

    <!-- A collision the transfer in front has hit. It holds the copy where it is
         until answered, and it is drawn over the progress dialog — the one thing
         the darkened backdrop must not hide. -->
    <ConflictDialog
      v-for="task in conflictingTasks"
      :key="task.id"
      :task="task"
      @choose="chooseConflict(task, $event)"
    />

    <ConfirmTransfer
      v-if="copyJob"
      :entries="copyJob.entries"
      :destination="copyJob.destination"
      mode="copy"
      @confirm="confirmCopy"
      @cancel="cancelCopy"
    />

    <ConfirmTransfer
      v-if="moveJob"
      :entries="moveJob.entries"
      :destination="moveJob.destination"
      mode="move"
      @confirm="confirmMove"
      @cancel="cancelMove"
    />

    <ConfirmTransfer
      v-if="extractJob"
      :entries="extractJob.entries"
      :destination="extractJob.destination"
      mode="extract"
      @confirm="confirmExtract"
      @cancel="cancelExtract"
    />

    <CompressDialog
      v-if="compressJob"
      :entries="compressJob.entries"
      :dir="compressJob.dir"
      :name="compressJob.name"
      :format="compressJob.format"
      @confirm="confirmCompress"
      @cancel="cancelCompress"
    />

    <ConfirmMkdir
      v-if="mkdirOpen"
      @confirm="confirmMkdir"
      @cancel="cancelMkdir"
    />

    <SelectGroup
      v-if="selectGroup"
      :mode="selectGroup.mode"
      :mask="selectGroup.mask"
      :files-only="selectGroup.filesOnly"
      :case-sensitive="selectGroup.caseSensitive"
      @confirm="confirmSelectGroup"
      @cancel="cancelSelectGroup"
    />

    <ConfirmCommit
      v-if="commitJob"
      :root="commitJob.root"
      :branch="commitJob.branch"
      :detached="commitJob.detached"
      :upstream="commitJob.upstream"
      :count="commitJob.entries.length"
      :default-message="commitJob.defaultMessage"
      :conflicted="commitJob.conflicted"
      :running="commitRunning"
      :progress="commitProgress"
      :error="commitError"
      @confirm="confirmCommit"
      @cancel="cancelCommit"
    />

    <ConfirmDelete
      v-if="deleteTargets.length > 0"
      :entries="deleteTargets"
      :git="deleteInRepo"
      @confirm="confirmDelete"
      @cancel="cancelDelete"
    />

    <ConfirmDiscard
      v-if="discardOpen"
      :name="discardName"
      @confirm="confirmDiscard"
      @cancel="cancelDiscard"
    />

    <!-- F1: the live interface annotated, rather than a manual beside it. The
         whole surface fades rather than snapping in and out: the cards are read
         at once, and a veil that appears in an instant reads as a glitch. -->
    <Transition
      enter-active-class="transition-opacity duration-200 ease-out"
      enter-from-class="opacity-0"
      leave-active-class="pointer-events-none transition-opacity duration-200 ease-in"
      leave-to-class="opacity-0 help-offset"
    >
      <HelpOverlay v-if="helpOpen" :entries="helpEntries" @close="closeHelp" />
    </Transition>
  </div>
</template>
