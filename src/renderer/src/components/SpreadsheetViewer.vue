<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { injectTargetApi } from '@renderer/lib/targetContext'
import { isArchivePath } from '@shared/archive'
import {
  appendSheetColumn,
  appendSheetRow,
  cellValue,
  columnName,
  commitSheet,
  deleteSheetColumns,
  deleteSheetRows,
  formatTsvRange,
  parseSheet,
  serializeSheet,
  setCellValue,
  sheetDelimiterFor,
  sheetDimensions,
  type SheetDocument
} from '@shared/sheet'
import type { TargetApi } from '@renderer/lib/targetApi'

/**
 * A CSV or TSV file shown as a spreadsheet in the preview pane. The grid is the
 * editor itself: cells are selected and navigated like a spreadsheet, typing
 * edits the active cell, and Ctrl+S saves the document through the pane's own
 * target (local or remote). The parser keeps untouched fields byte-for-byte, so
 * editing one cell does not normalize the rest of the file.
 */
const props = defineProps<{
  /** The file's path: an archive location (with NUL) is shown read-only. */
  path: string
  text: string
  /** Whether main stopped at the 8 MiB read ceiling, which refuses editing. */
  truncated?: boolean
  /** Whether the grid should take the keyboard as soon as it is visible (F4). */
  autofocus?: boolean
  /** The asking pane's API: the display may be on another host. */
  api?: TargetApi
}>()

const emit = defineEmits<{
  (event: 'ready'): void
  (event: 'error'): void
  (event: 'dirty', dirty: boolean): void
  (event: 'saved'): void
}>()

const injectedApi = injectTargetApi()
const api = computed(() => props.api ?? injectedApi)
const name = computed(() => props.path.split(/[\\/]/).pop() ?? props.path)
const editable = computed(() => !props.truncated && !isArchivePath(props.path))

let sheet: SheetDocument = parseSheet(props.text, sheetDelimiterFor(name.value, props.text))
let savedText = props.text
let disposed = false
let savedTimer: number | null = null

const rev = ref(0)
const undoRev = ref(0)
const dirty = ref(false)
const saving = ref(false)
const saved = ref(false)
const saveError = ref<string | null>(null)

const gridEl = ref<HTMLElement | null>(null)
const editorInput = ref<HTMLInputElement | null>(null)

/**
 * The cell input lives inside two `v-for`s, where a plain template ref would be
 * collected into an array instead of the one element. A function ref keeps the
 * single active input, which is what `startEdit` focuses.
 */
function setEditorInput(el: unknown): void {
  editorInput.value = el instanceof HTMLInputElement ? el : null
}

const cursor = ref<{ row: number; col: number }>({ row: 0, col: 0 })
const anchor = ref<{ row: number; col: number } | null>(null)
const editing = ref(false)
const editValue = ref('')
let editInitial = false

const rows = computed(() => {
  void rev.value
  return sheetDimensions(sheet).rows
})
const cols = computed(() => {
  void rev.value
  return sheetDimensions(sheet).cols
})
const columnIndexes = computed(() => Array.from({ length: cols.value }, (_, i) => i))

const bounds = computed(() => {
  const a = anchor.value
  const c = cursor.value
  if (a === null) {
    return { r1: c.row, r2: c.row, c1: c.col, c2: c.col }
  }
  return {
    r1: Math.min(a.row, c.row),
    r2: Math.max(a.row, c.row),
    c1: Math.min(a.col, c.col),
    c2: Math.max(a.col, c.col)
  }
})

function inSelection(row: number, col: number): boolean {
  const b = bounds.value
  return row >= b.r1 && row <= b.r2 && col >= b.c1 && col <= b.c2
}

function columnSelected(col: number): boolean {
  const b = bounds.value
  return col >= b.c1 && col <= b.c2
}

function rowSelected(row: number): boolean {
  const b = bounds.value
  return row >= b.r1 && row <= b.r2
}

