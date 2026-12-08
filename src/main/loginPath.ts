import { execFileSync } from 'node:child_process'
import { IS_MAC } from './platform'

/**
 * The PATH a macOS app inherits from the Finder is the one launchd gives it:
 * `/usr/bin:/bin:/usr/sbin:/sbin`. Everything the app runs by name — git,
 * ffmpeg, poppler, 7z, FreeCAD — is in `/opt/homebrew/bin` or `/usr/local/bin`
 * for anyone who installed it the usual way, so a Finder launch would find none
 * of them and the app would read as broken rather than under-tooled. The same is
 * true of the terminal: a shell started with that PATH is not the shell the user
 * has in Terminal.
 *
 * The fix is the one every editor makes: ask the user's login shell what PATH it
 * ends up with. It is a process, so it is asked once at startup — synchronously,
 * before the window exists and before any probe can run — with a timeout, so a
 * slow rc file cannot hold the launch. Linux and Windows inherit a PATH that is
 * already the user's (a desktop session, or the machine and user variables), so
 * neither is asked.
 */
export function captureLoginPath(): void {
  if (!IS_MAC) return

  const shell = process.env.SHELL || '/bin/zsh'
  let text: string
  try {
    text = execFileSync(shell, ['-ilc', 'printf %s "$PATH"'], {
      timeout: 4000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    // A shell that will not run in this context leaves the inherited PATH: the
    // app still works, it just finds fewer tools.
    return
  }

  // An rc file may print a banner before the answer, so the last line is the
  // one taken. A shell that printed a prompt or a warning instead is not
  // adopted — a PATH with a space in it is not a PATH.
  const path = text.trim().split('\n').pop()?.trim() ?? ''
  if (path === '' || !path.includes('/') || path.includes(' ')) return
  process.env.PATH = path
}
