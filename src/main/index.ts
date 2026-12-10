import { join } from 'node:path'
import { app, BrowserWindow, Menu, nativeTheme } from 'electron'
import { APP_ICON, resolvePreload } from './appPaths'
import { registerAppearanceHandlers } from './ipc/appearance'
import { windowBackground } from './appearance'
import { registerFsHandlers } from './ipc/fs'
import { registerRemoteHandlers } from './ipc/remote'
import { targetRegistry } from './relay/registry'
import { closeAllGitWatchers, registerGitHandlers } from './ipc/git'
import { registerHideHandlers } from './ipc/hide'
import { registerKeyBarHandlers } from './ipc/keyBar'
import { registerQuickCdHandlers } from './ipc/quickCd'
import { killAllSessions, registerPtyHandlers } from './ipc/pty'
import { closeAllWatchers, registerWatchHandlers } from './ipc/watch'
import { registerWindowHandlers } from './ipc/window'
import { registerPortalHandlers } from './ipc/portal'
import { restoreWindowState, trackWindowState } from './windowState'
import { pinPageZoom } from './pageZoom'
import { cancelAllPickers } from './portal/picker'
import { startPortalBackend, stopPortalBackend } from './portal/backend'
import { installPortalIntegration, uninstallPortalIntegration } from './portal/install'
import {
  killAllPdfRenders,
  registerPdfHandlers
} from './pdf'
import {
  killAllModelConversions,
  registerModelHandlers
} from './model'
import { registerPdfViewHandlers } from './pdfView'
import {
  killAllTranscodes,
  registerMediaHandlers,
  registerMediaProtocol,
  registerMediaScheme
} from './media'
import { killAllThumbnails, registerThumbnailHandlers } from './thumbnail'
import { registerDocImageHandlers } from './docImage'
import { captureLoginPath } from './loginPath'
import { IS_WINDOWS } from './platform'
import { clearOpenCopies } from './openRemote'
import { clearPreviewCopies, registerRemotePreviewHandlers } from './remotePreview'

// The hardware video decoder hands its frames to the compositor as DMA-BUFs,
// and a Linux session that cannot import those (a VM, a driver without a working
// GBM path) loses the GPU process to it: the decode fails and the rendering of
// the whole window goes with it. A footer preview is a 64px thumbnail the user
// is pointing at, never a viewing session, so decoding it in software is the
// safer trade — a preview must not be able to take the window down with it.
app.commandLine.appendSwitch('disable-accelerated-video-decode')

// A Finder launch on macOS hands the app launchd's PATH, which holds none of the
// tools the app shells out to (git, ffmpeg, poppler, 7z); the user's login shell
// is asked for its own before anything can be probed. A no-op elsewhere.
captureLoginPath()

// The taskbar groups the window under the app's identity on Windows, which is
// what the installer registered the shortcut under.
if (IS_WINDOWS) app.setAppUserModelId('com.monda.commander')

/**
 * A launch the portal's D-Bus activation made (`Exec=… --portal`): serve the file
 * dialog and nothing else. An application asking for a file must not be answered
 * by a whole file manager opening behind its dialog — and when activation is what
 * started this process, there is no file manager up to open. Such a launch owns
 * no workspace window and quits when its dialog is done.
 */
const portalOnly = process.argv.includes('--portal')

/**
 * How long a portal-only launch waits for the request that activated it before
 * giving up. Activation and the call arrive together; a request cancelled in
 * between must not leave an invisible app on the bus for ever.
 */
const PORTAL_IDLE_MS = 30_000

/**
 * The workspace window. Picker windows are not it: a second launch must raise
 * the browser, not a dialog that happened to be open.
 */
let mainWindow: BrowserWindow | null = null

function createWindow(): BrowserWindow {
  const restored = restoreWindowState()
  const window = new BrowserWindow({
    width: restored.width,
    height: restored.height,
    ...(restored.x === null || restored.y === null ? {} : { x: restored.x, y: restored.y }),
    minWidth: 720,
    minHeight: 420,
    show: false,
    title: 'Monda Commander',
    backgroundColor: windowBackground(),
    icon: APP_ICON,
    frame: false,
    webPreferences: {
      preload: resolvePreload(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  // Maximized before the window is shown, so it comes up the way it was left
  // rather than flashing its restored size first. The title bar asks
  // `window:is-maximized` on mount, so it needs no notification for this one.
  if (restored.maximized) window.maximize()

  trackWindowState(window)
  pinPageZoom(window)

  // The application menu went with its zoom accelerators, `Ctrl+Shift+I`
  // included. In development the devtools stay one gesture away, on the window
  // itself; the built app registers nothing.
  if (!app.isPackaged) {
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      if (!input.control || !input.shift || input.key.toLowerCase() !== 'i') return
      event.preventDefault()
      window.webContents.toggleDevTools()
    })
  }

  mainWindow = window
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
  })

  window.once('ready-to-show', () => window.show())

  const notifyMaximized = (maximized: boolean) => {
    if (window.webContents.isDestroyed()) return
    window.webContents.send('window:maximized-change', maximized)
  }
  window.on('maximize', () => notifyMaximized(true))
  window.on('unmaximize', () => notifyMaximized(false))

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void window.loadURL(devUrl)
  } else {
    void window.loadFile(join(import.meta.dirname, '..', 'renderer', 'index.html'))
  }

  return window
}