function cellText(row: number, col: number): string {
  void rev.value
  return cellValue(sheet, row, col)
}

function cellDirty(row: number, col: number): boolean {
  void rev.value
  return sheet.rows[row]?.cells[col]?.dirty === true
}

// ---- grid geometry and row windowing ---------------------------------------

const ROW_HEADER_WIDTH = 46
const ROW_HEIGHT = 24
const HEADER_HEIGHT = 26
const OVERSCAN = 8

/** A column gets just enough room for its widest value, kept readable at both ends. */
const MIN_COL_WIDTH = 56
const MAX_COL_WIDTH = 420
/** Cell padding plus its right hairline: the room a value needs beyond its glyphs. */
const CELL_CHROME = 16

let measureContext: CanvasRenderingContext2D | null = null
const measuredText = new Map<string, number>()

function textWidth(text: string): number {
  if (text === '') return 0
  const cached = measuredText.get(text)
  if (cached !== undefined) return cached
  if (measureContext === null) {
    const canvas = document.createElement('canvas')
    measureContext = canvas.getContext('2d')
    if (measureContext !== null) {
      const family =
        getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim() ||
        'sans-serif'
      measureContext.font = `12px ${family}`
    }
  }
  let width = 0
  if (measureContext === null) {
    width = text.length * 7
  } else {
    const expanded = text.replaceAll('\t', '    ')
    for (const line of expanded.split(/\r?\n/)) {
      width = Math.max(width, measureContext.measureText(line).width)
    }
  }
  if (measuredText.size < 4096) measuredText.set(text, width)
  return width
}

const columnWidths = computed<number[]>(() => {
  void rev.value
  const count = cols.value
  const widths = new Array<number>(count).fill(MIN_COL_WIDTH)
  for (const row of sheet.rows) {
    for (let col = 0; col < row.cells.length; col += 1) {
      const value = row.cells[col]?.value ?? ''
      if (value === '') continue
      const needed = Math.min(MAX_COL_WIDTH, Math.ceil(textWidth(value)) + CELL_CHROME)
      if (needed > (widths[col] ?? MIN_COL_WIDTH)) widths[col] = needed
    }
  }
  return widths
})

/** Every column's left edge inside the table, with the last entry the table's width. */
const columnOffsets = computed<number[]>(() => {
  const offsets = [ROW_HEADER_WIDTH]
  let x = ROW_HEADER_WIDTH
  for (const width of columnWidths.value) {
    x += width
    offsets.push(x)
  }
  return offsets
})

const scrollTop = ref(0)
const viewportHeight = ref(400)

const visibleStart = computed(() => {
  const bodyTop = Math.max(0, scrollTop.value - HEADER_HEIGHT)
  return Math.max(0, Math.floor(bodyTop / ROW_HEIGHT) - OVERSCAN)
})
const visibleEnd = computed(() => {
  const bodyTop = Math.max(0, scrollTop.value - HEADER_HEIGHT)
  const shown = Math.ceil((bodyTop + viewportHeight.value) / ROW_HEIGHT) + OVERSCAN
  return Math.min(rows.value, Math.max(visibleStart.value + 1, shown))
})
const visibleRows = computed(() => {
  const out: number[] = []
  for (let r = visibleStart.value; r < visibleEnd.value; r += 1) out.push(r)
  return out
})
const topSpacer = computed(() => visibleStart.value * ROW_HEIGHT)
const bottomSpacer = computed(() => Math.max(0, rows.value - visibleEnd.value) * ROW_HEIGHT)
const tableWidth = computed(() => {
  const offsets = columnOffsets.value
  return `${offsets[offsets.length - 1] ?? ROW_HEADER_WIDTH}px`
})

function measure(): void {
  const el = gridEl.value
  if (el === null) return
  viewportHeight.value = el.clientHeight
  scrollTop.value = el.scrollTop
}

