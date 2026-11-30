import { ref } from 'vue'

/**
 * Whether the hide mode is applied, as one answer for the whole app: a `.mchide`
 * file says *what* a folder hides, and this says whether those entries are left
 * out at all. It is a module-level ref rather than per-pane state, so a toggle in
 * one pane re-filters every pane — including the tabs that are not on screen —
 * and both panes' title bars read the same thing.
 */
export const hideMode = ref(true)

/**
 * A count of the user's own toggles — one per Alt+., and one per hide-menu write
 * that switches the mode on. It is what lets a pane *show* a toggle in a folder
 * that has no `.mchide` list to hang the mode's icon on: there the icon is not
 * drawn at all, so the shortcut would otherwise change the mode in silence (see
 * FilePanel's `hideFlash`). A count rather than the mode itself, because the
 * remembered value arrives after the panes are mounted — a launch must not flash
 * anything, and only a change the user asked for is a change to show.
 */
export const hideToggleTick = ref(0)

/**
 * Ask main for the mode that was left on last time. Called once, before the
 * panes walk their first directory, so the answer is in before any row is built
 * — there is a default here only for the moment that takes.
 */
export async function loadHideMode(): Promise<void> {
  hideMode.value = await window.mc.hide.get()
}

/**
 * Alt+. — switch the mode off and on. The `.mchide` files are untouched either
 * way; only whether their lists are applied changes, and the choice is written
 * down so the next launch remembers it. Every pane's rows follow through the
 * watchers on `hideMode`.
 */
export async function toggleHideMode(): Promise<void> {
  hideMode.value = !hideMode.value
  hideToggleTick.value += 1
  await window.mc.hide.set(hideMode.value)
}
