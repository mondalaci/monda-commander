import type { BrowserWindow } from 'electron'

/**
 * Chromium keeps a page's zoom level per host in the profile, and it can be set
 * by a menu accelerator or by Ctrl+wheel. Neither belongs to this app: its zoom
 * gestures are the panes' `Ctrl+=` ladder, which sizes the thumbnail wall's
 * tiles, and a document's own magnifier. A zoom that Electron's default menu
 * wrote into this profile is what made the interface come up at 71% on every
 * launch after the menu was removed, so the page is put back to 1 whenever it
 * loads, and a wheel that asks for a page zoom is refused.
 */
export function pinPageZoom(window: BrowserWindow): void {
  const reset = (): void => {
    if (window.webContents.isDestroyed()) return
    window.webContents.setZoomFactor(1)
  }
  window.webContents.on('did-finish-load', reset)
  window.webContents.on('zoom-changed', reset)
  reset()
}