function clampCursor(): void {
  const d = sheetDimensions(sheet)
  cursor.value = {
    row: Math.min(Math.max(cursor.value.row, 0), d.rows - 1),
    col: Math.min(Math.max(cursor.value.col, 0), d.cols - 1)
  }
  if (anchor.value !== null) {
    anchor.value = {
      row: Math.min(Math.max(anchor.value.row, 0), d.rows - 1),
      col: Math.min(Math.max(anchor.value.col, 0), d.cols - 1)
    }
  }
}

function revealCursor(): void {
  const el = gridEl.value
  if (el === null) return
  const top = HEADER_HEIGHT + cursor.value.row * ROW_HEIGHT
  const bottom = top + ROW_HEIGHT
  if (top < el.scrollTop + HEADER_HEIGHT) {
    el.scrollTop = Math.max(0, top - HEADER_HEIGHT)
  } else if (bottom > el.scrollTop + el.clientHeight) {
    el.scrollTop = Math.max(0, bottom - el.clientHeight)
  }
  const offsets = columnOffsets.value
  const left = offsets[cursor.value.col] ?? ROW_HEADER_WIDTH
  const right = offsets[cursor.value.col + 1] ?? left
  if (left < el.scrollLeft + ROW_HEADER_WIDTH) {
    el.scrollLeft = Math.max(0, left - ROW_HEADER_WIDTH)
  } else if (right > el.scrollLeft + el.clientWidth) {
    el.scrollLeft = Math.max(0, right - el.clientWidth)
  }
}

function onGridScroll(): void {
  const el = gridEl.value
  if (el === null) return
  scrollTop.value = el.scrollTop
  if (editing.value) commitEdit(0, 0, false)
}

// ---- dirty state and history ----------------------------------------------

function bump(): void {
  rev.value += 1
}

function setDirty(next: boolean): void {
  if (dirty.value === next) return
  dirty.value = next
  emit('dirty', next)
}

function refreshDirty(): void {
  setDirty(editable.value && serializeSheet(sheet) !== savedText)
}

interface Snapshot {
  text: string
  cursor: { row: number; col: number }
  anchor: { row: number; col: number } | null
}

const undoStack: Snapshot[] = []
const redoStack: Snapshot[] = []
let undoChars = 0
const UNDO_LIMIT = 100
const UNDO_CHAR_LIMIT = 4_000_000

const canUndo = computed(() => {
  void undoRev.value
  return undoStack.length > 0
})
const canRedo = computed(() => {
  void undoRev.value
  return redoStack.length > 0
})

function snapshot(): Snapshot {
  return {
    text: serializeSheet(sheet),
    cursor: { ...cursor.value },
    anchor: anchor.value === null ? null : { ...anchor.value }
  }
}

function pushUndo(): void {
  const snap = snapshot()
  undoStack.push(snap)
  undoChars += snap.text.length
  while (
    undoStack.length > UNDO_LIMIT ||
    (undoChars > UNDO_CHAR_LIMIT && undoStack.length > 1)
  ) {
    const dropped = undoStack.shift()
    if (dropped !== undefined) undoChars -= dropped.text.length
  }
  redoStack.length = 0
  undoRev.value += 1
}

function restoreSnapshot(snap: Snapshot): void {
  const delimiter = sheet.delimiter
  sheet = parseSheet(snap.text, delimiter)
  editing.value = false
  editValue.value = ''
  cursor.value = { ...snap.cursor }
  anchor.value = snap.anchor === null ? null : { ...snap.anchor }
  clampCursor()
  bump()
  refreshDirty()
  void nextTick(revealCursor)
}

function undo(): void {
  if (editing.value) return
  const snap = undoStack.pop()
  if (snap === undefined) return
  undoChars -= snap.text.length
  redoStack.push(snapshot())
  restoreSnapshot(snap)
  undoRev.value += 1
  focusGrid()
}

