import {
  computed,
  effectScope,
  onScopeDispose,
  ref,
  shallowReactive,
  shallowRef,
  watch,
  type ComputedRef,
  type Ref
} from 'vue'
import { useDirectory, type PaneController, type PaneEntry } from '@renderer/composables/useDirectory'
import { createShell, REMOTE_POLL_MS, type Shell } from '@renderer/composables/useShell'
import { createTargetApi, type TargetApi } from '@renderer/lib/targetApi'
import { homeDir } from '@renderer/composables/useQuickCd'
import { parentDir } from '@renderer/lib/paths'
import { shellQuote } from '@renderer/lib/quote'
import {
  directoryChange,
  directoryChangeReason,
  resolveDirectoryTarget
} from '@renderer/lib/directoryChange'
import { isArchivePath, splitArchivePath } from '@shared/archive'
import { targetHostLabel, type Target } from '@shared/target'
import type { PanelSide } from '@shared/types'

/**
 * A workspace is one tab: its own pair of file panes and its own shell. The app
 * keeps several alive at once (see App.vue); each owns the per-tab state and
 * watchers that used to be global — the active side, the terminal's expanded
 * and focused flags, and the panel <-> shell cwd sync — so switching tabs is
 * just switching which one is rendered.
 *
 * The tab is one connection: its shell lives on `target`, and a pane that has
 * not been pointed elsewhere is on that host too. A pane *can* be pointed at
 * another target (`setPaneTarget`), which is how a local folder and a host's are
 * compared side by side; the shell stays on the tab's host, so the sync runs only
 * from the pane that shares it.
 */
export interface Workspace {
  readonly id: string
  readonly label: string
  /**
   * The tab's host: the shell's. A pane's own host is `paneTarget(side)`, which
   * may differ — nothing above the bridge may read this and assume it is the
   * pane's.
   */
  readonly target: Target
  readonly api: TargetApi
  readonly left: Ref<PaneController>
  readonly right: Ref<PaneController>
  /** Where `side`'s pane lives. */
  paneTarget(side: PanelSide): Target
  /** `side`'s own API — the filesystem, git and events of that pane's host. */
  paneApi(side: PanelSide): TargetApi
  /**
   * Point one pane at another host. The pane is rebuilt rather than re-bound:
   * its watchers, its size walks and its find belong to the connection that
   * answered them, and its listing starts again at the new host's home. The
   * tab, its shell and the other pane are untouched.
   */
  setPaneTarget(side: PanelSide, target: Target): Promise<void>
  readonly shell: Shell
  readonly activeSide: Ref<PanelSide>
  /**
   * Whether the two panes are drawn in the other order, which is the whole of a
   * Ctrl+U exchange: the panes change columns without anything inside them being
   * rebuilt for it (see `swapPanels`).
   */
  readonly columnsSwapped: Ref<boolean>
  readonly terminalExpanded: Ref<boolean>
  readonly terminalFocused: Ref<boolean>
  readonly activePane: ComputedRef<PaneController>
  readonly inactivePane: ComputedRef<PaneController>
  readonly activePanePath: ComputedRef<string>
  /**
   * The operations a pane's connect goes through, in order — opening the
   * channel, checking the host's relay, uploading a stale one, starting it, then
   * the home directory read — so the pane can say what is being done while it
   * waits, line by line, rather than only that something is. One log per pane,
   * because a connect belongs to the pane whose host it reaches: a tab opening
   * brings both up on one connection (the app draws their identical steps once,
   * across the row), while a pane re-pointed on its own shows its own steps in
   * itself. Empty for a local or root target, and cleared once the pane has its
   * listing.
   */
  connectLog(side: PanelSide): Ref<string[]>
  swapPanels(): void
  init(): Promise<void>
  dispose(): void
}

