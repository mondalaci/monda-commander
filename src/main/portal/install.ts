import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import { IS_LINUX } from '../platform'

/**
 * The desktop files that make Commander the system's file chooser, and the one
 * config line that points the portal at them.
 *
 * `portals.conf` and the D-Bus `.service` are per-user: xdg-desktop-portal has
 * always read the former from `$XDG_CONFIG_HOME`, and D-Bus reads services from
 * `$XDG_DATA_HOME/dbus-1/services`. The `.portal` file is different — where the
 * portal looks for *backends* depends on its version. 1.20.1 added
 * `$XDG_DATA_HOME` and `$XDG_DATA_DIRS` to that search; 1.20.0 and older read
 * only the compiled-in datadir, so that one file has to live in `/usr/share` and
 * needs root. The installer writes the user copy either way and prints the root
 * command when the running portal is one of the older ones.
 *
 * The `.portal` file's basename is the name `portals.conf` matches, and its
 * `Interfaces=` is what makes the backend eligible. `portals.conf` picks it for
 * one interface only — `org.freedesktop.impl.portal.FileChooser=monda` — and
 * leaves every other portal (screenshot, notification, settings) where the
 * desktop put it.
 */

const DBUS_NAME = 'org.freedesktop.impl.portal.desktop.monda'
const FILE_CHOOSER = 'org.freedesktop.impl.portal.FileChooser'
const PORTAL_FILE = 'monda.portal'
const SERVICE_FILE = `${DBUS_NAME}.service`

/** Where a portal older than 1.20.1 reads its backends from, and only there. */
const SYSTEM_PORTAL_DIR = '/usr/share/xdg-desktop-portal/portals'

/**
 * What the gesture answers where there is no portal to install into: it is a
 * D-Bus service, so Linux is the only platform it exists on.
 */
const NOT_LINUX: IntegrationResult = {
  written: [],
  removed: [],
  manual: [],
  note: 'The file chooser is a D-Bus portal, which only Linux has. Nothing to do here.'
}

export interface IntegrationResult {
  written: string[]
  removed: string[]
  /** Commands only root can run, printed for the user to approve. */
  manual: string[]
  /** What to do about it, in the app's own words, for the terminal. */
  note: string
}

function dataHome(): string {
  return process.env['XDG_DATA_HOME'] || join(app.getPath('home'), '.local', 'share')
}

function configHome(): string {
  return process.env['XDG_CONFIG_HOME'] || join(app.getPath('home'), '.config')
}

function portalFile(): string {
  return join(dataHome(), 'xdg-desktop-portal', 'portals', PORTAL_FILE)
}

function systemPortalFile(): string {
  return join(SYSTEM_PORTAL_DIR, PORTAL_FILE)
}

function serviceFile(): string {
  return join(dataHome(), 'dbus-1', 'services', SERVICE_FILE)
}

function portalsConf(): string {
  return join(configHome(), 'xdg-desktop-portal', 'portals.conf')
}

/**
 * What D-Bus should launch when a request finds no owner. `--portal` is the
 * mode that serves the dialog and nothing else; in development the project
 * directory is what makes the Electron binary run this app rather than nothing.
 */
