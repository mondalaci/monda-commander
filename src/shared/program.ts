/**
 * The names that describe something the user runs, as opposed to data: a shell
 * or another interpreter, a native binary or loadable object. `.appimage` is here
 * rather than with the archives it is shaped like, because it is a program in a
 * self-mounting package.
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

/** Whether `name` is a desktop entry, which describes a program rather than being one. */
export function isDesktopEntry(name: string): boolean {
  return name.toLowerCase().endsWith('.desktop')
}

/** Whether a Unix mode carries any execute bit. */
export function hasExecutableBit(mode: number): boolean {
  return (mode & 0o111) !== 0
}
