import { isWindows } from '@renderer/lib/platform'

/**
 * Quote one word for the shell the command line is running, which is the
 * platform's shell: a POSIX one (`sh`, `bash`, `zsh`, `fish`) or `%COMSPEC%`
 * (`cmd.exe`) on Windows.
 *
 * A POSIX shell takes a literal in single quotes, with a quote inside it spelled
 * `'\''`; plain filenames are left alone so an ordinary path reads as it was
 * typed. `cmd.exe` has no single-quote string at all — `'a b'` is the word
 * `'a` — so a value with a space or a character the shell acts on is wrapped in
 * double quotes instead, which is what it and PowerShell both read as one word.
 */
export function shellQuote(text: string): string {
  if (isWindows) {
    if (text.length > 0 && !/[\s"&|<>^%]/.test(text)) return text
    return `"${text.replaceAll('"', '""')}"`
  }
  if (text.length > 0 && /^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text
  return `'${text.replaceAll("'", `'\\''`)}'`
}

/**
 * A directory path closed with its separator, for pasting onto a command line.
 * The root is already closed, and a Windows path takes a backslash, so the
 * separator is the one the path itself is written with.
 */
export function closeDirectory(dir: string): string {
  if (/[/\\]$/.test(dir)) return dir
  const separator = isWindows && !dir.includes('/') ? '\\' : '/'
  return `${dir}${separator}`
}
