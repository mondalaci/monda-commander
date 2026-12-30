import { COMMIT_KEY } from '@shared/git'
import { EDITOR_WRAP_KEY } from '@shared/editorWrap'
import { EDITOR_DIFF_KEY, EDITOR_DIFF_SPLIT_KEY } from '@shared/editorDiff'
import { HIDE_MODE_KEY } from '@shared/hide'
import {
  PDF_FIT_PAGE_KEY,
  PDF_FIT_WIDTH_KEY,
  PDF_ROTATE_BACK_KEY,
  PDF_ROTATE_KEY,
  PDF_ZOOM_IN_KEY,
  PDF_ZOOM_OUT_KEY
} from '@shared/pdf'
import { QUICK_CD_KEY } from '@shared/quickCd'
import { TRANSFER_PILLS_LABEL } from '@shared/transfer'
import { VIEW_MODE_KEY } from '@shared/viewMode'
import type { PreviewKind } from '@renderer/lib/preview'
import { MOUNT_MENU_KEY } from '@renderer/lib/mountMenu'
import { NEW_WORKSPACE_KEY, PANE_HOST_KEY } from '@renderer/lib/hostPicker'
import { CENTER_PANES_KEY } from '@shared/panes'

/**
 * The F1 help is not a manual. It annotates the surface that is on screen:
 * every callout names a region the user can actually see, and says what the
 * keyboard and the pointer do there. The content therefore lives in a builder
 * rather than in a document — it is a function of the pane's mode, the terminal,
 * the cursor's media and whatever is being displayed.
 *
 * `HelpOverlay.vue` owns the drawing and the placement; this module only says
 * what is worth saying. A topic is a `data-help` attribute the views carry, so
 * the overlay can find the element again by query rather than holding a ref into
 * a component it does not own. The pane-scoped ones are read inside
 * `[data-help-pane="active"]`, which is the one pane the keys act on.
 */
export type HelpPlacement = 'above' | 'below' | 'left' | 'right' | 'inside'

export interface HelpHint {
  /** Keycaps drawn before the words. Empty for a hint that is only a note. */
  keys: string[]
  text: string
}

export interface HelpEntry {
  id: string
  /** A `data-help` topic selector, scoped to the active pane where there is one. */
  selector?: string
  title: string
  hints: HelpHint[]
  placement?: HelpPlacement
  /** A card wide enough for several key groups on one line. */
  wide?: boolean
  /**
   * A card about the surface as a whole rather than one element: it has no
   * pointer and is placed in the emptiest part of the screen, away from the
   * bubbles that do point at something.
   */
  free?: boolean
}

export interface HelpContext {
  terminalExpanded: boolean
  archiveMode: boolean
  quickCd: boolean
  findActive: boolean
  findScanning: boolean
  commitList: boolean
  thumbnails: boolean
  columnEdit: boolean
  searchActive: boolean
  hideListed: boolean
  hasGit: boolean
  /**
   * Whether the cursor is on a path git reports as deleted — a struck-through row
   * the directory no longer holds. Every ordinary cursor gesture refuses it, so
   * the card says the two it does have rather than promising the rest.
   */
  cursorDeleted: boolean
  /** Whether the pane title carries the filesystem occupancy chip. */
  hasDisk: boolean
  previewKind: PreviewKind | null
  /** Whether a display is up at all, even on a row that has nothing to show. */
  displayActive: boolean
  displayKind: PreviewKind | null
  displayFullscreen: boolean
  viewerMode: 'view' | 'edit' | null
  editingDoc: boolean
}

const ACTIVE = '[data-help-pane="active"]'
const INACTIVE = '[data-help-pane="inactive"]'

/** A topic inside the active pane. */
function at(topic: string): string {
  return `${ACTIVE} [data-help="${topic}"]`
}

function key(keys: string[], text: string): HelpHint {
  return { keys, text }
}

