import { ref, type Ref } from 'vue'
import type { McPtyApi } from '@shared/api'
import type { PtyStateSnapshot } from '@shared/types'

/**
 * One shell session. A workspace owns exactly one, so the app can run several
 * at once: each instance keeps its own shell process, output buffer, cwd and
 * command-line model, and `TerminalPane` renders whichever one is active.
 *
 * The command line writes into the session and the Ctrl+O terminal renders it,
 * so Enter on the command line is a real Enter and everything stateful (cwd,
 * history, pipes) works for free.
 */

/**
 * How often the shell's state is read when nothing has pushed it. The relay and
 * main both announce a change as it happens (a command starting, a prompt coming
 * back, a `cd` taking effect), so this is the safety net behind that push, not
 * the way the panel normally follows the shell: a remote poll costs a round trip
 * per shell per tick, and its answer is stale when it lands. A local read is
 * nearly free, so its fallback stays quick.
 */
const LOCAL_POLL_MS = 300
export const REMOTE_POLL_MS = 1000
const MAX_BUFFER_LENGTH = 200_000

export interface Shell {
  readonly id: string
  readonly started: Ref<boolean>
  readonly cwd: Ref<string | null>
  readonly idle: Ref<boolean>
  /**
   * Whether the pty's child is a multiplexer's client. The command line on show
   * is then the multiplexer's pane — a shell of its own — so `idle` reports that
   * pane's shell's foreground group, and the client's own screen says nothing
   * about a prompt (it holds the alternate screen for ever). The terminal's busy
   * rule reads both facts.
   */
  readonly mux: Ref<boolean>
  /**
   * Whether the platform could read the shell's state at all. Windows cannot, so
   * `cwd` is null and `idle` is optimistic there; the panel stops syncing its
   * directory into the prompt and the terminal stops drawing the busy rule,
   * rather than acting on an answer nobody gave.
   */
  readonly sync: Ref<boolean>
  /**
   * The exit code once the shell process has ended, or null while it runs. The
   * app watches this to take the terminal's tab away: `exit` (or Ctrl+D) is the
   * user closing a terminal, and a session with no prompt is of no use to the
   * command line. It is app state rather than a view's callback, so a shell that
   * dies in a background tab is answered just the same as the active one.
   */
  readonly exitCode: Ref<number | null>
  /**
   * What the shell's input line currently holds. We model it from the bytes
   * xterm sends, because the command line *is* the shell: the alternative is
   * poking at the terminal buffer, which cannot tell where the prompt ends.
   * Only emptiness matters, so a simple append/backspace model stays accurate
   * even when readline's own caret moves behind our back.
   */
  readonly inputLine: Ref<string>
  /**
   * Incremented whenever the user submits a non-empty line, i.e. the shell is
   * about to run a command. Panels listen to it to re-list their directory once
   * that command finishes, since a command need not change the cwd.
   */
  readonly commandSeq: Ref<number>
  /**
   * The last non-empty line submitted, which is what a `cd` typed at the prompt
   * is read from to report a change that did not take. It is the *model's* line,
   * so only what was typed is here: a command readline drew itself — a history
   * recall, a completion — reaches the shell without a byte passing through
   * `onData` and is not seen.
   */
  readonly lastCommand: Ref<string>
  ensureStarted(spawnCwd: string, cols: number, rows: number): Promise<void>
  write(data: string): void
  /** Sends input we originate, keeping the line model in step. */
  sendInput(data: string): void
  clearInputLine(): void
  noteInput(data: string): void
  refreshState(): Promise<void>
  resize(cols: number, rows: number): void
  attachTerminal(onData: (data: string) => void): { initial: string; detach: () => void }
  /** Stop polling and kill the underlying process (Ctrl+W on the workspace). */
  dispose(): void
}

