/**
 * How the viewer shows a file's diff against HEAD. It is off by default —
 * a file is a file to read, not a review — so the gesture turns it on, and a
 * second choice puts HEAD beside the working copy instead of interleaving the
 * removed lines. The keys and the tooltips are spelled here so the editor's
 * actions, its buttons and the documentation cannot drift apart.
 */
export const EDITOR_DIFF_KEY = 'Alt+D'
export const EDITOR_DIFF_SPLIT_KEY = 'Alt+S'

/** What the diff button says while the diff is off. */
export const EDITOR_DIFF_OFF_TOOLTIP = `Diff against HEAD: off. ${EDITOR_DIFF_KEY} shows it.`

/** What it says while the diff is on. */
export const EDITOR_DIFF_ON_TOOLTIP = `Diff against HEAD: on. ${EDITOR_DIFF_KEY} hides it.`

/** What the side-by-side button says while the diff is inline. */
export const EDITOR_DIFF_INLINE_TOOLTIP = `Side-by-side diff: off (inline). ${EDITOR_DIFF_SPLIT_KEY} turns it on.`

/** What it says while HEAD and the working copy sit beside each other. */
export const EDITOR_DIFF_SPLIT_TOOLTIP = `Side-by-side diff: on. ${EDITOR_DIFF_SPLIT_KEY} turns it off.`
