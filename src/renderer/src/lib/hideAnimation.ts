import { animationsEnabled } from '@renderer/composables/useAppearance'

/**
 * How a change to what the hide mode covers is shown: the entries that leave are
 * squeezed out where they stood while everything after them closes the gap by
 * sliding, and the entries that come back slide into the room they open.
 *
 * Both drawings of a listing are windowed and place every entry by index — a row
 * at `index * ROW_HEIGHT`, a tile at its grid cell — so how far an entry has to
 * travel is known without measuring anything: it is the difference between the
 * box it had and the box it now has. That is what `box` is handed, and why this
 * module asks the caller for it rather than assuming rows: the detail listing is
 * one column of fixed-height rows, the thumbnail wall a pitch of square cells.
 *
 * It animates the live entries with a transform, the layout already being the new
 * one, so nothing else in the pane moves; that is also why the entries the mode
 * has just covered, and which have already left the document, have to arrive as
 * copies taken while they were still there — otherwise there would be nothing
 * left to animate.
 *
 * It lives apart from the panes because it is the one place that treats entries as
 * elements rather than as entries. The arrays it reads are assembled in
 * `FilePanel` and `ThumbnailGrid`, which is where the members rendered a moment
 * ago are still known and the old DOM is still standing to be copied from.
 */

/** Long enough to read as the entries closing the gap, short enough not to wait. */
const SLIDE_MS = 190
/** The entry on its way out is done fading a little before the others arrive. */
const FADE_MS = 170

/** Where an entry stands in the scroller's content, in pixels. */
export interface HideBox {
  x: number
  y: number
  width: number
  height: number
}

export interface HideScene {
  /** The listing's scroller, which the copies of the entries are appended to. */
  list: HTMLElement
  /** The entry paths, in order, as they were before the change. */
  before: readonly string[]
  /** The same, as they are now. */
  after: readonly string[]
  /**
   * Copies of the entries that were on screen before the change and that the mode
   * now covers. Each is the entry as it stood, with the index it stood at.
   */
  leaving: readonly { el: HTMLElement; index: number }[]
  /**
   * The box an entry at `index` occupies, in the scroller's own coordinates. The
   * rows of a listing are one column of fixed height and the cells of a wall a
   * square pitch, so each knows where an index stands without measuring it.
   */
  box: (index: number) => HideBox
  /**
   * Where an index stood before the change, when the new layout places it
   * differently — a wall's scrollbar can come or go with the entries, changing
   * how many cells fit across. Defaults to `box`, which is all a listing of
   * full-width rows needs.
   */
  beforeBox?: (index: number) => HideBox
  /**
   * How the copies of the covered entries shrink on their way out: a listing's
   * row squeezes vertically, where a wall's tile shrinks whole because it is
   * roughly square.
   */
  collapse?: 'y' | 'both'
}

function glide(el: HTMLElement, x: number, y: number, duration: number): void {
  const shift = x === 0 ? `translateY(${y}px)` : `translate(${x}px, ${y}px)`
  el.animate([{ transform: shift }, { transform: 'translate(0, 0)' }], {
    duration,
    easing: 'ease-out',
    fill: 'none'
  })
}

export function playHideAnimation({
  list,
  before,
  after,
  leaving,
  box,
  beforeBox,
  collapse = 'y'
}: HideScene): void {
  // With the animations switched off the change is simply the new listing; the
  // copies the caller took are left detached, so nothing has to be taken back.
  if (!animationsEnabled.value) return

  const wasPlace = beforeBox ?? box
  const wasAt = new Map<string, number>()
  before.forEach((path, index) => wasAt.set(path, index))
  const isAt = new Map<string, number>()
  after.forEach((path, index) => isAt.set(path, index))

  for (const el of list.querySelectorAll<HTMLElement>('[data-path]:not(.hide-ghost)')) {
    const path = el.dataset.path
    if (path === undefined) continue
    const to = isAt.get(path)
    if (to === undefined) continue
    const target = box(to)

    const from = wasAt.get(path)
    if (from === undefined) {
      // Newly uncovered: it descends into the room the entries after it open.
      el.animate(
        [
          { transform: `translateY(${-target.height}px)`, opacity: 0 },
          { transform: 'translateY(0)', opacity: 1 }
        ],
        { duration: SLIDE_MS, easing: 'ease-out', fill: 'none' }
      )
      continue
    }

    if (from === to) continue
    const was = wasPlace(from)
    glide(el, was.x - target.x, was.y - target.y, SLIDE_MS)
  }

  for (const { el, index } of leaving) {
    const standing = wasPlace(index)
    el.classList.add('hide-ghost')
    // A copy is not an entry: it must not carry the name a mode morph would match
    // its live row by, or the two would share it and the morph would be skipped.
    el.style.viewTransitionName = ''
    el.style.left = `${standing.x}px`
    el.style.top = `${standing.y}px`
    el.style.width = `${standing.width}px`
    el.style.height = `${standing.height}px`
    list.appendChild(el)
    el.animate(
      [
        { opacity: 1, transform: 'scale(1)' },
        {
          opacity: 0,
          transform: collapse === 'both' ? 'scale(0.45)' : 'scaleY(0.45)'
        }
      ],
      // Held at the end until the element is taken out, or the last frame it is
      // in the document for would be the entry back at full strength.
      { duration: FADE_MS, easing: 'ease-out', fill: 'forwards' }
    )
      .finished.finally(() => el.remove())
      .catch(() => {})
  }
}
