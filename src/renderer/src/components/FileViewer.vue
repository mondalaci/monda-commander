<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type * as MonacoApi from 'monaco-editor'
import type { FileContent } from '@shared/types'
import { languageFor, loadMonaco } from '@renderer/lib/monaco'
import { editorThemeId, highlightLanguage } from '@renderer/lib/shiki'
import { editorWrap, toggleEditorWrap } from '@renderer/composables/useEditorWrap'
import {
  editorDiff,
  editorDiffSideBySide,
  toggleEditorDiff,
  toggleEditorDiffSideBySide
} from '@renderer/composables/useEditorDiff'
import { animationsEnabled } from '@renderer/composables/useAppearance'
import { EDITOR_WRAP_OFF_TOOLTIP, EDITOR_WRAP_ON_TOOLTIP } from '@shared/editorWrap'
import {
  EDITOR_DIFF_INLINE_TOOLTIP,
  EDITOR_DIFF_OFF_TOOLTIP,
  EDITOR_DIFF_ON_TOOLTIP,
  EDITOR_DIFF_SPLIT_TOOLTIP
} from '@shared/editorDiff'
import {
  baseDiffDecorations,
  diffDecorations,
  diffLineArrays,
  sideBySideSpacers,
  toLines,
  type InlineSpan,
  type LineChange,
  type SideBySideSpacer
} from '@renderer/lib/diff'
import {
  installDiffFind,
  type DiffFindBridge,
  type DiffFindHighlight,
  type FindOrder,
  type SecondarySearchLine,
  type SecondarySearchMatch
} from '@renderer/lib/diffFind'
import { injectTargetApi } from '@renderer/lib/targetContext'

/**
 * `content` is the file, already read by the pane that opened the viewer: main
 * refuses a file an editor cannot show — a binary, or anything that is not a
 * regular file — so a viewer that exists always has something to display. That
 * refusal is the pane's notice to give (see `openViewer` in App.vue), not an
 * overlay whose only content is the message.
 */
const props = defineProps<{
  path: string
  mode: 'view' | 'edit'
  content: FileContent
  /**
   * What HEAD holds for the file, when App.vue already read it — a head start
   * for a file the pane marks as changed, so the diff is ready as soon as the
   * viewer's Diff button is turned on. Null means the viewer fetches its own
   * baseline the first time the diff is asked for, or the buffer is edited
   * while the diff is shown; a file that never asks for either is never diffed.
   */
  base: string | null
}>()

const emit = defineEmits<{
  (event: 'close'): void
  /**
   * The buffer as it now stands, sent on a short debounce while editing. The
   * overlay ignores it; a pane editing a document hands it to the other pane so
   * the rendered preview follows the typing. The final buffer is sent once more
   * on unmount, so a session that ends between two debounces is not lost.
   */
  (event: 'change', text: string): void
}>()

// The file's target, so a save goes back to the host the file lives on rather
// than to a same-named path on the local disk.
const api = injectTargetApi()

const host = ref<HTMLElement | null>(null)
const baseHost = ref<HTMLElement | null>(null)
const loading = ref(true)
/**
 * A failure that leaves nothing to show — a Monaco that would not load, or an
 * edit of a read that had to be truncated. It replaces the editor area.
 */
const error = ref<string | null>(null)
/**
 * A failed save. Kept apart from `error` on purpose: the editor must stay on
 * screen (the buffer is still the user's work) so this shows as a strip beside
 * the header instead of replacing it.
 */
const saveError = ref<string | null>(null)
const truncated = computed(() => props.content.truncated)
const dirty = ref(false)
const saving = ref(false)
const saved = ref(false)

/** Whether a baseline is available to diff against. */
const hasBaseline = ref(props.base !== null)
/** Whether the baseline is being fetched right now. */
const baseLoading = ref(false)
/** Why there is no baseline to show, when the fetch answered none. */
const baseNotice = ref<string | null>(null)

/** A diff shown with HEAD beside the working copy rather than interleaved. */
const sideBySideActive = computed(
  () => editorDiff.value && editorDiffSideBySide.value && hasBaseline.value
)

let monacoApi: typeof MonacoApi | null = null
let editorLanguage = 'plaintext'
let editor: MonacoApi.editor.IStandaloneCodeEditor | null = null
let model: MonacoApi.editor.ITextModel | null = null
let baselineEditor: MonacoApi.editor.IStandaloneCodeEditor | null = null
let baselineModel: MonacoApi.editor.ITextModel | null = null
let changeSubscription: MonacoApi.IDisposable | null = null
/**
 * The keybindings the read-only remap and the editor's own actions registered.
 * They must be disposed with the editor: a standalone editor's `addAction`
 * hands back a disposable, and dropping it lets the binding outlive the viewer
 * and shadow the arrow keys in a later editor.
 */
let viewKeyDisposables: MonacoApi.IDisposable[] = []
let baselineViewDisposables: MonacoApi.IDisposable[] = []
let savedTimer: number | null = null
/**
 * The changed-line gutter: the decorations themselves, the subscription that
 * keeps them describing the current buffer, and the debounce that keeps a
 * keystroke from re-running the comparison for every character typed.
 */
let diffMarks: MonacoApi.editor.IEditorDecorationsCollection | null = null
let baseDiffMarks: MonacoApi.editor.IEditorDecorationsCollection | null = null
/** Find matches on the baseline editor when side-by-side search is unified. */
let baseFindMarks: MonacoApi.editor.IEditorDecorationsCollection | null = null
let diffSubscription: MonacoApi.IDisposable | null = null
let diffTimer: number | null = null
/**
 * The inline view zones showing the lines a change removed — the baseline side,
 * which has no line in the buffer to decorate. They are rebuilt with the
 * decorations on every repaint, so what HEAD held moves with the text too.
 */
