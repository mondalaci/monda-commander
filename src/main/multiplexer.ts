import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * The directory of a shell that a terminal multiplexer owns.
 *
 * `pty:state` reads the pty child's `/proc` cwd, which is the directory the
 * shell was started in. A shell that runs `tmux` hands the pty to the
 * multiplexer's client, though, and that client's own directory never moves
 * while the shell in its pane does — so the pane's directory has to be asked of
 * the multiplexer itself. tmux is the one asked: a client is found by the tty it
 * was given (our pty), and the server by the sockets in its socket directory,
 * since more than one may exist. See docs/design.md, "The shell announces its
 * state".
 */

/** A tmux answer that takes longer than this is no answer at all. */
const TMUX_TIMEOUT_MS = 1000

/**
 * Whether the process is a multiplexer's client, or is running one: `bash` is
 * the pty's child and `tmux attach` its child, and a shell that execs the client
 * is the client itself. tmux names itself in its process title ("tmux: client"),
 * so the name is a prefix rather than a word.
 */
export function isMultiplexerClient(pid: number): boolean {
  if (process.platform !== 'linux') return false
  if (commOf(pid).startsWith('tmux')) return true
  for (const field of readText(`/proc/${pid}/task/${pid}/children`).split(/\s+/)) {
    if (field === '') continue
    if (commOf(Number(field)).startsWith('tmux')) return true
  }
  return false
}

/**
 * The active pane's directory of the tmux client that holds this pid's pty, or
 * `''` when there is none to ask (no tmux, no client on that tty, a server that
 * did not answer).
 */
export function paneCwdOf(pid: number): Promise<string> {
  return new Promise((resolve) => {
    const tty = readLink(`/proc/${pid}/fd/0`)
    if (!tty.startsWith('/dev/')) return resolve('')
    const sockets = tmuxSockets(pid)

    const ask = (index: number): void => {
      if (index >= sockets.length) return resolve('')
      const socket = sockets[index]
      if (socket === undefined) return resolve('')
      // `client_tty` is what ties a client to our pty; the pane path beside it
      // is the answer. One call, because a tmux process is not free.
      execFile(
        'tmux',
        ['-S', socket, 'list-clients', '-F', '#{client_tty}\t#{pane_current_path}'],
        { timeout: TMUX_TIMEOUT_MS },
        (error, stdout) => {
          if (error === null) {
            for (const line of stdout.split('\n')) {
              const [client, dir] = line.split('\t')
              if (client === tty && dir) return resolve(dir)
            }
          }
          ask(index + 1)
        }
      )
    }
    ask(0)
  })
}

/**
 * Where this user's tmux servers keep their sockets. A server is started with
 * the environment of whoever asked first, so `TMUX_TMPDIR` is read from the
 * shell rather than from the app.
 */
function tmuxSockets(pid: number): string[] {
  const dir = path.join(tmuxTmpDir(pid), `tmux-${process.getuid?.() ?? 0}`)
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isSocket())
      .map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

function tmuxTmpDir(pid: number): string {
  for (const entry of readText(`/proc/${pid}/environ`).split('\0')) {
    if (entry.startsWith('TMUX_TMPDIR=') && entry.length > 'TMUX_TMPDIR='.length) {
      return entry.slice('TMUX_TMPDIR='.length)
    }
  }
  return os.tmpdir()
}

function commOf(pid: number): string {
  return readText(`/proc/${pid}/comm`).trim()
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function readLink(file: string): string {
  try {
    return readlinkSync(file)
  } catch {
    return ''
  }
}
