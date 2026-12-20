import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { BrowserWindow, screen, type Rectangle } from 'electron'
import type { PickerAnswer, PickerRequest } from '@shared/portal'
import { APP_ICON, resolvePreload } from '../appPaths'
import { windowBackground } from '../appearance'
import { pinPageZoom } from '../pageZoom'

/**
 * The window a portal request is shown in: one pane, its command line, no tabs —
 * the app's listing and its previews, wearing a dialog's header and footer.
 *
 * It is deliberately not the main window put into a mode. A picker belongs to
 * the application that asked, has to sit over that application's window, and must
 * not disturb what the user was browsing in Commander — which may not even be
 * running, since a portal request can activate the app (`--portal`).
 *
 * One window per request: two apps can be asking at the same time, and a queue
 * would leave the second one's dialog missing while its app waits.
 */

const PICKER_WIDTH = 1000
const PICKER_HEIGHT = 660
const PICKER_MIN_WIDTH = 640
const PICKER_MIN_HEIGHT = 420

interface OpenPicker {
  request: PickerRequest
  finish(answer: PickerAnswer | null): void
}

/** By webContents id, which is what the picker's own renderer asks with. */
const pickers = new Map<number, OpenPicker>()

export interface PickerHandle {
  readonly answer: Promise<PickerAnswer | null>
  /** Dismiss the dialog as a cancellation — the portal's `Request.Close`. */
  cancel(): void
}

/** The request the window that just booted is showing, or null if it is not one. */
export function pickerRequestFor(webContentsId: number): PickerRequest | null {
  return pickers.get(webContentsId)?.request ?? null
}

/**
 * The answer a picker window sent. Anything malformed is a cancellation rather
 * than a crash: the portal would only be able to reply with an error anyway.
 */
export function answerPicker(webContentsId: number, answer: PickerAnswer): void {
  const picker = pickers.get(webContentsId)
  if (!picker) return
  if (!Array.isArray(answer.paths) || answer.paths.some((path) => typeof path !== 'string')) {
    picker.finish(null)
    return
  }
  picker.finish({
    paths: answer.paths.filter((path) => path !== ''),
    choices: answer.choices ?? {},
    filter: typeof answer.filter === 'number' ? answer.filter : -1
  })
}

/** The window's own cancel: Escape, its close button, or the WM's close. */
export function cancelPicker(webContentsId: number): void {
  pickers.get(webContentsId)?.finish(null)
}

/** Every dialog is cancelled as the app goes away, so no app waits on a dead one. */
export function cancelAllPickers(): void {
  for (const picker of [...pickers.values()]) picker.finish(null)
}

/**
 * Open the dialog for one request. The answer resolves with the user's choice, or
 * with null when the dialog was cancelled — by the user, by the portal calling
 * `Request.Close` (the asking app closed it, or the app itself went away), or
 * because the window could not be shown.
 */