function redo(): void {
  if (editing.value) return
  const snap = redoStack.pop()
  if (snap === undefined) return
  undoStack.push(snapshot())
  undoRev.value += 1
  restoreSnapshot(snap)
  undoRev.value += 1
  focusGrid()
}

// ---- editing ---------------------------------------------------------------

function focusGrid(): void {
  if (editing.value) editorInput.value?.focus()
  else gridEl.value?.focus({ preventScroll: true })
}

function startEdit(initial?: string): void {
  if (!editable.value || editing.value) return
  editValue.value = initial ?? cellText(cursor.value.row, cursor.value.col)
  editInitial = initial !== undefined
  editing.value = true
  void nextTick(() => {
    const input = editorInput.value
    if (input === null) return
    input.focus()
    if (editInitial) input.setSelectionRange(input.value.length, input.value.length)
    else input.select()
  })
}

function onEditInput(event: Event): void {
  if (event.target instanceof HTMLInputElement) editValue.value = event.target.value
}

function onEditBlur(): void {
  if (editing.value) commitEdit(0, 0, false)
}

function commitEdit(moveRow = 0, moveCol = 0, refocus = true): void {
  if (!editing.value) return
  const pos = cursor.value
  const value = editValue.value
  editing.value = false
  editValue.value = ''
  if (editable.value && cellText(pos.row, pos.col) !== value) {
    pushUndo()
    if (setCellValue(sheet, pos.row, pos.col, value)) {
      bump()
      refreshDirty()
    }
  }
  if (moveRow !== 0 || moveCol !== 0) moveCursor(pos.row + moveRow, pos.col + moveCol, false)
  if (refocus) focusGrid()
  void nextTick(revealCursor)
}

function onEditKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    commitEdit(event.shiftKey ? -1 : 1, 0)
    return
  }
}

/** Escape from a cell editor cancels that one edit, not the whole display. */
function cancelCellEdit(): boolean {
  if (!editing.value) return false
  editing.value = false
  editValue.value = ''
  void nextTick(() => focusGrid())
  return true
}

async function save(): Promise<void> {
  if (!editable.value || saving.value) return
  if (editing.value) commitEdit(0, 0, false)
  if (!dirty.value) {
    focusGrid()
    return
  }
  saving.value = true
  saveError.value = null
  const text = serializeSheet(sheet)
  const result = await api.value.fs.write(props.path, text)
  if (disposed) return
  saving.value = false
  if (!result.ok) {
    saveError.value = `${result.error.code}: ${result.error.message}`
    focusGrid()
    return
  }
  savedText = text
  commitSheet(sheet)
  bump()
  setDirty(false)
  saved.value = true
  if (savedTimer !== null) window.clearTimeout(savedTimer)
  savedTimer = window.setTimeout(() => {
    savedTimer = null
    saved.value = false
  }, 1500)
  emit('saved')
  focusGrid()
}

// ---- navigation and selection ----------------------------------------------

function moveCursor(row: number, col: number, extend = false): void {
  const d = sheetDimensions(sheet)
  const nextRow = Math.min(Math.max(row, 0), d.rows - 1)
  const nextCol = Math.min(Math.max(col, 0), d.cols - 1)
  if (extend) {
    if (anchor.value === null) anchor.value = { ...cursor.value }
  } else {
    anchor.value = null
  }
  cursor.value = { row: nextRow, col: nextCol }
  void nextTick(revealCursor)
}

function moveBy(dRow: number, dCol: number, extend: boolean): void {
  moveCursor(cursor.value.row + dRow, cursor.value.col + dCol, extend)
}

function selectAll(): void {
  const d = sheetDimensions(sheet)
  moveCursor(d.rows - 1, d.cols - 1, false)
  anchor.value = { row: 0, col: 0 }
}