/**
 * Panel -> shell cwd sync has to type a real `cd` into a real prompt, so the
 * shell echoes it and the strip fills up with commands the user never issued.
 * Appending a printf that walks back over the echoed line and clears it hides
 * the sync, and `&&` means a failed `cd` still shows its error.
 *
 * The echo is not the only trace: readline adds the line to the history list
 * *before* running it, so Up would offer the sync as though the user had typed
 * it. The injected line therefore ends by deleting the entry it just became —
 * `history -d` on the number it is now, which is `$HISTCMD`. That is bash's own
 * builtin, hence the guard: `$SHELL` is whatever the user runs, and a shell
 * without it must not be handed a command that errors.
 *
 * The line deliberately starts at column 0. A *space*-prefixed line is the
 * usual way to ask a shell to forget a line, but `HISTCONTROL`/`HIST_IGNORE_SPACE`
 * drop it before it is ever numbered, so `$HISTCMD` would still name the user's
 * previous command and the delete would take that one instead. With no leading
 * space the entry is always ours: if a shell ignores the line anyway (bash's
 * `ignoredups`, on a repeat) the worst the delete can reach is an earlier copy
 * of this same line.
 */
const ERASE_ECHO = "printf '\\033[1A\\033[2K'"
const FORGET_LINE = '[ -n "$BASH_VERSION" ] && history -d "$HISTCMD" 2>/dev/null'