/** The hint groups the cursor row owns, trimmed of the ones a mode cannot use. */
function rowHints(ctx: HelpContext): HelpHint[] {
  // A deleted path has no bytes behind it, so opening, editing, renaming and the
  // transfers are all refused by it; the two gestures it does carry are its
  // row menu's Restore and the commit list that finishes the deletion.
  if (ctx.cursorDeleted) {
    return [
      key([], 'Deleted in git — the path is not on disk.'),
      key(['F2'], 'row menu — restore'),
      key([COMMIT_KEY], 'commit the deletion')
    ]
  }

  // An archive is read-only, and its rows are not files its folder could be
  // moved or renamed in: there is nothing to edit, mark or transfer here. What
  // can be done with them is take them out — to the folder the archive is named
  // after, beside it.
  if (ctx.archiveMode) {
    return [
      key(['Enter'], 'open'),
      key(['F3'], 'view'),
      key(['F5'], 'extract'),
      key(['Ctrl+Enter'], 'full screen'),
      key([], 'Read-only: nothing in here can be written.')
    ]
  }

  return [
    key(['Enter', 'double-click'], 'open'),
    key(['F3'], 'view'),
    key(['F4'], 'edit'),
    key(['Ctrl+Enter'], 'full screen'),
    ...(ctx.previewKind !== null && ctx.previewKind !== 'audio'
      ? [key(['Ctrl+Alt+Enter'], 'preview wider in the other pane')]
      : []),
    key(['Shift+Enter'], 'open with the system'),
    key(['Alt+O'], 'show in the other pane'),
    key(['Shift+F6'], 'rename'),
    key(['Insert'], 'mark & down'),
    key(['*'], 'all files'),
    key(['+', '-'], 'select group'),
    key(['right-click'], 'mark'),
    key(['hold right', 'F2'], 'row menu')
  ]
}

/** What the preview box in the footer can be asked to do, by what it holds. */
function previewHints(kind: PreviewKind): HelpHint[] {
  switch (kind) {
    case 'video':
      return [
        key(['Enter', 'double-click'], 'enlarge in the other pane'),
        key(['Ctrl+Alt+Enter'], 'widen the preview pane'),
        key(['click'], 'play / pause'),
        key(['wheel'], 'seek'),
        key(['triple-click'], 'full screen')
      ]
    case 'pdf':
      return [
        key(['Enter', 'double-click'], 'open in the other pane'),
        key(['Ctrl+Alt+Enter'], 'widen the preview pane'),
        key(['←', '→'], 'turn the page'),
        key(['triple-click'], 'full screen')
      ]
    case 'model':
      return [
        key(['Enter', 'double-click'], 'enlarge in the other pane'),
        key(['Ctrl+Alt+Enter'], 'widen the preview pane'),
        key(['triple-click'], 'full screen')
      ]
    case 'image':
      return [
        key(['Enter', 'double-click'], 'enlarge in the other pane'),
        key(['Ctrl+Alt+Enter'], 'widen the preview pane'),
        key(['triple-click'], 'full screen')
      ]
    case 'audio':
      return [
        key(['Enter', 'Space'], 'play / pause'),
        key(['←', '→'], 'seek'),
        key(['Esc'], 'stop and put the row back')
      ]
    case 'doc':
      // A typeset document has no footer box: it is read in a display only.
      return []
    case 'sheet':
      // A spreadsheet is a grid in the display, not a thumbnail in the strip.
      return []
  }
}

/** What the display, enlarged in a pane or over the window, answers to. */
function displayHints(kind: PreviewKind): HelpHint[] {
  switch (kind) {
    case 'video':
      return [
        key(['Esc'], 'leave the display'),
        key(['Space'], 'play / pause'),
        key(['←', '→'], 'seek ten seconds'),
        key(['double-click'], 'fill the window')
      ]
    case 'pdf':
      return [
        key(['Esc'], 'leave the display'),
        key(['wheel'], 'scroll the document'),
        key(['Ctrl+wheel'], 'zoom at the pointer'),
        key(['middle-drag'], 'pan'),
        key([PDF_FIT_WIDTH_KEY], 'fit the width'),
        key([PDF_FIT_PAGE_KEY], 'fit a whole page'),
        key([PDF_ZOOM_IN_KEY, PDF_ZOOM_OUT_KEY], 'zoom'),
        key([PDF_ROTATE_KEY, PDF_ROTATE_BACK_KEY], 'rotate the pages'),
        key(['←', '→'], 'turn the page')
      ]
    case 'model':
      return [
        key(['Esc', 'right-click'], 'leave the display'),
        key(['drag'], 'turn the model'),
        key(['wheel'], 'zoom'),
        key(['middle-drag'], 'pan'),
        key(['double-click'], 'fill the window')
      ]
    case 'doc':
      return [
        key(['Esc'], 'leave the display'),
        key(['wheel'], 'scroll'),
        key(['drag'], 'select text'),
        key(['Ctrl+C'], 'copy the selection'),
        key(['click'], 'a link follows it here')
      ]
    case 'sheet':
      return [
        key(['Esc', 'right-click'], 'leave the display'),
        key(['Arrows'], 'move between cells'),
        key(['Tab'], 'back to the file list'),
        key(['type', 'Enter', 'F2'], 'edit a cell'),
        key(['Delete'], 'clear selected cells'),
        key(['Ctrl+C', 'Ctrl+V'], 'copy / paste'),
        key(['Ctrl+Z'], 'undo'),
        key(['Ctrl+S'], 'save'),
        key(['click', 'drag'], 'select cells')
      ]
    case 'image':
      return [
        key(['Esc'], 'leave the display'),
        key(['double-click'], 'fill the window')
      ]
    case 'audio':
      return []
  }
}

