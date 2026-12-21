import type * as MonacoApi from 'monaco-editor'
import { findTextMatches, type TextMatchOptions } from '@shared/diffSearch'

/**
 * One find widget over more than one body of text.
 *
 * Monaco's find widget asks the editor's model for matches. In an inline diff
 * the removed side is a view zone and not in that model, and in a side-by-side
 * diff the baseline is a second editor with its own widget. This bridge folds
 * the other side into the primary editor's find: it searches the secondary
 * lines with the same options, merges their matches into the widget's ordered
 * match list, and maps each secondary match onto a distinct zero-width position
 * in the primary model so the widget's count, next/previous navigation and
 * reveal keep working with real ranges. The viewer highlights the secondary
 * editor matching the current one (or paints the match into the inline removed
 * row its own way).
 *
 * Monaco's find model is not exposed through its public API, so the bridge
 * attaches to the contribution's model instance when the find widget opens. It
 * replaces only that instance's research and navigation; replacement and
 * replace-all still run on the editable buffer alone, since a removed line or
 * the read-only baseline has nothing to rewrite.
 */

export interface SecondarySearchLine {
  /** Stable key for the line, also used to highlight its DOM row. */
  key: string
  text: string
  /**
   * First four components of the match's ordering key. The match's column is
   * appended as the fifth, so a secondary match and a primary match in the same
   * visual row can sit on either side of each other deterministically.
   */
  order: readonly [number, number, number, number]
  /** The primary-model line used to filter a find-in-selection scope. */
  scopeLine: number
  /** The primary-model line a secondary match's synthetic selection sits on. */
  anchorLine: number
  /** The baseline model line when the secondary side is a real editor. */
  baselineLine?: number
}

export interface SecondarySearchMatch {
  lineKey: string
  /** 0-based half-open columns into the line's text. */
  start: number
  end: number
  baselineLine?: number
}

export interface DiffFindHighlight {
  matches: SecondarySearchMatch[]
  current: SecondarySearchMatch | null
}

export type FindOrder = readonly [number, number, number, number, number]

export interface DiffFindOptions {
  /** The secondary lines currently searchable, in document order. */
  getSecondaryLines(): SecondarySearchLine[]
  /** Called whenever the secondary matches or the current one changes. */
  onHighlight(highlight: DiffFindHighlight): void
  /** Ordering key of a primary match; document line order when omitted. */
  primaryMatchOrder?(range: MonacoApi.IRange): FindOrder
  /** Ordering key of a primary editor position; document line order by default. */
  primaryPositionOrder?(position: MonacoApi.IPosition): FindOrder
  /**
   * A secondary match became current (`select` true), or a primary match did
   * (`match` null, `select` true). The viewer selects and reveals it in the
   * baseline editor where there is one; inline removed lines only need the
   * highlight callback.
   */
  onSecondaryCurrent?(match: SecondarySearchMatch | null, select: boolean): void
}

export interface DiffFindBridge {
  /** Re-run the active search after the secondary side or the buffer changed. */
  refresh(): void
  /** Open the primary editor's find widget, optionally seeded with text. */
  openFind(seed?: string | null, replace?: boolean): Promise<void>
  /** Advance the unified search, opening its widget when it is closed. */
  findNext(): Promise<void>
  /** Step the unified search backward, opening its widget when it is closed. */
  findPrevious(): Promise<void>
  dispose(): void
}

const MATCHES_LIMIT = 19999

interface FindStateLike {
  readonly searchString: string
  readonly isRegex: boolean
  readonly matchCase: boolean
  readonly wholeWord: boolean
  readonly isRevealed: boolean
  onFindReplaceStateChange(
    listener: (event: { isRevealed?: boolean }) => void
  ): MonacoApi.IDisposable
  changeMatchInfo(
    matchesPosition: number,
    matchesCount: number,
    currentMatch?: MonacoApi.IRange | null
  ): void
  canNavigateForward(): boolean
  canNavigateBack(): boolean
}

interface FindDecorationsLike {
  set(matches: RawFindMatch[], findScopes: MonacoApi.IRange[] | null): void
  setCurrentFindMatch(match: MonacoApi.IRange | null): void
  getFindScopes(): MonacoApi.IRange[] | null
}

interface RawFindMatch {
  range: MonacoApi.IRange
  matches: string[] | null
}

