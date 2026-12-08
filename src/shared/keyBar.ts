/**
 * The function key bar — the command row under the panes that every orthodox
 * file manager carries (Norton and Midnight Commander's keybar, Total and Double
 * Commander's function key bar). It is the same gestures the keyboard already
 * has, written out where they can be read and pressed: a slot is a key and the
 * word the commander behind it gives it, never a second table of operations.
 *
 * The slots are the function keys because that is the canon — F1 to F8, which is
 * where this app's gestures stop: F9 is the menu bar of the family and there is
 * none here, and F10 is its quit, which a window with its own close button does
 * not need. The app's other chords (the Alt keys, `Ctrl+G`) are not part of the
 * row; the panes' F1 help annotates them instead.
 */
export interface KeyBarEntry {
  /**
   * The chord that runs the gesture, spelled the way the pane menu spells keys
   * (`F5`, `Shift+F6`) so the row, the menu and the key model cannot drift.
   */
  key: string
  /** The word the slot is captioned with. */
  label: string
}

export const KEY_BAR_ENTRIES: readonly KeyBarEntry[] = [
  { key: 'F1', label: 'Help' },
  { key: 'F2', label: 'Menu' },
  { key: 'F3', label: 'View' },
  { key: 'F4', label: 'Edit' },
  { key: 'F5', label: 'Copy' },
  { key: 'F6', label: 'Move' },
  { key: 'F7', label: 'Mkdir' },
  { key: 'F8', label: 'Delete' }
]

/**
 * The chevron's two hover texts. The row is one remembered state for the app, so
 * the words are the same wherever it is toggled — and the tooltip is also the
 * only name the collapsed chevron has, which is why it says what it brings back
 * rather than only "expand".
 */
export const KEY_BAR_HIDE_TOOLTIP = 'Hide the function key bar'
export const KEY_BAR_SHOW_TOOLTIP = 'Show the function key bar'
