/**
 * Where the filesystems dropdown hangs from: the occupancy chip's bottom-right
 * corner and the middle of its width, in client coordinates. The corner places
 * the panel — its right edge under the chip's — and the centre is what the
 * panel's point aims at, so the two stay tied together even when the panel has
 * to be held inside the window. The menu is drawn at the window's level rather
 * than inside the pane, whose content is clipped to its own box.
 */
export interface MountMenuAnchor {
  right: number
  bottom: number
  center: number
}
