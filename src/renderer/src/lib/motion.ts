import { animationsEnabled } from '@renderer/composables/useAppearance'

/**
 * A Web Animations call the appearance settings can answer.
 *
 * The CSS half of the switch is one rule in `styles/main.css` — zero durations
 * land every transition and animation on its end state. This is the other half:
 * the motion the app builds in JavaScript to carry a *state* (a display growing
 * out of a thumbnail, a pane crossing to the other column, a wall turning into a
 * listing). It runs the same animation for no time rather than not running it at
 * all, because those animations have promises hanging off them — a flight that
 * never starts is a gesture that never settles.
 */
export function motion(
  element: Element,
  frames: Keyframe[],
  options: KeyframeAnimationOptions
): Animation {
  if (animationsEnabled.value) return element.animate(frames, options)
  return element.animate(frames, { ...options, duration: 0, delay: 0 })
}
