import { loadHideMode } from '@renderer/composables/useHideMode'
import { loadQuickCd } from '@renderer/composables/useQuickCd'

/**
 * The remembered state a pane's first listing is built from is the app's, not the
 * entry's: the hide mode decides whether a folder's `.mchide` list is applied,
 * and the quick cd list is what that mode shows. Both renderer entries start a
 * pane — the app's workspace and the file dialog (`Picker.vue`) — so both ask
 * here rather than each remembering the list itself. That is what keeps a dialog
 * from being a pane the app's own modes never reach: a listing built before the
 * hide mode is in would show a folder's hidden entries, and a quick cd mode
 * toggled before its list is in would be an empty list.
 *
 * The two reads are issued together: neither depends on the other, and both are
 * wanted before the pane walks its directory.
 */
export async function loadPaneState(): Promise<void> {
  await Promise.all([loadHideMode(), loadQuickCd()])
}
