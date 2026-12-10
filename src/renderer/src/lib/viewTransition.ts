/**
 * A mode switch as a *morph*, where the browser can make one.
 *
 * The detail listing and the wall are two different layouts for the same rows, so
 * the honest way to show a switch is each entry travelling from the box it had to
 * the box it now has. That is exactly what the View Transitions API is for: give
 * an entry a `view-transition-name` in both layouts, run the state change inside
 * `startViewTransition`, and the browser snapshots the page before and after and
 * animates every named element from one box to the other — moving and resizing it,
 * while everything unnamed cross-fades.
 *
 * The name has to be unique in the document, so it is assigned per entry by the
 * pane that draws it (`entryName` in `FilePanel.vue`) rather than derived from the
 * path, and prefixed with the pane's side so two panes showing one folder cannot
 * collide.
 *
 * The callback is where the change happens. Vue's update is asynchronous, so it
 * awaits a tick itself *inside* the callback — the API waits for the callback's
 * promise before it takes the "after" snapshot.
 */

import { ref, watch } from 'vue'
import { animationsEnabled } from '@renderer/composables/useAppearance'

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void | Promise<void>) => { finished: Promise<void> }
}

/**
 * Whether the browser is flying a mode morph right now.
 *
 * The panes' content is not even on screen for the length of it — a view
 * transition shows snapshots — so a thumbnail decoded or a model parsed into a
 * fresh WebGL context during those frames is work spent on something nobody can
 * see, on the same main thread the flight needs to stay smooth. The grid and the
 * model wall hold themselves back while this is true, and start once it is not.
 */
export const morphing = ref(false)

/** Whether the browser can morph a switch rather than only cross-fading it. */
export function canMorphView(): boolean {
  return typeof (document as ViewTransitionDocument).startViewTransition === 'function'
}

/**
 * Resolve once no morph is flying — at once when none is. For work that cannot be
 * made cheap, only postponed: a mesh parsed on the main thread, a tile decoded, a
 * context given back. Those are held until the flight has landed rather than
 * sharing its frames.
 */
export function whenNotMorphing(): Promise<void> {
  if (!morphing.value) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const stop = watch(
      morphing,
      (on) => {
        if (on) return
        stop()
        resolve()
      },
      // Synchronous, because this promise is what unblocks work that would
      // otherwise sit behind the frame the flag is cleared in.
      { flush: 'sync' }
    )
  })
}

/**
 * Run a view change as a morph where there is one to run, and plainly where there
 * is not — an older engine simply switches, as it did before.
 *
 * `flightClass` names a class the document element wears for the length of the
 * flight and not a frame longer. An element takes part in *every* morph by its
 * `view-transition-name` alone, which is exactly right for a pane's entries — it is
 * one pane's switch either way — but wrong for a piece of chrome that should move
 * only with its own change: the view switch's drawing is one (`styles/view.css`),
 * and a transfer parked as a pill must not carry its pieces. The class is added
 * before the old state is captured, so the names can be hung on it
 * (`html.<class> .pane-view-icon` → `view-transition-name`), and taken off when the
 * flight lands.
 */
export function withViewTransition(
  update: () => void | Promise<void>,
  flightClass?: string
): void {
  const doc = document as ViewTransitionDocument
  if (typeof doc.startViewTransition !== 'function' || !animationsEnabled.value) {
    void update()
    return
  }

  // A view transition cannot start while one is still flying — the browser skips the
  // new one, and the change it carries lands with no animation at all. A second
  // switch waits for the first to land instead: a beat of latency after a fast
  // double toggle is better than a turn that does not happen.
  if (morphing.value) {
    void whenNotMorphing().then(() => withViewTransition(update, flightClass))
    return
  }

  const root = document.documentElement
  if (flightClass) root.classList.add(flightClass)

  /** The flight is over, however it ended. */
  const land = (): void => {
    morphing.value = false
    if (flightClass) root.classList.remove(flightClass)
  }

  morphing.value = true
  try {
    const transition = doc.startViewTransition(update)
    // The flight is over when the *animation* is, not when the DOM changed: the
    // flag is what keeps the panes' expensive work back until nothing is moving.
    // A transition the browser skips settles here at once, which is right too.
    transition.finished.then(land, land)
  } catch {
    // A transition that could not start must not leave the panes holding back.
    land()
    void update()
  }
}
