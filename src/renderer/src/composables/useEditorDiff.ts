import { ref } from 'vue'

/**
 * Whether the viewer and editor show a file's diff against HEAD, as one answer
 * for the whole app: the overlay viewer and a pane's in-place editor both read
 * it, and switching it in one is the same choice the next one opens with. It
 * starts off — a file opened to read should not arrive already marked up — and
 * the gesture (`Alt+D`, or the header's **Diff** button) turns it on.
 *
 * It is a session preference rather than a remembered one, like the wrap
 * choice: the next launch opens plain again.
 */
export const editorDiff = ref(false)

/**
 * Whether an enabled diff lays HEAD beside the working copy rather than
 * interleaving its removed lines. Only meaningful while `editorDiff` is on;
 * turning it on from off also turns the diff on, so the side-by-side gesture is
 * complete on its own.
 */
export const editorDiffSideBySide = ref(false)

/** The diff gesture's answer: on, or off. */
export function toggleEditorDiff(): void {
  editorDiff.value = !editorDiff.value
}

/** The side-by-side gesture's answer: beside, or inline. */
export function toggleEditorDiffSideBySide(): void {
  editorDiffSideBySide.value = !editorDiffSideBySide.value
  if (editorDiffSideBySide.value) editorDiff.value = true
}
