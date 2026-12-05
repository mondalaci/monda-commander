/**
 * The app's one tooltip.
 *
 * Nearly every hover text the app has is a `title` attribute — a row's exact
 * date, a symlink's target, a title-bar button, a transfer pill — and a native
 * one is drawn by the platform: a pale rectangle in the system's font, after a
 * delay the app cannot choose, in colours that belong to no theme of ours. So the
 * renderer adopts them instead. On a hover the attribute is lifted off the
 * element — which is what stops the native tip — its text is drawn in the app's
 * own chip, and the attribute is put back when the pointer leaves, so the element
 * never loses the description a screen reader and the platform read.
 *
 * A control that builds its text in the DOM (a document's links, whose target is
 * resolved at render time) hands it over as `data-tip` instead — and as
 * `data-tip-mono` when it is a path, which is drawn in the mono face. Either way
 * the text settles before it is drawn: a hover text answers a pause, and sweeping
 * the pointer across a listing must not leave a trail of chips behind it.
 *
 * One reader, one chip: a hover text is spelled once, in the component that owns
 * it, and every one of them looks the same. The chip's own colours, hairline,
 * caret and motion are `styles/tooltip.css`.
 */

/**
 * How long a hover rests on an element before its text is shown. A hover text is
 * an answer to a pause, not to a pass: this is long enough that crossing a
 * listing — or a toolbar on the way to one button — shows nothing at all, and a
 * pointer that stops gets its answer a beat after it stopped.
 */
const SETTLE_MS = 750

/** The gap between the pointer and the chip, and the chip's margin to the window. */
const GAP_PX = 7
const MARGIN_PX = 6

/** How far from the chip's corner its caret must stand for it to be drawn at all. */
const CARET_INSET_PX = 14

/** Where the chip is drawn: above its anchor, or below when there is no room. */
type TipSide = 'top' | 'bottom'

interface TipSource {
  /** The element the pointer is on, whose hover text this is. */
  element: Element
  text: string
  /** A path or a location is drawn in the mono face; prose in the sans one. */
  mono: boolean
}

/**
 * A chord as the app spells one — the modifier or modifiers, then the key, e.g.
 * `Ctrl+Shift+P` or the hide mode's `Alt+.`. The body stops at the punctuation a
 * sentence would put after it.
 */
const CHORD =
  '(?:Ctrl|Alt|Shift|Meta|Super|Cmd)(?:\\+(?:Ctrl|Alt|Shift|Meta|Super|Cmd))*\\+[^\\s)\\]},;:\'"\\u2026]+'

/**
 * A key written on its own between parentheses — `(Esc)`, `(F2)`, `(Page Up)` —
 * which is how a tooltip names the one key that does the same thing as a button.
 */
const NAMED_KEYS = new Set([
  'Esc',
  'Escape',
  'Enter',
  'Return',
  'Tab',
  'Space',
  'Backspace',
  'Delete',
  'Del',
  'Insert',
  'Home',
  'End',
  'Menu',
  'Page Up',
  'Page Down',
  'PageUp',
  'PageDown',
  'Up',
  'Down',
  'Left',
  'Right'
])

const CHORD_BARE = new RegExp(CHORD, 'g')
const CHORD_EXACT = new RegExp(`^(?:${CHORD})$`)
const NAMED_KEY_EXACT = /^F\d{1,2}$/
const PARENS = /\(([^()]*)\)/g

/**
 * Whether the whole of a parenthesised run is a key, in which case the chip takes
 * the place of the parentheses rather than sitting inside them.
 */
function isKeyLabel(text: string): boolean {
  return NAMED_KEYS.has(text) || NAMED_KEY_EXACT.test(text) || CHORD_EXACT.test(text)
}

/**
 * Whether a hover text is one path or one timestamp rather than a sentence about
 * something. A name is read in the UI's face; a place is read in the mono one,
 * where a path cannot be mistaken for prose and a date's digits line up.
 */
function looksLikeData(text: string): boolean {
  if (text.includes('\n')) return false
  const trimmed = text.trim()
  return (
    trimmed.startsWith('/') ||
    trimmed.startsWith('~/') ||
    trimmed.includes('\0') ||
    /^\d{4}-\d{2}-\d{2}[ T]/.test(trimmed)
  )
}