let diffZones: string[] = []
/** Blank view zones that keep the two side-by-side editors level. */
let currentSpacerZones: string[] = []
let baseSpacerZones: string[] = []
/** The parts a removed row needs to be re-rendered with search highlights. */
interface RemovedLineView {
  text: string
  span: InlineSpan | null
  row: HTMLElement
}
let secondarySearchLines: SecondarySearchLine[] = []
const removedLineViews = new Map<string, RemovedLineView>()
let highlightedLineKeys = new Set<string>()
let findBridge: DiffFindBridge | null = null
let syncingScroll = false
/** The alignment map side-by-side search orders matches and maps selections by. */
interface SplitSearchLayout {
  changes: LineChange[]
  spacers: SideBySideSpacer[]
  currentLineCount: number
}
let splitSearchLayout: SplitSearchLayout | null = null
/** What HEAD holds for the file, split into lines — the comparison's baseline, or
 * null before it is known. App.vue supplies it for a file its pane already marks
 * changed; any other file fetches it on the first edit (see `ensureBaseline`), so
 * a clean file pays for no `git show` until it is actually changed here.
 */
let baseLines: string[] | null = null
/** Whether the baseline has been settled — fetched, or found to be nothing. */
let baseSettled = false
/** Whether a baseline is being fetched right now. */
let baseAsking = false
/**
 * The Monaco import is awaited, so the view can be unmounted (Escape, another
 * F3/F4) before it settles. Without this the late continuation would create an
 * editor in a detached element and leak it.
 */
let disposed = false

/** How long after the last edit the changed-line gutter is brought up to date. */
const DIFF_DEBOUNCE_MS = 120

/**
 * How often the buffer is handed out for a live preview, at most. Typesetting a
 * document is far more expensive than painting a gutter, so this is a throttle
 * rather than a keystroke-by-keystroke send: a burst of typing still produces a
 * preview a few times a second, and the trailing send always carries the latest
 * text.
 */
const PREVIEW_INTERVAL_MS = 180

/** The pending hand-out to a live preview, and when the last one went. */
let previewTimer: number | null = null
let previewSentAt = 0

/** Hand the current buffer to a live preview, if there is one listening. */
function sendPreview(): void {
  previewSentAt = performance.now()
  if (model !== null) emit('change', model.getValue())
}

/**
 * Ask for a hand-out no sooner than `PREVIEW_INTERVAL_MS` after the last one.
 * A timer already pending is enough: it will read whatever the buffer holds when
 * it fires, so a burst of keystrokes costs one send per interval, with the final
 * text in it.
 */
function schedulePreview(): void {
  if (previewTimer !== null) return
  const wait = Math.max(0, PREVIEW_INTERVAL_MS - (performance.now() - previewSentAt))
  if (wait === 0) {
    sendPreview()
    return
  }
  previewTimer = window.setTimeout(() => {
    previewTimer = null
    sendPreview()
  }, wait)
}

/**
 * The most removed lines one view zone will draw. A whole-file rewrite would
 * otherwise put every line of the baseline into the DOM at once; past this the
 * rest is counted in a final row instead.
 */
const MAX_REMOVED_LINES = 1000

const editable = computed(() => props.mode === 'edit')
const name = computed(() => props.path.split(/[\\/]/).pop() ?? props.path)

/** The mode the diff view is in: hidden, inline, or beside the working copy. */
function diffMode(): 'off' | 'inline' | 'split' {
  if (!editorDiff.value || !hasBaseline.value) return 'off'
  return editorDiffSideBySide.value ? 'split' : 'inline'
}

/** The wrap option in force: side-by-side stays unwrapped so both sides align. */
function desiredWordWrap(): 'on' | 'off' {
  if (sideBySideActive.value) return 'off'
  return editorWrap.value ? 'on' : 'off'
}

function applyEditorOptions(): void {
  const wordWrap = desiredWordWrap()
  editor?.updateOptions({ wordWrap })
  baselineEditor?.updateOptions({ wordWrap })
}

// The wrap preference is app-wide, so a change made in one surface follows into
// the next. The editor is created with the current answer; this keeps an editor
// that is already up in step when the gesture flips it.
watch(editorWrap, () => {
  applyEditorOptions()
})

// Resolve the mono stack from the theme, exactly as the terminal does, so the
// editor and the shell cannot drift apart.
function monoFontStack(): string {
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue('--font-mono')
    .trim()
  return value || 'monospace'
}

/**
 * The buffer's lines, read the way the baseline was (`toLines`). `getLinesContent`
 * hands back the lines already split, which is the form the comparison wants; a
 * text that ends in a newline leaves Monaco a final empty line — exactly as
 * splitting the text would — and that one is dropped to meet the baseline's line
 * numbers. A `\r` left on a CRLF model's lines is stripped for the same reason:
 * the baseline was split on `\r\n`, so the buffer has to meet it there.
 */
function bufferLines(): string[] {
  if (model === null) return []
  const lines = model.getLinesContent()
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.endsWith('\r')) lines[i] = line.slice(0, -1)
  }
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Draw one removed line's text into its row, splitting it at the changed stretch
 * and at any find matches. The row is rebuilt in place when the search changes,
 * so the view zone keeps its height and the rest of the DOM is not disturbed.
 */
function renderRemovedRowContent(
  row: HTMLElement,
  text: string,
  span: InlineSpan | null,
  matches: SecondarySearchMatch[],
  current: { start: number; end: number } | null
): void {
  row.replaceChildren()

  const ranges: Array<{ start: number; end: number; classes: string[] }> = []
  if (span && span.baseEnd > span.baseStart) {
    ranges.push({
      start: Math.max(0, span.baseStart),
      end: Math.min(text.length, span.baseEnd),
      classes: ['mc-diff-removed-inline']
    })
  }
  for (const match of matches) {
    const start = Math.max(0, Math.min(text.length, match.start))
    const end = Math.max(0, Math.min(text.length, match.end))
    if (end <= start) continue
    const isCurrent =
      current !== null && current.start === match.start && current.end === match.end
    ranges.push({
      start,
      end,
      classes: isCurrent
        ? ['mc-diff-removed-inline', 'mc-diff-find-current']
        : ['mc-diff-find-match']
    })
  }

  if (ranges.length === 0) {
    row.textContent = text
    return
  }

  const points = new Set<number>([0, text.length])
  for (const range of ranges) {
    points.add(range.start)
    points.add(range.end)
  }
  const sorted = [...points].sort((a, b) => a - b)
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const start = sorted[i] ?? 0
    const end = sorted[i + 1] ?? start
    if (end <= start) continue

    const classes = new Set<string>()
    for (const range of ranges) {
      if (range.start <= start && range.end >= end) {
        for (const className of range.classes) classes.add(className)
      }
    }
    const segment = text.slice(start, end)
    if (classes.size === 0) {
      row.appendChild(document.createTextNode(segment))
    } else {
      const piece = document.createElement('span')
      piece.className = [...classes].join(' ')
      piece.textContent = segment
      row.appendChild(piece)
    }
  }
}