function clearSelection(): void {
  if (!editable.value) return
  const b = bounds.value
  let any = false
  for (let r = b.r1; r <= b.r2 && !any; r += 1) {
    for (let c = b.c1; c <= b.c2; c += 1) {
      if (cellText(r, c) !== '') {
        any = true
        break
      }
    }
  }
  if (!any) return
  pushUndo()
  for (let r = b.r1; r <= b.r2; r += 1) {
    for (let c = b.c1; c <= b.c2; c += 1) setCellValue(sheet, r, c, '')
  }
  bump()
  refreshDirty()
  void nextTick(revealCursor)
}

async function copySelection(): Promise<void> {
  const b = bounds.value
  const text = formatTsvRange(sheet, b.r1, b.c1, b.r2, b.c2)
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    saveError.value = 'Could not write to the clipboard'
  }
}

function applyPastedText(text: string): void {
  if (!editable.value) return
  const incoming = parseSheet(text, '\t')
  const startRow = cursor.value.row
  const startCol = cursor.value.col
  let changed = false
  for (let r = 0; r < incoming.rows.length && !changed; r += 1) {
    const cells = incoming.rows[r]?.cells ?? []
    for (let c = 0; c < cells.length; c += 1) {
      if (cellText(startRow + r, startCol + c) !== (cells[c]?.value ?? '')) {
        changed = true
        break
      }
    }
  }
  if (!changed) return
  pushUndo()
  let maxRow = startRow
  let maxCol = startCol
  for (let r = 0; r < incoming.rows.length; r += 1) {
    const cells = incoming.rows[r]?.cells ?? []
    for (let c = 0; c < cells.length; c += 1) {
      setCellValue(sheet, startRow + r, startCol + c, cells[c]?.value ?? '')
      maxRow = Math.max(maxRow, startRow + r)
      maxCol = Math.max(maxCol, startCol + c)
    }
  }
  bump()
  refreshDirty()
  const d = sheetDimensions(sheet)
  anchor.value = { row: startRow, col: startCol }
  cursor.value = {
    row: Math.min(maxRow, d.rows - 1),
    col: Math.min(maxCol, d.cols - 1)
  }
  void nextTick(revealCursor)
}

function onPaste(event: ClipboardEvent): void {
  if (editing.value) return
  const text = event.clipboardData?.getData('text/plain') ?? ''
  if (text === '') return
  event.preventDefault()
  applyPastedText(text)
}

function addRow(): void {
  if (!editable.value) return
  if (editing.value) commitEdit(0, 0, false)
  pushUndo()
  const row = appendSheetRow(sheet)
  bump()
  refreshDirty()
  anchor.value = null
  cursor.value = { row, col: Math.min(cursor.value.col, cols.value - 1) }
  void nextTick(() => {
    revealCursor()
    focusGrid()
  })
}

function addCol(): void {
  if (!editable.value) return
  if (editing.value) commitEdit(0, 0, false)
  pushUndo()
  const col = appendSheetColumn(sheet)
  bump()
  refreshDirty()
  anchor.value = null
  cursor.value = { row: cursor.value.row, col }
  void nextTick(() => {
    revealCursor()
    focusGrid()
  })
}

function removeRows(): void {
  if (!editable.value) return
  if (editing.value) commitEdit(0, 0, false)
  if (sheet.rows.length === 0) return
  const b = bounds.value
  const from = b.r1
  const count = b.r2 - b.r1 + 1
  if (from >= sheet.rows.length) return
  pushUndo()
  if (!deleteSheetRows(sheet, from, count)) return
  bump()
  refreshDirty()
  anchor.value = null
  clampCursor()
  void nextTick(() => {
    revealCursor()
    focusGrid()
  })
}

function removeCols(): void {
  if (!editable.value) return
  if (editing.value) commitEdit(0, 0, false)
  if (sheet.rows.length === 0) return
  const b = bounds.value
  const from = b.c1
  const count = b.c2 - b.c1 + 1
  pushUndo()
  if (!deleteSheetColumns(sheet, from, count)) return
  bump()
  refreshDirty()
  anchor.value = null
  clampCursor()
  void nextTick(() => {
    revealCursor()
    focusGrid()
  })
}