// The media scheme has to be declared before the app is ready; its protocol
// handler is installed once it is. Everything else is a plain IPC handler and
// can go now.
registerMediaScheme()
registerMediaHandlers()
registerAppearanceHandlers()
registerFsHandlers()
registerHideHandlers()
registerKeyBarHandlers()
registerQuickCdHandlers()
registerGitHandlers()
registerPtyHandlers()
registerWatchHandlers()
registerWindowHandlers()
registerPortalHandlers()
registerRemoteHandlers()
registerRemotePreviewHandlers()
registerPdfHandlers()
registerPdfViewHandlers()
registerModelHandlers()
registerThumbnailHandlers()
registerDocImageHandlers()

/**
 * Installing or removing the portal integration is a small file operation, not a
 * run of the app: it must work while Commander is running, so it takes no
 * single-instance lock and opens no window.
 */
const integrationMode = process.argv.includes('--install-portal')
  ? 'install'
  : process.argv.includes('--uninstall-portal')
    ? 'uninstall'
    : null

const gotLock = integrationMode === null ? app.requestSingleInstanceLock() : true
if (!gotLock) {
  app.quit()
} else if (integrationMode !== null) {
  void app.whenReady().then(() => {
    const result =
      integrationMode === 'install' ? installPortalIntegration() : uninstallPortalIntegration()
    for (const path of result.written) console.log(`wrote   ${path}`)
    for (const path of result.removed) console.log(`removed ${path}`)
    for (const command of result.manual) console.log(`run     ${command}`)
    console.log(result.note)
    app.quit()
  })
} else {
  app.on('second-instance', (_event, argv) => {
    // Another launch is not necessarily a second Commander: the portal starts a
    // `--portal` process when it finds the backend's name unowned, and a running
    // app should take the name rather than let an activation fail.
    void startPortalBackend()

    // A portal-only launch has no workspace window, but it can still be asked for
    // one: opening Commander while an activated process is serving a dialog must
    // bring the browser up, not silently exit. A second `--portal` launch has
    // nothing to raise.
    if (portalOnly && argv.includes('--portal')) return
    if (mainWindow === null) {
      createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  void app.whenReady().then(() => {
    // Electron installs a default application menu whenever the app does not set
    // one, and a frameless window does not make it inert: its accelerators act on
    // the focused window. Its View entries are `Ctrl+Plus`, `Ctrl+-` and `Ctrl+0`,
    // which scale the whole interface — and `Ctrl+=` is not one of them, which is
    // why that key alone did nothing while `Ctrl+-` and `Ctrl++` resized the app.
    // The panes' `Ctrl+=` ladder is the app's own zoom, and it means the thumbnail
    // wall's tiles. The menu is invisible here anyway; macOS keeps it, the menu bar
    // being the only way to quit.
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null)

    // A copy left by a run that did not quit cleanly is not worth keeping; the
    // current run starts its own tree.
    clearOpenCopies()
    clearPreviewCopies()
    registerMediaProtocol()
    void targetRegistry.init()

    // A desktop that switches to its other appearance while the app is open
    // repaints the page through the renderer's own watcher; the window's backing
    // colour has to follow it, or the next resize opens a gap in the old shade.
    nativeTheme.on('updated', () => {
      const background = windowBackground()
      for (const window of BrowserWindow.getAllWindows()) window.setBackgroundColor(background)
    })

    if (!portalOnly) createWindow()
    void startPortalBackend()

    if (portalOnly) {
      // Activation and the request that caused it arrive together. If the
      // request was cancelled in that gap there is nothing to show and nothing
      // to wait for.
      setTimeout(() => {
        if (BrowserWindow.getAllWindows().length === 0) app.quit()
      }, PORTAL_IDLE_MS)
    }

    app.on('activate', () => {
      if (mainWindow === null && !portalOnly) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    // A dialog whose app is going away is cancelled, not left hanging: the
    // asking application gets its answer instead of a dead request.
    cancelAllPickers()
    stopPortalBackend()
    killAllSessions()
    closeAllWatchers()
    closeAllGitWatchers()
    killAllTranscodes()
    killAllPdfRenders()
    killAllModelConversions()
    killAllThumbnails()
    clearOpenCopies()
    clearPreviewCopies()
    // Remote shells are deliberately not ended here. They live in the host's
    // relay daemon and are meant to outlive the app — quitting drops the channel
    // and the shell keeps running, to be reattached on the next launch.
    targetRegistry.closeAll()
  })
}