/** One key, drawn as the small cap the help overlay draws its own keys in. */
function keyCap(label: string): HTMLElement {
  const cap = document.createElement('kbd')
  cap.className = 'mc-tip-key'
  cap.textContent = label
  return cap
}

/**
 * The pieces of a line of text, with every key it names pulled out into a cap: a
 * parenthesised key loses its parentheses, and a chord standing on its own in a
 * sentence (`Alt+Z turns it off`) becomes a cap where it is.
 */
function inlineNodes(text: string): (string | HTMLElement)[] {
  const nodes: (string | HTMLElement)[] = []
  let from = 0
  for (const match of text.matchAll(PARENS)) {
    const inner = match[1] ?? ''
    if (!isKeyLabel(inner)) continue
    nodes.push(...chordNodes(text.slice(from, match.index)))
    nodes.push(keyCap(inner))
    from = match.index + match[0].length
  }
  nodes.push(...chordNodes(text.slice(from)))
  return nodes
}

/** The same, for the chords written straight into a line's text. */
function chordNodes(text: string): (string | HTMLElement)[] {
  const nodes: (string | HTMLElement)[] = []
  let from = 0
  for (const match of text.matchAll(CHORD_BARE)) {
    const at = match.index ?? 0
    if (at > from) nodes.push(text.slice(from, at))
    nodes.push(keyCap(match[0]))
    from = at + match[0].length
  }
  if (from < text.length) nodes.push(text.slice(from))
  return nodes
}

let chip: HTMLDivElement | null = null
let chipBody: HTMLDivElement | null = null

/** The hover the chip is about — the one shown, or the one being waited out. */
let current: TipSource | null = null
let timer: number | null = null
let visible = false

/**
 * Where the pointer was when the hover settled, which is what the chip is drawn
 * from and points at. An anchor is not always as small as the thing it describes
 * — a column header is a whole column wide — so a chip aimed at the anchor's
 * centre (or hung from its box) stands wherever the element happens to be rather
 * than where the pointer is. Both axes are the pointer's: the chip sits just
 * above it, with the caret turned down at it.
 */
let hoverX = 0
let hoverY = 0

/**
 * Whether a pointer button is held. A drag that paints marks across a listing
 * sweeps over every row's text, and the platform's own tooltips stay away for as
 * long as a button is down; so does this one.
 */
let pressed = false

/** The `title` a hover lifted off its element, to be put back when the chip goes. */
let heldTitle: { element: Element; title: string } | null = null

/** The element a hover text belongs to: the innermost one that carries one. */
function pick(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null
  const found = target.closest('[data-tip-mono], [data-tip], [title]')
  if (found !== null) return found
  // The title is lifted off its element while the chip is up, so a pointer that
  // moves onto one of that element's children — a button's icon, a cell's
  // glyph — still belongs to it rather than to nothing.
  if (current !== null && current.element.contains(target)) return current.element
  return null
}

/**
 * Whether a pointer is on a `<select>`'s open list rather than on the control.
 * The list is a surface of its own — drawn in the top layer, above every
 * `z-index` — so a chip for the control would come up behind it, showing as a
 * box's edges round the menu: the rows say nothing and no chip follows them.
 */
function overOpenPicker(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('select:open') !== null
}

/**
 * Read the text a hover is about. A `title` is taken off its element here, the
 * moment the pointer arrives: the platform draws its own after about a second, so
 * a title left in place until the chip appeared could show twice.
 */
function readSource(element: Element): TipSource | null {
  const mono = element.getAttribute('data-tip-mono')
  if (mono !== null) return mono === '' ? null : { element, text: mono, mono: true }

  const tip = element.getAttribute('data-tip')
  if (tip !== null) return tip === '' ? null : { element, text: tip, mono: false }

  const title = element.getAttribute('title')
  if (title === null || title === '') return null
  heldTitle = { element, title }
  element.removeAttribute('title')
  const text = title.trim()
  if (text === '') {
    restoreTitle()
    return null
  }
  return { element, text, mono: looksLikeData(text) }
}

/** Give an element back the title its hover took off it, if it is still wanted. */
function restoreTitle(): void {
  const held = heldTitle
  heldTitle = null
  if (held === null || !held.element.isConnected) return
  // A bound attribute the app replaced while the chip was up is newer than the
  // one that was lifted; only the empty slot is filled back.
  if (held.element.getAttribute('title') === null) held.element.setAttribute('title', held.title)
}