/** Refresh the removed rows and baseline editor the find highlights touch. */
function handleFindHighlight(highlight: DiffFindHighlight): void {
  if (baseFindMarks !== null && monacoApi !== null) {
    const decorations: MonacoApi.editor.IModelDeltaDecoration[] = []
    for (const match of highlight.matches) {
      if (match.baselineLine === undefined) continue
      const isCurrent =
        highlight.current !== null &&
        highlight.current.lineKey === match.lineKey &&
        highlight.current.start === match.start &&
        highlight.current.end === match.end
      decorations.push({
        range: new monacoApi.Range(
          match.baselineLine,
          match.start + 1,
          match.baselineLine,
          match.end + 1
        ),
        options: isCurrent
          ? {
              className: 'currentFindMatch',
              inlineClassName: 'currentFindMatchInline',
              zIndex: 13
            }
          : {
              className: 'findMatch',
              inlineClassName: 'findMatchInline',
              zIndex: 10
            }
      })
    }
    baseFindMarks.set(decorations)
  }

  const byLine = new Map<string, SecondarySearchMatch[]>()
  for (const match of highlight.matches) {
    const list = byLine.get(match.lineKey) ?? []
    list.push(match)
    byLine.set(match.lineKey, list)
  }

  const affected = new Set<string>([...highlightedLineKeys, ...byLine.keys()])
  highlightedLineKeys = new Set(byLine.keys())
  for (const key of affected) {
    const view = removedLineViews.get(key)
    if (!view) continue
    const matches = byLine.get(key) ?? []
    const current =
      highlight.current && highlight.current.lineKey === key
        ? { start: highlight.current.start, end: highlight.current.end }
        : null
    renderRemovedRowContent(view.row, view.text, view.span, matches, current)
  }
}

/**
 * Select and reveal a baseline match when the unified find lands on it, or
 * collapse the baseline selection when the current match moved to the working
 * copy.
 */
function handleSecondaryCurrent(match: SecondarySearchMatch | null, select: boolean): void {
  if (!select || baselineEditor === null || monacoApi === null || !sideBySideActive.value) {
    return
  }
  if (match === null || match.baselineLine === undefined) {
    const selection = baselineEditor.getSelection()
    if (selection && !selection.isEmpty()) {
      baselineEditor.setSelection(
        new monacoApi.Range(
          selection.startLineNumber,
          selection.startColumn,
          selection.startLineNumber,
          selection.startColumn
        )
      )
    }
    return
  }
  const range = new monacoApi.Range(
    match.baselineLine,
    match.start + 1,
    match.baselineLine,
    match.end + 1
  )
  baselineEditor.setSelection(range)
  baselineEditor.revealRangeInCenterIfOutsideViewport(range, 0)
}

/**
 * The lines a change removed, as the DOM its view zone is drawn with: the
 * baseline's own text, each line on the editor's line height, so the interleaved
 * old content lines up with the buffer below it and the zone's reserved height is
 * exactly right. A line is drawn as it was and clipped at the right rather than
 * wrapped, because a zone reserves a fixed number of lines and how many a wrapped
 * line would need is not known before the zone is placed. At most
 * `MAX_REMOVED_LINES` are drawn — a whole-file rewrite must not become a hundred
 * thousand nodes — with the rest counted in a final row.
 *
 * A line a run paired with a buffer line carries the changed stretch (`spans`),
 * drawn as its own span so the words HEAD lost stand out from the whole-line
 * removal tint exactly as the buffer's changed words do above it.
 */
function removedLinesNode(
  monaco: typeof MonacoApi,
  lines: string[],
  spans: (InlineSpan | null)[] | null,
  hidden: number
): { node: HTMLElement; rows: HTMLElement[] } {
  const node = document.createElement('div')
  node.className = 'mc-diff-removed'
  node.style.fontFamily = monoFontStack()
  node.style.fontSize = `${editor?.getOption(monaco.editor.EditorOption.fontSize) ?? 12}px`
  node.style.tabSize = String(model?.getOptions().tabSize ?? 4)

  const rows: HTMLElement[] = []
  const lineHeight = editor?.getOption(monaco.editor.EditorOption.lineHeight) ?? 16
  const addRow = (text: string, span: InlineSpan | null, extra = ''): HTMLElement => {
    const row = document.createElement('div')
    row.className = `mc-diff-removed-line${extra}`
    row.style.height = `${lineHeight}px`
    row.style.lineHeight = `${lineHeight}px`
    renderRemovedRowContent(row, text, span, [], null)
    node.appendChild(row)
    return row
  }

  for (let k = 0; k < lines.length; k += 1) {
    rows.push(addRow(lines[k] ?? '', spans?.[k] ?? null))
  }
  if (hidden > 0) addRow(`… ${hidden} more lines removed`, null, ' mc-diff-removed-more')
  return { node, rows }
}

function clearRemovedData(): void {
  secondarySearchLines = []
  removedLineViews.clear()
  highlightedLineKeys = new Set()
}

function clearZones(
  target: MonacoApi.editor.IStandaloneCodeEditor | null,
  zones: string[]
): void {
  if (target === null || zones.length === 0) return
  target.changeViewZones((accessor) => {
    for (const id of zones) accessor.removeZone(id)
  })
  zones.length = 0
}

/**
 * Replace the removed-line view zones with the ones the current comparison asks
 * for, so the interleaved old content describes the buffer as it now stands. A
 * run with no baseline lines adds nothing; a run with buffer lines anchors its
 * zone above them, a removal after the line it sat behind (or the top).
 *
 * The same pass records each removed line for the diff find bridge and remembers
 * its row element, so a search match can be painted into the removed text.
 */