/**
 * The entries for the surface as it stands. The order is the reading order the
 * overlay lays them out in: chrome first, then the active pane from its title
 * down to its footer, then whatever covers the window.
 */
export function buildHelpEntries(ctx: HelpContext): HelpEntry[] {
  // The viewer is an overlay over everything, so nothing behind it is the thing
  // the keys are about.
  if (ctx.viewerMode !== null) {
    const hints = [key(['Esc'], 'close'), key(['Ctrl+F'], 'find in the file')]
    if (ctx.viewerMode === 'edit') hints.push(key(['Ctrl+S'], 'save'))
    hints.push(key([EDITOR_WRAP_KEY], 'wrap long lines'))
    hints.push(key([EDITOR_DIFF_KEY], 'show/hide diff against HEAD'))
    hints.push(key([EDITOR_DIFF_SPLIT_KEY], 'side-by-side diff'))
    return [
      {
        id: 'viewer',
        selector: '[data-help="viewer"]',
        title: ctx.viewerMode === 'edit' ? 'Editor' : 'Viewer',
        placement: 'inside',
        wide: true,
        hints
      }
    ]
  }

  // A full-screen display covers the tab strip, both panes and the terminal: the
  // same display, but there is no other surface left to annotate.
  if (ctx.displayFullscreen && ctx.displayActive) {
    return [
      {
        id: 'display-full',
        selector: '[data-help="pane-display"]',
        title: 'Full-screen display',
        placement: 'inside',
        wide: true,
        hints:
          ctx.displayKind !== null
            ? displayHints(ctx.displayKind)
            : [key(['Esc'], 'leave the display')]
      }
    ]
  }

  const entries: HelpEntry[] = []

  entries.push({
    id: 'tabs',
    selector: '[data-help="tabs"]',
    title: 'Workspaces',
    // The strip is at the top-left, and the row beside it is empty title-bar
    // space: a card there covers no pane and refuses to compete with the pane's
    // own title and header for the top of the window.
    placement: 'right',
    wide: true,
    hints: [
      key(['click'], 'switch'),
      key([NEW_WORKSPACE_KEY], 'new tab'),
      key(['Ctrl+W'], 'close tab'),
      key(['Ctrl+PgUp', 'Ctrl+PgDn'], 'step tabs'),
      key(['drag'], 'reorder')
    ]
  })

  // A background transfer is a title-bar control like the tabs, so it is
  // annotated when one is parked; with none there, the overlay simply finds no
  // element and draws no card for it.
  entries.push({
    id: 'transfer-pill',
    selector: '[data-help="transfer-pill"]',
    title: 'Background transfer',
    placement: 'below',
    wide: true,
    hints: [
      key(['click'], 'bring the transfer back'),
      key([TRANSFER_PILLS_LABEL], 'jump to the pills'),
      key(['←', '→'], 'between them'),
      key(['Enter'], 'restore the focused one')
    ]
  })

  entries.push({
    id: 'terminal',
    selector: '[data-help="terminal"]',
    title: ctx.archiveMode ? 'Shell — unavailable' : ctx.terminalExpanded ? 'Terminal' : 'Command line',
    // A collapsed strip has the panes above it to hold the card; an expanded
    // terminal *is* the room, so the card goes inside its own top-left corner.
    placement: ctx.terminalExpanded ? 'inside' : 'above',
    wide: true,
    hints: ctx.archiveMode
      ? [key([], 'A shell cannot follow a pane inside an archive.')]
      : ctx.terminalExpanded
        ? [key(['Ctrl+O'], 'collapse to the command line')]
        : [
            key(['type', 'Enter'], 'run a command'),
            key(['Esc'], 'clear the line'),
            key(['Ctrl+O'], 'expand the terminal'),
            key(['Alt+P', 'Alt+N'], 'previous / next command'),
            key(['Alt+Enter'], 'paste the entry’s name'),
            key(['Alt+A'], 'paste its folder')
          ]
  })

  entries.push({
    id: 'keybar',
    selector: '[data-help="keybar"]',
    title: 'Function key bar',
    // It sits under the command line, so the card goes above it: over the strip
    // it belongs to when that strip is the room there is.
    placement: 'above',
    wide: true,
    hints: [
      key(['click'], 'run the command'),
      key([], 'The chevron at its right end hides the row.')
    ]
  })

  entries.push({
    id: 'divider',
    selector: '[data-help="divider"]',
    title: 'Panes',
    placement: 'right',
    hints: [
      key(['drag'], 'resize'),
      key([CENTER_PANES_KEY], 'center the panes'),
      key(['Ctrl+U'], 'swap the two panes')
    ]
  })

  // Editing a document in its pane covers that whole pane with the editor, and
  // the other pane is the live preview (the display). The chrome above and below
  // them is still there, so its two cards join this one; the covered pane's own
  // title, listing and footer are not.
  if (ctx.editingDoc) {
    entries.push({
      id: 'pane-editor',
      selector: '[data-help="pane-editor"]',
      title: 'Editor',
      placement: 'inside',
      wide: true,
      hints: [
        key(['Ctrl+S'], 'save'),
        key(['Esc'], 'close'),
        key([EDITOR_WRAP_KEY], 'wrap long lines'),
        key([EDITOR_DIFF_KEY], 'show/hide diff against HEAD'),
        key([EDITOR_DIFF_SPLIT_KEY], 'side-by-side diff'),
        key(['Ctrl+U'], 'swap sides'),
        key([], 'The other pane previews the document as it is typed.')
      ]
    })

    if (ctx.displayActive) {
      entries.push({
        id: 'display',
        selector: '[data-help="pane-display"]',
        title: 'Live preview',
        placement: 'inside',
        wide: true,
        hints: [
          key(['type'], 'the preview follows the editor'),
          key(['wheel'], 'scroll'),
          key(['Ctrl+C'], 'copy selected text'),
          key(['click'], 'a link follows it here')
        ]
      })
    }

    return entries
  }

  // The pane the keys are not acting on is still half the screen. One line is
  // enough there: the full set of callouts belongs to the active pane. A display
  // is the exception — it *is* the other pane for as long as it is up.
  if (!ctx.displayActive) {
    entries.push({
      id: 'inactive-pane',
      selector: `${INACTIVE} [data-help="pane-title"]`,
      title: 'Other pane',
      placement: 'below',
      hints: [key(['click', 'Tab'], 'make it the active pane')]
    })
  }

  // A mode whose title is a question (find, quick cd, the commit list) hides
  // some of the title's own controls, so only the keys that still work are
  // offered there.
  const asking = ctx.quickCd || ctx.findActive || ctx.commitList
  const titleHints: HelpHint[] = [
    key(asking ? [PANE_HOST_KEY] : ['click', PANE_HOST_KEY], 'change this pane’s host')
  ]
  if (ctx.commitList) {
    titleHints.push(key(['click', COMMIT_KEY], 'commit the marked entries'))
  } else if (ctx.hasGit && !asking) {
    titleHints.push(key(['click', COMMIT_KEY], 'commit the work tree'))
  }
  if (!ctx.quickCd) {
    titleHints.push(key(['click', VIEW_MODE_KEY], 'listing / thumbnails'))
  }
  titleHints.push(
    key(ctx.findActive ? [QUICK_CD_KEY] : ['click', QUICK_CD_KEY], 'quick cd')
  )
  if (ctx.hasDisk && !ctx.quickCd) {
    titleHints.push(key(['click', MOUNT_MENU_KEY], 'mounted filesystems'))
  }
  if (ctx.hideListed && !asking) {
    titleHints.push(key(['click', HIDE_MODE_KEY], 'show hidden names'))
  }

  entries.push({
    id: 'pane-title',
    selector: at('pane-title'),
    title: 'Pane title',
    placement: 'below',
    wide: true,
    hints: titleHints
  })

  if (!ctx.quickCd && !ctx.commitList && !ctx.thumbnails) {
    entries.push({
      id: 'pane-header',
      selector: at('pane-header'),
      title: ctx.columnEdit ? 'Building columns' : 'Column headers',
      placement: 'below',
      wide: true,
      hints: ctx.columnEdit
        ? [
            key(['←', '→'], 'focus a column'),
            key(['Home', 'End'], 'first / last'),
            key(['Enter'], 'change the type'),
            key(['Insert'], 'add a column'),
            key(['Delete'], 'remove it'),
            key(['Alt+←', 'Alt+→'], 'move it'),
            key(['Esc'], 'done')
          ]
        : [
            key(['click'], 'sort by this column'),
            key(['drag'], 'move the column'),
            key(['Alt+E'], 'build columns')
          ]
    })
  }

  // Quick cd opens the same filter, but its own card already says what the
  // filter's keys do and that Escape leaves the mode, so a second card would
  // only repeat it with a wrong ending.
  if (ctx.searchActive && !ctx.quickCd) {
    entries.push({
      id: 'pane-search',
      selector: at('pane-search'),
      title: 'Incremental search',
      placement: 'below',
      wide: true,
      hints: [
        key(['type'], 'filter the rows'),
        key(['↑', '↓'], 'move the matches'),
        key(['Esc'], 'close the search')
      ]
    })
  }

  if (ctx.quickCd) {
    entries.push({
      id: 'pane-list',
      selector: at(ctx.thumbnails ? 'pane-wall' : 'pane-list'),
      title: 'Quick cd',
      placement: 'inside',
      wide: true,
      hints: [
        key(['↑', '↓', 'PgUp', 'PgDn'], 'move'),
        key(['Enter'], 'go to the folder'),
        key(['type', '←', '→'], 'filter'),
        key(['Alt+↑', 'Alt+↓'], 'reorder'),
        key(['drag'], 'move a bookmark'),
        key(['right-click', 'hold right'], 'reorder / remove'),
        key(['Esc', QUICK_CD_KEY], 'back to the listing')
      ]
    })
  } else if (ctx.findActive) {
    entries.push({
      id: 'pane-list',
      selector: at(ctx.thumbnails ? 'pane-wall' : 'pane-list'),
      title: ctx.findScanning ? 'Finding files…' : 'Find results',
      placement: 'inside',
      wide: true,
      hints: [
        key(['Enter', 'double-click'], 'reveal the row'),
        key(['Esc'], ctx.findScanning ? 'stop, then back' : 'back to the listing'),
        key(['Ctrl+R'], 'run the search again'),
        key(['↑', '↓', 'Home', 'End'], 'move'),
        key(['F3', 'F4', 'F5', 'F6', 'F8'], 'work as on a listing')
      ]
    })
  } else if (ctx.commitList) {
    entries.push({
      id: 'pane-list',
      selector: at(ctx.thumbnails ? 'pane-wall' : 'pane-list'),
      title: 'Commit list',
      placement: 'inside',
      wide: true,
      hints: [
        key(['↑', '↓', 'PgUp', 'PgDn', 'Home', 'End'], 'move'),
        key(['Insert'], 'mark & down'),
        key(['*', '+', '-'], 'mark groups'),
        key(['right-click'], 'mark'),
        key([COMMIT_KEY], 'commit the marked entries'),
        key(['Enter', 'double-click'], 'reveal the row'),
        key(['F3'], 'view'),
        ...(ctx.thumbnails
          ? [
              key(['Ctrl+=', 'Ctrl+-', 'Ctrl+0'], 'tile size'),
              key(['wheel'], 'grow / shrink tiles'),
              key([VIEW_MODE_KEY], 'back to the listing')
            ]
          : []),
        key(['Esc'], 'back to the listing')
      ]
    })
  } else if (ctx.thumbnails) {
    entries.push({
      id: 'pane-wall',
      selector: at('pane-wall'),
      title: 'Thumbnail wall',
      placement: 'inside',
      wide: true,
      hints: ctx.archiveMode
        ? [
            key(['←', '→'], 'step a tile'),
            key(['↑', '↓'], 'step a row'),
            key(['Ctrl+=', 'Ctrl+-', 'Ctrl+0'], 'tile size'),
            key(['wheel'], 'grow / shrink tiles'),
            key(['Alt+T'], 'back to the listing'),
            key(['Enter'], 'open'),
            key(['F3'], 'view'),
            key(['F5'], 'extract'),
            key([], 'Read-only: nothing in here can be written.')
          ]
        : [
            key(['←', '→'], 'step a tile'),
            key(['↑', '↓'], 'step a row'),
            key(['Ctrl+=', 'Ctrl+-', 'Ctrl+0'], 'tile size'),
            key(['wheel'], 'grow / shrink tiles'),
            key(['Alt+T'], 'back to the listing'),
            ...(ctx.cursorDeleted
              ? [
                  key(['F2'], 'row menu — restore'),
                  key([COMMIT_KEY], 'commit the deletion')
                ]
              : [
                  key(['Enter', 'double-click'], 'open'),
                  key(['F3'], 'view'),
                  key(['F4'], 'edit'),
                  key(['right-click'], 'mark'),
                  key(['Space'], 'play / size')
                ])
          ]
    })
  } else {
    entries.push({
      id: 'pane-list',
      selector: at('pane-list'),
      title: ctx.archiveMode ? 'Archive — read-only' : 'Listing',
      placement: 'inside',
      wide: true,
      hints: ctx.archiveMode
        ? [
            key(['↑', '↓', 'PgUp', 'PgDn'], 'move'),
            key(['Enter'], 'open or step in'),
            key(['F3'], 'view a file'),
            key(['F5'], 'extract to a folder'),
            key([], 'Nothing inside an archive can be written. `..` at the root leaves it.')
          ]
        : [
            key(['↑', '↓', 'PgUp', 'PgDn', 'Home', 'End'], 'move'),
            key(['Tab'], 'switch pane'),
            key(['Alt+S', 'Alt+?', 'Ctrl+R'], 'search · find · reread'),
            key(['Space'], 'size the folder / play the preview')
          ]
    })

    entries.push({
      id: 'pane-cursor',
      selector: at('pane-cursor'),
      title: 'Cursor row',
      placement: 'below',
      wide: true,
      hints: rowHints(ctx)
    })
  }

  if (!ctx.quickCd && !ctx.commitList) {
    entries.push(
      ctx.archiveMode
        ? {
            id: 'pane-footer',
            selector: at('pane-footer'),
            title: 'Archive',
            placement: 'above',
            wide: true,
            hints: [key([], 'Read-only: copies in or out are not supported.')]
          }
        : {
            // These are the pane's operations as a whole, not a control in one
            // spot, so the card belongs in the quiet space between the bubbles
            // rather than pinned to the status bar.
            id: 'file-operations',
            free: true,
            title: 'File operations',
            wide: true,
            hints: [
              key(['F5'], 'copy'),
              key(['F6'], 'move'),
              key(['Shift+F6'], 'rename'),
              key(['F7'], 'new folder'),
              key(['F8'], 'delete'),
              key(['Ctrl+C'], 'copy the name'),
              key(['Ctrl+Shift+C'], 'copy the path')
            ]
          }
    )
  }

  // While the media is being displayed, the footer box is empty behind the
  // display (`transferred`), so telling the reader how to enlarge it would be
  // stating a gesture that has already happened.
  if (!ctx.quickCd && !ctx.findActive && !ctx.commitList && !ctx.displayActive) {
    if (ctx.previewKind === 'audio') {
      entries.push({
        id: 'pane-audio',
        selector: at('pane-audio'),
        title: 'Audio',
        placement: 'right',
        wide: true,
        hints: previewHints('audio')
      })
    } else if (
      ctx.previewKind !== null &&
      ctx.previewKind !== 'doc' &&
      ctx.previewKind !== 'sheet'
    ) {
      entries.push({
        id: 'pane-preview',
        selector: at('pane-preview'),
        title: 'Preview',
        placement: 'right',
        wide: true,
        hints: previewHints(ctx.previewKind)
      })
    }
  }

  if (ctx.displayActive) {
    entries.push({
      id: 'display',
      selector: '[data-help="pane-display"]',
      title: ctx.displayKind !== null ? 'Display' : 'Preview mode',
      placement: 'inside',
      wide: true,
      hints:
        ctx.displayKind !== null
          ? displayHints(ctx.displayKind)
          : [key(['Esc', 'right-click'], 'leave the display')]
    })
  }

  return entries
}
