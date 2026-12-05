/**
 * The pane menu's two shapes: what a pane asks for when its rows want a menu, and
 * what the app can put in one.
 *
 * An item carries its own action — a closure over the app's operations — because
 * the app is what owns those (the transfers, the delete confirmation, the viewer).
 * The menu component only draws the items and reports the pick, which keeps it a
 * view of the list rather than a second place where the operations live.
 *
 * An item also carries the key that runs it. Where the gesture has one of its own
 * outside the menu (`F5`, `Shift+F6`, `Alt+Up`) it is that key; where the keyboard
 * has no other door at all — the folder's hide list, the quick cd bookmarks — it
 * is a single letter the menu assigns. The one string is both what the menu shows
 * beside the item and what `shortcutMatches` recognises while the menu is up, so
 * the column is a working shortcut list rather than a caption to read and then go
 * hunting for elsewhere.
 */

/**
 * A row's request for its menu. The row is named by path rather than by index:
 * the pane re-lists on its own (a watcher on the directory, a refresh), so an
 * index taken at the press can point at a different entry by the time the app
 * looks, while the path is what the row *is*.
 */
export interface PaneMenuRequest {
  path: string
  /** Where the menu was asked for, in client coordinates. */
  x: number
  y: number
}

export type PaneMenuItem =
  | {
      kind: 'action'
      label: string
      /** The key that runs the item: shown beside it, and honoured while the menu is up. */
      key: string
      run: () => void
    }
  | { kind: 'separator' }

/** What the menu reports back: only an action is a pick. */
export type PaneMenuChoice = Extract<PaneMenuItem, { kind: 'action' }>

/**
 * The DOM's own names for the arrows the menu writes the short way (`Alt+Up`).
 * Everything else is what `event.key` already says.
 */
const KEY_NAMES: Record<string, string> = {
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Left: 'ArrowLeft',
  Right: 'ArrowRight'
}

/**
 * Whether a keydown is the key a menu item writes: a chord — `Ctrl+Enter`,
 * `Alt+Up` — or a single character, which is one of the menu's own letters.
 *
 * Ctrl and Alt are matched exactly, because nothing but the key itself names
 * them, and Meta is refused outright, since no item is written with it. Shift is
 * required where the item names it and otherwise left alone: on most layouts `+`
 * is only reachable with it, and an `F5` typed as `Shift+F5` is still the copy.
 * `exactShift` is for the lookup that has to tell a shifted chord from its bare
 * key when both are in the same list — `Shift+F6` the rename and `F6` the move —
 * so the shifted item is tried first instead of being shadowed by the loose one.
 */
export function shortcutMatches(event: KeyboardEvent, key: string, exactShift = false): boolean {
  // A lone `+` is the key rather than a separator, so it cannot be split on.
  const parts = key === '+' ? ['+'] : key.split('+')
  const name = parts.pop() ?? ''
  const modifiers = new Set(parts)

  if (event.ctrlKey !== modifiers.has('Ctrl')) return false
  if (event.altKey !== modifiers.has('Alt')) return false
  if (event.metaKey) return false
  if (modifiers.has('Shift')) {
    if (!event.shiftKey) return false
  } else if (exactShift && event.shiftKey) {
    return false
  }

  const wanted = (KEY_NAMES[name] ?? name).toLowerCase()
  return event.key.toLowerCase() === wanted
}
