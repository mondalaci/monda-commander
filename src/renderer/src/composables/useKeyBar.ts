import { ref } from 'vue'

/**
 * Whether the function key bar is on screen — the command row under the panes,
 * written out as the function keys the orthodox file managers put there.
 *
 * It is one state for the whole app, like the hide mode: the row describes the
 * *active* pane's gestures, but it belongs to the window rather than to a pane or
 * a tab, so a tab switch never shows or hides it and the chevron is the one
 * control that changes it. The choice is written down, so a window opened after
 * hiding the row opens the same way.
 */
export const keyBarShown = ref(true)

/**
 * Whether the remembered state has arrived. The row is drawn only after it, so a
 * bar left hidden is never painted open and then slid shut in the launch's first
 * frames: it is mounted at the height it was left at.
 */
export const keyBarLoaded = ref(false)

/**
 * Ask main for the state the row was left in. Called once on mount, with the rest
 * of the app's remembered state; `keyBarLoaded` is what lets the row be drawn once
 * the answer is in rather than at a default that would settle after the first
 * frame.
 */
export async function loadKeyBar(): Promise<void> {
  keyBarShown.value = await window.mc.keyBar.get()
  keyBarLoaded.value = true
}

/**
 * The chevron's gesture: the row collapses to its own right end (the chevron
 * stays where it is and the entries slide away under it), and the answer is
 * written down so the next launch remembers it.
 */
export async function toggleKeyBar(): Promise<void> {
  keyBarShown.value = !keyBarShown.value
  await window.mc.keyBar.set(keyBarShown.value)
}
