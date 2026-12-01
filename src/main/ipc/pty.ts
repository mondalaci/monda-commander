import { existsSync, readFileSync, readlinkSync } from 'node:fs'
import * as os from 'node:os'
import { ipcMain, type WebContents } from 'electron'
import * as pty from 'node-pty'
import type {
  PtyDataEvent,
  PtyExitEvent,
  PtySpawnOptions,
  PtyStateEvent,
  PtyStateSnapshot
} from '@shared/types'

interface PtySession {
  id: string
  proc: pty.IPty
  owner: WebContents
  pid: number
  /**
   * The cwd/prompt state the view was last told, so a chunk of output that
   * changes neither says nothing. A push is what lets the panel follow the shell
   * without a poll, and a remote poll is a round trip per tick.
   */
  sent: PtyStateSnapshot | null
}

const sessions = new Map<string, PtySession>()

function defaultShell(): string {
  if (process.platform === 'win32') return process.env.COMSPEC ?? 'powershell.exe'
  return process.env.SHELL || '/bin/bash'
}

function shellEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'ELECTRON_RUN_AS_NODE') continue
    if (typeof value === 'string') env[key] = value
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  return env
}

function readProcessCwd(pid: number): string | null {
  if (process.platform !== 'linux') return null
  try {
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch {
    return null
  }
}

/**
 * True when the shell itself owns the terminal's foreground process group,
 * i.e. it is sitting at a prompt rather than running a child command. That is
 * the only state in which injecting a command is safe.
 */
function isShellAtPrompt(pid: number): boolean {
  if (process.platform !== 'linux') return false
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closing = stat.lastIndexOf(')')
    if (closing < 0) return false

    // Everything after "comm) " starts at field 3 (state); tpgid is field 8.
    const fields = stat.slice(closing + 2).split(' ')
    const tpgid = Number(fields[5])
    return Number.isFinite(tpgid) && tpgid === pid
  } catch {
    return false
  }
}

function snapshotOf(pid: number): PtyStateSnapshot {
  return { cwd: readProcessCwd(pid), idle: isShellAtPrompt(pid) }
}

/**
 * Tell the view where the shell is and whether it is at a prompt, if that is
 * news to it. Called after output is delivered (and once when the shell starts),
 * so what the view hears of is the state the output left behind.
 */
function announceState(session: PtySession): void {
  if (session.owner.isDestroyed()) return
  const next = snapshotOf(session.pid)
  const sent = session.sent
  if (sent !== null && sent.cwd === next.cwd && sent.idle === next.idle) return
  session.sent = next
  session.owner.send('pty:state', { id: session.id, ...next } satisfies PtyStateEvent)
}

function killSession(id: string): void {
  const session = sessions.get(id)
  if (!session) return
  sessions.delete(id)
  try {
    session.proc.kill()
  } catch {
    // Process already gone.
  }
}

function killSessionsFor(owner: WebContents): void {
  for (const [id, session] of sessions) {
    if (session.owner.id === owner.id) killSession(id)
  }
}

export function registerPtyHandlers(): void {
  ipcMain.handle('pty:create', (event, id: string, options: PtySpawnOptions) => {
    if (sessions.has(id)) return

    const cwd = options.cwd && existsSync(options.cwd) ? options.cwd : os.homedir()
    const proc = pty.spawn(defaultShell(), [], {
      name: 'xterm-256color',
      cols: Math.max(options.cols, 2),
      rows: Math.max(options.rows, 1),
      cwd,
      env: shellEnv()
    })

    const owner = event.sender
    const session: PtySession = { id, proc, owner, pid: proc.pid, sent: null }
    sessions.set(id, session)

    proc.onData((data) => {
      if (owner.isDestroyed()) return
      owner.send('pty:data', { id, data } satisfies PtyDataEvent)
      announceState(session)
    })

    proc.onExit(({ exitCode, signal }) => {
      sessions.delete(id)
      if (owner.isDestroyed()) return
      owner.send('pty:exit', { id, exitCode, signal } satisfies PtyExitEvent)
    })

    // The shell is announced before it has printed anything, so the panel knows
    // where it starts and that it is at a prompt without waiting for a poll.
    announceState(session)

    owner.once('destroyed', () => killSessionsFor(owner))
  })

  ipcMain.on('pty:write', (_event, id: string, data: string) => {
    const session = sessions.get(id)
    if (!session) return
    try {
      session.proc.write(data)
    } catch {
      // Session ended between the write and delivery.
    }
  })

  ipcMain.on('pty:resize', (_event, id: string, cols: number, rows: number) => {
    const session = sessions.get(id)
    if (!session) return
    try {
      session.proc.resize(Math.max(cols, 2), Math.max(rows, 1))
    } catch {
      // Session ended between the resize and delivery.
    }
  })

  ipcMain.on('pty:kill', (_event, id: string) => killSession(id))

  // A one-off read, still answered: it is what a pane asks when it wants the
  // truth rather than the last push (a reconnect, or a poll that stands in for a
  // missed event).
  ipcMain.handle('pty:state', (_event, id: string): PtyStateSnapshot => {
    const session = sessions.get(id)
    if (!session) return { cwd: null, idle: false }
    return snapshotOf(session.pid)
  })
}

export function killAllSessions(): void {
  for (const id of [...sessions.keys()]) killSession(id)
}
