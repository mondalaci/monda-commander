<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { resolvedTheme } from '@renderer/composables/useAppearance'
import type { Shell } from '@renderer/composables/useShell'

// Read the mono stack from the theme rather than repeating it, so the terminal
// and the rest of the UI cannot drift apart (or fall out of sync when the theme
// token changes).
function monoFontStack(): string {
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue('--font-mono')
    .trim()
  return value || 'monospace'
}

// A theme token as a concrete colour, for the places xterm needs one before the
// app's own CSS can answer for it.
function themeColor(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

/**
 * The sixteen ANSI slots, which the app does not theme itself: ANSI standardises
 * the slot *names*, not their RGB values, so every concrete palette is
 * opinionated. xterm's is the reference a `TERM=xterm-256color` terminal implies
 * and the one Unix CLI tools' colour choices are written against. The light
 * palette is VS Code's light terminal — the same names, deepened so that the
 * brights do not disappear into a white page.
 */
const DARK_ANSI = {
  black: '#000000',
  red: '#cd0000',
  green: '#00cd00',
  yellow: '#cdcd00',
  blue: '#0000ee',
  magenta: '#cd00cd',
  cyan: '#00cdcd',
  white: '#e5e5e5',
  brightBlack: '#7f7f7f',
  brightRed: '#ff0000',
  brightGreen: '#00ff00',
  brightYellow: '#ffff00',
  brightBlue: '#5c5cff',
  brightMagenta: '#ff00ff',
  brightCyan: '#00ffff',
  brightWhite: '#ffffff'
} as const

const LIGHT_ANSI = {
  black: '#000000',
  red: '#cd3131',
  green: '#00bc00',
  yellow: '#949800',
  blue: '#0451a5',
  magenta: '#bc05bc',
  cyan: '#0598bc',
  white: '#555555',
  brightBlack: '#666666',
  brightRed: '#cd3131',
  brightGreen: '#14ce14',
  brightYellow: '#b5ba00',
  brightBlue: '#0451a5',
  brightMagenta: '#bc05bc',
  brightCyan: '#0598bc',
  brightWhite: '#a5a5a5'
} as const

/**
 * The terminal's own surface, from the palette in force. It is a program's
 * ground rather than the app's chrome — a TUI is entitled to lay its panels out
 * against `SGR 49` and paint only its chrome — so it is its own token rather than
 * `--color-bg`, which sits within a few units of it.
 */
function terminalTheme() {
  const light = resolvedTheme.value === 'light'
  return {
    background: themeColor('--terminal-bg', light ? '#ffffff' : '#2d2d30'),
    foreground: themeColor('--terminal-fg', light ? '#333333' : '#cccccc'),
    cursor: themeColor('--terminal-fg', light ? '#333333' : '#cccccc'),
    cursorAccent: themeColor('--terminal-bg', light ? '#ffffff' : '#2d2d30'),
    selectionBackground: themeColor('--terminal-selection', light ? '#add6ff' : '#264f78'),
    ...(light ? LIGHT_ANSI : DARK_ANSI)
  }
}

// `shell` is the workspace's session. The view does not own it — it detaches on
// unmount and lets the workspace decide when the process dies — so switching
// workspaces simply renders a different session.
//
// `disabled` is "the active pane is inside an archive": a shell cannot be there,
// so the terminal is shown inert — input refused, an overlay saying why — rather
// than left silently out of sync with the pane.
const props = defineProps<{ expanded: boolean; cwd: string; shell: Shell; disabled: boolean }>()

const emit = defineEmits<{
  (event: 'focused-change', value: boolean): void
}>()

const root = ref<HTMLElement | null>(null)
const host = ref<HTMLElement | null>(null)

let term: Terminal | null = null
let fitAddon: FitAddon | null = null
let observer: ResizeObserver | null = null
let detach: (() => void) | null = null
let termReady = false
let pendingFrame = 0

/**
 * Whether the bytes the terminal is parsing are the session so far rather than
 * live output. A terminal answers the queries it finds in what it parses — device
 * attributes, a cursor position, a colour — by emitting the answer the same way
 * it emits a keystroke, so history parsed as if it were live asks a program's old
 * question again and types the answer into the shell. See the replay below.
 */
let replaying = false

// One xterm row, in CSS pixels. It is a fraction (12px * 1.25 line height is
// not a whole pixel), so it has to be measured rather than assumed.
let stripRowHeight = 0

function measureStripRow(): void {
  const row = term?.element?.querySelector<HTMLElement>('.xterm-rows > div')
  const measured = row?.getBoundingClientRect().height ?? 0
  if (measured > 0) stripRowHeight = measured
}

// Where the prompt ends, as a terminal position. The app models the command
// line from the bytes xterm sends (`shell.inputLine`), which is enough while the
// user types — but readline also puts text on the line itself: an entry recalled
// from history with Up or Ctrl+P, a Tab completion, a Ctrl+Y yank. The model
// cannot see those, yet emptiness is what decides whether the arrows edit the
// line or scrub the clip, so it has to come from the terminal. While the shell
// reports it is waiting at a prompt with an empty line, the cursor rests at the
// prompt's end; that spot is remembered, and any later cursor position that
// differs from it means the line holds something. The cost is one-sided on
// purpose: a stale spot can make an empty line look occupied (the arrows go to
// the shell, which does nothing at an empty line, and only the clip scrub is
// missed until the next prompt), while a missed line — the model saying empty
// when readline has drawn text — would send the arrows to the clip instead of
// the line, which is exactly what must not happen.
let promptColumn = 0
let promptRow = -1
let promptKnown = false

/**
 * Whether the command line belongs to something other than the shell: a child
 * command, a full-screen program on the alternate screen, or a multiplexer
 * client. That is the whole signal the strip shows — busy or not — so the pty's
 * foreground group and xterm's screen buffer are the vocabulary, with the one
 * exception below. `altScreen` is re-read after every parse, since that is when
 * a program switches buffers.
 *
 * A multiplexer's client answers neither question for itself: its screen is the
 * client's full screen for ever, and its process group is the login shell's, so
 * taken from the client both would read busy permanently. The state's `mux`
 * therefore drops the screen half, while `idle` is not the client's in the first
 * place — main and the relay ask the *pane's* shell for its foreground group, so
 * a command running in the pane still shows the bar and a prompt still does not.
 */
let altScreen = false
const busy = ref(false)

function reportBusy(): void {
  // A multiplexer's client answers neither question for itself (see above), so
  // its own screen is not asked: the pane's shell is what `idle` reports. A
  // platform that cannot answer at all (Windows) contributes only the screen:
  // a full-screen program still says "busy", and an `idle` nobody could read
  // does not.
  const running =
    (props.shell.sync.value && !props.shell.idle.value) ||
    (altScreen && !props.shell.mux.value)
  busy.value = props.shell.started.value && running
}

// Readline draws the line itself only in response to keys, and those keys are
// the ones that put text on the line the model cannot see: history recall (Up,
// Ctrl+P/Ctrl+N), reverse search (Ctrl+R) and yank (Ctrl+Y). While one is in
// flight the prompt cannot be re-read — the cursor is not at the prompt's end —
// so the remembered spot is left alone, which is what lets a recalled line read
// as occupied. A key that submits or clears the line turns the guard off again,
// so the prompt the shell prints next is read fresh. (The shell's own prompt
// prints, which is what the cwd sync ends with, do not carry these keys, and so
// are free to move the remembered spot.)
const LINE_EDIT_SEQUENCES = ['\u001b[A', '\u001b[B', '\u001bOA', '\u001bOB']
let lineEditPending = false

function noteLineEdit(data: string): void {
  for (const char of data) {
    const code = char.codePointAt(0) ?? 0
    if (code === 13 || code === 10 || code === 3 || code === 21) {
      lineEditPending = false
      return
    }
  }
  if (LINE_EDIT_SEQUENCES.some((seq) => data.includes(seq))) {
    lineEditPending = true
    return
  }
  for (const char of data) {
    const code = char.codePointAt(0) ?? 0
    if (code === 0x10 || code === 0x0e || code === 0x12 || code === 0x19) {
      lineEditPending = true
      return
    }
  }
}

function capturePrompt(): void {
  if (!term || lineEditPending) return
  if (!props.shell.idle.value || props.shell.inputLine.value.length > 0) return
  const buffer = term.buffer.active
  promptColumn = buffer.cursorX
  promptRow = buffer.baseY + buffer.cursorY
  promptKnown = true
}

/**
 * Whether the command line holds anything at all, read from the terminal so
 * text readline produced on its own is seen as well as what was typed. False
 * until a prompt has been read, so before that the model's word stands. A
 * disabled terminal holds nothing the keys could act on, so it is always empty.
 */
function lineHasContent(): boolean {
  if (props.disabled) return false
  if (!term || !promptKnown) return false
  const buffer = term.buffer.active
  const row = buffer.baseY + buffer.cursorY
  return buffer.cursorX !== promptColumn || row !== promptRow
}

// The last styles written by applyStripViewport. It runs on every cursor move
// (onCursorMove), so unchanged values must not be rewritten.
let stripHeight = ''
let stripTransform = ''

/**
 * The collapsed strip is one visible row, but the terminal keeps two rows so the
 * panel -> shell `cd` sync's own erase has a row to work with (see refit). The
 * row that must be visible is the one the cursor is on: the strip is the command
 * line, so it shows the line being typed, not whichever row happens to sit at
 * the top of the two-row buffer. The host is therefore sized to exactly one row
 * and the terminal is shifted up so the cursor's row lands inside it — with the
 * terminal left alone the strip showed the row above the cursor (the last output
 * line after `ls`) instead of the prompt.
 *
 * `overflow: hidden` clips at the padding box, not the content box, so the host
 * must carry no vertical padding: with it, the translated terminal's row above
 * the cursor painted its descender tips into the top of the strip, a stray pixel
 * of the previous line. The gutter above and below is the host's margin instead,
 * which lies outside the clip edge, and the height written here is exactly one
 * row.
 *
 * Expanded, the same shift pins the screen to the *bottom* of its host while the
 * section opens. The host is only a whole number of rows tall once the animation
 * has settled; for its length the height is an interpolated fraction while the
 * fit rounds the row count down, so a terminal laid out from the top is left
 * between zero and one row of empty space under the cursor line — a gap that
 * grows smoothly and snaps back with every row the fit adds, which is the
 * command line jittering as the terminal grows. Holding the screen's bottom
 * against the host's bottom keeps the cursor line still and lets the rows above
 * it appear as the box opens. The strip left above the screen is the page
 * background, which is the terminal's own background colour, so it is not seen.
 */
function applyStripViewport(): void {
  const hostEl = host.value
  const xtermEl = term?.element
  if (!hostEl || !xtermEl) return

  if (props.expanded) {
    if (stripHeight !== '') hostEl.style.height = stripHeight = ''
    const screenHeight = xtermEl.getBoundingClientRect().height
    if (screenHeight <= 0) return
    const shift = hostEl.getBoundingClientRect().height - screenHeight
    const nextTransform = Math.abs(shift) > 0.5 ? `translateY(${shift}px)` : ''
    if (nextTransform !== stripTransform) xtermEl.style.transform = stripTransform = nextTransform
    return
  }

  if (stripRowHeight === 0) measureStripRow()
  if (stripRowHeight === 0) return

  const cursorRow = term?.buffer.active.cursorY ?? 0
  const nextHeight = `${stripRowHeight}px`
  const nextTransform = cursorRow > 0 ? `translateY(${-cursorRow * stripRowHeight}px)` : ''
  if (nextHeight !== stripHeight) hostEl.style.height = stripHeight = nextHeight
  if (nextTransform !== stripTransform) xtermEl.style.transform = stripTransform = nextTransform
}

function refit(): void {
  if (!term || !fitAddon) return
  const element = host.value
  if (!element || element.clientWidth === 0 || element.clientHeight === 0) return
  // fit reads the host's height, so the collapsed strip's one-row sizing has to
  // be released before an expanded terminal can fill the window.
  if (props.expanded) element.style.height = ''
  fitAddon.fit()
  // The panel -> shell `cd` sync erases its own echo with `printf
  // '\033[1A\033[2K'`, which walks back one row and clears it. That needs a
  // spare row below the cursor: a one-row terminal scrolls on every newline, so
  // the echoed `cd` leaves the viewport for the scrollback before the `printf`
  // runs, and Ctrl+O then shows a transcript of syncs the user never typed.
  // Two rows keep the sync on screen for its own erase to clear, so the terminal
  // is clamped to two rows here; the collapsed strip clips the spare row away
  // (applyStripViewport) rather than showing it.
  const rows = Math.max(term.rows, 2)
  if (rows !== term.rows) term.resize(term.cols, rows)
  props.shell.resize(term.cols, rows)
  measureStripRow()
  applyStripViewport()
}

function scheduleRefit(): void {
  cancelAnimationFrame(pendingFrame)
  pendingFrame = requestAnimationFrame(refit)
}

function focusTerminal(): void {
  // A disabled terminal does not take the keyboard: the shell cannot be typed
  // into while the pane is inside an archive, and the panes keep it instead.
  if (props.disabled) return
  void nextTick(() => term?.focus())
}

/**
 * Hand a keystroke to the terminal as if it had been typed there. The keyboard can
 * sit on a PDF page — its scroll box is focusable so a text selection can be made
 * — and a key the panes did not claim is a key for the shell, exactly as it would
 * be with the command line focused. xterm's own handling is what encodes it, so
 * readline's keys, Backspace and Enter arrive as they always do, and a synthetic
 * event is enough to reach it: xterm's listener is an ordinary one on the
 * textarea, and the fields it reads (`keyCode` among them) are set by the
 * `KeyboardEvent` constructor the same way a real key sets them.
 */
function forwardKey(event: KeyboardEvent): boolean {
  const textarea = term?.textarea
  if (!textarea) return false

  textarea.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      charCode: event.charCode,
      which: event.which,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      repeat: event.repeat,
      location: event.location,
      bubbles: true,
      cancelable: true
    })
  )
  return true
}

