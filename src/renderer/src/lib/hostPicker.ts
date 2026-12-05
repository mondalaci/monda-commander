/**
 * The keyboard's two doors to the host picker, spelled once so the key handler,
 * the list's own header chip and the help card cannot drift apart — as the
 * mount menu's key is.
 *
 * They are two gestures because they ask for two different things. `Alt+H`
 * re-points the active pane at another host, the pane's own gesture, claimed
 * below the expanded terminal. `Ctrl+T` asks for a new tab, which is a new
 * connection before it is a workspace, so the same list opens under the tab
 * strip's "+".
 */
export const PANE_HOST_KEY = 'Alt+H'
export const NEW_WORKSPACE_KEY = 'Ctrl+T'
