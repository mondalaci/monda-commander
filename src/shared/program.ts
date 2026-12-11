/**
 * The names that describe something the user runs, as opposed to data: a shell
 * or another interpreter, a native binary or loadable object. `.appimage` is here
 * rather than with the archives it is shaped like, because it is a program in a
 * self-mounting package. A name here is a program whatever its mode says, which
 * is the difference between it and `SCRIPT_EXTENSIONS` below: a `.py` is a
 * program only once its exec bit says so.
 *
 * This is shared because two sides ask the same question for different reasons:
 * the panes colour a row green and decide whether Enter runs it, while main
 * refuses to hand a *downloaded* copy of one to the local desktop. A remote
 * target must not turn a browse plus one keystroke into running a binary that
 * arrived with the click.
 */
export const PROGRAM_EXTENSIONS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'dash',
  'bat',
  'cmd',
  'ps1',
  'psm1',
  'exe',
  'dll',
  'so',
  'dylib',
  'o',
  'a',
  'bin',
  'elf',
  'com',
  'scr',
  'class',
  'pyc',
  'pyo',
  'wasm',
  'appimage'
])

/**
 * The names of the interpreted languages whose scripts are run straight from the
 * prompt: a shebang and an exec bit is the whole of the contract, and nothing is
 * compiled first. They are kept apart from `PROGRAM_EXTENSIONS` because their
 * names alone do not say "program" — a `.mjs` in a checkout is usually a module
 * something imports, and a `.py` a file an editor opens — so nothing may refuse
 * to *open* one by its name the way main refuses a downloaded `.sh`. The exec
 * bit is what turns one of these into a program, which is why `isRunnable` asks
 * about them separately: the icon table knows them as source code, and its "this
 * is a known kind of file" answer would otherwise keep a `+x` script from being
 * runnable at all.
 */
export const SCRIPT_EXTENSIONS = new Set([
  'js',
  'mjs',
  'cjs',
  'ts',
  'mts',
  'cts',
  'py',
  'pyw',
  'rb',
  'pl',
  'pm',
  'php',
  'lua',
  'r',
  'groovy'
])

/** The text after a name's last dot, or '' when it has no extension. */
function extensionOf(name: string): string {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : ''
}

/** Whether `name`'s extension names a program, whatever its mode says. */
export function isProgramName(name: string): boolean {
  return PROGRAM_EXTENSIONS.has(extensionOf(name))
}

/**
 * Whether `name`'s extension names an interpreted script — a program once its
 * exec bit says so, and an ordinary file of source until it does.
 */
export function isScriptName(name: string): boolean {
  return SCRIPT_EXTENSIONS.has(extensionOf(name))
}

/** Whether `name` is a desktop entry, which describes a program rather than being one. */
export function isDesktopEntry(name: string): boolean {
  return name.toLowerCase().endsWith('.desktop')
}

/** Whether a Unix mode carries any execute bit. */
export function hasExecutableBit(mode: number): boolean {
  return (mode & 0o111) !== 0
}