function ensureChip(): HTMLDivElement {
  if (chip !== null) return chip
  const element = document.createElement('div')
  element.className = 'mc-tip'
  // The text is a visual duplicate of the anchor's own `title`, which is where a
  // screen reader reads it from: the chip must not be read a second time.
  element.setAttribute('aria-hidden', 'true')
  element.dataset.side = 'top'
  element.dataset.mono = 'false'
  const caret = document.createElement('div')
  caret.className = 'mc-tip-caret'
  const body = document.createElement('div')
  body.className = 'mc-tip-content'
  element.append(caret, body)
  document.body.append(element)
  chip = element
  chipBody = body
  return element
}

/** The mark a hover text puts at the head of a list item. */
const ITEM_MARK = '\u2022 '

/**
 * Put the text into the chip: one line per line, one block per run of lines
 * separated by a blank one. A text of more than one line is led by a resting
 * line — its first — which is drawn as the label of the rest (`This pane: …`,
 * the transfer's own phrase, a search's mask), over a hairline. A line that
 * opens with a bullet is a list item instead: it is never the label, and its
 * mark hangs outside the text so a wrapped item stays in one column.
 */
function fill(body: HTMLDivElement, source: TipSource): void {
  const blocks = source.text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((block) =>
      block
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => line !== '')
    )
    .filter((block) => block.length > 0)
  const total = blocks.reduce((count, block) => count + block.length, 0)

  const nodes: HTMLElement[] = []
  let index = 0
  for (const block of blocks) {
    const box = document.createElement('div')
    box.className = 'mc-tip-block'
    for (const text of block) {
      const line = document.createElement('div')
      line.className = 'mc-tip-line'
      const item = text.startsWith(ITEM_MARK)
      if (item) line.classList.add('mc-tip-item')
      if (index === 0 && total > 1 && !item) line.classList.add('mc-tip-title')
      if (source.mono) line.textContent = text
      else line.append(...inlineNodes(text))
      box.append(line)
      index += 1
    }
    nodes.push(box)
  }
  body.replaceChildren(...nodes)
}

/**
 * Put the chip over the pointer: just above it, caret turned down at it, unless
 * the window has no room there — then just below it, caret turned up — and held
 * inside the window's margin. The caret is a distance from the chip's own left
 * edge, so it stays on the pointer even when the chip had to be pushed in from
 * the window's side, and is dropped when the chip was held far enough that it no
 * longer points at the pointer at all.
 */
function place(element: HTMLElement): void {
  const width = element.offsetWidth
  const height = element.offsetHeight
  const vw = window.innerWidth
  const vh = window.innerHeight

  let side: TipSide = 'top'
  let top = hoverY - height - GAP_PX
  if (top < MARGIN_PX) {
    side = 'bottom'
    top = hoverY + GAP_PX
  }
  top = Math.min(Math.max(top, MARGIN_PX), Math.max(MARGIN_PX, vh - height - MARGIN_PX))

  const left = Math.min(
    Math.max(hoverX - width / 2, MARGIN_PX),
    Math.max(MARGIN_PX, vw - width - MARGIN_PX)
  )

  const caretX = hoverX - left
  const caret = caretX >= CARET_INSET_PX && caretX <= width - CARET_INSET_PX

  element.dataset.side = side
  element.dataset.caret = caret ? 'on' : 'off'
  element.style.left = `${Math.round(left)}px`
  element.style.top = `${Math.round(top)}px`
  element.style.setProperty('--mc-tip-caret-x', `${Math.round(caretX)}px`)
  element.style.setProperty('--mc-tip-shift', side === 'top' ? '2px' : '-2px')
}

/** Draw the chip for the hover in hand. */
function present(): void {
  const source = current
  if (source === null) return
  const element = ensureChip()
  const body = chipBody
  if (body === null) return

  fill(body, source)
  element.dataset.mono = source.mono ? 'true' : 'false'

  // The chip is placed before it is shown: a hidden element still has a layout,
  // so it is measured in its own box rather than at the window's corner and
  // never jumps.
  place(element)
  void element.offsetHeight
  element.classList.add('is-visible')
  visible = true
  window.addEventListener('pointermove', followPointer)
}

function hideChip(): void {
  if (!visible) return
  visible = false
  chip?.classList.remove('is-visible')
  window.removeEventListener('pointermove', followPointer)
}

