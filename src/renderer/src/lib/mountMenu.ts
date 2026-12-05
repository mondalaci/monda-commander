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
