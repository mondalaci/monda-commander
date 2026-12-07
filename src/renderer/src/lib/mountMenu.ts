/**
 * Where the filesystems dropdown hangs from: the occupancy chip's box in client
 * coordinates. The corner places the panel — its right edge under the chip's —
 * and the centre is what the panel's point aims at, so the two stay tied
 * together even when the panel has to be held inside the window. The whole box
 * is carried too, because a hover-opened menu follows the pointer: it stays up
 * while the pointer is over the chip or the panel, and leaves with it.
 *
 * The menu is drawn at the window's level rather than inside the pane, whose
 * content is clipped to its own box.
 */
export interface MountMenuAnchor {
  left: number
  top: number
  right: number
  bottom: number
  center: number
}

/**
 * The chip's request for the menu. A click engages it — the menu takes the
 * keyboard, and a second click puts it away — while a hover only peeks: the menu
 * opens under the pointer without taking the keyboard from the shell, and goes
 * when the pointer leaves it.
 */
export interface MountMenuRequest {
  anchor: MountMenuAnchor
  focus: boolean
}

/**
 * The keyboard's half of a click on the occupancy chip: the menu drops from the
 * active pane's chip, engaged, so the arrows and Enter pick. Spelled here, beside
 * the anchor the menu hangs from, so the handler, the help card and the
 * documentation cannot drift apart — as the quick cd and view keys are.
 */
export const MOUNT_MENU_KEY = 'Alt+M'

/**
 * Alt+M as the key event that asks for it: no other modifier, the physical `M`.
 * A predicate rather than the label above, because the menu's own handling (a
 * second press puts an engaged menu away) and the panes' gestures must agree
 * about what the key is — the app and the file dialog both read it here.
 */
export function isMountMenuKey(event: KeyboardEvent): boolean {
  return (
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    event.code === 'KeyM'
  )
}

/**
 * A widget's box as the menu's anchor: the corner places the panel — its right
 * edge under the chip's — and the centre is what the panel's point aims at. One
 * reader for both doors, so a click on the chip and `Alt+M` hang the menu from
 * the same box.
 */
export function mountAnchorOf(element: Element): MountMenuAnchor {
  const box = element.getBoundingClientRect()
  return {
    left: box.left,
    top: box.top,
    right: box.right,
    bottom: box.bottom,
    center: box.left + box.width / 2
  }
}