export function createShell(
  id: string,
  api: McPtyApi,
  options: { persistent?: boolean; pollMs?: number } = {}
): Shell {
  const persistent = options.persistent ?? false
  const pollMs = options.pollMs ?? LOCAL_POLL_MS
  /**
   * This view's name, for a shell shared with other tabs on the same host: the
   * catch-up replayed when the shell is attached is addressed to one view, so an
   * already-open tab does not render the history a second time. Live output
   * carries no view and is taken by every tab.
   */
  const view = Math.random().toString(36).slice(2, 10)
  const started = ref(false)
  const cwd = ref<string | null>(null)
  const idle = ref(false)
  const mux = ref(false)
  const sync = ref(true)
  const inputLine = ref('')
  const commandSeq = ref(0)
  const lastCommand = ref('')
  const exitCode = ref<number | null>(null)

  let lineBuffer = ''

  const dataListeners = new Set<(data: string) => void>()

  let buffer = ''
  let pollTimer: number | null = null
  let startPromise: Promise<void> | null = null
  let detachListeners: (() => void) | null = null

  function handleData(data: string): void {
    // Retain recent output so a terminal opened later can replay it instead of
    // showing an empty screen.
    buffer += data
    if (buffer.length > MAX_BUFFER_LENGTH) {
      buffer = buffer.slice(buffer.length - MAX_BUFFER_LENGTH)
    }
    for (const listener of dataListeners) listener(data)
  }

  /**
   * What the shell's state is now, from either a push or a poll. The panel's
   * cwd sync and the "is it at a prompt" gate both read these two refs, so the
   * two sources must land here rather than each setting them its own way.
   */
  function applyState(snapshot: PtyStateSnapshot): void {
    idle.value = snapshot.idle
    mux.value = snapshot.mux
    sync.value = snapshot.sync !== false
    if (snapshot.cwd && snapshot.cwd !== cwd.value) cwd.value = snapshot.cwd
  }

  async function refreshState(): Promise<void> {
    if (!started.value) return
    applyState(await api.state(id))
  }

  function beginPolling(): void {
    if (pollTimer !== null) return
    pollTimer = window.setInterval(() => {
      void refreshState()
    }, pollMs)
  }

  function stopPolling(): void {
    if (pollTimer === null) return
    window.clearInterval(pollTimer)
    pollTimer = null
  }

  function teardown(): void {
    stopPolling()
    startPromise = null
    started.value = false
    idle.value = false
    mux.value = false
    sync.value = true
  }

  function ensureStarted(spawnCwd: string, cols: number, rows: number): Promise<void> {
    if (startPromise) return startPromise

    // A fresh spawn is a fresh session: any code a previous process left behind
    // must not read as this one having already ended.
    exitCode.value = null

    let cancelled = false

    const onDataDisposer = api.onData((event) => {
      if (event.id !== id) return
      if (event.view !== undefined && event.view !== view) return
      handleData(event.data)
    })

    // The shell's own announcements: a command started, a prompt came back, a
    // `cd` took effect. The poll behind this only covers what a push cannot.
    const onStateDisposer = api.onState((event) => {
      if (event.id !== id) return
      applyState(event)
    })

    const onExitDisposer = api.onExit((event) => {
      if (event.id !== id) return
      if (cancelled) return
      exitCode.value = event.exitCode
      stopListening()
      teardown()
    })

    function stopListening(): void {
      cancelled = true
      onDataDisposer()
      onStateDisposer()
      onExitDisposer()
      detachListeners = null
    }

    // Held so `dispose` can let go even when the shell does *not* exit — a
    // persistent shell keeps running after its tab closes, and its listeners
    // must not outlive the view that was reading them.
    detachListeners = stopListening

    // Asked for after the listeners are up, so the attach catch-up — which a
    // fresh terminal needs and which comes back tagged with this view — cannot
    // arrive before anything is listening for it.
    const created = api.create(id, {
      cwd: spawnCwd,
      cols: Math.max(cols, 2),
      rows: Math.max(rows, 1),
      view
    })

    startPromise = created.then(() => {
      if (cancelled) return
      started.value = true
      // A state the shell announced as it started is the truth; the spawn
      // directory is only the answer when nothing has said otherwise.
      if (!cwd.value) cwd.value = spawnCwd
      beginPolling()
    })

    return startPromise
  }

  function write(data: string): void {
    if (!started.value) return
    api.write(id, data)
  }

  function noteInput(data: string): void {
    for (const char of data) {
      const code = char.codePointAt(0) ?? 0

      if (code === 13 || code === 10) {
        // Enter: a non-empty line is a command the shell is about to run, not
        // just an empty prompt line, so it is worth re-listing for — and worth
        // keeping, so a `cd` it names can be answered for if it fails.
        if (lineBuffer.length > 0) {
          lastCommand.value = lineBuffer
          commandSeq.value++
        }
        lineBuffer = ''
        continue
      }
      if (code === 3 || code === 21) {
        lineBuffer = ''
        continue
      }
      if (code === 127 || code === 8) {
        lineBuffer = lineBuffer.slice(0, -1)
        continue
      }
      if (code === 23) {
        lineBuffer = lineBuffer.replace(/\s*\S*$/, '')
        continue
      }
      if (code === 27) break
      if (code < 32) continue
      lineBuffer += char
    }

    inputLine.value = lineBuffer
  }

  function sendInput(data: string): void {
    noteInput(data)
    write(data)
  }

  function clearInputLine(): void {
    sendInput('\u0015')
  }

  function resize(cols: number, rows: number): void {
    if (!started.value) return
    api.resize(id, cols, rows)
  }

  function attachTerminal(
    onData: (data: string) => void
  ): { initial: string; detach: () => void } {
    // The buffer is not drained: a terminal that attaches later — or re-attaches
    // after a reload — replays the session so far instead of showing a blank
    // screen. It is a bounded rolling window, not the full scrollback.
    const initial = buffer
    dataListeners.add(onData)

    return {
      initial,
      detach: () => {
        dataListeners.delete(onData)
      }
    }
  }

  function dispose(): void {
    stopPolling()
    detachListeners?.()
    dataListeners.clear()
    startPromise = null
    started.value = false
    idle.value = false
    mux.value = false
    sync.value = true
    // A persistent shell — a host's, living in the relay daemon — is only
    // detached by closing its view, never ended: reopening the host reattaches
    // to it. A local shell has no daemon to live in, so closing its tab ends it
    // (and main reaps every session when the window goes away regardless).
    if (!persistent) api.kill(id)
  }

  return {
    id,
    started,
    cwd,
    idle,
    mux,
    sync,
    inputLine,
    commandSeq,
    lastCommand,
    exitCode,
    ensureStarted,
    write,
    sendInput,
    clearInputLine,
    noteInput,
    refreshState,
    resize,
    attachTerminal,
    dispose
  }
}
