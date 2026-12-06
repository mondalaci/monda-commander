import { ipcMain } from 'electron'
import type { PickerAnswer } from '@shared/portal'
import { answerPicker, cancelPicker, pickerRequestFor } from '../portal/picker'

/**
 * The picker window's half of the bridge: it asks which request it is showing,
 * and sends the one answer it can send. Everything is addressed by the sender's
 * own webContents id, so a window can only answer the request it was opened for
 * — two dialogs up at once never cross.
 */
export function registerPortalHandlers(): void {
  ipcMain.handle('portal:current', (event) => pickerRequestFor(event.sender.id))

  ipcMain.handle('portal:answer', (event, answer: PickerAnswer) => {
    answerPicker(event.sender.id, answer)
  })

  ipcMain.handle('portal:cancel', (event) => {
    cancelPicker(event.sender.id)
  })
}