function paintRemovedLines(
  monaco: typeof MonacoApi,
  changes: LineChange[],
  lines: string[]
): void {
  if (editor === null) return
  clearRemovedData()
  const withRemovals = changes.some((change) => change.baseStart > 0)
  if (diffZones.length === 0 && !withRemovals) return

  editor.changeViewZones((accessor) => {
    for (const id of diffZones) accessor.removeZone(id)
    diffZones.length = 0

    let runIndex = 0
    for (const change of changes) {
      if (change.baseStart === 0) continue

      const removed = lines.slice(change.baseStart - 1, change.baseEnd)
      if (removed.length === 0) continue

      const shown = removed.slice(0, MAX_REMOVED_LINES)
      const hidden = removed.length - shown.length
      // The run's per-line spans index from its first baseline line, which is
      // where `removed` starts, so the slice lines up one to one.
      const shownSpans = change.spans?.slice(0, MAX_REMOVED_LINES) ?? null
      const zoneAfterLine =
        change.currentStart > 0 ? change.currentStart - 1 : change.afterLine
      const runKey = `${zoneAfterLine}:${change.baseStart}:${change.baseEnd}:${change.currentStart}:${runIndex}`
      const { node, rows } = removedLinesNode(monaco, shown, shownSpans, hidden)

      diffZones.push(
        accessor.addZone({
          afterLineNumber: zoneAfterLine,
          heightInLines: shown.length + (hidden > 0 ? 1 : 0),
          domNode: node,
          suppressMouseDown: true
        })
      )

      const orderLine = zoneAfterLine + 1
      for (let k = 0; k < shown.length; k += 1) {
        const text = shown[k] ?? ''
        const span = shownSpans?.[k] ?? null
        const key = `${runKey}:${k}`
        secondarySearchLines.push({
          key,
          text,
          order: [orderLine, 0, runIndex, k],
          scopeLine: orderLine,
          anchorLine: zoneAfterLine >= 1 ? zoneAfterLine : 1
        })
        const row = rows[k]
        if (row) removedLineViews.set(key, { text, span, row })
      }
      runIndex += 1
    }
  })
}

/** Clear the inline removal zones and the data that describes them. */
function clearInlineDiff(): void {
  clearZones(editor, diffZones)
  clearRemovedData()
}

/**
 * The spacers side-by-side actually applies: Monaco always keeps one (empty)
 * line in an empty model, so an empty side already contributes a line that a
 * spacer must not count twice.
 */
function appliedSplitSpacers(changes: LineChange[]): SideBySideSpacer[] {
  const baseEmpty = (baseLines?.length ?? 0) === 0
  const currentEmpty = bufferLines().length === 0
  const spacers: SideBySideSpacer[] = []
  for (const spacer of sideBySideSpacers(changes)) {
    const lines =
      (spacer.side === 'base' && baseEmpty) ||
      (spacer.side === 'current' && currentEmpty)
        ? spacer.lines - 1
        : spacer.lines
    if (lines > 0) spacers.push({ ...spacer, lines })
  }
  return spacers
}

/** A line's visual row on one half of a side-by-side diff, spacers included. */
function sideBySideRow(
  layout: SplitSearchLayout,
  side: 'base' | 'current',
  line: number
): number {
  let row = line
  for (const spacer of layout.spacers) {
    if (spacer.side === side && spacer.afterLine < line) row += spacer.lines
  }
  return row
}

/** The working-copy line nearest a baseline line, for a secondary selection. */
function currentLineForBaseLine(layout: SplitSearchLayout, line: number): number {
  const maxLine = Math.max(1, layout.currentLineCount)
  const clamp = (value: number): number => Math.max(1, Math.min(maxLine, value))
  let shift = 0

  for (const change of layout.changes) {
    const baseCount = change.baseStart > 0 ? change.baseEnd - change.baseStart + 1 : 0
    const currentCount =
      change.currentStart > 0 ? change.currentEnd - change.currentStart + 1 : 0

    if (baseCount > 0) {
      if (line < change.baseStart) break
      if (line <= change.baseEnd) {
        if (currentCount > 0) {
          return clamp(
            change.currentStart + Math.min(line - change.baseStart, currentCount - 1)
          )
        }
        return clamp(Math.max(1, change.afterLine))
      }
      shift += currentCount - baseCount
    } else if (change.baseAfterLine < line) {
      shift += currentCount
    } else {
      break
    }
  }

  return clamp(line + shift)
}

/** Ordering key of a working-copy match in the aligned side-by-side rows. */
function splitPrimaryMatchOrder(range: MonacoApi.IRange): FindOrder {
  const layout = splitSearchLayout
  if (layout === null || !sideBySideActive.value) {
    return [range.startLineNumber, 1, 0, 0, range.startColumn]
  }
  return [sideBySideRow(layout, 'current', range.startLineNumber), 1, 0, 0, range.startColumn]
}

/** Ordering key of a working-copy position in the aligned side-by-side rows. */
function splitPrimaryPositionOrder(position: MonacoApi.IPosition): FindOrder {
  const layout = splitSearchLayout
  if (layout === null || !sideBySideActive.value) {
    return [position.lineNumber, 1, 0, 0, position.column]
  }
  // The start of the visual row, so a match on either side of the cursor's
  // aligned row counts as on or after the cursor.
  return [sideBySideRow(layout, 'current', position.lineNumber), 0, 0, 0, 0]
}

/** Replace the side-by-side alignment spacers with the current comparison's. */
function paintSpacers(spacers: SideBySideSpacer[]): void {
  if (editor === null || baselineEditor === null) return
  clearZones(editor, currentSpacerZones)
  clearZones(baselineEditor, baseSpacerZones)

  const add = (
    target: MonacoApi.editor.IStandaloneCodeEditor,
    zones: string[],
    side: 'base' | 'current'
  ): void => {
    const list = spacers.filter((spacer) => spacer.side === side)
    if (list.length === 0) return
    target.changeViewZones((accessor) => {
      for (const spacer of list) {
        const node = document.createElement('div')
        node.className = 'mc-diff-spacer'
        zones.push(
          accessor.addZone({
            afterLineNumber: spacer.afterLine,
            heightInLines: spacer.lines,
            domNode: node,
            suppressMouseDown: true
          })
        )
      }
    })
  }

  add(baselineEditor, baseSpacerZones, 'base')
  add(editor, currentSpacerZones, 'current')
}

