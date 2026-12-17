<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import FilePanel from '@renderer/components/FilePanel.vue'
import MountMenu from '@renderer/components/MountMenu.vue'
import { useDirectory, type PaneController } from '@renderer/composables/useDirectory'
import { createTargetApi } from '@renderer/lib/targetApi'
import { targetApiKey } from '@renderer/lib/targetContext'
import { isMountMenuKey, type MountMenuRequest } from '@renderer/lib/mountMenu'
import { loadPaneState } from '@renderer/lib/paneState'
import { loadPreviewSupport } from '@renderer/lib/preview'
import type { DirEntry } from '@shared/types'
import {
  PICKER_NAME_KEY,
  PICKER_NAME_LABEL,
  PICKER_SAVE_KEY,
  PICKER_SAVE_LABEL,
  type PickerRequest
} from '@shared/portal'

/**
 * The file dialog another application asked for, as a window of its own: a dialog
 * header, one pane (the app's listing, marks, previews and all), and a footer
 * with the accept button.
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

/** The accept button's hover text, for the save whose answer the chord makes. */
const acceptHint = computed(() =>
  isSave.value ? `Answers the save from wherever the keyboard is (${PICKER_SAVE_LABEL})` : undefined
)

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
  // A plain object, not a reactive proxy: the bridge refuses to clone one.
  void window.mc.portal.answer({ paths, choices: {}, filter: -1 })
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
 * The pane's own gestures that are not the cursor: `Alt+S` opens the incremental
 * search (its input takes the keyboard, and typing filters the rows) and closes
 * it again, `Alt+T` switches between the listing and the thumbnail wall, `Alt+C`
 * puts the quick cd bookmarks in the pane's rows, and `Alt+M` drops the
 * filesystems from the occupancy chip. They are mc's keys for the same things —
 * Search, ChangeListingFormat, and the panel list — plus the app's own mounts
 * menu, and no shell is behind them here to want them first, as readline does in
 * the browser.
 */
function onAltKey(event: KeyboardEvent): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  if (event.code === 'KeyT') {
    event.preventDefault()
    panel.value?.toggleView()
    return true
  }
  if (event.code === 'KeyS') {
    event.preventDefault()
    if (pane.state.searchActive) pane.closeSearch()
    else pane.openSearch()
    return true
  }
  if (event.code === 'KeyC') {
    event.preventDefault()
    pane.toggleQuickCd()
    return true
  }
  if (event.code === 'KeyM') {
    event.preventDefault()
    requestMountMenu()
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
  event.preventDefault()
  if (key === '0') pane.resetTileScale()
  else if (key === '-') pane.stepTileScale(-1)
  else pane.stepTileScale(1)
  return true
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
      event.preventDefault()
      overwrite.value = null
    }
    return
  }

  // The filesystems dropdown holds the keyboard only when it was engaged — a
  // click or Alt+M. A hover peek opens under the pointer without taking the
  // keyboard from the listing, so only Escape (its dismissal) is claimed there.
  const mounts = mountMenu.value
  if (mounts !== null) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMountMenu()
      return
    }
    // Alt+M again is the chip clicked a second time: an engaged menu goes.
    if (mounts.focused && isMountMenuKey(event)) {
      event.preventDefault()
      event.stopPropagation()
      closeMountMenu()
      return
    }
    if (mounts.focused) {
      if (!mountMenuRef.value?.ownsKey(event.target)) {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }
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
    event.preventDefault()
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
    event.preventDefault()
    focusName()
    return
  }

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
      event.preventDefault()
      void accept()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      cancel()
    } else if (
      event.key === 'ArrowDown' &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault()
      field.blur()
    }
    return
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
  // The wall is a grid: up and down are a row, which is what `cellsPerRow` holds,
  // and left and right are a cell.
  const wall = pane.state.viewMode === 'thumbnails'
  const row = wall ? Math.max(1, pane.state.cellsPerRow) : 1
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      pane.moveCursor(row)
      return
    case 'ArrowUp':
      event.preventDefault()
      pane.moveCursor(-row)
      return
    case 'ArrowLeft':
    case 'ArrowRight':
      // Sideways is a cell in the wall. The listing has no clip of its own to
      // scrub here, and while a search is open the arrows edit its field.
      if (!wall || pane.state.searchActive) return
      event.preventDefault()
      pane.moveCursor(event.key === 'ArrowLeft' ? -1 : 1)
      return
    case 'PageDown':
      event.preventDefault()
      pane.movePage(1)
      return
    case 'PageUp':
      event.preventDefault()
      pane.movePage(-1)
      return
    case 'Home':
      event.preventDefault()
      pane.moveTo(0)
      return
    case 'End':
      event.preventDefault()
      pane.moveTo(pane.state.entries.length - 1)
      return
    case 'Enter':
      event.preventDefault()
      activateRow()
      return
    case 'Escape':
      event.preventDefault()
      // The modes leave before the dialog does: quick cd is the pane's own list
      // (with its filter), and the search is the filter over the rows drawn.
      if (pane.state.quickCd) pane.toggleQuickCd()
      else if (pane.state.searchActive) pane.closeSearch()
      else cancel()
      return
    default:
      return
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onKey, true)
  const asked = await window.mc.portal.current()
  if (asked === null) {
    // A window not opened for a request has nothing to answer; closing it is
    // what its close button would do anyway.
    cancel()
    return
  }
  request.value = asked
  document.title = asked.title
  // A save dialog starts on the name it was asked to propose, in the field: the
  // name is the gesture's first half, and its filename part is selected so typing
  // replaces the stem and keeps the extension, as the pane's rename does.
  saveName.value = asked.mode === 'save' ? asked.currentName : ''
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
    const index = pane.state.allRows.findIndex((row) => row.name === asked.currentName)
    if (index >= 0) pane.moveTo(index)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
})
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden bg-bg text-fg select-none">
    <header
      class="drag-region flex h-8 shrink-0 items-center gap-2 border-b border-border bg-surface px-3"
    >
      <span class="min-w-0 flex-1 truncate text-ui-sm text-fg-dim">{{ title }}</span>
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

    <main class="flex min-h-0 flex-1">
      <FilePanel
        ref="panel"
        :controller="pane"
        :tab-target="target"
        active
        @activate="activateRow"
        @mounts="openMountMenu"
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
  </div>
</template>