// ---- pointer gestures ------------------------------------------------------

let dragging = false
let dragAnchor: { row: number; col: number } | null = null

function endDrag(): void {
  dragging = false
  dragAnchor = null
}

function onCellMouseDown(row: number, col: number, event: MouseEvent): void {
  if (event.button !== 0) return
  if (editing.value && cursor.value.row === row && cursor.value.col === col) return
  event.preventDefault()
  if (editing.value) commitEdit(0, 0, false)
  anchor.value = null
  dragAnchor = { row, col }
  dragging = true
  cursor.value = { row, col }
  focusGrid()
}

function onCellMouseEnter(row: number, col: number): void {
  if (!dragging || dragAnchor === null) return
  anchor.value = dragAnchor
  cursor.value = { row, col }
}

function onCellDblclick(row: number, col: number, event: MouseEvent): void {
  if (event.button !== 0) return
  if (editing.value && cursor.value.row === row && cursor.value.col === col) return
  event.preventDefault()
  if (editing.value) commitEdit(0, 0, false)
  anchor.value = null
  cursor.value = { row, col }
  startEdit()
}

function onColHeadMouseDown(col: number, event: MouseEvent): void {
  if (event.button !== 0) return
  event.preventDefault()
  if (editing.value) commitEdit(0, 0, false)
  anchor.value = { row: rows.value - 1, col }
  cursor.value = { row: 0, col }
  focusGrid()
  void nextTick(revealCursor)
}

function onRowHeadMouseDown(row: number, event: MouseEvent): void {
  if (event.button !== 0) return
  event.preventDefault()
  if (editing.value) commitEdit(0, 0, false)
  anchor.value = { row, col: cols.value - 1 }
  cursor.value = { row, col: 0 }
  focusGrid()
  void nextTick(revealCursor)
}

function onRootMouseDown(event: MouseEvent): void {
  // The display is a mode of the panes: a left press belongs to the grid and
  // its controls, not to the pane's focus model behind it. Right-press still
  // bubbles so the quick right-click that leaves the display keeps working.
  if (event.button === 0) event.stopPropagation()
}

// ---- keyboard --------------------------------------------------------------

function onKeydown(event: KeyboardEvent): void {
  if (editing.value) return
  if (event.target instanceof HTMLElement && event.target.closest('button') !== null) return

  const mod = event.ctrlKey || event.metaKey
  if (mod) {
    const key = event.key.toLowerCase()
    if (key === 'z') {
      event.preventDefault()
      if (event.shiftKey) redo()
      else undo()
      return
    }
    if (key === 'y') {
      event.preventDefault()
      redo()
      return
    }
    if (key === 'a') {
      event.preventDefault()
      selectAll()
      return
    }
    if (key === 'c') {
      event.preventDefault()
      void copySelection()
      return
    }
    if (key === 's') {
      event.preventDefault()
      void save()
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      moveCursor(0, 0, false)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      moveCursor(rows.value - 1, cols.value - 1, false)
      return
    }
    return
  }
  if (event.altKey) return

  const extend = event.shiftKey
  switch (event.key) {
    case 'ArrowUp':
      event.preventDefault()
      moveBy(-1, 0, extend)
      break
    case 'ArrowDown':
      event.preventDefault()
      moveBy(1, 0, extend)
      break
    case 'ArrowLeft':
      event.preventDefault()
      moveBy(0, -1, extend)
      break
    case 'ArrowRight':
      event.preventDefault()
      moveBy(0, 1, extend)
      break
    case 'Home':
      event.preventDefault()
      moveCursor(cursor.value.row, 0, extend)
      break
    case 'End':
      event.preventDefault()
      moveCursor(cursor.value.row, cols.value - 1, extend)
      break
    case 'PageDown':
      event.preventDefault()
      moveBy(Math.max(1, Math.floor(viewportHeight.value / ROW_HEIGHT)), 0, extend)
      break
    case 'PageUp':
      event.preventDefault()
      moveBy(-Math.max(1, Math.floor(viewportHeight.value / ROW_HEIGHT)), 0, extend)
      break
    case 'Enter':
      event.preventDefault()
      startEdit()
      break
    case 'F2':
      event.preventDefault()
      startEdit()
      break
    case 'Delete':
    case 'Backspace':
      event.preventDefault()
      clearSelection()
      break
    default:
      if (event.key.length === 1) {
        event.preventDefault()
        startEdit(event.key)
      }
      break
  }
}