function syncScroll(
  from: MonacoApi.editor.IStandaloneCodeEditor,
  to: MonacoApi.editor.IStandaloneCodeEditor | null,
  event: { scrollTopChanged: boolean; scrollLeftChanged: boolean }
): void {
  if (syncingScroll || to === null || !sideBySideActive.value) return
  syncingScroll = true
  try {
    if (event.scrollTopChanged) {
      const top = from.getScrollTop()
      if (Math.abs(to.getScrollTop() - top) > 0.5) to.setScrollTop(top)
    }
    if (event.scrollLeftChanged) {
      const left = from.getScrollLeft()
      if (Math.abs(to.getScrollLeft() - left) > 0.5) to.setScrollLeft(left)
    }
  } finally {
    syncingScroll = false
  }
}

/** Create the baseline editor the first time a side-by-side diff needs it. */
function ensureBaselineEditor(): void {
  if (baselineEditor !== null || editor === null || monacoApi === null) return
  const element = baseHost.value
  if (!element) return
  const monaco = monacoApi
  baselineModel = monaco.editor.createModel(
    baseLines?.join('\n') ?? '',
    editorLanguage
  )
  const created = monaco.editor.create(element, {
    model: baselineModel,
    readOnly: true,
    domReadOnly: true,
    theme: editorThemeId(),
    automaticLayout: true,
    fontFamily: monoFontStack(),
    fontSize: 12,
    minimap: { enabled: false },
    wordWrap: desiredWordWrap(),
    scrollBeyondLastLine: false,
    renderWhitespace: 'selection',
    renderLineHighlight: 'none',
    stickyScroll: { enabled: false },
    smoothScrolling: animationsEnabled.value,
    padding: { top: 6, bottom: 6 }
  })
  baselineEditor = created
  baseDiffMarks = created.createDecorationsCollection()
  baseFindMarks = created.createDecorationsCollection()
  baselineViewDisposables.push(
    created.onDidScrollChange((event) => {
      if (editor !== null) syncScroll(created, editor, event)
    })
  )
  installCommonEditorActions(created, monaco, baselineViewDisposables, 'mc.editor.base')
  installViewerScrollKeys(created, monaco, baselineViewDisposables, 'mc.viewer.base')
  installBaselineFindKeys(created, monaco, baselineViewDisposables, 'mc.find.base')
}

/**
 * Bring the editor's diff view in line with the current mode: create the
 * baseline editor when side-by-side is first needed, repaint the decorations
 * and zones, restore the wrap option, and lay both editors out.
 */
async function applyDiffView(): Promise<void> {
  if (disposed || editor === null || monacoApi === null) return
  await nextTick()
  if (disposed || editor === null || monacoApi === null) return
  if (sideBySideActive.value) ensureBaselineEditor()
  applyEditorOptions()
  paint()
  editor.layout()
  baselineEditor?.layout()
  // Hiding the baseline half must not strand the keyboard on an element that
  // is no longer on screen.
  if (!sideBySideActive.value && baselineEditor?.hasWidgetFocus()) {
    editor.focus()
  }
}

/** Repaint the changed-line view for the buffer and the active diff layout. */
function paint(): void {
  if (disposed || monacoApi === null || editor === null || diffMarks === null) return
  const mode = diffMode()
  if (mode === 'off' || baseLines === null) {
    splitSearchLayout = null
    diffMarks.set([])
    clearInlineDiff()
    clearZones(editor, currentSpacerZones)
    baseDiffMarks?.set([])
    clearZones(baselineEditor, baseSpacerZones)
    findBridge?.refresh()
    return
  }

  const lines = bufferLines()
  const changes = diffLineArrays(baseLines, lines)

  if (mode === 'inline') {
    splitSearchLayout = null
    clearZones(editor, currentSpacerZones)
    baseDiffMarks?.set([])
    clearZones(baselineEditor, baseSpacerZones)
    diffMarks.set(diffDecorations(monacoApi, changes, 'inline'))
    paintRemovedLines(monacoApi, changes, baseLines)
    findBridge?.refresh()
    return
  }

  if (baselineEditor === null || baseDiffMarks === null) {
    splitSearchLayout = null
    diffMarks.set([])
    clearInlineDiff()
    clearZones(editor, currentSpacerZones)
    findBridge?.refresh()
    return
  }

  clearInlineDiff()
  diffMarks.set(diffDecorations(monacoApi, changes, 'split'))
  baseDiffMarks.set(baseDiffDecorations(monacoApi, changes))

  const layout: SplitSearchLayout = {
    changes,
    spacers: appliedSplitSpacers(changes),
    currentLineCount: lines.length
  }
  splitSearchLayout = layout
  paintSpacers(layout.spacers)

  secondarySearchLines = baseLines.map((text, index) => {
    const lineNumber = index + 1
    const anchorLine = currentLineForBaseLine(layout, lineNumber)
    return {
      key: `base:${lineNumber}`,
      text,
      order: [sideBySideRow(layout, 'base', lineNumber), 0, lineNumber, 0],
      scopeLine: anchorLine,
      anchorLine,
      baselineLine: lineNumber
    }
  })

  findBridge?.refresh()
}

/**
 * Fetch what HEAD holds for the file the first time a diff asks for it. The
 * answer, success or not (no repository, a symlink, a blob too large), is
 * settled once; a failure is said in the header rather than costing a retry on
 * every toggle.
 */
function ensureBaseline(): void {
  if (baseSettled || baseAsking) return
  baseAsking = true
  baseLoading.value = true
  void api.git.fileBase(props.path).then((result) => {
    baseAsking = false
    baseSettled = true
    baseLoading.value = false
    if (disposed) return

    if (result.ok) {
      baseLines = toLines(result.data.text)
      baseNotice.value = null
      if (baselineModel !== null && baseLines !== null) {
        baselineModel.setValue(baseLines.join('\n'))
      }
      hasBaseline.value = true
    } else {
      baseNotice.value =
        result.error.code === 'ENOTREPO'
          ? 'No git repository — no diff'
          : result.error.code === 'ENODIFF'
            ? 'No diff baseline'
            : result.error.message
      hasBaseline.value = false
    }
    void applyDiffView()
  })
}