interface FindModelLike {
  _decorations: FindDecorationsLike
  _findMatches(
    findScopes: MonacoApi.IRange[] | null,
    captureMatches: boolean,
    limitResultCount: number
  ): RawFindMatch[]
  research(
    moveCursor: boolean,
    newFindScope?: MonacoApi.IRange | MonacoApi.IRange[] | null
  ): void
  moveToNextMatch(): void
  moveToPrevMatch(): void
  moveToMatch(index: number): void
  _setCurrentFindMatch(match: unknown): void
  _moveToNextMatch(after: unknown): void
  _moveToPrevMatch(before: unknown, isRecursed?: boolean): void
}

interface FindControllerLike {
  _model: FindModelLike | null
  getState(): FindStateLike
  start: (...args: unknown[]) => Promise<void>
  moveToNextMatch(): boolean
  moveToPrevMatch(): boolean
  goToMatch(index: number): boolean
}

interface BufferSearchEntry {
  kind: 'buffer'
  key: string
  range: MonacoApi.IRange
  matches: string[] | null
  order: FindOrder
}

interface SecondarySearchEntry {
  kind: 'secondary'
  key: string
  range: MonacoApi.IRange
  match: SecondarySearchMatch
  order: FindOrder
  anchorLine: number
}

type SearchEntry = BufferSearchEntry | SecondarySearchEntry

function compareOrder(a: FindOrder, b: FindOrder): number {
  for (let i = 0; i < 5; i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

function defaultPositionOrder(position: MonacoApi.IPosition): FindOrder {
  return [position.lineNumber, 1, 0, 0, position.column]
}

function positionFrom(value: unknown): MonacoApi.IPosition | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as { lineNumber?: unknown; column?: unknown }
  if (typeof candidate.lineNumber === 'number' && typeof candidate.column === 'number') {
    return { lineNumber: candidate.lineNumber, column: candidate.column }
  }
  return null
}

function rangeFrom(value: unknown): MonacoApi.IRange | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as {
    range?: unknown
    startLineNumber?: unknown
    startColumn?: unknown
    endLineNumber?: unknown
    endColumn?: unknown
  }
  if (typeof candidate.range === 'object' && candidate.range !== null) {
    return rangeFrom(candidate.range)
  }
  if (
    typeof candidate.startLineNumber === 'number' &&
    typeof candidate.startColumn === 'number' &&
    typeof candidate.endLineNumber === 'number' &&
    typeof candidate.endColumn === 'number'
  ) {
    return candidate as MonacoApi.IRange
  }
  return null
}

function sameRange(a: MonacoApi.IRange, b: MonacoApi.IRange): boolean {
  return (
    a.startLineNumber === b.startLineNumber &&
    a.startColumn === b.startColumn &&
    a.endLineNumber === b.endLineNumber &&
    a.endColumn === b.endColumn
  )
}

function rangeKey(range: MonacoApi.IRange): string {
  return `${range.startLineNumber}:${range.startColumn}-${range.endLineNumber}:${range.endColumn}`
}

/**
 * Bind the unified find to one editor. Returns a handle the viewer uses to
 * re-run research when its diff is repainted, to open or navigate the find from
 * the secondary editor, and to release the state listener when the editor
 * closes.
 */
