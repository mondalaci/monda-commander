/**
 * The chord that puts a running transfer's dialog away: `Ctrl+B`, the keyboard
 * half of the dialog's own "Background" button, spelled here so the key and the
 * button's hint cannot disagree (as the commit chord is in `shared/git.ts`).
 *
 * It is also the chord that jumps to the parked pills when no dialog is in front
 * (`TRANSFER_PILLS_KEY` below): backgrounding a dialog and reaching a
 * backgrounded one are one gesture read in the two states it can be made in.
 */
export const TRANSFER_BACKGROUND_KEY = 'KeyB'

/** How the key is written on the dialog's button. */
export const TRANSFER_BACKGROUND_LABEL = 'Ctrl+B'

/**
 * `Escape` is the close of every dialog in the app, and the progress dialog is
 * no exception: a finished transfer it dismisses, and a running one it stops —
 * a job whose dialog is gone has nowhere left to be shown. The stop takes back
 * the half-written entry, as closing any other dialog's work would.
 */
export const TRANSFER_CLOSE_KEY = 'Escape'

/** How the key is written on the dialog's close/cancel button. */
export const TRANSFER_CLOSE_LABEL = 'Esc'

/**
 * The chord that jumps the keyboard to the background-transfer pills in the
 * title bar (`Ctrl+B`): the first pill takes focus, the arrows then move between
 * them, and Enter restores one exactly as clicking it does. It is the same
 * chord as `TRANSFER_BACKGROUND_KEY` — one gesture, two states — but it is
 * claimed with the panes' keys rather than above an expanded terminal, so a real
 * terminal keeps its own `Ctrl+B` (readline's backward-char), as it keeps
 * `Ctrl+R` and `Ctrl+G`.
 */
export const TRANSFER_PILLS_KEY = TRANSFER_BACKGROUND_KEY
export const TRANSFER_PILLS_LABEL = TRANSFER_BACKGROUND_LABEL

/**
 * The development switch the transfer dialog carries while the weighing phase's
 * ghost rows are being compared. `Ctrl+Shift+M` cycles them (`outline`, `rail`,
 * `chips`, `filled`). It is claimed once in `App.vue` while a transfer dialog is in
 * front, and only for the comparison; it is not a gesture of the app.
 */
export const TRANSFER_MEASURE_KEY = 'KeyM'
export const TRANSFER_MEASURE_LABEL = 'Ctrl+Shift+M'

/**
 * How many found files one measure report carries. Reports go out at the display's
 * frame, and a fast walk finds many more files between two of them than a log can
 * show; the newest are the ones worth showing, so the oldest are dropped. Main's
 * two walks (the transfer handler's and a local cross-transfer endpoint) agree on it.
 */
export const MEASURE_FOUND_MAX = 200
