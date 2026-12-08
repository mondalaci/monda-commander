import { existsSync } from 'node:fs'
import * as os from 'node:os'
import { ipcMain, type WebContents } from 'electron'
import * as pty from 'node-pty'
import { isMultiplexerClient, paneOf } from '../multiplexer'
import { IS_LINUX, IS_MAC, IS_WINDOWS } from '../platform'
import {
  readShellState,
  READS_SHELL_STATE,
  UNKNOWN_SHELL_STATE,
  type ShellState
} from '../shellState'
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

/** How often macOS's two-process answer is worth paying for (see `refreshState`). */
const MAC_STATE_TTL_MS = 400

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
   * The shell's own state as it was last read (see shellState.ts). Linux reads
   * it on every chunk because `/proc` is a file; macOS is asked by the poll,
   * since its answer costs two processes.
   */
  state: ShellState
  /** The read in flight, shared by a chunk and a poll that arrive together. */
  stateRead: Promise<void> | null
  /** When the last read landed: macOS's answer costs two processes, so it is
   * throttled there; Linux's is a file read and is asked on every chunk. */
  stateAt: number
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

/**
 * The command line's shell. `MONDA_SHELL` overrides it, which is how a platform's
 * own default is tested without rebuilding (and how a user keeps a shell the app
 * would not guess). macOS gets `$SHELL` and, since a Finder launch has no login
 * shell, is started as one — the same way Terminal starts it.
 */
function defaultShell(): { file: string; args: string[] } {
  if (process.env.MONDA_SHELL) return { file: process.env.MONDA_SHELL, args: [] }
  if (IS_WINDOWS) return { file: process.env.COMSPEC ?? 'powershell.exe', args: [] }
  const file = process.env.SHELL || (IS_MAC ? '/bin/zsh' : '/bin/bash')
  return { file, args: IS_MAC ? ['-l'] : [] }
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

/**
 * The state a session currently reports without asking the platform again: the
 * last read, with a multiplexer's pane standing in for the client's own cwd.
 */
function snapshotOf(session: PtySession): PtyStateSnapshot {
  const mux = multiplexed(session)
  const cwd = mux && session.paneCwd !== '' ? session.paneCwd : session.state.cwd
  return { cwd, idle: session.state.idle, mux, sync: READS_SHELL_STATE }
}

/**
 * Read the shell's state from the platform, once at a time. A chunk of output and
 * the renderer's poll can land together, and they are the same question.
 *
 * On macOS the answer costs two processes, so it is throttled: a flood of output
 * (`ls -R` of a big tree) would otherwise spawn a `ps` per chunk. The renderer's
 * 300ms poll is what keeps it fresh, and the throttle is what makes a chunk cheap.
 */
function refreshState(session: PtySession, force = false): Promise<void> {
  if (session.stateRead !== null) return session.stateRead
  if (!force && !IS_LINUX && Date.now() - session.stateAt < MAC_STATE_TTL_MS) {
    return Promise.resolve()
  }
  session.stateAt = Date.now()

  const mux = multiplexed(session)
  // The command line is the multiplexer's pane when there is one: the client's
  // own process group is bash's, so asking about it would answer "idle" for
  // ever. The pane's shell is the one that goes busy.
  const pid = mux && session.paneShell !== 0 ? session.paneShell : session.pid

  session.stateRead = readShellState(pid)
    .then((state) => {
      session.state = state
    })
    .catch(() => {
      // A platform read that failed says nothing; the last answer stands.
    })
    .finally(() => {
      session.stateRead = null
    })
  return session.stateRead
}

/**
 * Whether the pty's child is a multiplexer's client, cached for a moment because
 * a shell may start one at any prompt — and leaving it is what puts the shell's
 * own answer back in charge.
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
async function announceState(session: PtySession): Promise<void> {
  await refreshState(session)
  if (sessions.get(session.id) !== session) return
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
  await refreshState(session)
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
    const shell = defaultShell()
    const proc = pty.spawn(shell.file, shell.args, {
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
      state: READS_SHELL_STATE ? { cwd: null, idle: false } : UNKNOWN_SHELL_STATE,
      stateRead: null,
      stateAt: 0,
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
      void announceState(session)
    })

    proc.onExit(({ exitCode, signal }) => {
      sessions.delete(id)
      if (session.paneTimer !== null) clearTimeout(session.paneTimer)
      if (owner.isDestroyed()) return
      owner.send('pty:exit', { id, exitCode, signal } satisfies PtyExitEvent)
    })

    // The shell is announced before it has printed anything, so the panel knows
    // where it starts and that it is at a prompt without waiting for a poll.
    void announceState(session)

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
  // truth rather than the last push (a reconnect, or the poll that stands in for
  // a missed event). This is the read that refreshes the cache, so macOS's two
  // processes are paid here — once per poll — rather than per chunk of output.
  ipcMain.handle('pty:state', async (_event, id: string): Promise<PtyStateSnapshot> => {
    const session = sessions.get(id)
    if (!session) return { cwd: null, idle: false, mux: false, sync: READS_SHELL_STATE }
    if (multiplexed(session)) {
      const pane = await paneOf(session.pid)
      if (pane !== null) {
        session.paneCwd = pane.path
        session.paneShell = pane.shell
      }
    }
    // The poll is the one read that is allowed to be fresh on macOS: it paces the
    // two processes, and the command settle behind it is asking for the truth.
    await refreshState(session, true)
    return snapshotOf(session)
  })
}

export function killAllSessions(): void {
  for (const id of [...sessions.keys()]) killSession(id)
}
