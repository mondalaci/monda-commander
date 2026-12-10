import { BrowserWindow, ipcMain } from 'electron'
import type { AppearanceState } from '@shared/types'
import { readAppearance, windowBackground, writeAppearance } from '../appearance'

export function registerAppearanceHandlers(): void {
  ipcMain.handle('appearance:get', () => readAppearance())

  ipcMain.handle('appearance:set', (_event, state: Partial<AppearanceState>) => {
    const appearance = writeAppearance(state)
    // The window's own backing colour is the page's, or a resize would show the
    // old palette in the gap it opens.
    const background = windowBackground(appearance)
    for (const window of BrowserWindow.getAllWindows()) {
      window.setBackgroundColor(background)
    }
    // The answer says what was stored, so a malformed state cannot leave the
    // renderer drawing something the next launch will not have.
    return appearance
  })
}