/**
 * Let the chip go. A row that re-listed under the pointer, a dialog that closed,
 * a display that opened — the element a chip is about can leave the document
 * without the pointer ever moving off it, so while one is up the pointer is
 * watched for that rather than only for where it goes next.
 */
function followPointer(): void {
  if (current !== null && current.element.isConnected) return
  dismiss()
}

/**
 * Take the chip away. The title stays lifted here rather than going back at
 * once: the pointer may still be resting on the element, and a title put back
 * under a resting pointer is a native tooltip about a second later — the very
 * thing this chip exists to replace. It is put back when the pointer leaves the
 * element (`onPointerOut`) or moves on to another one.
 */
function dismiss(): void {
  if (timer !== null) {
    window.clearTimeout(timer)
    timer = null
  }
  current = null
  hideChip()
}

function onPointerOver(event: PointerEvent): void {
  hoverX = event.clientX
  hoverY = event.clientY
  if (pressed) return
  const element = pick(event.target)
  if (element === null) {
    dismiss()
    return
  }
  if (element === current?.element) return

  // The pointer is moving on to this anchor, so whatever the last hover lifted
  // goes back where the platform can read it, and the chip moves on.
  restoreTitle()
  dismiss()

  const source = readSource(element)
  if (source === null) return
  // A select's open list is the control's own surface, not the control. The title
  // is lifted all the same — the platform's own tip over a menu is worse than
  // none — but no chip follows it, so the rows are left alone.
  if (overOpenPicker(event.target)) return
  current = source
  // Every hover waits the settle out, and the wait starts over with each new
  // anchor: a chip is the reward for stopping, never for passing over.
  timer = window.setTimeout(() => {
    timer = null
    present()
  }, SETTLE_MS)
}

/**
 * The pointer leaving the anchor is the one dismissal that puts its title back:
 * the platform can no longer draw anything for an element the pointer is not on,
 * and an element that keeps its title is an element a screen reader can still
 * describe.
 */
function onPointerOut(event: PointerEvent): void {
  const held = heldTitle
  if (held === null) return
  const target = event.target
  if (!(target instanceof Element) || !held.element.contains(target)) return
  // Moving within the same anchor — onto a child of it, say — is not leaving.
  const to = event.relatedTarget
  if (to instanceof Node && held.element.contains(to)) return
  if (current?.element === held.element) dismiss()
  restoreTitle()
}

/**
 * Keep the pointer's place current while a hover is being waited out: the
 * pointer can slide along a wide anchor — a column header is one — without
 * leaving it, and the chip that answers the pause belongs where the pointer
 * stopped, not where it entered.
 */
function onPointerMove(event: PointerEvent): void {
  hoverX = event.clientX
  hoverY = event.clientY
}

function onKeyDown(event: KeyboardEvent): void {
  // A modifier is half of a chord, not a command: pressing Ctrl on the way to
  // Ctrl+C must not take the chip away from the button the chord belongs to.
  const key = event.key
  if (key === 'Control' || key === 'Alt' || key === 'Shift' || key === 'Meta') return
  dismiss()
}

function onPointerDown(): void {
  pressed = true
  dismiss()
}

function onPointerUp(): void {
  pressed = false
}

/** A window that loses focus lost the release too: nothing is held any more. */
function onBlur(): void {
  pressed = false
  dismiss()
}

/**
 * Adopt every hover text in the window. Installed once, from `main.ts`: the
 * listeners are the document's own, captured, so a chip is the same whether the
 * anchor is in a dialog, a pane, the title bar or a document's DOM.
 */
export function installTooltips(): () => void {
  document.addEventListener('pointerover', onPointerOver, true)
  document.addEventListener('pointermove', onPointerMove, true)
  document.addEventListener('pointerout', onPointerOut, true)
  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointerup', onPointerUp, true)
  document.addEventListener('pointercancel', onPointerUp, true)
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('wheel', dismiss, true)
  document.addEventListener('scroll', dismiss, true)
  window.addEventListener('blur', onBlur)
  window.addEventListener('resize', dismiss)

  return () => {
    document.removeEventListener('pointerover', onPointerOver, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerout', onPointerOut, true)
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('pointercancel', onPointerUp, true)
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('wheel', dismiss, true)
    document.removeEventListener('scroll', dismiss, true)
    window.removeEventListener('blur', onBlur)
    window.removeEventListener('resize', dismiss)
    dismiss()
    chip?.remove()
    chip = null
    chipBody = null
  }
}