/**
 * Ask readline for the previous (-1) or next (1) command on the shell's own
 * history list, landing it on the command line. Ctrl+P/Ctrl+N are readline's
 * two history keys — what Up and Down would send — and going through xterm's
 * `input` puts them on the same path as a typed key, so the line-edit guard sees
 * the readline redraw as the line edit it is. Refused while a running program or
 * an archive owns the strip.
 */
function recallHistory(direction: -1 | 1): void {
  if (props.disabled || !props.shell.started.value || busy.value) return
  term?.input(direction < 0 ? '\u0010' : '\u000e')
}

function startTerminal(): void {
  if (termReady || !host.value) return
  termReady = true

  term = new Terminal({
    cursorBlink: true,
    cursorStyle: 'block',
    fontFamily: monoFontStack(),
    fontSize: 12,
    // The cell height has to be the font's own line box (12px * 1.32 = ~16px),
    // not a roomier multiple of the font size. A TUI's frames are drawn from the
    // box-drawing glyphs themselves (the DOM renderer draws every character with
    // the font), and JetBrains Mono's `│` only reaches ~1.52em — so at a taller
    // cell the ink stops short of the cell's bottom edge and every row leaves a
    // ~3px gap: the "pipes" that do not join, next to an emulator whose cell is
    // the font's own height. At 16px the glyphs meet and a frame is continuous.
    lineHeight: 1.0,
    scrollback: 5000,
    allowProposedApi: true,
    theme: terminalTheme()
  })

  // The palette can change while a shell is up — the help screen has the switch —
  // and the terminal's ground and ink are xterm's, not CSS's, so they are handed
  // to it again rather than repainted by a stylesheet.
  watch(resolvedTheme, () => {
    if (term !== null) term.options.theme = terminalTheme()
  })

  fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.open(host.value)
  // A terminal that mounts disabled (a workspace already inside an archive)
  // refuses input from the start.
  term.options.disableStdin = props.disabled
  refit()

  term.onData((data) => {
    if (replaying) return
    noteLineEdit(data)
    props.shell.noteInput(data)
    props.shell.write(data)
  })

  // Output scrolls the two-row buffer, and the sync's erase moves the cursor
  // back up a row; either way the strip has to follow the cursor's row.
  term.onCursorMove(() => applyStripViewport())

  // The prompt is re-read from every parse, not only from the shell's idle
  // transition: the panel -> shell `cd` sync is a builtin, so it never leaves
  // the shell's process group and `pty:state` never sees a busy spell — no
  // transition comes, yet the prompt it prints (a new cwd, so a new length and
  // possibly a new row) has moved the spot the arrows compare against. Reading
  // after each parse lets the last one — the prompt — win, while a key-driven
  // readline redraw is held off by `lineEditPending` above.
  term.onWriteParsed(() => {
    altScreen = term?.buffer.active.type === 'alternate'
    capturePrompt()
    reportBusy()
  })

  term.attachCustomKeyEventHandler((event) => {
    const isTerminalToggle =
      event.type === 'keydown' &&
      event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'o'
    return !isTerminalToggle
  })

  // No exit line is written to the view: a shell that ends takes its tab with
  // it (the app watches `shell.exitCode`), so there is no dead terminal left to
  // explain.
  //
  // The replay is parsed with input held, and released on the write's own
  // callback — after its last byte, and before the next write is parsed, since
  // live output is appended behind it. A workspace switch mounts a fresh
  // terminal and replays the session so far, and that history still holds the
  // queries programs asked: xterm answers them (device attributes, a cursor
  // position, a colour) on `onData`, which is wired to the pty, so every switch
  // would type `1;2c0;276;0c` onto the command line. Parsed live, an answer is
  // the right reply to a question being asked now; parsed from history, it is an
  // answer to nobody, and the shell reads it as typing. Held only for the
  // replay's own bytes, so everything after it is answered as usual.
  const attached = props.shell.attachTerminal((data) => term?.write(data))
  detach = attached.detach
  if (attached.initial) {
    replaying = true
    term.write(attached.initial, () => {
      replaying = false
    })
  }

  void props.shell.ensureStarted(props.cwd, term.cols, term.rows).then(() => {
    refit()
    scheduleRefit()
    // A remount (a workspace switch, an HMR update) reattaches to a shell that
    // may already be sitting at a prompt, so the idle transition the watcher
    // below waits for may already have happened: read the prompt's end here too.
    capturePrompt()
  })
}

