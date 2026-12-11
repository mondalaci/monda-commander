import type { PaneEntry } from '@renderer/composables/useDirectory'
import { isKnownName } from '@renderer/lib/fileIcon'
import { isWindows } from '@renderer/lib/platform'
import { isDesktopEntry, isScriptName, PROGRAM_EXTENSIONS } from '@shared/program'

/** The text after a name's last dot, or '' when it has no extension. */
function extensionOf(name: string): string {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : ''
}

/**
 * What Windows runs when its name is given to the shell or to the desktop:
 * PATHEXT's own list. There is no exec bit to read there — every file's mode is
 * the same — so the name is the whole of the question.
 */
const WINDOWS_PROGRAMS = new Set(['exe', 'com', 'bat', 'cmd', 'msi'])

/**
 * Whether the row is something the user can run, which is what the green name
 * of a row says (`--color-runnable`). Two facts have to meet, and they are not
 * the same one: the file carries an exec bit, *and* what it is has not already
 * been recognized as data. A screenshot that happens to be `+x` is not a
 * program, and neither is a `.deb` or a `.zip` — while a compiled binary with
 * no extension at all is, and so is a library whose last dotted part names
 * nothing (`libfoo.so.2`, which is why the test is on the extension the icon
 * table would use and not on a "does it end in .so" one).
 *
 * A script is the case the table's answer has to be set aside for: `.mjs` and
 * `.py` are known to it as source code, but a `+x` one with a shebang is a
 * program the user asked to be able to run, and its exec bit is that request
 * (`SCRIPT_EXTENSIONS` in `shared/program.ts`). The distinction is interpreted
 * against compiled: a `+x` `.c` or `.html` stays a file of its own kind.
 *
 * Directories are executable by definition, so they are excluded outright: a
 * green name on every folder, socket and device node would say nothing at all.
 *
 * Windows has no exec bit — every file's mode is the same — so the green rule
 * is the name there, and only a name the system knows how to run.
 */
export function isRunnable(entry: PaneEntry): boolean {
  if (entry.kind !== 'file') return false
  if (isWindows) return WINDOWS_PROGRAMS.has(extensionOf(entry.name))
  if ((entry.mode & 0o111) === 0) return false
  if (isScriptName(entry.name)) return true
  if (PROGRAM_EXTENSIONS.has(extensionOf(entry.name))) return true
  return !isKnownName(entry.name)
}

/**
 * Whether activating the row should run it, rather than hand it to the system
 * the way an ordinary file is opened. That is the green rule (`isRunnable`) less
 * a desktop entry: a `.desktop` file describes a program rather than being one,
 * and the system is exactly what knows how to launch those.
 *
 * Windows is entirely the system's, too: there is no POSIX prompt for the app to
 * type a quoted path into, and ShellExecute is the thing that runs a program
 * there (a `.bat` included). So a green Windows row is opened, and the green
 * still tells the eye what will happen when it is.
 */
export function shouldExecute(entry: PaneEntry): boolean {
  if (isWindows) return false
  return isRunnable(entry) && !isDesktopEntry(entry.name)
}