// The diff controls are app-wide session preferences; toggling either one brings
// the viewer's layout up to date, and asking for a diff is what fetches the
// baseline of a clean file for the first time.
watch([editorDiff, editorDiffSideBySide], () => {
  if (editorDiff.value && !baseSettled) ensureBaseline()
  void applyDiffView()
})

watch(hasBaseline, () => {
  void applyDiffView()
})

/** Register the wrap and diff gestures on one of the viewer's editors. */
function installCommonEditorActions(
  target: MonacoApi.editor.IStandaloneCodeEditor,
  monaco: typeof MonacoApi,
  disposables: MonacoApi.IDisposable[],
  prefix: string
): void {
  disposables.push(
    target.addAction({
      id: `${prefix}.wrap`,
      label: 'Toggle Word Wrap',
      keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
      precondition: 'textInputFocus',
      run: () => toggleEditorWrap()
    })
  )
  disposables.push(
    target.addAction({
      id: `${prefix}.diff`,
      label: 'Toggle Diff',
      keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyD],
      precondition: 'textInputFocus',
      run: () => toggleEditorDiff()
    })
  )
  disposables.push(
    target.addAction({
      id: `${prefix}.diffSideBySide`,
      label: 'Toggle Side-by-Side Diff',
      keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyS],
      precondition: 'textInputFocus',
      run: () => toggleEditorDiffSideBySide()
    })
  )
}

/**
 * Viewing has no cursor — the caret is hidden by CSS (styles/viewer.css) — so
 * the vertical keys are a viewer's rather than an editor's: the arrows walk the
 * document a line at a time, the pages a screenful, and Home/End go to its ends.
 * Left as Monaco's own, they would move a caret the user cannot see, and the
 * view would not begin to move until that caret had walked past the bottom of
 * the screen. The baseline side of a side-by-side diff is always read-only and
 * cursorless, so it gets the same remap.
 *
 * The remap goes through `addAction` rather than `addCommand` on purpose. A
 * standalone editor's `addCommand` registers a *global* dynamic keybinding: its
 * `when` clause is only the context given here, with no editor scope, and
 * nothing unregisters it when the viewer closes. Such a binding then outlives
 * the viewer and its weight beats Monaco's built-in arrow keys, so a later
 * edit-mode (F4) editor has its Up/Down swallowed by a handler that triggers on
 * the disposed view editor — the caret never moves. `addAction` scopes the
 * binding to this editor's own `editorId` and returns a disposable, so the remap
 * is the viewer's alone and ends with it.
 */
function installViewerScrollKeys(
  target: MonacoApi.editor.IStandaloneCodeEditor,
  monaco: typeof MonacoApi,
  disposables: MonacoApi.IDisposable[],
  prefix: string
): void {
  const verticalKeys: Array<[number, string]> = [
    [monaco.KeyCode.UpArrow, 'scrollLineUp'],
    [monaco.KeyCode.DownArrow, 'scrollLineDown'],
    [monaco.KeyCode.PageUp, 'scrollPageUp'],
    [monaco.KeyCode.PageDown, 'scrollPageDown'],
    [monaco.KeyCode.Home, 'scrollEditorTop'],
    [monaco.KeyCode.End, 'scrollEditorBottom']
  ]
  for (const [key, handler] of verticalKeys) {
    disposables.push(
      target.addAction({
        id: `${prefix}.${handler}`,
        label: handler,
        keybindings: [key],
        // 'textInputFocus' keeps these off the find box, exactly as Monaco's
        // own core navigation does.
        precondition: 'textInputFocus',
        run: (view) => view.trigger('viewer', handler, null)
      })
    )
  }
}

/** The selected text on one line of the baseline, for seeding the find. */
function baselineFindSeed(
  target: MonacoApi.editor.IStandaloneCodeEditor
): string | null {
  const currentModel = target.getModel()
  const selection = target.getSelection()
  if (!currentModel || !selection || selection.isEmpty()) return null
  if (selection.startLineNumber !== selection.endLineNumber) return null
  const text = currentModel.getValueInRange(selection)
  return text.length > 0 && text.length <= 524288 ? text : null
}

/**
 * The baseline half of a side-by-side diff has no find widget of its own: one
 * search covers both sides, so its find gestures open or drive the primary
 * editor's unified find over both models. Dynamic actions beat Monaco's
 * built-in find bindings on this editor and keep the baseline from opening a
 * second widget.
 */
function installBaselineFindKeys(
  target: MonacoApi.editor.IStandaloneCodeEditor,
  monaco: typeof MonacoApi,
  disposables: MonacoApi.IDisposable[],
  prefix: string
): void {
  const open = (replace: boolean) => (): void => {
    void findBridge?.openFind(baselineFindSeed(target), replace)
  }
  const next = (): void => {
    void findBridge?.findNext()
  }
  const previous = (): void => {
    void findBridge?.findPrevious()
  }
  const actions: Array<{
    id: string
    label: string
    keybindings: number[]
    run: () => void
  }> = [
    {
      id: `${prefix}.find`,
      label: 'Find',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyF],
      run: open(false)
    },
    {
      id: `${prefix}.replace`,
      label: 'Replace',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyH],
      run: open(true)
    },
    {
      id: `${prefix}.findNext`,
      label: 'Find Next',
      keybindings: [monaco.KeyCode.F3],
      run: next
    },
    {
      id: `${prefix}.findPrevious`,
      label: 'Find Previous',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F3],
      run: previous
    },
    {
      id: `${prefix}.findNextSelection`,
      label: 'Find Next Selection',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.F3],
      run: next
    },
    {
      id: `${prefix}.findPreviousSelection`,
      label: 'Find Previous Selection',
      keybindings: [
        monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.F3
      ],
      run: previous
    }
  ]
  for (const action of actions) {
    disposables.push(
      target.addAction({
        id: action.id,
        label: action.label,
        keybindings: action.keybindings,
        precondition: 'textInputFocus',
        run: action.run
      })
    )
  }
}