// The shell reports it is at a prompt a poll after the prompt is printed, so
// this is where the prompt's end is read off — the one moment the line is known
// to be empty and the cursor's resting place is the prompt's own.
watch(() => props.shell.idle.value, (idle) => {
  if (idle) capturePrompt()
})

// The pty's own half of "busy": a command starting or ending. The alternate
// screen half is reported from the parse above, which is the only place it
// becomes known. A multiplexer client's answer is in its own flag, and can
// change at a prompt, so it is watched too.
watch(
  [
    () => props.shell.started.value,
    () => props.shell.idle.value,
    () => props.shell.mux.value,
    () => props.shell.sync.value
  ],
  reportBusy
)

// A line the app clears behind readline's back — `Escape` sends a kill-line
// itself rather than going through `onData` — still ends the edit guard.
watch(() => props.shell.inputLine.value, (line) => {
  if (line.length === 0) lineEditPending = false
})

watch(
  () => props.expanded,
  (expanded) => {
    void nextTick(() => {
      refit()
      // Expanding and collapsing reflows the grid, moving the prompt's end; a
      // fresh read keeps the remembered spot honest.
      capturePrompt()
      if (expanded) focusTerminal()
    })
  },
  { flush: 'post' }
)

// The pane entered (or left) an archive: refuse or restore input, and give the
// keyboard up to the panes when the shell can no longer take it.
watch(
  () => props.disabled,
  (disabled) => {
    if (term) term.options.disableStdin = disabled
    if (disabled) term?.blur()
  }
)

