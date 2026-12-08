import { ipcMain } from 'electron'
import { readKeyBar, writeKeyBar } from '../keyBar'

export function registerKeyBarHandlers(): void {
  ipcMain.handle('keybar:get', () => readKeyBar())

  ipcMain.handle('keybar:set', (_event, shown: boolean) => {
    writeKeyBar(shown === true)
  })
}