let resizeObserver: ResizeObserver | null = null

onMounted(async () => {
  await nextTick()
  measure()
  if (gridEl.value !== null) {
    const observer = new ResizeObserver(measure)
    observer.observe(gridEl.value)
    resizeObserver = observer
  }
  window.addEventListener('mouseup', endDrag)
  const wantFocus = props.autofocus
  emit('ready')
  // The parent reveals the display on `ready`; wait for that frame before
  // focusing, or the still-invisible wrapper refuses the focus.
  await nextTick()
  if (wantFocus && !disposed) focusGrid()
})

onBeforeUnmount(() => {
  disposed = true
  resizeObserver?.disconnect()
  resizeObserver = null
  window.removeEventListener('mouseup', endDrag)
  if (savedTimer !== null) window.clearTimeout(savedTimer)
  savedTimer = null
})

defineExpose({ isDirty: () => dirty.value, save, focusGrid, cancelCellEdit })
</script>

<template>
  <section
    data-sheet-root
    class="sheet-root flex h-full min-h-0 w-full flex-col overflow-hidden bg-bg text-ui text-fg"
    @mousedown="onRootMouseDown"
    @keydown="onKeydown"
    @paste="onPaste"
  >
    <header
      class="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-surface px-3 text-ui"
    >
      <svg
        viewBox="0 0 24 24"
        class="h-3.5 w-3.5 shrink-0 text-fg-dim"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M3 9.5h18" />
        <path d="M3 15h18" />
        <path d="M9.5 4v16" />
        <path d="M15 4v16" />
      </svg>
      <span class="shrink-0 font-medium text-fg-bright">{{ name }}</span>
      <span
        v-if="editable && dirty"
        class="shrink-0 text-selected"
        title="Unsaved changes"
        aria-label="Unsaved changes"
        >●</span
      >
      <span v-if="saved" class="shrink-0 text-ui-sm text-fg-dim">saved</span>
      <span
        v-if="truncated"
        class="shrink-0 rounded bg-bg-alt px-1.5 py-0.5 text-ui-sm text-selected"
        title="Only the beginning of this file is shown"
        >truncated</span
      >
      <span v-if="!editable" class="shrink-0 text-ui-sm text-fg-dim">read-only</span>
      <span class="min-w-0 truncate font-mono text-ui-sm text-fg-dim" :title="path">{{
        path
      }}</span>
      <span
        v-if="saveError"
        class="min-w-0 max-w-60 truncate text-ui-sm text-danger"
        :title="saveError"
        >{{ saveError }}</span
      >
      <div class="min-w-0 flex-1"></div>
      <span class="shrink-0 tabular-nums text-ui-sm text-fg-dim">{{ rows }} × {{ cols }}</span>
      <template v-if="editable">
        <button
          type="button"
          class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm text-fg-dim transition-colors hover:bg-hover hover:text-fg disabled:opacity-35 disabled:hover:bg-transparent"
          :disabled="!canUndo"
          title="Undo (Ctrl+Z)"
          @click="undo"
        >
          Undo
        </button>
        <button
          type="button"
          class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm text-fg-dim transition-colors hover:bg-hover hover:text-fg disabled:opacity-35 disabled:hover:bg-transparent"
          :disabled="!canRedo"
          title="Redo (Ctrl+Shift+Z)"
          @click="redo"
        >
          Redo
        </button>
        <button
          type="button"
          class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm text-fg-dim transition-colors hover:bg-hover hover:text-fg"
          title="Add a row at the end"
          @click="addRow"
        >
          + Row
        </button>
        <button
          type="button"
          class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm text-fg-dim transition-colors hover:bg-hover hover:text-fg"
          title="Add a column at the right"
          @click="addCol"
        >
          + Col
        </button>
        <button
          type="button"
          class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm text-fg-dim transition-colors hover:bg-hover hover:text-fg"
          title="Delete the selected row(s)"
          @click="removeRows"
        >
          − Row
        </button>
        <button
          type="button"
          class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm text-fg-dim transition-colors hover:bg-hover hover:text-fg"
          title="Delete the selected column(s)"
          @click="removeCols"
        >
          − Col
        </button>
        <button
          type="button"
          class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm transition-colors"
          :class="
            dirty && !saving
              ? 'bg-accent-strong text-white hover:bg-accent'
              : 'text-fg-dim opacity-45'
          "
          :disabled="!dirty || saving"
          title="Save (Ctrl+S)"
          @click="save"
        >
          {{ saving ? 'Saving…' : 'Save' }}
        </button>
      </template>
    </header>

    <div
      ref="gridEl"
      data-sheet-grid
      tabindex="0"
      class="sheet-grid min-h-0 flex-1 overflow-auto outline-none"
      @scroll="onGridScroll"
    >
      <table class="sheet-table" :style="{ width: tableWidth }">
        <colgroup>
          <col :style="{ width: `${ROW_HEADER_WIDTH}px` }" />
          <col
            v-for="col in columnIndexes"
            :key="col"
            :style="{ width: `${columnWidths[col] ?? MIN_COL_WIDTH}px` }"
          />
        </colgroup>
        <thead>
          <tr :style="{ height: `${HEADER_HEIGHT}px` }">
            <th class="sheet-corner"></th>
            <th
              v-for="col in columnIndexes"
              :key="col"
              class="sheet-col-head"
              :class="{ 'sheet-head-selected': columnSelected(col) }"
              @mousedown="onColHeadMouseDown(col, $event)"
            >
              {{ columnName(col) }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-if="topSpacer > 0"
            class="sheet-spacer"
            :style="{ height: `${topSpacer}px` }"
          >
            <td :colspan="cols + 1"></td>
          </tr>
          <tr v-for="row in visibleRows" :key="row" :style="{ height: `${ROW_HEIGHT}px` }">
            <th
              class="sheet-row-head"
              :class="{ 'sheet-head-selected': rowSelected(row) }"
              @mousedown="onRowHeadMouseDown(row, $event)"
            >
              {{ row + 1 }}
            </th>
            <td
              v-for="col in columnIndexes"
              :key="col"
              class="sheet-cell"
              :class="{
                'sheet-cell-selected': inSelection(row, col),
                'sheet-cell-active': cursor.row === row && cursor.col === col,
                'sheet-cell-editing': editing && cursor.row === row && cursor.col === col,
                'sheet-cell-dirty': cellDirty(row, col)
              }"
              @mousedown="onCellMouseDown(row, col, $event)"
              @mouseenter="onCellMouseEnter(row, col)"
              @dblclick="onCellDblclick(row, col, $event)"
            >
              <input
                v-if="editing && cursor.row === row && cursor.col === col"
                :ref="setEditorInput"
                class="sheet-cell-input"
                :value="editValue"
                spellcheck="false"
                autocomplete="off"
                @input="onEditInput"
                @keydown="onEditKeydown"
                @blur="onEditBlur"
              />
              <span v-else class="sheet-cell-text">{{ cellText(row, col) }}</span>
            </td>
          </tr>
          <tr
            v-if="bottomSpacer > 0"
            class="sheet-spacer"
            :style="{ height: `${bottomSpacer}px` }"
          >
            <td :colspan="cols + 1"></td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
