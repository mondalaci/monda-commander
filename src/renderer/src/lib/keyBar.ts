/**
 * A function key bar slot pressed by the pointer.
 *
 * The bar is not a second table of operations: its slots *are* the keyboard's, so
 * a press dispatches the same `keydown` the key would, and the app's key model
 * runs it — a slot cannot drift from the gesture it is captioned with, and every
 * surface that answers a key answers a press on the slot the same way (a dialog
 * in front swallows it, an expanded terminal keeps it, and so on).
 *
 * The event is dispatched on the window, where `App.vue` listens in the capture
 * phase; it carries `code` as well as `key`, because the chords the key model
 * spells with one (`Ctrl+G`, `Ctrl+T`) read it and a bare `key` would arrive as a
 * chord with no physical key behind it. The row is the function keys, whose
 * `code` is their own name, so this is only the general shape of a chord.
 */

/** The physical key a chord's last part names, as far as the key model reads it. */
function codeFor(name: string): string {
  if (/^F\d{1,2}$/.test(name)) return name
  if (/^[a-z]$/i.test(name)) return `Key${name.toUpperCase()}`
  if (/^\d$/.test(name)) return `Digit${name}`
  return name
}

export function keyBarKeyEvent(chord: string): KeyboardEvent {
  // A lone `+` is a key rather than a separator, so it cannot be split on.
  const parts = chord === '+' ? ['+'] : chord.split('+')
  const name = parts.pop() ?? ''
  const modifiers = new Set(parts)
  const shifted = modifiers.has('Shift')

  return new KeyboardEvent('keydown', {
    // A keydown's `key` is the character the chord produces: a letter is lower
    // case unless Shift is held, and the function keys name themselves.
    key: shifted || !/^[a-z]$/i.test(name) ? name : name.toLowerCase(),
    code: codeFor(name),
    ctrlKey: modifiers.has('Ctrl'),
    altKey: modifiers.has('Alt'),
    shiftKey: shifted,
    metaKey: false,
    bubbles: true,
    cancelable: true
  })
}