async function save(): Promise<void> {
  const current = model
  if (!editable.value || !current || saving.value) return

  saving.value = true
  saveError.value = null

  const result = await api.fs.write(props.path, current.getValue())
  saving.value = false
  if (disposed) return

  if (!result.ok) {
    saveError.value = `${result.error.code}: ${result.error.message}`
    return
  }

  dirty.value = false
  saved.value = true
  if (savedTimer !== null) window.clearTimeout(savedTimer)
  savedTimer = window.setTimeout(() => {
    savedTimer = null
    saved.value = false
  }, 1500)
}

onMounted(async () => {
  // An edit of a truncated read would write back only the first chunk and
  // silently destroy the rest of the file, so that combination is refused
  // outright rather than opened read-only and hoped about.
  if (editable.value && truncated.value) {
    error.value = 'Too large to edit safely — only the first 8 MiB was read'
    loading.value = false
    return
  }

  let monaco: typeof MonacoApi
  try {
    monaco = await loadMonaco()
  } catch (cause) {
    if (disposed) return
    error.value = `Failed to load the editor: ${(cause as Error).message}`
    loading.value = false
    return
  }
  if (disposed) return
  monacoApi = monaco

  const element = host.value
  if (!element) return

  // The language is the file's name (and, failing that, its shebang), and Shiki
  // has to have that language's grammar before the model is made — otherwise the
  // first paint is plain text and the colours arrive a moment later. A language
  // Shiki does not have simply keeps Monaco's own tokenizer.
  const language = languageFor(monaco, props.content.path, props.content.text)
  editorLanguage = language
  await highlightLanguage(monaco, language)
  if (disposed) return

  model = monaco.editor.createModel(
    props.content.text,
    language,
    monaco.Uri.file(props.content.path)
  )

  editor = monaco.editor.create(element, {
    model,
    // Viewing is strictly read-only; editing is a normal writable buffer whose
    // only persistence is an explicit Ctrl+S through fs:write.
    readOnly: !editable.value,
    domReadOnly: !editable.value,
    theme: editorThemeId(),
    automaticLayout: true,
    fontFamily: monoFontStack(),
    fontSize: 12,
    // A pane's editor is half a window wide, so the minimap's strip costs more
    // than the overview it gives; the full-window overlay viewer still has room
    // for it. This is the in-pane editor's own setting, not a global one.
    minimap: { enabled: !editable.value },
    // Wrapped by default: a long line that runs off the edge is the common
    // nuisance, and the gesture (`Alt+Z`, or the header's Wrap button) turns it
    // off where code reads better unwrapped. See `useEditorWrap`.
    wordWrap: desiredWordWrap(),
    scrollBeyondLastLine: false,
    renderWhitespace: 'selection',
    // A viewer has no caret to point the current line out with (see below), so
    // the highlight would sit on a line nothing is on.
    renderLineHighlight: editable.value ? 'line' : 'none',
    stickyScroll: { enabled: false },
    smoothScrolling: animationsEnabled.value,
    padding: { top: 6, bottom: 6 }
  })

  // The wrap and diff gestures are the editor's in either mode: they are the
  // header buttons' keys, and the same gestures on the baseline side.
  installCommonEditorActions(editor, monaco, viewKeyDisposables, 'mc.editor')

  if (!editable.value) {
    installViewerScrollKeys(editor, monaco, viewKeyDisposables, 'mc.viewer')
  }

  const mainEditor = editor
  viewKeyDisposables.push(
    mainEditor.onDidScrollChange((event) => {
      syncScroll(mainEditor, baselineEditor, event)
    })
  )

  changeSubscription = model.onDidChangeContent(() => {
    dirty.value = true
    // A live preview is told about the buffer on a throttle, never per keystroke
    // — typesetting a document for every character typed would lag behind the
    // typing it is meant to follow.
    if (editable.value) schedulePreview()
  })

  // The changed-line view, once the diff is turned on. App.vue may already have
  // read a HEAD version to compare against; the diff is still hidden until the
  // viewer's Diff toggle asks for it.
  diffMarks = editor.createDecorationsCollection()

  if (props.base !== null) {
    baseLines = toLines(props.base)
    baseSettled = true
    hasBaseline.value = true
  } else if (editorDiff.value) {
    ensureBaseline()
  }

  // One find widget searches whichever secondary side the diff has: the inline
  // removed view zones, where a word only HEAD had would otherwise be invisible
  // to it, or the side-by-side baseline model, so its search covers both halves.
  findBridge = installDiffFind(monaco, editor, {
    getSecondaryLines: () => secondarySearchLines,
    onHighlight: handleFindHighlight,
    primaryMatchOrder: splitPrimaryMatchOrder,
    primaryPositionOrder: splitPrimaryPositionOrder,
    onSecondaryCurrent: handleSecondaryCurrent
  })

  // A file's diff is recomputed debounced while the diff is shown. A file whose
  // diff is hidden pays for no comparison and no baseline fetch while it is only
  // being read or edited; turning the diff on later fetches and paints then.
  diffSubscription = model.onDidChangeContent(() => {
    if (!editorDiff.value) return
    ensureBaseline()
    if (diffTimer !== null) window.clearTimeout(diffTimer)
    diffTimer = window.setTimeout(() => {
      diffTimer = null
      paint()
    }, DIFF_DEBOUNCE_MS)
  })

  if (editable.value) {
    // Ctrl/Cmd+S is the save gesture; the window-level handler lets it through
    // to the editor while the viewer is open. Registered through `addAction`
    // for the same reason as the read-only keys above: an unregistered global
    // binding from a previous viewer would shadow this one.
    viewKeyDisposables.push(
      editor.addAction({
        id: 'mc.viewer.save',
        label: 'Save',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
        run: () => {
          void save()
        }
      })
    )
  }

  loading.value = false
  editor.focus()
  void applyDiffView()
})