function execCommand(): string {
  const appImage = process.env['APPIMAGE']
  if (appImage) return `${quote(appImage)} --portal`
  if (app.isPackaged) return `${quote(process.execPath)} --portal`
  return `${quote(process.execPath)} ${quote(app.getAppPath())} --portal`
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function portalContents(): string {
  return [
    '[portal]',
    `DBusName=${DBUS_NAME}`,
    `Interfaces=${FILE_CHOOSER}`,
    ''
  ].join('\n')
}

function serviceContents(): string {
  return ['[D-BUS Service]', `Name=${DBUS_NAME}`, `Exec=${execCommand()}`, ''].join('\n')
}

/**
 * Whether the portal finds `.portal` files under the user's data directory.
 * 1.20.1 is where that search was added; before it, only the compiled-in
 * datadir is read. A portal whose version cannot be read is assumed old, which
 * asks for the root command rather than writing a file nothing reads.
 */
function portalReadsUserPortals(): boolean {
  try {
    const text = execFileSync('/usr/libexec/xdg-desktop-portal', ['--version'], {
      encoding: 'utf8',
      timeout: 2000
    })
    const match = text.match(/(\d+)\.(\d+)\.(\d+)/)
    if (match === null) return false
    const major = Number(match[1] ?? 0)
    const minor = Number(match[2] ?? 0)
    const patch = Number(match[3] ?? 0)
    if (major !== 1) return major > 1
    if (minor !== 20) return minor > 20
    return patch >= 1
  } catch {
    return false
  }
}

/** Enable the picker: write the files, then point FileChooser at them. */
export function installPortalIntegration(): IntegrationResult {
  if (!IS_LINUX) return NOT_LINUX

  const written: string[] = []
  const manual: string[] = []

  writeFile(portalFile(), portalContents())
  written.push(portalFile())
  writeFile(serviceFile(), serviceContents())
  written.push(serviceFile())

  const existing = readIfPresent(portalsConf())
  const next = withPreferred(existing ?? '', `org.freedesktop.impl.portal.FileChooser=monda`)
  if (next !== existing) {
    writeFile(portalsConf(), next)
    written.push(portalsConf())
  }

  const note: string[] = []
  if (portalReadsUserPortals()) {
    note.push('The portal reads the backend from your data directory: no root needed.')
  } else if (readIfPresent(systemPortalFile()) === portalContents()) {
    note.push(`The system copy (${systemPortalFile()}) is already in place.`)
  } else {
    manual.push(`sudo install -m 644 ${quote(portalFile())} ${quote(systemPortalFile())}`)
    note.push(
      `This xdg-desktop-portal predates 1.20.1, so it only reads .portal files from ${SYSTEM_PORTAL_DIR}.`,
      'Run the command above as root — it is the one file that cannot be per-user — then restart the portal.'
    )
  }

  note.push(
    'Restart the portal:',
    '  systemctl --user restart xdg-desktop-portal',
    'GTK apps only use the portal when asked to. Try one:',
    '  GTK_USE_PORTAL=1 zenity --file-selection',
    'To make every GTK app use it, add GTK_USE_PORTAL=1 to ~/.xsessionrc and log in again.'
  )

  return { written, removed: [], manual, note: note.join('\n') }
}

/**
 * Disable it: remove the files and our one line from `portals.conf`, leaving
 * whatever else the user had in there. The portal goes back to the desktop's own
 * chooser on its next restart.
 */
export function uninstallPortalIntegration(): IntegrationResult {
  if (!IS_LINUX) return NOT_LINUX

  const removed: string[] = []
  const manual: string[] = []

  for (const file of [portalFile(), serviceFile()]) {
    if (!existsSync(file)) continue
    rmSync(file)
    removed.push(file)
  }

  const existing = readIfPresent(portalsConf())
  if (existing !== null) {
    writeFile(portalsConf(), withPreferred(existing, null))
    removed.push(`${portalsConf()} (the FileChooser line)`)
  }

  if (existsSync(systemPortalFile())) {
    manual.push(`sudo rm ${quote(systemPortalFile())}`)
  }

  return {
    written: [],
    removed,
    manual,
    note: [
      'Restart the portal: systemctl --user restart xdg-desktop-portal',
      ...(manual.length > 0 ? ['A system copy of the backend is still installed; the command above removes it.'] : [])
    ].join('\n')
  }
}

function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function writeFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

/**
 * Put one key in `portals.conf`'s `[preferred]` group, or take it out, leaving
 * every other line — comments, other interfaces, the desktop's own defaults —
 * exactly as they were. A file that does not exist yet gets the one group and
 * the one line, so `default=` stays whatever the desktop's config says.
 */
function withPreferred(existing: string, key: string | null): string {
  const lines = existing === '' ? [] : existing.replace(/\n$/, '').split('\n')
  const header = lines.findIndex((line) => line.trim() === '[preferred]')
  const name = (key ?? FILE_CHOOSER).split('=')[0] ?? FILE_CHOOSER

  if (header === -1) {
    if (key === null) return existing
    const kept = lines.length === 0 ? '' : `${lines.join('\n')}\n`
    return `${kept}[preferred]\n${key}\n`
  }

  let end = lines.length
  for (let index = header + 1; index < lines.length; index++) {
    if ((lines[index] ?? '').trim().startsWith('[')) {
      end = index
      break
    }
  }

  const at = lines.findIndex(
    (line, index) => index > header && index < end && line.trim().startsWith(`${name}=`)
  )

  if (key === null) {
    if (at !== -1) lines.splice(at, 1)
  } else if (at !== -1) {
    lines[at] = key
  } else {
    lines.splice(header + 1, 0, key)
  }

  return `${lines.join('\n')}\n`
}
