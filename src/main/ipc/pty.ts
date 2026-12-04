import { existsSync, readFileSync, readlinkSync } from 'node:fs'
import * as os from 'node:os'
import { ipcMain, type WebContents } from 'electron'
import * as pty from 'node-pty'
import { isMultiplexerClient, paneOf } from '../multiplexer'
import type {
  PtyDataEvent,
  PtyExitEvent,
  PtySpawnOptions,
  PtyStateEvent,
  PtyStateSnapshot
} from '@shared/types'

/** See relay/pty.go: a multiplexer is asked once the output settles. */
const PANE_CWD_DELAY_MS = 120

/** How long "is this a multiplexer's client?" is trusted before it is asked again. */
const MUX_CHECK_TTL_MS = 250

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
  /**
   * What the multiplexer last answered for its pane (see multiplexer.ts),
   * whether this is one at all, and the timer that asks it. The client's own
   * cwd never moves and its process group makes it look forever idle, so the
   * pane's own shell is what the state is read from.
   */
  paneCwd: string
  paneShell: number
  mux: boolean
  muxAt: number
  paneTimer: NodeJS.Timeout | null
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
 * True when the process owns the terminal's foreground process group, i.e. the
 * shell is sitting at a prompt rather than running a child command. That is the
 * only state in which injecting a command is safe. A multiplexer's pane is
 * asked the same question of *its* shell: the pane's pty is the command line the
 * user sees.
 */
function ownsForeground(pid: number): boolean {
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

function snapshotOf(session: PtySession): PtyStateSnapshot {
  const mux = multiplexed(session)
  const cwd = mux && session.paneCwd !== '' ? session.paneCwd : readProcessCwd(session.pid)
  // The command line is the multiplexer's pane when there is one: the client's
  // own process group is bash's, so asking about it would answer "idle" for
  // ever. The pane's shell is the one that goes busy.
  const pid = mux && session.paneShell !== 0 ? session.paneShell : session.pid
  return { cwd, idle: ownsForeground(pid), mux }
}

/**
 * Whether the pty's child is a multiplexer's client, cached for a moment because
 * a shell may start one at any prompt — and leaving it is what puts /proc's
 * answer back in charge.
 */
function multiplexed(session: PtySession): boolean {
  const now = Date.now()
  if (now - session.muxAt < MUX_CHECK_TTL_MS) return session.mux
  session.muxAt = now
  session.mux = isMultiplexerClient(session.pid)
  if (!session.mux) {
    session.paneCwd = ''
    session.paneShell = 0
  }
  return session.mux
}

/**
 * Tell the view where the shell is and whether it is at a prompt, if that is
 * news to it. Called after output is delivered (and once when the shell starts),
 * so what the view hears of is the state the output left behind.
 */
function announceState(session: PtySession): void {
  sendState(session)
  if (session.mux) schedulePaneCwd(session)
}

function sendState(session: PtySession): void {
  if (session.owner.isDestroyed()) return
  const next = snapshotOf(session)
  const sent = session.sent
  if (
    sent !== null &&
    sent.cwd === next.cwd &&
    sent.idle === next.idle &&
    sent.mux === next.mux
  ) {
    return
  }
  session.sent = next
  session.owner.send('pty:state', { id: session.id, ...next } satisfies PtyStateEvent)
}

/**
 * Ask the multiplexer for its pane once the output settles: a long command costs
 * one tmux process at its end, not one per chunk. The pane's shell is stored too,
 * so the prompt question is asked of it rather than of the client.
 */
function schedulePaneCwd(session: PtySession): void {
  if (session.paneTimer !== null) clearTimeout(session.paneTimer)
  session.paneTimer = setTimeout(() => {
    session.paneTimer = null
    void readPane(session)
  }, PANE_CWD_DELAY_MS)
}

async function readPane(session: PtySession): Promise<void> {
  const pane = await paneOf(session.pid)
  if (pane !== null) {
    session.paneCwd = pane.path
    session.paneShell = pane.shell
  }
  if (sessions.get(session.id) !== session) return
  sendState(session)
}

function killSession(id: string): void {
  const session = sessions.get(id)
  if (!session) return
  sessions.delete(id)
  if (session.paneTimer !== null) clearTimeout(session.paneTimer)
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
    const session: PtySession = {
      id,
      proc,
      owner,
      pid: proc.pid,
      sent: null,
      paneCwd: '',
      paneShell: 0,
      mux: false,
      muxAt: 0,
      paneTimer: null
    }
    sessions.set(id, session)

    proc.onData((data) => {
      if (owner.isDestroyed()) return
      owner.send('pty:data', { id, data } satisfies PtyDataEvent)
      announceState(session)
    })

    proc.onExit(({ exitCode, signal }) => {
      sessions.delete(id)
      if (session.paneTimer !== null) clearTimeout(session.paneTimer)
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
  // missed event). A multiplexer's pane is asked now rather than served from the
  // last answer the output settled with.
  ipcMain.handle('pty:state', async (_event, id: string): Promise<PtyStateSnapshot> => {
    const session = sessions.get(id)
    if (!session) return { cwd: null, idle: false, mux: false }
    if (multiplexed(session)) {
      const pane = await paneOf(session.pid)
      if (pane !== null) {
        session.paneCwd = pane.path
        session.paneShell = pane.shell
      }
    }
    return snapshotOf(session)
  })
}

export function killAllSessions(): void {
  for (const id of [...sessions.keys()]) killSession(id)
}
