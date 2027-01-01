<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import FilePanel from '@renderer/components/FilePanel.vue'
import MountMenu from '@renderer/components/MountMenu.vue'
import TerminalPane from '@renderer/components/TerminalPane.vue'
import ConfirmTransfer from '@renderer/components/ConfirmTransfer.vue'
import ConfirmMkdir from '@renderer/components/ConfirmMkdir.vue'
import ConfirmDelete from '@renderer/components/ConfirmDelete.vue'
import SelectGroup from '@renderer/components/SelectGroup.vue'
import TransferDialog from '@renderer/components/TransferDialog.vue'
import TransferPill from '@renderer/components/TransferPill.vue'
import ConflictDialog from '@renderer/components/ConflictDialog.vue'
import {
  useDirectory,
  type PaneController,
  type PaneEntry
} from '@renderer/composables/useDirectory'
import { toggleHideMode } from '@renderer/composables/useHideMode'
import { homeDir } from '@renderer/composables/useQuickCd'
import { createShell } from '@renderer/composables/useShell'
import { filterAccepts, filterHidesAnything } from '@shared/portal'
import { createTargetApi } from '@renderer/lib/targetApi'
import { targetApiKey } from '@renderer/lib/targetContext'
import { isMountMenuKey, type MountMenuRequest } from '@renderer/lib/mountMenu'
import { loadPaneState } from '@renderer/lib/paneState'
import { loadPreviewSupport } from '@renderer/lib/preview'
import {
  directoryChange,
  directoryChangeReason,
  resolveDirectoryTarget
} from '@renderer/lib/directoryChange'
import { expandDialogPath, parentDir } from '@renderer/lib/paths'
import { shellQuote } from '@renderer/lib/quote'
import { archiveDisplay, defaultExtractDir, isArchivePath, splitArchivePath } from '@shared/archive'
import { targetHostLabel } from '@shared/target'
import {
  TRANSFER_BACKGROUND_KEY,
  TRANSFER_CLOSE_KEY,
  TRANSFER_MEASURE_KEY
} from '@shared/transfer'
import { useTransfers, type TransferTask } from '@renderer/composables/useTransfers'
import { cycleGhostStyle } from '@renderer/composables/useTransferStyles'
import { withViewTransition } from '@renderer/lib/viewTransition'
import type { ConflictChoice, DirEntry } from '@shared/types'
import {
  PICKER_FILTER_KEY,
  PICKER_FILTER_LABEL,
  PICKER_NAME_KEY,
  PICKER_NAME_LABEL,
  PICKER_OPEN_KEY,
  PICKER_OPEN_LABEL,
  PICKER_SAVE_KEY,
  PICKER_SAVE_LABEL,
  filterExtension,
  filterMatchesQuery,
  withExtension,
  type PickerRequest
} from '@shared/portal'

/**
 * The file dialog another application asked for, as a window of its own: a dialog
 * header, one pane (the app's listing, marks, previews and all), its command
 * line under the pane, and a footer with the accept button.
 *
 * The pane is always this machine's. The asking app can only open a local file, so
 * a remote pane's path would be meaningless to it — the picker never offers one.
 *
 * What the keys mean is the one place the dialog differs from the browser: Enter
 * *answers* on a file rather than previewing it, and Escape cancels. Everything
 * else is the listing's own behaviour. A save is the one request the pane cannot
 * answer alone — its answer is a path that need not exist yet — so the footer
 * grows a name field, and the gesture is the pane's folder plus that name.
 */

const request = ref<PickerRequest | null>(null)

const target = {
  id: 'local',
  kind: 'local' as const,
  user: window.mc.targets.localUser,
  host: 'localhost'
}
const api = createTargetApi(target)
provide(targetApiKey, computed(() => api))

const pane: PaneController = useDirectory('left', {
  api,
  // The dialog never runs a file: Enter here is the answer, not the shell.
  run: async () => 'The file dialog does not run files'
})

/**
 * The dialog's bottom command line is the app's shell, the same collapsed
 * `TerminalPane` a workspace shows: the dialog is a pane, and the pane comes
 * with its command line. It is a local shell, like the pane itself, and its id
 * carries a per-window suffix because two dialogs can be open at once and pty
 * sessions are keyed by id across the app.
 */