onBeforeUnmount(() => {
  disposed = true
  if (previewTimer !== null) {
    window.clearTimeout(previewTimer)
    previewTimer = null
    // The last keystrokes may still be waiting on the throttle: hand them over
    // before the buffer goes, so a live preview ends on the text that was typed.
    if (editable.value && model !== null) sendPreview()
  }
  if (savedTimer !== null) window.clearTimeout(savedTimer)
  savedTimer = null
  if (diffTimer !== null) window.clearTimeout(diffTimer)
  diffTimer = null
  changeSubscription?.dispose()
  changeSubscription = null
  diffSubscription?.dispose()
  diffSubscription = null
  findBridge?.dispose()
  findBridge = null
  splitSearchLayout = null
  diffMarks?.clear()
  diffMarks = null
  baseDiffMarks?.clear()
  baseDiffMarks = null
  baseFindMarks?.clear()
  baseFindMarks = null
  diffZones = []
  currentSpacerZones = []
  baseSpacerZones = []
  clearRemovedData()
  for (const disposable of viewKeyDisposables) disposable.dispose()
  viewKeyDisposables = []
  for (const disposable of baselineViewDisposables) disposable.dispose()
  baselineViewDisposables = []
  baselineEditor?.dispose()
  baselineEditor = null
  baselineModel?.dispose()
  baselineModel = null
  editor?.dispose()
  editor = null
  model?.dispose()
  model = null
})

/**
 * Whether the buffer has unsaved edits. App.vue owns the open/closed state and
 * stages the in-app discard dialog when this is true, so a close never discards
 * work silently — the viewer only reports the state, it does not ask.
 */
function isDirty(): boolean {
  return dirty.value
}

/** Hand the keyboard back to the editor after a cancelled discard. */
function focusEditor(): void {
  editor?.focus()
}

defineExpose({ isDirty, focusEditor, save })
</script>

<template>
  <section
    class="absolute inset-0 z-20 flex flex-col overflow-hidden border border-border bg-bg"
    @mousedown.stop
  >
    <div class="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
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
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
        <path d="M14 3v5h5" />
      </svg>
      <span class="shrink-0 text-ui font-medium text-fg-bright">{{ name }}</span>
      <span
        v-if="editable && dirty"
        class="shrink-0 text-selected"
        title="Unsaved changes"
        aria-label="Unsaved changes"
        >●</span
      >
      <span class="truncate font-mono text-ui-sm text-fg-dim" :title="path">{{ path }}</span>

      <span
        v-if="truncated"
        class="shrink-0 rounded bg-bg-alt px-1.5 py-0.5 text-ui-sm text-selected"
        title="Only the beginning of this file is shown"
      >
        truncated
      </span>
      <span v-if="saved" class="shrink-0 text-ui-sm text-fg-dim">saved</span>
      <span
        v-if="saveError"
        class="min-w-0 truncate text-ui-sm text-danger"
        :title="saveError"
      >
        {{ saveError }}
      </span>

      <div class="min-w-0 flex-1"></div>

      <span
        v-if="editorDiff && !hasBaseline && (baseNotice || baseLoading)"
        class="min-w-0 max-w-56 truncate text-ui-sm text-fg-dim"
        :title="baseNotice ?? 'Reading HEAD…'"
      >
        {{ baseNotice ?? 'Reading HEAD…' }}
      </span>

      <button
        type="button"
        class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm transition-colors"
        :class="
          editorWrap
            ? 'bg-hover text-fg-bright'
            : 'text-fg-dim hover:bg-hover hover:text-fg'
        "
        :title="editorWrap ? EDITOR_WRAP_ON_TOOLTIP : EDITOR_WRAP_OFF_TOOLTIP"
        :aria-pressed="editorWrap"
        @click="toggleEditorWrap"
      >
        Wrap
      </button>

      <button
        type="button"
        class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm transition-colors"
        :class="
          editorDiff
            ? 'bg-hover text-fg-bright'
            : 'text-fg-dim hover:bg-hover hover:text-fg'
        "
        :title="editorDiff ? EDITOR_DIFF_ON_TOOLTIP : EDITOR_DIFF_OFF_TOOLTIP"
        :aria-pressed="editorDiff"
        @click="toggleEditorDiff"
      >
        Diff
      </button>

      <button
        v-if="editorDiff"
        type="button"
        class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm transition-colors"
        :class="
          editorDiffSideBySide
            ? 'bg-hover text-fg-bright'
            : 'text-fg-dim hover:bg-hover hover:text-fg'
        "
        :title="
          editorDiffSideBySide ? EDITOR_DIFF_SPLIT_TOOLTIP : EDITOR_DIFF_INLINE_TOOLTIP
        "
        :aria-pressed="editorDiffSideBySide"
        @click="toggleEditorDiffSideBySide"
      >
        Side by side
      </button>

      <button
        v-if="editable"
        type="button"
        class="shrink-0 rounded px-1.5 py-0.5 text-ui-sm transition-colors"
        :class="dirty ? 'bg-cursor-band text-fg-bright hover:brightness-95' : 'text-fg-dim hover:bg-hover hover:text-fg'"
        :disabled="saving"
        title="Save (Ctrl+S)"
        @click="save"
      >
        Save
      </button>

      <button
        type="button"
        class="shrink-0 rounded p-0.5 text-fg-dim transition-colors hover:bg-hover hover:text-fg"
        title="Close (Esc)"
        @click="emit('close')"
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
    </div>

    <div class="relative min-h-0 flex-1">
      <p
        v-if="error"
        class="flex h-full items-center justify-center px-4 text-center text-ui text-danger"
      >
        {{ error }}
      </p>
      <div v-else class="flex h-full min-h-0 w-full flex-col">
        <div
          v-if="sideBySideActive"
          class="flex h-5 shrink-0 border-b border-border bg-surface text-ui-sm text-fg-dim"
        >
          <span
            class="flex w-1/2 shrink-0 items-center border-r border-border px-2"
            >HEAD</span
          >
          <span class="flex min-w-0 flex-1 items-center px-2">Working copy</span>
        </div>
        <div class="flex min-h-0 flex-1">
          <div
            v-show="sideBySideActive"
            class="h-full w-1/2 shrink-0 overflow-hidden border-r border-border"
          >
            <div ref="baseHost" class="h-full w-full viewer-no-cursor"></div>
          </div>
          <div class="h-full min-w-0 flex-1">
            <div
              ref="host"
              class="h-full w-full"
              :class="{ 'viewer-no-cursor': !editable }"
            ></div>
          </div>
        </div>
      </div>

      <p
        v-if="loading"
        class="absolute inset-0 flex items-center justify-center text-ui text-fg-dim"
      >
        Loading…
      </p>
    </div>
  </section>
</template>