onMounted(() => {
  observer = new ResizeObserver(scheduleRefit)
  if (root.value) observer.observe(root.value)

  startTerminal()
  void nextTick(() => {
    refit()
    focusTerminal()
  })

  // The mono font is a bundled web font now, so the first fit measures the row
  // against whatever fallback is up until it arrives — and fit is what tells the
  // pty its cols/rows. Re-fit once the font has actually loaded, so the grid is
  // the font's own and the shell is sized to a cell that exists.
  void document.fonts.ready.then(() => refit())
})

onBeforeUnmount(() => {
  cancelAnimationFrame(pendingFrame)
  observer?.disconnect()
  observer = null
  detach?.()
  detach = null
  // The shell is app-level, not owned by this view: main kills sessions when
  // the window goes away. Killing it here would let any remount race a fresh
  // spawn and take the new shell down with it.
  term?.dispose()
  term = null
  fitAddon = null
})

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget as Node | null
  if (next && root.value?.contains(next)) return
  emit('focused-change', false)
}

defineExpose({ focusTerminal, lineHasContent, forwardKey, recallHistory })
</script>

<template>
  <section
    ref="root"
    class="relative isolate flex min-h-0 flex-col overflow-hidden bg-[var(--terminal-bg)] transition-[flex-grow,flex-basis] duration-150 ease-out"
    :class="expanded ? 'grow basis-0' : 'grow-0 shrink-0 basis-7'"
    @focusin="emit('focused-change', true)"
    @focusout="onFocusOut"
  >
    <div
      ref="host"
      class="min-h-0 overflow-hidden px-3 my-1"
      :class="expanded ? 'flex-1' : 'flex-none'"
    ></div>

    <!-- The command line belongs to a child program: an orange rule one pixel
         below the panes' outline, sitting just above the command line. It fades
         in as the program takes the terminal and out when the prompt comes back.
         Shown only while the panes are visible — expanding the terminal hides
         them, and then there is nothing left outside it for the bar to point
         at. -->
    <Transition name="terminal-bar">
      <span
        v-if="busy && !expanded"
        class="pointer-events-none absolute inset-x-0 top-px h-[2px] bg-warning"
        role="img"
        aria-label="The terminal is busy"
      ></span>
    </Transition>

    <!-- The pane is inside an archive and a shell cannot follow it there. The
         strip keeps showing the shell's own prompt — its cwd path — under a light
         scrim, so where the shell is remains visible while the terminal clearly
         is not in use, and the note saying so is centred as it was. Input is
         refused at the source (`disableStdin`), so the refusal is real. -->
    <div
      v-if="disabled"
      class="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-surface-2/55 px-3 text-ui-sm text-fg"
    >
      <svg
        viewBox="0 0 24 24"
        class="h-3.5 w-3.5 shrink-0"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
      <span class="truncate">Unavailable inside an archive</span>
    </div>
  </section>
</template>
