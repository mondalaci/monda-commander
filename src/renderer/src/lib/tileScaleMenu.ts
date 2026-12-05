/**
 * Where a thumbnail wall's magnifier list hangs from: the trigger's box in
 * client coordinates. The centre is what the list's point aims at, so the two
 * stay tied together even when the list has to be held inside the window.
 *
 * The list is drawn at the window's level rather than inside the pane, whose
 * content is clipped to its own box (`clip-path` on the pane's content).
 */
export interface TileScaleMenuAnchor {
  left: number
  top: number
  right: number
  bottom: number
  center: number
}

/** The magnifier group's request for its list. */
export interface TileScaleMenuRequest {
  anchor: TileScaleMenuAnchor
}
