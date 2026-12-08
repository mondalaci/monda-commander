/**
 * The host platform, as main reports it (`window.mc.platform`). A few rules are
 * the platform's own rather than the app's — what a name means as a program,
 * how a path is quoted for the command line — and they read it here instead of
 * guessing from the shape of a path.
 */
export const platform = window.mc.platform
export const isWindows = platform === 'win32'
export const isMac = platform === 'darwin'