export function openPicker(request: PickerRequest, parentWindow: string): PickerHandle {
  let settle: (answer: PickerAnswer | null) => void = () => {}
  const answer = new Promise<PickerAnswer | null>((resolve) => {
    settle = resolve
  })

  const window = new BrowserWindow({
    width: PICKER_WIDTH,
    height: PICKER_HEIGHT,
    minWidth: PICKER_MIN_WIDTH,
    minHeight: PICKER_MIN_HEIGHT,
    show: false,
    frame: false,
    skipTaskbar: true,
    minimizable: false,
    maximizable: false,
    title: request.title,
    backgroundColor: windowBackground(),
    icon: APP_ICON,
    webPreferences: {
      preload: resolvePreload(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  const id = window.webContents.id

  const finish = (value: PickerAnswer | null): void => {
    if (!pickers.has(id)) return
    pickers.delete(id)
    settle(value)
    if (!window.isDestroyed()) window.close()
  }

  pickers.set(id, { request, finish })
  pinPageZoom(window)

  // The window is closed from under the dialog — the WM's close, or a quit.
  window.on('closed', () => {
    if (!pickers.has(id)) return
    pickers.delete(id)
    settle(null)
  })

  const placed = placeOverParent(window, parentWindow)
  window.once('ready-to-show', () => {
    // Placed before it is shown, so it never flashes at the default spot first.
    void placed.finally(() => {
      if (!window.isDestroyed()) window.show()
    })
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void window.loadURL(`${devUrl}/picker.html`)
  } else {
    void window.loadFile(join(import.meta.dirname, '..', 'renderer', 'picker.html'))
  }

  return { answer, cancel: () => finish(null) }
}

/**
 * Put the dialog over the window that asked. Under X11 the portal names it as
 * `x11:<XID>`, hexadecimal; the window manager will place it as an ordinary
 * window, so the position is asked of `xwininfo` and the dialog is centred on
 * that box, inside the display's work area. A parent the system cannot name — a
 * Wayland handle, an empty string, an id that has gone — centres it on the
 * display the pointer is on, which is where the asking app's window usually is.
 *
 * An axis where the dialog cannot be centred over the asking window — a dialog is
 * wider than a chat window docked at the screen's edge — is centred on the work
 * area instead. Clamping the centred position into the work area pinned every
 * such dialog flush against the edge the asking window sat on, where it read as
 * belonging to nothing; the asker still picks the display, and the dialog is
 * where a dialog belongs: in the middle.
 *
 * `xwininfo` answers in *device* pixels while Electron's screen and window
 * geometry are in DIPs, so the box is converted before it is used: an
 * unconverted box is twice its real size on a 2× display, and its centre falls
 * outside the work area — which would now put the dialog in the middle of the
 * display whatever the asking window did.
 */
async function placeOverParent(window: BrowserWindow, parentWindow: string): Promise<void> {
  const pixels = await parentBounds(parentWindow)
  const parent = pixels === null ? null : toDips(pixels)
  const work = parent
    ? screen.getDisplayMatching(parent).workArea
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const bounds = window.getBounds()
  const width = Math.min(bounds.width, work.width)
  const height = Math.min(bounds.height, work.height)
  const x = centreOn(work.x, work.width, width, parent ? parent.x + parent.width / 2 : null)
  const y = centreOn(work.y, work.height, height, parent ? parent.y + parent.height / 2 : null)
  window.setBounds({ x, y, width, height })
}

/**
 * Where a dialog of `size` starts on one axis: centred on `parentCentre` when
 * that fits inside the work area, and on the work area's own middle when it does
 * not — a narrower asking window near an edge must not pin the dialog to it.
 */
function centreOn(
  workStart: number,
  workSize: number,
  size: number,
  parentCentre: number | null
): number {
  if (parentCentre !== null) {
    const start = Math.round(parentCentre - size / 2)
    if (start >= workStart && start + size <= workStart + workSize) return start
  }
  return Math.round(workStart + (workSize - size) / 2)
}

/** Device pixels, as `xwininfo` prints them, to the DIPs Electron works in. */
function toDips(rect: Rectangle): Rectangle {
  const from = screen.screenToDipPoint({ x: rect.x, y: rect.y })
  const to = screen.screenToDipPoint({ x: rect.x + rect.width, y: rect.y + rect.height })
  return { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y }
}

function parentBounds(parentWindow: string): Promise<Rectangle | null> {
  if (!parentWindow.startsWith('x11:')) return Promise.resolve(null)
  const id = parentWindow.slice('x11:'.length)
  if (!/^[0-9a-fA-F]+$/.test(id)) return Promise.resolve(null)

  return new Promise((resolve) => {
    execFile('xwininfo', ['-id', `0x${id}`], { timeout: 1500 }, (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      const numbers = {
        x: readField(stdout, 'Absolute upper-left X'),
        y: readField(stdout, 'Absolute upper-left Y'),
        width: readField(stdout, 'Width'),
        height: readField(stdout, 'Height')
      }
      if (numbers.x === null || numbers.y === null) {
        resolve(null)
        return
      }
      if (numbers.width === null || numbers.height === null) {
        resolve(null)
        return
      }
      if (numbers.width <= 0 || numbers.height <= 0) {
        resolve(null)
        return
      }
      resolve({
        x: numbers.x,
        y: numbers.y,
        width: numbers.width,
        height: numbers.height
      })
    })
  })
}

function readField(text: string, label: string): number | null {
  const match = text.match(new RegExp(`${label}:\\s+(-?\\d+)`))
  const value = match?.[1]
  return value === undefined ? null : Number(value)
}