export function createWorkspace(id: string, label: string, target: Target): Workspace {
  const scope = effectScope()
  let api!: Workspace

  scope.run(() => {
    const targetApi = createTargetApi(target)
    /**
     * The connect's steps, one log per pane: a connect is a pane's, since a pane
     * may be re-pointed on its own. `trackingPanes` marks the panes whose log is
     * being kept — both for a tab opening (their two logs are the same steps, and
     * the app draws one of them across the row), the one being re-pointed for a
     * host change.
     */
    const connectLogs: Record<PanelSide, Ref<string[]>> = {
      left: ref<string[]>([]),
      right: ref<string[]>([])
    }
    const trackingPanes = new Set<PanelSide>()

    function noteConnectStep(side: PanelSide, phase: string): void {
      if (!trackingPanes.has(side)) return
      const log = connectLogs[side]
      // The same step arriving twice in a row is the same line, not two.
      const steps = log.value
      if (steps[steps.length - 1] === phase) return
      log.value = [...steps, phase]
    }

    const left = shallowRef<PaneController>(undefined as unknown as PaneController)
    const right = shallowRef<PaneController>(undefined as unknown as PaneController)
    const panes: Record<PanelSide, Ref<PaneController>> = { left, right }

    /**
     * Each pane's own connection. Both start on the tab's host.
     *
     * Reactive, because a pane's host is read by the app's own computeds — the
     * `FilePanel` keys above all. A re-pointed pane is a *new* pane (see
     * `setPaneTarget`), and the key is what makes the view start again on the new
     * host rather than follow the listing with the API it was built with: a stale
     * one reads a preview from the machine the pane just left. The APIs themselves
     * are shallow — they are tools, not state to proxy.
     */
    const paneApis = shallowReactive<Record<PanelSide, TargetApi>>({
      left: targetApi,
      right: targetApi
    })
    /** A pane's own scope, so re-pointing it retires everything it registered. */
    const paneScopes: Partial<Record<PanelSide, ReturnType<typeof effectScope>>> = {}

    function createPane(side: PanelSide): PaneController {
      const paneScope = effectScope()
      const pane = paneScope.run(() => {
        const controller = useDirectory(side, {
          run: (entry) => runInShell(side, entry),
          api: paneApis[side],
          noteConnectStep: (phase) => noteConnectStep(side, phase)
        })
        watchPaneConnection(controller)
        return controller
      })
      paneScopes[side] = paneScope
      return pane as PaneController
    }

    /**
     * The connection's own state, per pane: a drop on one host must not repaint
     * the other's title, and the two panes may not even be on the same host. A
     * drop is not an error — the relay behind the target keeps the shells and
     * main re-dials and replays them — so on the way down the pane says so in its
     * title, and on the way back it re-lists, its watcher having been the
     * dropped connection's.
     *
     * `relistOnConnect` covers both kinds of gap: a drop, which is re-established
     * with the bar up, and a failure that waited on the user, which puts its
     * reason in the pane's notice instead of a bar. Either way the listing, the
     * watches and the shell's state belonged to the connection that was lost.
     */
    function watchPaneConnection(pane: PaneController): void {
      let relistOnConnect = false
      const stop = pane.api.onStatus((status) => {
        if (status.state === 'failed') {
          // The connection stopped for an answer only the user can give — the
          // privileged relay's authorisation was dismissed. Nothing is retried, so
          // the bar must not go on saying "Reconnecting…": the reason is the pane's
          // notice, with `Try again` beside it and Ctrl+R as the key's door to the
          // same gesture.
          relistOnConnect = true
          pane.state.connectPhase = null
          pane.state.connectValue = null
          pane.state.connectError = status.message ?? 'The connection could not be established'
          return
        }
        if (status.state === 'reconnecting') {
          relistOnConnect = true
          pane.state.connectPhase = 'Reconnecting…'
          pane.state.connectValue = 0.6
          return
        }
        if (status.state !== 'connected' || !relistOnConnect) return
        relistOnConnect = false
        pane.state.connectPhase = null
        pane.state.connectValue = null
        pane.state.connectError = null
        void pane.reconnect()
        if (paneSharesShell(pane)) void shell.refreshState()
      })
      onScopeDispose(stop)
    }

    left.value = createPane('left')
    right.value = createPane('right')

    // Only an ssh shell lives on the host: one per ssh target, detached when its
    // tab closes and attached again when the host is reopened, as `tmux new -A`
    // is. root@localhost is a relay target too, but its relay is the app's own
    // child rather than a host daemon, so its shell ends with its tab exactly as
    // a local one does — and there is no point keeping a *privileged* shell
    // running with no tab to show it.
    const shared = target.kind === 'ssh'
    const sessionId = shared ? `session:${target.id}` : id
    // A shell on a host is followed by the relay's pushes, so its fallback poll
    // may be slow — a poll there is a round trip. A local shell's poll is a pipe
    // write, so it stays quick.
    const shell = createShell(sessionId, targetApi.pty, {
      persistent: shared,
      ...(shared ? { pollMs: REMOTE_POLL_MS } : {})
    })

    const activeSide = ref<PanelSide>('left')
    const columnsSwapped = ref(false)
    const terminalExpanded = ref(false)
    const terminalFocused = ref(false)

    const activePane = computed(() => (activeSide.value === 'left' ? left.value : right.value))
    const inactivePane = computed(() => (activeSide.value === 'left' ? right.value : left.value))
    const activePanePath = computed(() => activePane.value.state.path)

    /**
     * Ctrl+U exchanges the two panels' *columns*, and nothing else. Each pane
     * keeps its directory, cursor, marks, filter and its own DOM: the two change
     * place rather than being re-bound to the other's state, and `App.vue` draws
     * them in the other order — so a display among them goes on playing, and a
     * footer goes on showing the picture it had, instead of both being taken
     * down and built again on the other side. The active pane is the one holding
     * the cursor, so it is still the active one; it has simply moved.
     */
    function swapPanels(): void {
      columnsSwapped.value = !columnsSwapped.value
    }

    // A filter belongs to the pane it was typed in.
    watch(activeSide, () => inactivePane.value.closeSearch())

    /**
     * cwd sync runs both ways, which needs care: the shell's cwd is polled, so
     * a read can be stale for a moment after we push a `cd`. `pendingPush` marks
     * the path we asked for so those stale reads are ignored instead of bouncing
     * the panel back to where it came from.
     */
    let pendingPush: string | null = null
    let pendingTimer: number | null = null

    /**
     * Where the shell belongs for the pane's location. A shell cannot be *inside*
     * an archive — an archive is not a directory it can hold — so a pane inside one
     * anchors the shell to the real directory that holds the archive: the closest
     * place the terminal can be to what the pane is showing, where `ls` lists the
     * archive and Tab completes it. Everywhere else this is the path itself.
     */
    function shellTargetFor(location: string): string {
      const inside = splitArchivePath(location)
      return inside ? parentDir(inside.archive) : location
    }

    /** Whether a pane is on the tab's host — the one whose shell this is. */
    function paneSharesShell(pane: PaneController): boolean {
      return pane.api.target.id === target.id
    }

    /**
     * The pane the shell's directory belongs to: the active one when it is on the
     * tab's host, otherwise the other one if it is. Null when neither pane is on
     * the shell's host, in which case a `cd` at the prompt moves no pane.
     */
    function paneOnShellHost(): PaneController | null {
      if (paneSharesShell(activePane.value)) return activePane.value
      const other = activeSide.value === 'left' ? right.value : left.value
      return paneSharesShell(other) ? other : null
    }

    function clearPendingPush(): void {
      pendingPush = null
      if (pendingTimer === null) return
      window.clearTimeout(pendingTimer)
      pendingTimer = null
    }

    function pushCwdToShell(): void {
      // Never write into a shell that is busy, or into a half-typed command
      // line: the text would be fed to whatever is running, or appended to the
      // command. A platform whose shell state cannot be read (Windows) is never
      // written into either — the line is POSIX anyway, and `cd /d` is a
      // different gesture with a different quoting (see docs/platforms.md).
      if (!shell.started.value || !shell.sync.value || !shell.idle.value) return
      if (shell.inputLine.value.length > 0) return
      // A pane pointed at another host is not this shell's directory: typing its
      // path into this prompt would `cd` somewhere that does not exist here.
      const pane = activePane.value
      if (!paneSharesShell(pane)) return

      const target = shellTargetFor(pane.state.path)
      if (!target || target === shell.cwd.value || target === pendingPush) return

      pendingPush = target
      if (pendingTimer !== null) window.clearTimeout(pendingTimer)
      pendingTimer = window.setTimeout(clearPendingPush, 3000)

      shell.write(`cd ${shellQuote(target)} && ${ERASE_ECHO}; ${FORGET_LINE}\r`)
    }

    watch(
      [activePanePath, shell.idle, shell.started, shell.inputLine, shell.sync],
      pushCwdToShell
    )

    watch(shell.cwd, (next) => {
      if (!next) return

      if (pendingPush !== null) {
        if (next === pendingPush) clearPendingPush()
        return
      }

      const pane = paneOnShellHost()
      if (pane === null) return

      // While the pane is inside an archive the shell is anchored to the archive's
      // folder and must not drive the panel: a `cd` at the prompt would otherwise
      // pull the pane back out of the archive, undoing the gesture it was left for.
      if (isArchivePath(pane.state.path)) return

      if (next === pane.state.path) return
      void pane.navigateTo(next)
    })

    /**
     * A command can add or remove entries without changing the cwd, which is
     * the only thing the panel otherwise reacts to — so `touch newfile` leaves
     * the list stale until the directory is re-entered. Re-list the pane the
     * shell ran in once the command finishes.
     *
     * The tricky part is noticing "finished": a fast command is over before the
     * next 300ms state poll, so it never shows up as busy and there is no idle
     * transition to wait for. After a short settle we therefore force a fresh
     * read and treat "already idle" as a completed command; a command still
     * running shows up busy here and the idle watch finishes the job when it
     * exits.
     *
     * That same read is what decides whether a typed command takes the terminal
     * (see `settleCommand`): the settle is exactly as long as "the eye has not
     * settled yet", so it is the line between a `cd` and a program worth
     * watching.
     */
    const COMMAND_SETTLE_MS = 150

    let commandPending = false
    let commandSettleTimer: number | null = null
    /** Whoever is waiting for the command the shell is running to be over. */
    let whenCommandFinished: (() => void) | null = null

    /**
     * The command the shell is running, with the directory it started in and the
     * pane that asked for it. Kept so a `cd` that did not take can be told from
     * one that asked for where the shell already was, once the command finishes.
     */
    let pendingCommand: string | null = null
    let pendingCwd: string | null = null
    let pendingPane: PaneController | null = null

    /**
     * Whether the terminal is up because a command this workspace started is
     * running, and whether anyone but us has touched it since: a Ctrl+O while a
     * command runs means the user has the terminal, so giving the panes back at
     * the end is only ours to do if nothing moved it in the meantime. The
     * watcher is synchronous so that our own writes are still flagged when it
     * fires.
     */
    let raisedForCommand = false
    let terminalTaken = false
    let writingTerminal = false

    watch(
      terminalExpanded,
      () => {
        if (!writingTerminal) terminalTaken = true
      },
      { flush: 'sync' }
    )

    /** Give a running command the screen; the panes are in its way. */
    function raiseTerminalForCommand(): void {
      if (terminalExpanded.value) return
      writingTerminal = true
      raisedForCommand = true
      terminalExpanded.value = true
      writingTerminal = false
    }

    /** Give the panes back, unless the user has taken the terminal meanwhile. */
    function lowerTerminalAfterCommand(): void {
      const ours = raisedForCommand && !terminalTaken
      raisedForCommand = false
      terminalTaken = false
      if (!ours) return
      writingTerminal = true
      terminalExpanded.value = false
      writingTerminal = false
    }

    function refreshPanelsAtShellCwd(): Promise<void>[] {
      const target = shell.cwd.value
      if (!target) return []
      const running: Promise<void>[] = []
      for (const pane of [left.value, right.value]) {
        if (!paneSharesShell(pane)) continue
        if (pane.state.path === target) running.push(pane.refresh())
      }
      return running
    }

    /**
     * The command the shell was running is over: unmute the panes it could have
     * changed, re-list them, and release whoever is waiting on it — which is a
     * file Enter started in the shell, whose terminal is shown until it is done.
     * A directory change that did not take is reported to the pane only after
     * those re-lists have landed, so the notice it leaves is not wiped by a
     * re-list's own clearing of a stale error a moment later.
     */
    function finishCommand(): void {
      if (!commandPending) return
      commandPending = false
      // A command that was given the screen gives it back before the re-lists
      // land, so the panes the user sees are the ones the command left behind.
      lowerTerminalAfterCommand()
      const resolve = whenCommandFinished
      whenCommandFinished = null
      const command = pendingCommand
      const cwd = pendingCwd
      const pane = pendingPane
      pendingCommand = null
      pendingCwd = null
      pendingPane = null
      unmuteShellPanes()
      const refreshes = refreshPanelsAtShellCwd()
      resolve?.()
      void Promise.all(refreshes).then(() => reportFailedDirectoryChange(pane, command, cwd))
    }

    /**
     * A command typed at the prompt is a change the user asked for, so the
     * panes showing the shell's directory are marked as making it themselves:
     * `mkdir foo` would otherwise sweep `foo` exactly like a file another
     * program wrote. They stay quiet while the command runs and for a short
     * tail after it, which also covers the watcher's delayed notification for
     * the same change. This is only ever the directories the shell is actually
     * in — a download finishing elsewhere still sweeps.
     */
    const shellPanes = new Set<PaneController>()

    function muteShellPanes(): void {
      const dir = shell.cwd.value
      if (!dir) return
      for (const pane of [left.value, right.value]) {
        if (!paneSharesShell(pane)) continue
        if (pane.state.path !== dir || shellPanes.has(pane)) continue
        shellPanes.add(pane)
        pane.beginSelfChange()
      }
    }

    function unmuteShellPanes(): void {
      for (const pane of shellPanes) pane.endSelfChange()
      shellPanes.clear()
    }

    function noteCommandSubmitted(): void {
      commandPending = true
      // A command is a new decision about the layout: a Ctrl+O before this line
      // was typed was about what came before it, not about this command.
      terminalTaken = false
      // Remember what was asked and from where, so a `cd` that leaves the shell
      // put can be answered for when the command is over. Both are read now
      // because the settle that ends the command may run after the shell's cwd
      // has already been re-polled.
      pendingCommand = shell.cwd.value ? shell.lastCommand.value : null
      pendingCwd = shell.cwd.value
      pendingPane = activePane.value
      muteShellPanes()
      if (commandSettleTimer !== null) window.clearTimeout(commandSettleTimer)
      commandSettleTimer = window.setTimeout(() => {
        commandSettleTimer = null
        void settleCommand()
      }, COMMAND_SETTLE_MS)
    }

    async function settleCommand(): Promise<void> {
      if (!commandPending) return
      await shell.refreshState()
      if (!commandPending) return
      if (shell.idle.value) {
        finishCommand()
        return
      }
      // Still running, so it is a program rather than the `cd` the strip is
      // answer enough for: it takes the screen, and `finishCommand` gives the
      // panes back when it ends. This is the one read that decides both, which
      // is why the terminal is raised a settle's width after the Enter rather
      // than a timer of its own later.
      if (!terminalTaken) raiseTerminalForCommand()
    }

    /**
     * A `cd` typed at the prompt that did not take leaves the shell — and the
     * pane synced to it — where it was, with the shell's complaint about why
     * printed on the row above the prompt the collapsed strip shows. The pane
     * says it instead, where the gesture was made and where the user is looking,
     * so noticing it does not mean expanding the terminal.
     *
     * A change that did take has already moved the shell, and one naming no path
     * (`cd`, `cd -`) can only be judged by the shell, so neither is spoken for.
     * What remains is verified against the filesystem, which is what tells a
     * failed `cd /typo` from a `cd .` that asked for where the shell already
     * was — both leave the cwd as it stood.
     */
    async function reportFailedDirectoryChange(
      pane: PaneController | null,
      command: string | null,
      cwd: string | null
    ): Promise<void> {
      if (!pane || !command || !cwd) return
      if (shell.cwd.value !== cwd) return

      const change = directoryChange(command)
      if (!change || change.target === '') return

      const path = resolveDirectoryTarget(change.target, cwd, homeDir.value)
      if (!path) return

      const result = await targetApi.fs.list(path)
      // It is a directory: the shell was already there, which is a change that
      // took rather than one that failed.
      if (result.ok) return

      pane.state.error = `${change.name}: ${change.target}: ${directoryChangeReason(result.error)}`
    }

    watch(shell.commandSeq, noteCommandSubmitted)

    watch(shell.idle, (idleNow) => {
      if (idleNow) finishCommand()
    })

    // A shell that dies mid-command never reaches idle, so nothing else would
    // release the muting. Resuming on exit keeps the sweep working afterwards.
    watch(shell.started, (started) => {
      if (!started) finishCommand()
    })

    /**
     * Run a file the user can run in the shell the panes already have, and
     * resolve when it is over. Its stdout and stderr are the terminal's, since
     * it is the shell's own foreground process rather than something spawned
     * behind its back; the terminal is shown for as long as it runs.
     *
     * The command is typed into the shell's own line, exactly as Alt+Enter types
     * a name, so it echoes and reaches the history like a real command line —
     * and "a submitted command is running", the state the panes already keep to
     * re-list and to stay quiet, is what says when it finished. `false` means
     * the shell was busy, and nothing was run.
     */
    async function runInShell(side: PanelSide, entry: PaneEntry): Promise<boolean | string> {
      const pane = panes[side].value
      if (!paneSharesShell(pane)) {
        // A file on another host is not runnable from this tab's shell: the path
        // means nothing on this host, and a command typed for it would run the
        // wrong thing (or nothing) on the wrong machine.
        return `This pane is on ${targetHostLabel(pane.api.target)} — the tab's shell is on ${targetHostLabel(target)}`
      }
      if (!shell.started.value || !shell.sync.value || !shell.idle.value) return false

      // A program the user asked for from a row takes the screen at once rather
      // than after the prompt's own delay: it is their whole intent, where a
      // typed command is as likely to be a `cd`. `finishCommand` gives the panes
      // back when it ends, unless Ctrl+O has taken the terminal since.
      raiseTerminalForCommand()

      const finished = new Promise<void>((resolve) => {
        whenCommandFinished = resolve
      })
      shell.sendInput(`${shellQuote(entry.path)}\r`)
      await finished
      return true
    }

    /**
     * Point a pane at another host. The pane is retired whole — its watchers,
     * its size walks, its find and the connection they belonged to — and a fresh
     * one is built on the new target, starting at that host's home. Marks, the
     * filter and the cursor are the old pane's, so they go with it; the tab's
     * shell and the other pane are untouched.
     *
     * A target the tab is already on reuses the tab's API rather than building a
     * second one for the same connection.
     */
    async function setPaneTarget(side: PanelSide, next: Target): Promise<void> {
      if (next.id === paneApis[side].target.id) return
      paneScopes[side]?.stop()
      paneApis[side] = next.id === target.id ? targetApi : createTargetApi(next)
      panes[side].value = createPane(side)
      // The pane is coming up on a host of its own, so its connect's steps are
      // its own: they are drawn in this pane, which is where the gesture was
      // made, rather than across the row.
      const tracks = next.kind === 'ssh'
      if (tracks) {
        trackingPanes.add(side)
        connectLogs[side].value = []
      }
      try {
        await panes[side].value.init()
      } finally {
        if (tracks) {
          trackingPanes.delete(side)
          connectLogs[side].value = []
        }
      }
    }

    async function init(): Promise<void> {
      // A tab opened on a host brings both panes up on that one connection; their
      // two logs hold the same steps and the app draws one of them across the
      // row. A later re-launch after a drop reports its own progress, which
      // belongs to the title bar's `Reconnecting…`, not to a log of a connect the
      // user has already been through.
      const sides: PanelSide[] = ['left', 'right']
      if (target.kind === 'ssh') {
        for (const side of sides) {
          trackingPanes.add(side)
          connectLogs[side].value = []
        }
      }
      try {
        await Promise.all([left.value.init(), right.value.init()])
      } finally {
        // A pane that is still connecting — one re-pointed while the tab was
        // coming up — keeps its own tracking and its own log.
        for (const side of sides) {
          if (panes[side].value.state.connectPhase !== null) continue
          trackingPanes.delete(side)
          connectLogs[side].value = []
        }
      }
    }

    api = {
      id,
      label,
      target,
      api: targetApi,
      left,
      right,
      shell,
      activeSide,
      columnsSwapped,
      terminalExpanded,
      terminalFocused,
      activePane,
      inactivePane,
      activePanePath,
      connectLog: (side) => connectLogs[side],
      paneTarget: (side) => paneApis[side].target,
      paneApi: (side) => paneApis[side],
      setPaneTarget,
      swapPanels,
      init,
      dispose: () => scope.stop()
    }

    onScopeDispose(() => {
      if (pendingTimer !== null) window.clearTimeout(pendingTimer)
      if (commandSettleTimer !== null) window.clearTimeout(commandSettleTimer)
      // Each pane's own registrations — its watchers, its status subscription,
      // its size walks — belong to its own scope, not to this one.
      for (const paneScope of Object.values(paneScopes)) paneScope?.stop()
      shell.dispose()
    })
  })

  return api
}