export function installDiffFind(
  monaco: typeof MonacoApi,
  editor: MonacoApi.editor.IStandaloneCodeEditor,
  options: DiffFindOptions
): DiffFindBridge {
  const found = editor.getContribution(
    'editor.contrib.findController'
  ) as unknown as FindControllerLike | null
  if (found === null) {
    return {
      refresh: () => {},
      openFind: async () => {},
      findNext: async () => {},
      findPrevious: async () => {},
      dispose: () => {}
    }
  }
  const contribution: FindControllerLike = found

  const state = contribution.getState()
  const patchedModels = new WeakSet<object>()
  let activeModel: FindModelLike | null = null
  let decorations: FindDecorationsLike | null = null
  let entries: SearchEntry[] = []
  let currentIndex = -1
  let currentKey: string | null = null

  function primaryMatchOrder(range: MonacoApi.IRange): FindOrder {
    if (options.primaryMatchOrder) return options.primaryMatchOrder(range)
    return [range.startLineNumber, 1, 0, 0, range.startColumn]
  }

  function primaryPositionOrder(position: MonacoApi.IPosition): FindOrder {
    if (options.primaryPositionOrder) return options.primaryPositionOrder(position)
    return defaultPositionOrder(position)
  }

  function emitHighlight(): void {
    const matches: SecondarySearchMatch[] = []
    let current: SecondarySearchMatch | null = null
    for (const entry of entries) {
      if (entry.kind !== 'secondary') continue
      matches.push(entry.match)
      if (currentIndex >= 0 && entries[currentIndex] === entry) current = entry.match
    }
    options.onHighlight({ matches, current })
  }

  function resolveScopes(
    newFindScope?: MonacoApi.IRange | MonacoApi.IRange[] | null
  ): MonacoApi.IRange[] | null {
    let findScopes: MonacoApi.IRange[] | null = null
    if (typeof newFindScope !== 'undefined') {
      if (newFindScope !== null) {
        findScopes = Array.isArray(newFindScope) ? [...newFindScope] : [newFindScope]
      }
    } else {
      findScopes = decorations?.getFindScopes() ?? null
    }

    if (findScopes === null) return null
    const model = editor.getModel()
    if (!model) return findScopes
    return findScopes.map((findScope) => {
      if (findScope.startLineNumber !== findScope.endLineNumber) {
        let endLineNumber = findScope.endLineNumber
        if (findScope.endColumn === 1) endLineNumber -= 1
        const line = Math.max(1, endLineNumber)
        return new monaco.Range(
          findScope.startLineNumber,
          1,
          line,
          model.getLineMaxColumn(line)
        )
      }
      return findScope
    })
  }

  function inScopes(scopes: MonacoApi.IRange[] | null, line: number): boolean {
    if (scopes === null) return true
    return scopes.some(
      (scope) => line >= scope.startLineNumber && line <= scope.endLineNumber
    )
  }

  function assignSyntheticRanges(sorted: SearchEntry[]): void {
    const model = editor.getModel()
    if (!model) return
    const lineCount = Math.max(1, model.getLineCount())
    const groups = new Map<number, SecondarySearchEntry[]>()
    for (const entry of sorted) {
      if (entry.kind !== 'secondary') continue
      const group = groups.get(entry.anchorLine) ?? []
      group.push(entry)
      groups.set(entry.anchorLine, group)
    }

    for (const [anchorLine, group] of groups) {
      // The secondary match sits beside a primary line, often with several
      // matches sharing it (a removed block, or two sides on one row). Give
      // each a distinct zero-width position so Monaco's decoration service and
      // find widget can tell them apart.
      let line = Math.max(1, Math.min(anchorLine, lineCount))
      let column = 1
      for (const entry of group) {
        while (true) {
          if (line > lineCount) {
            const last = lineCount
            const lastColumn = model.getLineMaxColumn(last)
            entry.range = new monaco.Range(last, lastColumn, last, lastColumn)
            break
          }
          const maxColumn = model.getLineMaxColumn(line)
          if (column <= maxColumn) {
            entry.range = new monaco.Range(line, column, line, column)
            column += 1
            break
          }
          line += 1
          column = 1
        }
      }
    }
  }

  function collectEntries(findScopes: MonacoApi.IRange[] | null): SearchEntry[] {
    const model = activeModel
    if (!model) return []
    const raw = model._findMatches(findScopes, false, MATCHES_LIMIT)
    const result: SearchEntry[] = []

    for (const match of raw) {
      result.push({
        kind: 'buffer',
        key: `b:${rangeKey(match.range)}`,
        range: match.range,
        matches: match.matches,
        order: primaryMatchOrder(match.range)
      })
    }

    const wordSeparators =
      editor.getOption(monaco.editor.EditorOption.wordSeparators) ?? null
    const matchOptions: TextMatchOptions = {
      isRegex: state.isRegex,
      matchCase: state.matchCase,
      wholeWord: state.wholeWord,
      wordSeparators
    }
    for (const line of options.getSecondaryLines()) {
      if (!inScopes(findScopes, line.scopeLine)) continue
      for (const bounds of findTextMatches(line.text, state.searchString, matchOptions)) {
        const order: FindOrder = [
          line.order[0],
          line.order[1],
          line.order[2],
          line.order[3],
          bounds.start
        ]
        result.push({
          kind: 'secondary',
          key: `s:${line.key}:${bounds.start}:${bounds.end}`,
          range: new monaco.Range(1, 1, 1, 1),
          match: {
            lineKey: line.key,
            start: bounds.start,
            end: bounds.end,
            baselineLine: line.baselineLine
          },
          order,
          anchorLine: line.anchorLine
        })
      }
    }

    result.sort((a, b) => compareOrder(a.order, b.order))
    const limited = result.slice(0, MATCHES_LIMIT)
    assignSyntheticRanges(limited)
    return limited
  }

  function refreshCurrentDecoration(entry: SearchEntry): void {
    if (!decorations) return
    decorations.setCurrentFindMatch(entry.kind === 'buffer' ? entry.range : null)
  }

  function selectEntry(index: number, select: boolean): void {
    const entry = entries[index]
    if (!entry) return
    currentIndex = index
    currentKey = entry.key
    if (!select) {
      state.changeMatchInfo(index + 1, entries.length, undefined)
      emitHighlight()
      return
    }

    refreshCurrentDecoration(entry)
    state.changeMatchInfo(index + 1, entries.length, entry.range)
    emitHighlight()
    editor.setSelection(entry.range)
    editor.revealRangeInCenterIfOutsideViewport(entry.range, 0)
    options.onSecondaryCurrent?.(
      entry.kind === 'secondary' ? entry.match : null,
      true
    )
  }

  function runResearch(
    moveCursor: boolean,
    newFindScope?: MonacoApi.IRange | MonacoApi.IRange[] | null
  ): void {
    if (!activeModel || !decorations) return
    const findScopes = resolveScopes(newFindScope)
    entries = collectEntries(findScopes)

    const bufferMatches: RawFindMatch[] = []
    for (const entry of entries) {
      if (entry.kind === 'buffer') {
        bufferMatches.push({ range: entry.range, matches: entry.matches })
      }
    }
    decorations.set(bufferMatches, findScopes)

    if (entries.length === 0) {
      currentIndex = -1
      currentKey = null
      state.changeMatchInfo(0, 0, undefined)
      emitHighlight()
      return
    }

    const selection = editor.getSelection()
    const start = selection?.getStartPosition() ?? new monaco.Position(1, 1)
    const selectionOrder = primaryPositionOrder(start)
    let index = entries.findIndex((entry) => compareOrder(entry.order, selectionOrder) >= 0)
    if (index < 0) index = entries.length - 1

    const moveOnType =
      moveCursor && editor.getOption(monaco.editor.EditorOption.find).cursorMoveOnType
    if (moveOnType) {
      selectEntry(index, true)
      return
    }

    currentIndex = index
    currentKey = entries[index]?.key ?? null
    state.changeMatchInfo(index + 1, entries.length, undefined)
    emitHighlight()
  }

  function currentEntryIndex(): number {
    const entry = currentIndex >= 0 ? entries[currentIndex] : undefined
    if (!entry || entry.key !== currentKey) return -1
    // Research on a state change records which match the count points at
    // without selecting it; navigation must start from the editor's selection
    // in that case, not treat the indicated match as already landed on.
    const selection = editor.getSelection()
    if (!selection || !sameRange(selection, entry.range)) return -1
    return currentIndex
  }

  function nextIndexFromSelection(): number {
    if (entries.length === 0) return -1
    const existing = currentEntryIndex()
    if (existing >= 0) {
      let index = existing + 1
      if (index >= entries.length) {
        index = state.canNavigateForward() ? 0 : entries.length - 1
      }
      return index
    }
    const position =
      editor.getSelection()?.getEndPosition() ?? new monaco.Position(1, 1)
    const order = primaryPositionOrder(position)
    let index = entries.findIndex((entry) => compareOrder(entry.order, order) >= 0)
    if (index < 0) index = state.canNavigateForward() ? 0 : entries.length - 1
    return index
  }

  function previousIndexFromSelection(): number {
    if (entries.length === 0) return -1
    const existing = currentEntryIndex()
    if (existing >= 0) {
      let index = existing - 1
      if (index < 0) index = state.canNavigateBack() ? entries.length - 1 : 0
      return index
    }
    const position =
      editor.getSelection()?.getStartPosition() ?? new monaco.Position(1, 1)
    const order = primaryPositionOrder(position)
    let index = -1
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      if (entry && compareOrder(entry.order, order) <= 0) {
        index = i
        break
      }
    }
    if (index < 0) index = state.canNavigateBack() ? entries.length - 1 : 0
    return index
  }

  function moveNextAfter(after: unknown): void {
    const position = positionFrom(after) ?? editor.getPosition()
    if (!position || entries.length === 0) return
    const order = primaryPositionOrder(position)
    let index = entries.findIndex((entry) => compareOrder(entry.order, order) >= 0)
    if (index < 0) index = state.canNavigateForward() ? 0 : entries.length - 1
    selectEntry(index, true)
  }

  function movePreviousBefore(before: unknown): void {
    const position = positionFrom(before) ?? editor.getPosition()
    if (!position || entries.length === 0) return
    const order = primaryPositionOrder(position)
    let index = -1
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      if (entry && compareOrder(entry.order, order) <= 0) {
        index = i
        break
      }
    }
    if (index < 0) index = state.canNavigateBack() ? entries.length - 1 : 0
    selectEntry(index, true)
  }

  function setCurrentMatch(match: unknown): void {
    const range = rangeFrom(match)
    if (!range) {
      currentIndex = -1
      currentKey = null
      decorations?.setCurrentFindMatch(null)
      emitHighlight()
      options.onSecondaryCurrent?.(null, true)
      return
    }
    const index = entries.findIndex(
      (entry) => entry.kind === 'buffer' && sameRange(entry.range, range)
    )
    if (index >= 0) {
      selectEntry(index, true)
      return
    }
    currentIndex = -1
    currentKey = null
    decorations?.setCurrentFindMatch(range)
    editor.setSelection(range)
    editor.revealRangeInCenterIfOutsideViewport(range, 0)
    emitHighlight()
    options.onSecondaryCurrent?.(null, true)
  }

  function patchModel(): void {
    const model = contribution._model
    if (!model || patchedModels.has(model)) return
    patchedModels.add(model)
    activeModel = model
    decorations = model._decorations

    model.research = (moveCursor, newFindScope) => runResearch(moveCursor, newFindScope)
    model.moveToNextMatch = () => {
      const index = nextIndexFromSelection()
      if (index >= 0) selectEntry(index, true)
    }
    model.moveToPrevMatch = () => {
      const index = previousIndexFromSelection()
      if (index >= 0) selectEntry(index, true)
    }
    model.moveToMatch = (index: number) => {
      if (entries.length === 0) return
      const clamped = Math.max(0, Math.min(entries.length - 1, index))
      selectEntry(clamped, true)
    }
    model._moveToNextMatch = (after: unknown) => moveNextAfter(after)
    model._moveToPrevMatch = (before: unknown) => movePreviousBefore(before)
    model._setCurrentFindMatch = (match: unknown) => setCurrentMatch(match)
  }

  function refresh(): void {
    if (!state.isRevealed) return
    patchModel()
    if (activeModel && decorations) runResearch(false)
  }

  async function openFind(seed: string | null = null, replace = false): Promise<void> {
    editor.focus()
    const wantReplace =
      replace && !editor.getOption(monaco.editor.EditorOption.readOnly)
    const newState =
      seed !== null && seed !== '' ? { searchString: seed } : undefined
    await contribution.start(
      {
        forceRevealReplace: wantReplace,
        seedSearchStringFromSelection: 'none',
        seedSearchStringFromNonEmptySelection: false,
        seedSearchStringFromGlobalClipboard: false,
        shouldFocus: 1,
        shouldAnimate: true,
        updateSearchScope: false,
        loop: editor.getOption(monaco.editor.EditorOption.find).loop
      },
      newState
    )
  }

  async function findNext(): Promise<void> {
    if (!contribution._model) await openFind()
    contribution.moveToNextMatch()
  }

  async function findPrevious(): Promise<void> {
    if (!contribution._model) await openFind()
    contribution.moveToPrevMatch()
  }

  const mutableController = contribution as unknown as {
    start: (...args: unknown[]) => Promise<void>
  }
  const originalStart = mutableController.start.bind(contribution)
  mutableController.start = async (...args: unknown[]) => {
    await originalStart(...args)
    patchModel()
    refresh()
  }

  const stateSubscription = state.onFindReplaceStateChange((event) => {
    if (event.isRevealed && !state.isRevealed) {
      entries = []
      currentIndex = -1
      currentKey = null
      activeModel = null
      decorations = null
      options.onHighlight({ matches: [], current: null })
      options.onSecondaryCurrent?.(null, false)
    }
  })

  patchModel()

  return {
    refresh,
    openFind,
    findNext,
    findPrevious,
    dispose: () => {
      stateSubscription.dispose()
      entries = []
      currentIndex = -1
      currentKey = null
      activeModel = null
      decorations = null
    }
  }
}