const shell = createShell(
  `picker-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  api.pty
)
const terminalRef = ref<InstanceType<typeof TerminalPane> | null>(null)
const panelHost = ref<HTMLElement | null>(null)
const terminalExpanded = ref(false)
const terminalFocused = ref(false)
const archiveMode = computed(() => isArchivePath(pane.state.path))
const terminalCwd = computed(() => {
  const inside = splitArchivePath(pane.state.path)
  return inside ? parentDir(inside.archive) : pane.state.path
})

/**
 * Panel -> shell cwd sync, the workspace's own gesture: the pane's folder is
 * typed into the shell's prompt with its echo erased, and a `cd` at the command
 * line moves the dialog's pane to the folder the shell ended in. The erase and
 * history-forget spellings are `useWorkspace.ts`'s.
 */
const ERASE_ECHO = "printf '\\033[1A\\033[2K'"
const FORGET_LINE = '[ -n "$BASH_VERSION" ] && history -d "$HISTCMD" 2>/dev/null'
let pendingPush: string | null = null
let pendingTimer: number | null = null

function clearPendingPush(): void {
  pendingPush = null
  if (pendingTimer === null) return
  window.clearTimeout(pendingTimer)
  pendingTimer = null
}

function pushCwdToShell(): void {
  if (!shell.started.value || !shell.sync.value || !shell.idle.value) return
  if (shell.inputLine.value.length > 0) return
  if (pane.state.path === '') return
  const target = terminalCwd.value
  if (!target || target === shell.cwd.value || target === pendingPush) return
  pendingPush = target
  if (pendingTimer !== null) window.clearTimeout(pendingTimer)
  pendingTimer = window.setTimeout(clearPendingPush, 3000)
  shell.write(`cd ${shellQuote(target)} && ${ERASE_ECHO}; ${FORGET_LINE}\r`)
}

watch(
  [() => pane.state.path, shell.idle, shell.started, shell.inputLine, shell.sync],
  pushCwdToShell
)

watch(shell.cwd, (next) => {
  if (!next || pane.state.path === '') return
  if (pendingPush !== null) {
    if (next === pendingPush) clearPendingPush()
    return
  }
  if (isArchivePath(pane.state.path)) return
  if (next === pane.state.path) return
  void pane.navigateTo(next)
})

/**
 * A command typed at the command line is a change the user asked for: the
 * dialog's pane stays quiet while it runs, re-lists when it ends, and a
 * long-running command gets the whole pane area just as it does in a workspace.
 * A `cd` that did not take is reported in the pane's notice.
 */
const COMMAND_SETTLE_MS = 150
let commandPending = false
let commandSettleTimer: number | null = null
let pendingCommand: string | null = null
let pendingCwd: string | null = null
let raisedForCommand = false
let terminalTaken = false
let writingTerminal = false
let paneMuted = false

watch(
  terminalExpanded,
  () => {
    if (!writingTerminal) terminalTaken = true
  },
  { flush: 'sync' }
)

function raiseTerminalForCommand(): void {
  if (terminalExpanded.value) return
  writingTerminal = true
  raisedForCommand = true
  terminalExpanded.value = true
  writingTerminal = false
}

function lowerTerminalAfterCommand(): void {
  const ours = raisedForCommand && !terminalTaken
  raisedForCommand = false
  terminalTaken = false
  if (!ours) return
  writingTerminal = true
  terminalExpanded.value = false
  writingTerminal = false
}

function mutePaneForCommand(): void {
  if (paneMuted || pane.state.path !== shell.cwd.value) return
  paneMuted = true
  pane.beginSelfChange()
}

function unmutePaneAfterCommand(): void {
  if (!paneMuted) return
  paneMuted = false
  pane.endSelfChange()
}

async function reportFailedDirectoryChange(
  command: string | null,
  cwd: string | null
): Promise<void> {
  if (!command || !cwd) return
  if (shell.cwd.value !== cwd) return
  const change = directoryChange(command)
  if (!change || change.target === '') return
  const path = resolveDirectoryTarget(change.target, cwd, homeDir.value)
  if (!path) return
  const result = await api.fs.list(path)
  if (result.ok) return
  pane.state.error = `${change.name}: ${change.target}: ${directoryChangeReason(result.error)}`
}

function finishCommand(): void {
  if (!commandPending) return
  commandPending = false
  lowerTerminalAfterCommand()
  const command = pendingCommand
  const cwd = pendingCwd
  pendingCommand = null
  pendingCwd = null
  unmutePaneAfterCommand()
  const target = shell.cwd.value
  const refreshes: Promise<void>[] = []
  if (target && pane.state.path === target) refreshes.push(pane.refresh())
  void Promise.all(refreshes).then(() => reportFailedDirectoryChange(command, cwd))
}

function noteCommandSubmitted(): void {
  commandPending = true
  terminalTaken = false
  pendingCommand = shell.cwd.value ? shell.lastCommand.value : null
  pendingCwd = shell.cwd.value
  mutePaneForCommand()
  if (commandSettleTimer !== null) window.clearTimeout(commandSettleTimer)
  commandSettleTimer = window.setTimeout(() => {
    commandSettleTimer = null
    void settleCommand()
  }, COMMAND_SETTLE_MS)
}

async function settleCommand(): Promise<void> {
  if (!commandPending) return
  await shell.refreshState()
  if (!commandPending) return
  if (shell.idle.value) {
    finishCommand()
    return
  }
  if (!terminalTaken) raiseTerminalForCommand()
}

watch(shell.commandSeq, noteCommandSubmitted)
watch(shell.idle, (idleNow) => {
  if (idleNow) finishCommand()
})
watch(shell.started, (started) => {
  if (!started) finishCommand()
})

/**
 * The pane's view, for the same reason `App.vue` holds one: the switch between
 * the listing and the thumbnail wall is the pane's own gesture (it hides the
 * model wall's canvas and runs the change in a view transition), so it is asked
 * of the component rather than of the controller.
 */
const panel = ref<InstanceType<typeof FilePanel> | null>(null)

/**
 * The filesystems dropdown, dropped from the pane's occupancy chip. The menu is
 * one of the app's own surfaces — one component, one keyboard model — so the
 * dialog hosts the same `MountMenu` the workspace does, over its one local pane.
 * A click engages it and a second click puts it away; a hover only peeks, which
 * is the component's own distinction carried by `focused`.
 */
const mountMenu = ref<{
  anchor: MountMenuRequest['anchor']
  focused: boolean
} | null>(null)

/** The menu as a component, for the two questions the dialog has to ask it. */
const mountMenuRef = ref<InstanceType<typeof MountMenu> | null>(null)

function openMountMenu(request: MountMenuRequest): void {
  const open = mountMenu.value
  if (open !== null) {
    // A click while the menu is up escalates a peek, and a second engaged click
    // puts it away — the chip's own toggle, exactly as the workspace's does.
    if (!request.focus) return
    if (open.focused) {
      closeMountMenu()
      return
    }
    open.focused = true
    mountMenuRef.value?.focusPanel()
    return
  }
  mountMenu.value = { anchor: request.anchor, focused: request.focus }
}

function closeMountMenu(): void {
  mountMenu.value = null
}

/**
 * Ask for the filesystems menu from the keyboard — Alt+M, the chip's click
 * without a pointer, anchored to this pane's own chip. A pane whose chip is not
 * drawn (quick cd, where the meter would read a folder the list is not showing)
 * has no filesystem reading to drop a menu from, so the key does nothing.
 */
function requestMountMenu(): void {
  const anchor = panel.value?.mountAnchor() ?? null
  if (anchor === null) return
  openMountMenu({ anchor, focus: true })
}

/** A pick is a place: the pane goes there and the menu goes first. */
function chooseMount(mount: string): void {
  mountMenu.value = null
  void pane.navigateTo(mount)
}

const title = computed(() => request.value?.title ?? 'Open File')
const acceptLabel = computed(() => request.value?.acceptLabel ?? 'Open')

/**
 * The portal request's file-type filters, as the footer's selector offers
 * them: every filter the asking application named, plus "All files" so a file
 * whose name matches none of them can still be picked. An index into the
 * request's own `filters` is the answer's value, and -1 is the "All files"
 * choice — the portal's spelling of no selected filter.
 */
interface FilterOption {
  value: number
  label: string
}

const filterOptions = computed<FilterOption[]>(() => {
  const filters = request.value?.filters ?? []
  if (filters.length === 0) return []
  return [
    ...filters.map((filter, index) => ({
      value: index,
      label: filter.name === '' ? 'Files' : filter.name
    })),
    { value: -1, label: 'All files' }
  ]
})

const selectedFilter = ref(-1)

const currentFilterLabel = computed(
  () =>
    filterOptions.value.find((option) => option.value === selectedFilter.value)?.label ??
    'All files'
)

const filterHint = `The file type the dialog filters by and answers with (${PICKER_FILTER_LABEL})`

/**
 * The file-type list, as a popover of its own rather than a stock select: a
 * stock list is one long column and its type-ahead only jumps between options.
 * This one lays the formats in columns and narrows them incrementally as the
 * search field is typed into, with the grid navigable from the keyboard. The
 * trigger is the field in the dialog bar; the panel opens upward from it.
 */
const filterPanelOpen = ref(false)
const filterQuery = ref('')
const activeFilter = ref(0)
const filterColumns = ref(3)
const filterMaxHeight = ref(0)
const filterButton = ref<HTMLButtonElement | null>(null)
const filterPanel = ref<HTMLElement | null>(null)
const filterSearchInput = ref<HTMLInputElement | null>(null)
const filterList = ref<HTMLElement | null>(null)

const filteredFilterOptions = computed(() =>
  filterOptions.value.filter((option) => filterMatchesQuery(option.label, filterQuery.value))
)

watch(filterQuery, () => {
  activeFilter.value = 0
})

watch(activeFilter, async (index) => {
  if (!filterPanelOpen.value) return
  await nextTick()
  filterList.value
    ?.querySelector<HTMLElement>(`[data-filter-index="${index}"]`)
    ?.scrollIntoView({ block: 'nearest' })
})

/**
 * Open the file-type panel with its search focused. The search starts empty —
 * so the whole list is offered — and the keyboard starts on the current type.
 * A printable key pressed on the trigger opens it with that character already
 * typed, which keeps the pointer door and the keyboard's incremental search one
 * gesture.
 */
async function openFilterPanel(initialQuery = ''): Promise<void> {
  if (filterOptions.value.length === 0) return
  filterColumns.value = window.innerWidth >= 860 ? 3 : 2
  // The panel opens upward from the field, so its ceiling is the space the
  // window actually has above the trigger — not an arbitrary row cap that
  // would scroll a list the dialog could already show whole.
  const anchorTop = filterButton.value?.getBoundingClientRect().top ?? window.innerHeight
  filterMaxHeight.value = Math.max(160, Math.floor(anchorTop - 16))
  filterQuery.value = initialQuery
  const current = filteredFilterOptions.value.findIndex(
    (option) => option.value === selectedFilter.value
  )
  activeFilter.value = current >= 0 ? current : 0
  filterPanelOpen.value = true
  await nextTick()
  const input = filterSearchInput.value
  if (input === null) return
  input.focus()
  if (initialQuery === '') input.select()
}

function closeFilterPanel(refocus = true): void {
  if (!filterPanelOpen.value) return
  filterPanelOpen.value = false
  filterQuery.value = ''
  if (refocus) void nextTick(() => filterButton.value?.focus())
}

function toggleFilterPanel(): void {
  if (filterPanelOpen.value) closeFilterPanel()
  else void openFilterPanel()
}

/**
 * A click on the panel's background, its hint line or a scrollbar keeps the
 * incremental search focused rather than dropping the keyboard to the dialog
 * behind the still-open panel. A click on an option is its own gesture.
 */
function onFilterPanelClick(event: MouseEvent): void {
  const target = event.target
  if (target instanceof HTMLInputElement) return
  if (target instanceof Element && target.closest('button') !== null) return
  filterSearchInput.value?.focus()
}

function extensionForFilter(value: number): string | null {
  const wanted = request.value
  if (wanted === null || value < 0) return null
  const filter = wanted.filters[value]
  return filter === undefined ? null : filterExtension(filter)
}

/**
 * A save's filename follows the format picked: the extension its filter's glob
 * spells replaces the one the name already carries (or is appended when there
 * is none), and a filter without a simple suffix leaves the name as typed.
 */
function applyFilterExtension(value: number): void {
  if (!isSave.value) return
  const extension = extensionForFilter(value)
  if (extension === null) return
  const next = withExtension(saveName.value, extension)
  if (next === saveName.value) return
  saveName.value = next
  saveError.value = null
}

function chooseFilter(value: number): void {
  applyFilterExtension(value)
  selectedFilter.value = value
  closeFilterPanel()
}

/**
 * The open panel's own keys: arrows move through the grid by column or row,
 * Tab steps one option and wraps, Enter takes the active one and Escape puts the
 * panel away without leaving the dialog. Printable characters, Backspace and
 * Delete fall through to the search field, so typing narrows the list as it
 * goes. Alt+F comes back to the search when a pointer left it elsewhere.
 */
function onFilterPanelKey(event: KeyboardEvent): void {
  if (
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === PICKER_FILTER_KEY
  ) {
    event.preventDefault()
    filterSearchInput.value?.focus()
    filterSearchInput.value?.select()
    return
  }

  const options = filteredFilterOptions.value
  const count = options.length
  const columns = filterColumns.value
  const move = (delta: number): void => {
    if (count === 0) return
    activeFilter.value = Math.min(Math.max(activeFilter.value + delta, 0), count - 1)
  }

  switch (event.key) {
    case 'ArrowRight':
      event.preventDefault()
      move(1)
      break
    case 'ArrowLeft':
      event.preventDefault()
      move(-1)
      break
    case 'ArrowDown':
      event.preventDefault()
      move(columns)
      break
    case 'ArrowUp':
      event.preventDefault()
      move(-columns)
      break
    case 'Home':
      event.preventDefault()
      activeFilter.value = 0
      break
    case 'End':
      event.preventDefault()
      activeFilter.value = Math.max(0, count - 1)
      break
    case 'Enter': {
      event.preventDefault()
      const option = options[activeFilter.value]
      if (option) chooseFilter(option.value)
      break
    }
    case 'Escape':
      event.preventDefault()
      event.stopPropagation()
      closeFilterPanel()
      break
    case 'Tab':
      event.preventDefault()
      if (count > 0) {
        const delta = event.shiftKey ? -1 : 1
        activeFilter.value = (activeFilter.value + delta + count) % count
      }
      break
  }
}

function onFilterWindowResize(): void {
  if (filterPanelOpen.value) closeFilterPanel(false)
}

function onFilterWindowBlur(): void {
  if (filterPanelOpen.value) closeFilterPanel(false)
}

/**
 * A press anywhere outside the panel and its trigger puts the panel away and is
 * otherwise left to do what it would have done — a popover, as the app's menus
 * are, not a layer that eats the click.
 */
function onFilterPointerDown(event: PointerEvent): void {
  if (!filterPanelOpen.value) return
  const target = event.target
  if (!(target instanceof Node)) return
  if (filterPanel.value?.contains(target)) return
  if (target instanceof Element && target.closest('#picker-filter') !== null) return
  closeFilterPanel(false)
}

/**
 * Apply the selected portal filter to the pane's listing: a filter with globs
 * narrows the files to those the globs accept, while folders and ".." remain
 * walkable. A filter made only of MIME types (or "All files") hides nothing, as
 * the portal's own rule says.
 */
function applyFilterSelection(): void {
  const wanted = request.value
  if (wanted === null) return
  const filter = selectedFilter.value >= 0 ? wanted.filters[selectedFilter.value] : undefined
  if (filter === undefined || !filterHidesAnything(filter)) {
    pane.setRowFilter(null)
    return
  }
  pane.setRowFilter((row) => row.kind === 'directory' || filterAccepts(filter, row.name))
}

// Changing the type changes which rows are on screen, so a mark made under the
// old type must not linger unseen into an answer under the new one.
watch(selectedFilter, () => {
  applyFilterSelection()
  pane.clearSelection()
})

/**
 * A save dialog asks for a name as well as a place: the answer is a path that
 * usually does not exist yet, so the pane alone cannot make one. `save-files` is
 * the other kind of save — the application hands over the names and asks only
 * for the folder — so there is nothing to type there.
 */
const isSave = computed(() => request.value?.mode === 'save')
const isSaveFiles = computed(() => request.value?.mode === 'save-files')

const nameInput = ref<HTMLInputElement | null>(null)
/** What the user typed, or the name the asking application proposed. */
const saveName = ref('')

/**
 * The name field's hover text: what the field is, and the key that brings the
 * keyboard back to it. The keys are not drawn on the dialog as chips — a dialog
 * is not a menu, and two little key-caps beside the field and the accept button
 * took the eye from the answer — so the tooltip is where each control names its
 * own chord.
 */
const nameHint = `The name the file is saved under (${PICKER_NAME_LABEL})`

/** The accept button's hover text, naming the chord that answers the dialog. */
const acceptHint = computed(() => {
  if (request.value === null) return undefined
  if (isSave.value) return `Answers the save from wherever the keyboard is (${PICKER_SAVE_LABEL})`
  if (isSaveFiles.value) return `Answers the choice from wherever the keyboard is (${PICKER_OPEN_LABEL})`
  return `Answers the open from wherever the keyboard is (${PICKER_OPEN_LABEL})`
})

/**
 * Put the keyboard in the name field with its stem selected, so typing replaces
 * the filename but keeps the extension — the classic save and rename gesture. A
 * dotfile or extension-less name selects whole.
 */
function focusName(): void {
  const input = nameInput.value
  if (!input) return
  input.focus()
  const dot = input.value.lastIndexOf('.')
  if (dot > 0) input.setSelectionRange(0, dot)
  else input.select()
}
/** Why the name is not a file: a path separator, or the folder's own name. */
const nameError = computed(() => {
  if (!isSave.value) return null
  const name = saveName.value.trim()
  if (name === '' || isEntryName(name)) return null
  if (name === '.' || name === '..') return 'That names the folder itself'
  return 'A name cannot contain a path separator'
})
/** Why the name cannot be written: a folder already holds it. */
const saveError = ref<string | null>(null)

// A folder with that name blocks the save only where it is: walking to another
// folder may make the same name writable again.
watch(
  () => pane.state.path,
  () => {
    saveError.value = null
  }
)

const shownNameError = computed(() => nameError.value ?? saveError.value)

/** A name is one entry of the folder the pane shows, never a path. */
function isEntryName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\0/]/.test(name)
}

/** The path a name lands on in `dir`. POSIX: the picker's pane is this machine's. */
function childPath(dir: string, name: string): string {
  const base = dir.replace(/\/+$/, '')
  return base === '' ? `/${name}` : `${base}/${name}`
}

/** The names a `save-files` request asks to land in the chosen folder. */
const saveFileNames = computed(() => (request.value?.files ?? []).filter(isEntryName))

/** The path a save would write, or '' while the name is not a file's. */
const savePath = computed(() => {
  if (!isSave.value || nameError.value !== null) return ''
  const name = saveName.value.trim()
  return isEntryName(name) ? childPath(pane.state.path, name) : ''
})

/** What the footer says will be returned, so the gesture is never a guess. */
const pendingPath = computed(() => {
  const wanted = request.value
  if (wanted === null) return ''
  // Quick cd replaces the rows with bookmarks — places to go, not an entry to
  // answer with — so the dialog has nothing to offer while it is on.
  if (pane.state.quickCd) return ''
  // An archive's location is a NUL-joined string rather than a path on disk.
  if (pane.state.path.includes('\0')) return ''
  if (isSave.value) return savePath.value === '' ? pane.state.path : savePath.value
  if (isSaveFiles.value) {
    const count = saveFileNames.value.length
    if (count === 0) return pane.state.path
    return `${pane.state.path} · ${count === 1 ? '1 file' : `${count} files`}`
  }
  if (wanted.directory) return pane.state.path
  const marked = wanted.multiple ? [...pane.state.selected] : []
  if (marked.length > 1) return `${marked.length} items`
  if (marked.length === 1) return marked[0] ?? ''
  const current = pane.current()
  // The `..` row is the parent folder and a folder is not a file to open: with
  // either under the cursor the dialog has nothing to answer yet, which is what
  // the disabled button says.
  if (current === undefined || current.isParent || current.kind === 'directory') return ''
  return current.path
})

/**
 * The footer's whole story, for its tooltip: a `save-files` folder is worth a
 * line per name, since the names are the application's and cannot be read off
 * the pane.
 */
const pendingHint = computed(() => {
  if (request.value === null || !isSaveFiles.value) return pendingPath.value
  return [pane.state.path, ...saveFileNames.value].join('\n')
})

const canAccept = computed(() => {
  if (request.value === null || pane.state.loading) return false
  if (isSave.value) {
    return savePath.value !== '' && !pane.state.path.includes('\0') && saveError.value === null
  }
  if (isSaveFiles.value) {
    return pendingPath.value !== '' && saveFileNames.value.length > 0
  }
  return pendingPath.value !== ''
})

/**
 * The paths the answer carries. An archive's location is a NUL-joined string
 * rather than a path on disk, so it can never be the answer: a file inside an
 * archive is not a file the asking application could open.
 */
function pathsToReturn(): string[] {
  const wanted = request.value
  if (wanted === null || pane.state.path.includes('\0')) return []
  const real = (path: string): boolean => !path.includes('\0')

  if (isSave.value) return [savePath.value].filter(real)

  if (isSaveFiles.value) {
    return saveFileNames.value.map((name) => childPath(pane.state.path, name)).filter(real)
  }

  if (wanted.directory) return [pane.state.path].filter(real)

  const marked = wanted.multiple ? [...pane.state.selected] : []
  if (marked.length > 0) return marked.filter(real)

  const current = pane.current()
  if (current === undefined || current.isParent || current.kind === 'directory') return []
  return [current.path]
}

function answer(paths: string[]): void {
  const wanted = request.value
  const filter =
    wanted !== null && wanted.filters.length > 0 ? selectedFilter.value : -1
  // A plain object, not a reactive proxy: the bridge refuses to clone one.
  void window.mc.portal.answer({ paths, choices: {}, filter })
}

/** A file already at a path, as the listing's own reader sees it. */
async function existingEntry(path: string): Promise<DirEntry | null> {
  try {
    const found = await window.mc.fs.statEntries([path])
    if (!found.ok) return null
    return found.data.find((entry) => entry.path === path) ?? null
  } catch {
    // A read that failed cannot vouch for a file being there, and refusing the
    // save over it would be worse than letting the writing app have its path.
    return null
  }
}

/**
 * The name a save would replace, held while the question is up. A save answers a
 * path the asking application then writes, so the dialog is the only place the
 * overwrite can be asked about.
 */
const overwrite = ref<string | null>(null)
const overwriteCancel = ref<HTMLButtonElement | null>(null)
const overwriteConfirm = ref<HTMLButtonElement | null>(null)

watch(overwrite, async (target) => {
  await nextTick()
  if (target === null) {
    // Back to the field the question came from, its filename still selected, so
    // the next keystroke replaces the name that was taken.
    focusName()
    return
  }
  // Replacing a file is the deliberate choice, so Cancel starts focused.
  overwriteCancel.value?.focus()
})

async function accept(): Promise<void> {
  if (!canAccept.value) return
  const paths = pathsToReturn()
  if (paths.length === 0) return
  if (isSave.value) {
    const target = paths[0]
    if (target === undefined) return
    const found = await existingEntry(target)
    if (found?.kind === 'directory') {
      saveError.value = 'A folder already has that name'
      focusName()
      return
    }
    if (found !== null) {
      overwrite.value = target
      return
    }
  }
  answer(paths)
}

/** The overwrite question's answer: the path is handed over as it was asked for. */
function confirmOverwrite(): void {
  const target = overwrite.value
  if (target === null) return
  overwrite.value = null
  answer([target])
}

/** The name the question is about, without the folder it sits in. */
const overwriteName = computed(() => {
  const target = overwrite.value
  if (target === null) return ''
  return target.slice(target.lastIndexOf('/') + 1)
})

/** Left/Up and Right/Down move between the question's buttons, as every dialog's do. */
function onOverwriteKey(event: KeyboardEvent): void {
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowUp':
      event.preventDefault()
      overwriteCancel.value?.focus()
      break
    case 'ArrowRight':
    case 'ArrowDown':
      event.preventDefault()
      overwriteConfirm.value?.focus()
      break
  }
}

function cancel(): void {
  void window.mc.portal.cancel()
}

/**
 * The dialog's own file operations: the same dialogs and transfer machinery the
 * workspace's panes use, over its one local pane. A save dialog puts the keyboard
 * in its name field, so closing a question returns it there rather than to the
 * command line; otherwise the command line is the pane's default focus.
 */
function restoreAfterDialog(): void {
  if (isSave.value) focusName()
  else focusPanes()
}

const mkdirOpen = ref(false)

const selectGroup = ref<{
  pane: PaneController
  mode: 'select' | 'unselect'
  mask: string
  filesOnly: boolean
  caseSensitive: boolean
} | null>(null)

const selectGroupMemory = { mask: '*', filesOnly: true, caseSensitive: true }

const copyJob = ref<{ entries: PaneEntry[]; source: string; destination: string } | null>(null)
const moveJob = ref<{ entries: PaneEntry[]; source: string; destination: string } | null>(null)
const extractJob = ref<{
  entries: PaneEntry[]
  archive: string
  inner: string
  names: string[]
  source: string
  destination: string
} | null>(null)
const deleteTargets = ref<PaneEntry[]>([])
const deleteInRepo = ref(false)

const dialogOpen = computed(
  () =>
    mkdirOpen.value ||
    selectGroup.value !== null ||
    deleteTargets.value.length > 0 ||
    copyJob.value !== null ||
    moveJob.value !== null ||
    extractJob.value !== null
)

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

function chooseConflict(task: TransferTask, choice: ConflictChoice): void {
  answerTransferConflict(task, choice)
}

function pillElements(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-transfer-pill]'))
}

function focusPillAt(index: number): boolean {
  const pills = pillElements()
  if (pills.length === 0) return false
  const target = index < 0 ? pills[pills.length - 1] : pills[Math.min(index, pills.length - 1)]
  target?.focus()
  return true
}

function stepPillFocus(delta: number): void {
  const pills = pillElements()
  if (pills.length === 0) return
  const current = pills.findIndex((pill) => pill === document.activeElement)
  const from = current < 0 ? 0 : current
  pills[(from + delta + pills.length) % pills.length]?.focus()
}

function requestMkdir(): void {
  if (!pane.state.path) return
  if (pane.state.find !== null) {
    pane.state.error = 'Leave the find results to create a directory'
    return
  }
  if (pane.state.commit !== null) {
    pane.state.error = 'Leave the commit list to create a directory'
    return
  }
  mkdirOpen.value = true
}

function cancelMkdir(): void {
  mkdirOpen.value = false
  restoreAfterDialog()
}

async function confirmMkdir(name: string): Promise<void> {
  mkdirOpen.value = false
  pane.beginSelfChange()
  try {
    await pane.createDirectory(name)
  } finally {
    pane.endSelfChange()
  }
  restoreAfterDialog()
}

function requestDelete(): void {
  if (pane.refuseDeleted('marks')) return
  const targets = pane.deletionTargets()
  if (targets.length === 0) return
  deleteInRepo.value = pane.state.git !== null
  deleteTargets.value = targets
}

function cancelDelete(): void {
  deleteTargets.value = []
  restoreAfterDialog()
}

async function confirmDelete(): Promise<void> {
  const targets = deleteTargets.value
  deleteTargets.value = []
  if (targets.length === 0) return

  const task = createTransfer({
    mode: 'delete',
    entries: targets,
    source: pane.state.path,
    destination: '',
    cancellable: true,
    sourceHost: targetHostLabel(api.target)
  })

  try {
    const outcome = await pane.deleteEntries(task.id)
    const status = outcome.ok ? 'done' : task.stopRequested ? 'cancelled' : 'error'
    finishTransfer(task, status, pane.state.error, outcome.failed, outcome.skipped)
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  }
  if (foregroundTasks.value.length === 0) restoreAfterDialog()
}

function requestCopy(): void {
  if (pane.refuseDeleted('marks')) return
  const targets = pane.selectionTargets()
  if (targets.length === 0) return
  copyJob.value = { entries: targets, source: pane.state.path, destination: pane.state.path }
}

function cancelCopy(): void {
  copyJob.value = null
  restoreAfterDialog()
}

async function confirmCopy(destination: string): Promise<void> {
  const job = copyJob.value
  copyJob.value = null
  if (job === null) return

  const resolvedDestination = await expandDialogPath(destination, api)
  const task = createTransfer({
    mode: 'copy',
    entries: job.entries,
    source: job.source,
    destination: resolvedDestination,
    cancellable: true,
    sourceHost: targetHostLabel(api.target),
    destHost: targetHostLabel(api.target)
  })

  pane.beginSelfChange()
  try {
    const outcome = await pane.copyEntries(resolvedDestination, task.id)
    if (outcome.destination) task.resolvedDestination = outcome.destination
    const status = outcome.ok ? 'done' : task.stopRequested ? 'cancelled' : 'error'
    finishTransfer(task, status, pane.state.error, outcome.failed, outcome.skipped)
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  } finally {
    pane.endSelfChange()
  }
  if (foregroundTasks.value.length === 0) restoreAfterDialog()
}

function requestMove(): void {
  if (pane.refuseDeleted('marks')) return
  const targets = pane.selectionTargets()
  if (targets.length === 0) return
  moveJob.value = { entries: targets, source: pane.state.path, destination: pane.state.path }
}

function cancelMove(): void {
  moveJob.value = null
  restoreAfterDialog()
}

async function confirmMove(destination: string): Promise<void> {
  const job = moveJob.value
  moveJob.value = null
  if (job === null) return

  const resolvedDestination = await expandDialogPath(destination, api)
  const task = createTransfer({
    mode: 'move',
    entries: job.entries,
    source: job.source,
    destination: resolvedDestination,
    cancellable: true,
    sourceHost: targetHostLabel(api.target),
    destHost: targetHostLabel(api.target)
  })

  pane.beginSelfChange()
  try {
    const outcome = await pane.moveEntries(resolvedDestination, task.id)
    if (outcome.destination) task.resolvedDestination = outcome.destination
    const status = outcome.ok ? 'done' : task.stopRequested ? 'cancelled' : 'error'
    finishTransfer(task, status, pane.state.error, outcome.failed, outcome.skipped)
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  } finally {
    pane.endSelfChange()
  }
  if (foregroundTasks.value.length === 0) restoreAfterDialog()
}

/**
 * F5 inside an archive extracts rather than copies: there is no second pane to
 * copy into, so the destination starts at the archive's own name without its
 * extension, beside it, exactly as `Extract all…` does in the workspace.
 */
function requestExtract(): void {
  const location = splitArchivePath(pane.state.path)
  if (location === null) return
  const targets = pane.selectionTargets()
  if (targets.length === 0) return
  const names = targets
    .map((target) => splitArchivePath(target.path)?.inner ?? '')
    .filter((name) => name !== '')
  if (names.length === 0) return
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
    destination: defaultExtractDir(location.archive)
  }
}

function cancelExtract(): void {
  extractJob.value = null
  restoreAfterDialog()
}

async function confirmExtract(destination: string): Promise<void> {
  const job = extractJob.value
  extractJob.value = null
  if (job === null) return

  const destinationPath = await expandDialogPath(destination, api)
  const names = [...job.names]
  const task = createTransfer({
    mode: 'extract',
    entries: job.entries,
    source: job.source,
    destination: destinationPath,
    cancellable: true,
    sourceHost: targetHostLabel(api.target),
    destHost: targetHostLabel(api.target)
  })

  pane.beginSelfChange()
  try {
    const outcome = await pane.api.fs.extract(
      task.id,
      job.archive,
      job.inner,
      names,
      destinationPath
    )
    task.resolvedDestination = outcome.ok ? outcome.data.destination : destinationPath
    const touched = new Set([task.resolvedDestination, parentDir(task.resolvedDestination)])
    if (touched.has(pane.state.path)) await pane.refresh()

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
    for (const row of job.entries) pane.setSelected(row.path, false)
    finishTransfer(
      task,
      'done',
      pane.state.error,
      outcome.data.failed.length,
      outcome.data.skipped ?? 0
    )
  } catch (error) {
    finishTransfer(task, 'error', String(error))
  } finally {
    pane.endSelfChange()
  }
  if (foregroundTasks.value.length === 0) restoreAfterDialog()
}

function requestSelectGroup(mode: 'select' | 'unselect'): void {
  if (pane.state.quickCd) return
  selectGroup.value = { pane, mode, ...selectGroupMemory }
}

function cancelSelectGroup(): void {
  selectGroup.value = null
  restoreAfterDialog()
}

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
  restoreAfterDialog()
}

/** Enter, or a double-click: descend into a folder, answer with a file. */
function activateRow(): void {
  const current = pane.current()
  if (current === undefined) return
  if (current.isParent) {
    void pane.goUp()
    return
  }
  if (current.kind === 'directory') {
    void pane.navigateTo(current.path)
    return
  }
  // A save dialog's answer is a path that need not exist yet, so a row cannot be
  // it: the row names the file to be written — an overwrite is one gesture away,
  // and still a question — and the name field stays the source of the answer.
  if (isSave.value) {
    saveName.value = current.name
    saveError.value = null
    focusName()
    return
  }
  void accept()
}

/**
 * Claim a key for the dialog. `preventDefault` alone is not enough once the
 * command line is focused: xterm listens in the capture phase on its own
 * textarea and does not consult `defaultPrevented`, so without stopping
 * propagation a navigation key would also reach the shell.
 */
function consume(event: KeyboardEvent): void {
  event.preventDefault()
  event.stopPropagation()
}

function toggleTerminal(): void {
  if (terminalExpanded.value) {
    collapseTerminal()
    return
  }
  terminalExpanded.value = true
}

function collapseTerminal(): void {
  terminalExpanded.value = false
  void nextTick(() => terminalRef.value?.focusTerminal())
}

/**
 * Collapsed, the strip is the command line and holds focus so typing reaches the
 * shell. Expanded, it is the terminal and the pane gives way to it.
 */
function focusPanes(): void {
  if (overwrite.value !== null || filterPanelOpen.value) return
  if (mountMenu.value?.focused) return
  if (dialogOpen.value || foregroundTasks.value.length > 0 || conflictingTasks.value.length > 0) {
    return
  }
  if (terminalExpanded.value || archiveMode.value) {
    panelHost.value?.focus()
    return
  }
  terminalRef.value?.focusTerminal()
}

function focusIsUnclaimed(): boolean {
  const active = document.activeElement
  if (!active || active === document.body) return true
  return active === panelHost.value && !terminalExpanded.value
}

/** A real text field owns its keys — but xterm's own textarea is the command line. */
function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('.xterm') !== null) return false
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  )
}

/**
 * The command line is the dialog's default focus target, but a click on non-
 * focusable chrome can drop focus to `<body>`, and the window manager's
 * activation click does the same. Put it back wherever nothing else legitimately
 * claims it, as `App.vue` does.
 */
function restoreFocus(): void {
  if (overwrite.value !== null || filterPanelOpen.value) return
  if (mountMenu.value !== null) return
  if (dialogOpen.value || foregroundTasks.value.length > 0 || conflictingTasks.value.length > 0) {
    return
  }
  if (document.activeElement instanceof HTMLButtonElement) return
  if (isTextInputTarget(document.activeElement)) return
  if (!focusIsUnclaimed()) return
  focusPanes()
}

function onFocusDrop(): void {
  window.setTimeout(restoreFocus, 0)
}

/**
 * Whether the command line holds something typed, read from the terminal as
 * well as the model so a readline-recalled or completed line counts. A disabled
 * terminal inside an archive holds nothing that the keys could act on.
 */
function shellHasInput(): boolean {
  if (archiveMode.value) return false
  return shell.inputLine.value.length > 0 || (terminalRef.value?.lineHasContent() ?? false)
}

/**
 * The pane's own gestures that are not the cursor: `Alt+S` opens the incremental
 * search (its input takes the keyboard, and typing filters the rows) and closes
 * it again, `Alt+T` switches between the listing and the thumbnail wall, `Alt+C`
 * puts the quick cd bookmarks in the pane's rows, `Alt+.` toggles the app-wide
 * hide mode, `Alt+O` answers an open or choose-folder dialog, and `Alt+M` drops
 * the filesystems from the occupancy chip. They are mc's keys for the same
 * things — Search, ChangeListingFormat, ShowHidden and the panel list — plus the
 * app's own mounts menu and the accept chord. While the command line is
 * collapsed these are the pane's; an expanded terminal owns its own Alt chords.
 */
function onAltKey(event: KeyboardEvent): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  if (event.code === 'KeyT') {
    consume(event)
    panel.value?.toggleView()
    return true
  }
  if (event.code === 'KeyS') {
    consume(event)
    if (pane.state.searchActive) {
      pane.closeSearch()
      focusPanes()
    } else pane.openSearch()
    return true
  }
  if (event.code === 'KeyC') {
    consume(event)
    pane.toggleQuickCd()
    if (!pane.state.quickCd) focusPanes()
    return true
  }
  if (event.code === 'Period' || event.key === '.') {
    consume(event)
    void toggleHideMode()
    return true
  }
  if (event.code === PICKER_OPEN_KEY && !isSave.value) {
    consume(event)
    void accept()
    return true
  }
  if (event.code === 'KeyM') {
    consume(event)
    requestMountMenu()
    return true
  }
  if (event.code === PICKER_FILTER_KEY) {
    if (filterOptions.value.length === 0) return false
    consume(event)
    void openFilterPanel()
    return true
  }
  return false
}

/**
 * The wall's zoom, on the panes' own ladder and only where there is a wall to
 * size: `Ctrl+=`, `Ctrl+-` and `Ctrl+0`. In the listing the keys are left alone,
 * exactly as the browser leaves them.
 */
function onTileZoomKey(event: KeyboardEvent): boolean {
  if (!event.ctrlKey || event.altKey || event.metaKey) return false
  if (pane.state.viewMode !== 'thumbnails') return false
  // The character, not the physical key: `=` is Shift+7 on the Hungarian layout,
  // where `event.code` would never say `Equal`.
  const key = event.key
  if (key !== '=' && key !== '+' && key !== '-' && key !== '0') return false
  consume(event)
  if (key === '0') pane.resetTileScale()
  else if (key === '-') pane.stepTileScale(-1)
  else pane.stepTileScale(1)
  return true
}

/**
 * The file-operation family: F5 copy, F6 move, Shift+F6 rename, F7 mkdir, F8
 * delete, and Shift+F4 relink. The dialog has no second pane, so F5/F6 open the
 * same destination question a workspace shows, its field starting at this pane's
 * folder for the user to edit; F5 inside an archive extracts it. Nothing here
 * fires while the quick cd bookmarks are the pane's rows — those are not files.
 */
function onFileOperationKey(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false

  // F3 descends into a directory or `..` as it does in a workspace pane, where
  // View falls back to Enter for a folder. The dialog has no viewer, so a file
  // row has no F3 meaning — the key is still claimed so the browser's find-next
  // does not run, and quick cd's bookmarks descend like any other folder.
  if (event.key === 'F3') {
    const entry = pane.current()
    consume(event)
    if (entry && (entry.isParent || entry.kind === 'directory')) activateRow()
    return true
  }

  if (pane.state.quickCd) return false

  switch (event.key) {
    case 'F4':
      if (!event.shiftKey) return false
      consume(event)
      pane.beginRelink()
      return true
    case 'F5':
      consume(event)
      if (archiveMode.value) requestExtract()
      else requestCopy()
      return true
    case 'F6':
      consume(event)
      if (event.shiftKey) pane.beginRename()
      else requestMove()
      return true
    case 'F7':
      consume(event)
      requestMkdir()
      return true
    case 'F8':
      consume(event)
      requestDelete()
      return true
    default:
      return false
  }
}

/**
 * The listing's keys, minus the shell's. Commander has no Backspace-to-parent
 * gesture — the `..` row is the way up — so Backspace keeps whatever text field
 * the pane put it in, exactly as it does in the browser. Escape leaves the
 * search first and the dialog second, as it leaves a filter before the listing.
 */
function onKey(event: KeyboardEvent): void {
  // The overwrite question is in front: its own buttons hold Enter and the
  // arrows, and nothing behind it may move.
  if (overwrite.value !== null) {
    if (event.key === 'Escape') {
      consume(event)
      overwrite.value = null
    }
    return
  }

  // A collision is the dialog in front: Escape cancels the transfer it holds,
  // and every other key belongs to the conflict's own buttons.
  const conflicts = conflictingTasks.value
  if (conflicts.length > 0) {
    if (event.key === TRANSFER_CLOSE_KEY) {
      consume(event)
      const first = conflicts[0]
      if (first) answerTransferConflict(first, 'cancel')
    }
    return
  }

  // A transfer running in front: Escape dismisses a finished one, stops a
  // cancellable running one, or parks the one that cannot be stopped; Ctrl+B
  // parks it in the header as a pill. A finished one is dismissed by Ctrl+B.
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
    if (
      event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      event.code === TRANSFER_BACKGROUND_KEY
    ) {
      consume(event)
      if (last) {
        if (last.status === 'running') parkTransferDialog(last)
        else dismissTransfer(last)
      }
      return
    }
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

  // The app's own modal dialogs hold the keyboard while up: Escape cancels the
  // one in front, and every other key is its field's or its buttons'.
  if (dialogOpen.value) {
    if (event.key === 'Escape') {
      consume(event)
      if (mkdirOpen.value) cancelMkdir()
      else if (selectGroup.value !== null) cancelSelectGroup()
      else if (deleteTargets.value.length > 0) cancelDelete()
      else if (moveJob.value !== null) cancelMove()
      else if (extractJob.value !== null) cancelExtract()
      else cancelCopy()
    }
    return
  }

  // The open file-type panel is the whole of the keyboard while it is up: its
  // own handler moves through the grid, takes a search keystroke and closes it,
  // and nothing behind it — the pane, the dialog's other chords — may move.
  if (filterPanelOpen.value) return

  // The filesystems dropdown holds the keyboard only when it was engaged — a
  // click or Alt+M. A hover peek opens under the pointer without taking the
  // keyboard from the listing, so only Escape (its dismissal) is claimed there.
  const mounts = mountMenu.value
  if (mounts !== null) {
    if (event.key === 'Escape') {
      consume(event)
      closeMountMenu()
      return
    }
    // Alt+M again is the chip clicked a second time: an engaged menu goes.
    if (mounts.focused && isMountMenuKey(event)) {
      consume(event)
      closeMountMenu()
      return
    }
    if (mounts.focused) {
      if (!mountMenuRef.value?.ownsKey(event.target)) consume(event)
      return
    }
  }

  // A transfer pill in the header holds the keyboard while it is focused:
  // Ctrl+B jumps to it, the arrows move between pills, Enter/Space click it and
  // Escape comes back to the pane.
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
      restoreAfterDialog()
      return
    }
    return
  }

  // An in-place rename or relink hands the keyboard to its input: printable
  // characters, Backspace and the arrows edit it, and Enter/Escape are the
  // input's to commit or cancel.
  if (pane.state.renaming !== null || pane.state.relinking !== null) return

  // Ctrl+O turns the command line into the full terminal and back, as it does
  // in a workspace. It is app chrome, claimed above the expanded terminal so it
  // can always close it.
  if (
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    event.key.toLowerCase() === 'o'
  ) {
    consume(event)
    toggleTerminal()
    return
  }

  // Expanded and focused means the terminal owns the keyboard outright: its
  // programs want the pane's Alt chords too, and the pane has no room to be
  // seen in. What is claimed above this line is app chrome.
  if (terminalExpanded.value && terminalFocused.value) return

  // Ctrl+B jumps to the background-transfer pills in the header, as it does in
  // the workspace's title bar.
  if (
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    event.code === TRANSFER_BACKGROUND_KEY
  ) {
    if (focusPillAt(0)) consume(event)
    return
  }

  // The accept button's own chord: from anywhere in a save dialog `Ctrl+S`
  // answers it — in the name field, on the listing, or with a footer button
  // focused. Enter is the field's answer alone, and names a row from the listing.
  if (
    isSave.value &&
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    event.code === PICKER_SAVE_KEY
  ) {
    consume(event)
    void accept()
    return
  }

  // The name field's own door: `Alt+N` puts the keyboard back in it, the
  // filename part selected, from the listing or a footer button as readily as
  // from typing — so `Down` out of the field is not a one-way trip.
  if (
    isSave.value &&
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === PICKER_NAME_KEY
  ) {
    consume(event)
    focusName()
    return
  }

  // The file-operation keys are the dialog's too, claimed before the name
  // field's own text handling so F7 makes a folder while a save is being named.
  if (onFileOperationKey(event)) return

  // The dialog-wide chords are claimed before the name field's text handling,
  // exactly as the app claims them before an input: a save dialog opens with the
  // keyboard in the field, so these would otherwise be swallowed there until the
  // user left it. `Alt+S` moves the keyboard into the search box itself.
  if (onAltKey(event)) return
  if (onTileZoomKey(event)) return

  // The name field is a text field: the arrows, Home, End, Backspace and typing
  // are its own, and the dialog keeps three keys. Enter answers, Escape cancels,
  // and Down leaves the field for the listing, as it does in a save dialog.
  const field = nameInput.value
  if (field !== null && document.activeElement === field) {
    if (event.key === 'Enter') {
      consume(event)
      void accept()
    } else if (event.key === 'Escape') {
      consume(event)
      cancel()
    } else if (
      event.key === 'ArrowDown' &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      consume(event)
      field.blur()
      void nextTick(() => focusPanes())
    }
    return
  }

  // The file-type trigger opens its panel on Down/Up, and a printable key typed
  // on it opens the panel with that first character already in the search —
  // incrementally searchable straight from the field. Enter/Space are the
  // button's own click and fall through to it.
  if (filterButton.value !== null && document.activeElement === filterButton.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      consume(event)
      void openFilterPanel()
      return
    }
    if (
      event.key.length === 1 &&
      event.key !== ' ' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      consume(event)
      void openFilterPanel(event.key)
      return
    }
  }

  // A focused button's Enter and Space are its own — Tab reaches the footer's
  // buttons — rather than activating the row behind it.
  if (
    document.activeElement instanceof HTMLButtonElement &&
    (event.key === 'Enter' || event.key === ' ')
  ) {
    return
  }

  if (event.ctrlKey || event.metaKey || event.altKey) return
  // A typed command line owns the editing and submission keys; the terminal is
  // left to handle them as it would in a workspace. A search box is a text field
  // of its own and does not hand its keys to the shell.
  const hasInput = shellHasInput() && !isTextInputTarget(event.target)
  if (
    hasInput &&
    (event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'PageDown' ||
      event.key === 'PageUp' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === 'Enter')
  ) {
    return
  }

  // The wall is a grid: up and down are a row, which is what `cellsPerRow` holds,
  // and left and right are a cell.
  const wall = pane.state.viewMode === 'thumbnails'
  const row = wall ? Math.max(1, pane.state.cellsPerRow) : 1
  switch (event.key) {
    case 'ArrowDown':
      consume(event)
      pane.moveCursor(row)
      return
    case 'ArrowUp':
      consume(event)
      pane.moveCursor(-row)
      return
    case 'ArrowLeft':
    case 'ArrowRight':
      // Sideways is a cell in the wall. The listing has no clip of its own to
      // scrub here, and while a search is open the arrows edit its field.
      if (!wall || pane.state.searchActive) return
      consume(event)
      pane.moveCursor(event.key === 'ArrowLeft' ? -1 : 1)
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
    case 'Insert':
      consume(event)
      pane.toggleSelection()
      return
    case '+':
    case '-': {
      if (pane.state.searchActive || hasInput) return
      consume(event)
      if (!event.repeat) requestSelectGroup(event.key === '+' ? 'select' : 'unselect')
      return
    }
    case '*': {
      if (pane.state.searchActive || hasInput) return
      consume(event)
      if (!event.repeat) pane.toggleSelectAll()
      return
    }
    case 'Enter':
      consume(event)
      activateRow()
      return
    case 'Escape':
      consume(event)
      if (hasInput) {
        shell.clearInputLine()
        return
      }
      // The modes leave before the dialog does: quick cd is the pane's own list
      // (with its filter), and the search is the filter over the rows drawn.
      if (pane.state.quickCd) {
        pane.toggleQuickCd()
        focusPanes()
      } else if (pane.state.searchActive) {
        pane.closeSearch()
        focusPanes()
      } else if (terminalExpanded.value) {
        collapseTerminal()
      } else cancel()
      return
    default:
      return
  }
}

let stopTransferProgress: (() => void) | null = null
let stopTransferMeasure: (() => void) | null = null
let stopTransferConflict: (() => void) | null = null

onMounted(async () => {
  window.addEventListener('keydown', onKey, true)
  document.addEventListener('pointerdown', onFilterPointerDown)
  window.addEventListener('resize', onFilterWindowResize)
  window.addEventListener('blur', onFilterWindowBlur)
  window.addEventListener('focus', restoreFocus)
  document.addEventListener('focusout', onFocusDrop)
  stopTransferProgress = window.mc.fs.onTransferProgress(applyTransferProgress)
  stopTransferMeasure = window.mc.fs.onMeasureProgress(applyTransferMeasure)
  stopTransferConflict = window.mc.fs.onTransferConflict(applyTransferConflict)
  const asked = await window.mc.portal.current()
  if (asked === null) {
    // A window not opened for a request has nothing to answer; closing it is
    // what its close button would do anyway.
    cancel()
    return
  }
  request.value = asked
  document.title = asked.title
  // The portal names the filter to start on; when it names none, the first one
  // is the default, as it is in the platform dialogs. With no filters there is
  // no selector and no filter to answer with.
  selectedFilter.value =
    asked.filters.length > 0 ? (asked.currentFilter >= 0 ? asked.currentFilter : 0) : -1
  applyFilterSelection()
  // A save dialog starts on the name it was asked to propose, its extension
  // matching the selected format when that format's filter names one.
  const proposed = asked.mode === 'save' ? asked.currentName : ''
  const initialExtension = extensionForFilter(selectedFilter.value)
  saveName.value =
    asked.mode === 'save' && initialExtension !== null
      ? withExtension(proposed, initialExtension)
      : proposed
  await nextTick()
  if (asked.mode === 'save') {
    focusName()
  }
  // The dialog's pane is the app's own listing, so it is built on the app's own
  // remembered state: the hide mode (what a folder's `.mchide` list is applied
  // with) and the quick cd bookmarks. `App.vue` asks the same state the same way
  // before it starts its panes; a picker that skipped it was a pane with neither.
  await loadPaneState()
  // What a row can show in the footer — a PDF page, a CAD model, a clip Chromium
  // cannot decode — is the machine's own answer, the same one the app's panes ask
  // for; each lands in its ref, so a preview re-derives itself when it arrives.
  loadPreviewSupport()
  await pane.init()
  if (asked.currentFolder !== null) await pane.navigateTo(asked.currentFolder)
  // A save that proposes a name puts the cursor on the entry it would land on, so
  // an existing file — the one a Replace question is about — is in view (and in
  // the preview) before the name is confirmed.
  if (asked.mode === 'save' && asked.currentName !== '') {
    const index = pane.state.entries.findIndex((row) => row.name === asked.currentName)
    if (index >= 0) pane.moveTo(index)
  }
  if (asked.mode !== 'save') focusPanes()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
  document.removeEventListener('pointerdown', onFilterPointerDown)
  window.removeEventListener('resize', onFilterWindowResize)
  window.removeEventListener('blur', onFilterWindowBlur)
  window.removeEventListener('focus', restoreFocus)
  document.removeEventListener('focusout', onFocusDrop)
  if (pendingTimer !== null) window.clearTimeout(pendingTimer)
  if (commandSettleTimer !== null) window.clearTimeout(commandSettleTimer)
  stopTransferProgress?.()
  stopTransferMeasure?.()
  stopTransferConflict?.()
  shell.dispose()
})
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden bg-bg text-fg select-none">
    <header
      class="drag-region flex h-8 shrink-0 items-center gap-2 border-b border-border bg-surface px-3"
    >
      <span class="min-w-0 flex-1 truncate text-ui-sm text-fg-dim">{{ title }}</span>
      <div v-if="backgroundTasks.length > 0" class="no-drag flex items-center gap-1">
        <TransferPill
          v-for="task in backgroundTasks"
          :key="task.id"
          :task="task"
          @restore="restoreTransferDialog(task)"
        />
      </div>
      <button
        type="button"
        class="no-drag flex h-6 w-6 shrink-0 items-center justify-center rounded text-fg-dim hover:bg-hover hover:text-fg"
        title="Cancel (Esc)"
        @click="cancel"
      >
        <svg
          viewBox="0 0 24 24"
          class="h-3.5 w-3.5"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </header>

    <main
      ref="panelHost"
      tabindex="-1"
      class="relative isolate z-10 flex min-h-0 shrink basis-0 overflow-hidden outline-none transition-[flex-grow] duration-150 ease-out"
      :class="terminalExpanded ? 'grow-0' : 'grow'"
    >
      <FilePanel
        ref="panel"
        :controller="pane"
        :tab-target="target"
        active
        @activate="activateRow"
        @mounts="openMountMenu"
        @pointer-down="focusPanes"
      />
    </main>

    <!-- A save answers a path that need not exist yet, so the pane alone cannot
         name it: the field is the answer's other half, under the listing it lands
         in. `save-files` asks only for the folder, and the application's names
         ride in the footer instead. -->
    <div
      v-if="isSave"
      class="flex h-11 shrink-0 items-center gap-2 border-t border-border bg-surface px-3"
    >
      <label
        for="picker-name"
        class="flex shrink-0 items-center text-ui-sm text-fg-dim"
        :title="nameHint"
      >
        Name
      </label>
      <input
        id="picker-name"
        ref="nameInput"
        v-model="saveName"
        type="text"
        class="min-w-0 flex-1 rounded border bg-bg-alt px-2 py-1 font-mono text-ui text-fg outline-none"
        :class="shownNameError ? 'border-danger' : 'border-border focus:border-accent-strong'"
        spellcheck="false"
        autocomplete="off"
        :title="nameHint"
        @input="saveError = null"
      />
      <span
        v-if="shownNameError"
        class="max-w-[45%] shrink-0 truncate text-ui-sm text-danger"
        :title="shownNameError"
      >
        {{ shownNameError }}
      </span>
    </div>

    <!-- The asking application's file-type filters. Choosing one narrows the
         listing to its globs (folders stay walkable) and rides back on the
         answer as the portal's current_filter, which is how a save dialog
         knows which format to write. "All files" is always offered so a file
         matching no filter can still be picked. The field opens a multi-column
         panel of formats with its own incremental search, above the bar so it
         has the pane's room to lay them out. -->
    <div
      v-if="filterOptions.length > 0"
      class="relative flex h-10 shrink-0 items-center gap-2 border-t border-border bg-surface px-3"
    >
      <label
        for="picker-filter"
        class="shrink-0 text-ui-sm text-fg-dim"
        :title="filterHint"
      >
        File type
      </label>
      <div class="relative min-w-0 flex-1">
        <button
          id="picker-filter"
          ref="filterButton"
          type="button"
          class="flex w-full min-w-0 items-center justify-between gap-2 rounded border border-border bg-bg-alt px-2 py-1 text-left text-ui text-fg outline-none hover:bg-hover focus:border-accent-strong"
          :title="filterHint"
          aria-haspopup="listbox"
          :aria-expanded="filterPanelOpen"
          @click="toggleFilterPanel"
        >
          <span class="min-w-0 truncate">{{ currentFilterLabel }}</span>
          <svg
            viewBox="0 0 24 24"
            class="h-3 w-3 shrink-0 text-fg-dim transition-transform"
            :class="filterPanelOpen ? 'rotate-180' : ''"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>

        <div
          v-if="filterPanelOpen"
          ref="filterPanel"
          class="absolute bottom-full left-0 right-0 z-40 mb-2 flex flex-col overflow-hidden rounded-md border border-border bg-surface shadow-xl"
          :style="{ maxHeight: `${filterMaxHeight}px` }"
          @keydown="onFilterPanelKey"
          @click="onFilterPanelClick"
          @pointerdown.stop
          @contextmenu.prevent
        >
          <div class="shrink-0 border-b border-border p-2">
            <input
              ref="filterSearchInput"
              v-model="filterQuery"
              type="text"
              class="w-full rounded border border-border bg-bg-alt px-2 py-1 text-ui text-fg outline-none focus:border-accent-strong"
              placeholder="Search file types"
              spellcheck="false"
              autocomplete="off"
              aria-label="Search file types"
            />
          </div>
          <div ref="filterList" role="listbox" class="min-h-0 flex-1 overflow-y-auto p-1">
            <p
              v-if="filteredFilterOptions.length === 0"
              class="px-2 py-1.5 text-ui-sm text-fg-dim"
            >
              No matching file types
            </p>
            <div
              v-else
              class="grid gap-0.5"
              :style="{ gridTemplateColumns: `repeat(${filterColumns}, minmax(0, 1fr))` }"
            >
              <button
                v-for="(option, index) in filteredFilterOptions"
                :key="option.value"
                type="button"
                role="option"
                :aria-selected="option.value === selectedFilter"
                :data-filter-index="index"
                class="flex h-7 min-w-0 items-center justify-between gap-1 rounded px-2 text-left text-ui-sm"
                :class="
                  index === activeFilter
                    ? 'bg-accent/25 text-fg-bright'
                    : option.value === selectedFilter
                      ? 'text-fg-bright hover:bg-hover'
                      : 'text-fg hover:bg-hover'
                "
                @mouseenter="activeFilter = index"
                @click="chooseFilter(option.value)"
              >
                <span class="min-w-0 truncate">{{ option.label }}</span>
                <svg
                  v-if="option.value === selectedFilter"
                  viewBox="0 0 24 24"
                  class="h-3 w-3 shrink-0"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="m5 12.5 4.5 4.5L19 7" />
                </svg>
              </button>
            </div>
          </div>
          <div
            class="flex shrink-0 items-center justify-between gap-2 border-t border-border px-2.5 py-1 text-2xs text-fg-dim"
          >
            <span>Type to search · Arrows move · Enter choose</span>
            <kbd
              class="rounded border border-border bg-bg-alt px-1 py-0.5 font-mono text-2xs leading-none"
            >
              Esc
            </kbd>
          </div>
        </div>
      </div>
    </div>



    <!-- The command line under the dialog: the same real shell the workspace
         collapses to one row, synced with the pane's folder. Ctrl+O expands it
         for a running program, and the footer's fields stay below it. -->
    <TerminalPane
      ref="terminalRef"
      :shell="shell"
      :expanded="terminalExpanded"
      :cwd="terminalCwd"
      :disabled="archiveMode"
      @focused-change="terminalFocused = $event"
    />

    <footer
      class="flex h-12 shrink-0 items-center gap-2 border-t border-border bg-surface px-3"
    >
      <span class="min-w-0 flex-1 truncate text-ui-sm text-fg-dim" :title="pendingHint">
        {{ pendingPath }}
      </span>
      <button
        type="button"
        class="rounded border border-border bg-surface px-3 py-1 text-ui text-fg hover:bg-hover"
        @click="cancel"
      >
        Cancel
      </button>
      <button
        type="button"
        class="flex items-center rounded border border-accent-strong bg-accent-strong px-3 py-1 text-ui text-white hover:bg-accent-strong/85 disabled:border-border disabled:bg-surface disabled:text-fg-dim"
        :disabled="!canAccept"
        :title="acceptHint"
        @click="accept"
      >
        {{ acceptLabel }}
      </button>
    </footer>

    <!-- The occupancy chip's dropdown, as the workspace's own: the same menus
         component, hanging from the chip's box over this one local pane. A pick
         is a place, so it moves the pane there. -->
    <MountMenu
      v-if="mountMenu"
      ref="mountMenuRef"
      :anchor="mountMenu.anchor"
      :api="api"
      :path="pane.state.path"
      :current="pane.state.disk?.mount ?? null"
      :focused="mountMenu.focused"
      @choose="chooseMount"
      @close="closeMountMenu"
    />

    <!-- A save writes over what is there; the question belongs to the dialog
         that named the path, since the portal hands it on without asking. -->
    <div
      v-if="overwrite !== null"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6"
      @mousedown.self="overwrite = null"
      @keydown="onOverwriteKey"
    >
      <div
        class="flex w-full max-w-md flex-col overflow-hidden rounded-md border border-border bg-surface shadow-xl"
        role="alertdialog"
        aria-modal="true"
      >
        <div class="flex items-center gap-2 border-b border-border-subtle px-4 py-3">
          <svg
            viewBox="0 0 24 24"
            class="h-4 w-4 shrink-0 text-danger"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M12 3 2 20h20L12 3z" />
            <path d="M12 9v5M12 17h.01" />
          </svg>
          <span class="min-w-0 flex-1 truncate text-ui-lg text-fg-bright" :title="overwrite">
            Replace "{{ overwriteName }}"?
          </span>
        </div>

        <div class="flex flex-col gap-2 px-4 py-3">
          <p class="text-ui-sm text-fg-dim">
            A file with this name is already there. Saving will replace it.
          </p>
        </div>

        <div class="flex justify-end gap-2 border-t border-border-subtle px-4 py-3">
          <button
            ref="overwriteCancel"
            type="button"
            class="rounded border border-border bg-surface px-3 py-1 text-ui text-fg hover:bg-hover focus:border-accent-strong focus:bg-accent-strong focus:text-white"
            @click="overwrite = null"
          >
            Cancel
          </button>
          <button
            ref="overwriteConfirm"
            type="button"
            class="rounded border border-danger bg-danger/15 px-3 py-1 text-ui text-danger hover:bg-danger/25 focus:border-danger focus:bg-danger focus:text-white focus:outline-2 focus:outline-danger"
            @click="confirmOverwrite"
          >
            Replace
          </button>
        </div>
      </div>
    </div>

    <TransferDialog
      v-for="task in foregroundTasks"
      :key="task.id"
      :task="task"
      @background="parkTransferDialog(task)"
      @stop="stopTransfer(task)"
      @dismiss="dismissTransfer(task)"
    />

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

    <ConfirmDelete
      v-if="deleteTargets.length > 0"
      :entries="deleteTargets"
      :git="deleteInRepo"
      @confirm="confirmDelete"
      @cancel="cancelDelete"
    />
  </div>
</template>
