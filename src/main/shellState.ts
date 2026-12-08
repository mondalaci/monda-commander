import { execFile } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import { IS_LINUX, IS_MAC } from './platform'

/**
 * The shell's own state, read from the platform: the directory it is in, and
 * whether something other than it owns the command line (i.e. it is sitting at a
 * prompt rather than running a child command).
 *
 * Linux answers both out of `/proc` — a readlink of the child's `cwd` and field 8
 * of its `stat`, which is the terminal's foreground process group. macOS has
 * neither file, so it asks the same two questions of `ps` and `lsof`. Windows has
 * no way to ask at all: there is no `/proc`, and a console's foreground process
 * group is not something a program may read. It reports what it can (nothing) and
 * the app stands down from the sync instead of guessing.
 *
 * This module only *reads*; who asks, how often and how the answer travels to the
 * view is `ipc/pty.ts`, since the answer is per shell session and the cadence is
 * the renderer's poll.
 */

export interface ShellState {
  cwd: string | null
  idle: boolean
}

/** Whether this platform can answer at all. Windows cannot (see above). */
export const READS_SHELL_STATE = IS_LINUX || IS_MAC

/** What a platform with no answer reports: a prompt, and no directory. */
export const UNKNOWN_SHELL_STATE: ShellState = { cwd: null, idle: true }

/** A `ps` that takes longer than this is no answer at all. */
const PS_TIMEOUT_MS = 1000

/** `lsof` is much slower to start than `ps`, and its answer changes rarely. */
const LSOF_TIMEOUT_MS = 1500

export function readShellState(pid: number): Promise<ShellState> {
  if (IS_LINUX) return Promise.resolve(linuxState(pid))
  if (IS_MAC) return macState(pid)
  return Promise.resolve(UNKNOWN_SHELL_STATE)
}

/**
 * Linux's answer: the child's cwd, and whether the terminal's foreground process
 * group is the shell itself. A multiplexer's pane is asked about *its* shell, so
 * the caller passes that pid; see `multiplexer.ts`.
 */
function linuxState(pid: number): ShellState {
  return { cwd: readCwd(pid), idle: ownsForeground(pid) }
}

function readCwd(pid: number): string | null {
  try {
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch {
    return null
  }
}

function ownsForeground(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closing = stat.lastIndexOf(')')
    if (closing < 0) return false

    // Everything after "comm) " starts at field 3 (state); tpgid is field 8.
    const fields = stat.slice(closing + 2).split(' ')
    const tpgid = Number(fields[5])
    return Number.isFinite(tpgid) && tpgid === pid
  } catch {
    return false
  }
}

/**
 * macOS's answer, in the same two questions: `ps -o tpgid=` is the terminal's
 * foreground process group (the shell is at a prompt when it is the shell), and
 * `lsof -d cwd` is the directory, which macOS keeps in the kernel's proc info
 * where only a tool that asks for it can see it.
 *
 * Both are processes rather than file reads, so the caller caches the answer
 * (the cwd for a second, since a workspace's panes and a `cd` never need it
 * fresher) and only asks when the shell's state is actually being read.
 */
async function macState(pid: number): Promise<ShellState> {
  const [tpgid, cwd] = await Promise.all([foregroundGroup(pid), processCwd(pid)])
  return { cwd, idle: tpgid === pid }
}

async function foregroundGroup(pid: number): Promise<number> {
  // Absolute, because the PATH this is asked with is the user's login shell's and
  // a lean one may not hold `/bin` — the tool is part of the OS, not of PATH.
  const text = await run('/bin/ps', ['-o', 'tpgid=', '-p', String(pid)], PS_TIMEOUT_MS)
  const tpgid = Number(text.trim())
  return Number.isInteger(tpgid) ? tpgid : -1
}

/** A cached answer per pid, because `lsof` costs far more than the question. */
const CWD_TTL_MS = 1000
const cwdCache = new Map<number, { at: number; cwd: string | null }>()

async function processCwd(pid: number): Promise<string | null> {
  const hit = cwdCache.get(pid)
  const now = Date.now()
  if (hit !== undefined && now - hit.at < CWD_TTL_MS) return hit.cwd

  const text = await run(
    '/usr/sbin/lsof',
    ['-a', '-d', 'cwd', '-p', String(pid), '-Fn', '-w'],
    LSOF_TIMEOUT_MS
  )
  // `-Fn` gives one field per line: `p<pid>`, `fcwd`, `n<path>`.
  const line = text.split('\n').find((entry) => entry.startsWith('n'))
  const cwd = line !== undefined && line.length > 1 ? line.slice(1) : null

  // A live session per shell is a handful of pids; the cap is here so a long day
  // of tabs cannot leave the map growing.
  if (cwdCache.size > 64) cwdCache.clear()
  cwdCache.set(pid, { at: now, cwd })
  return cwd
}

/** Run a tool and answer its stdout, or empty text when it could not run. */
function run(file: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout, maxBuffer: 1 << 20, windowsHide: true },
      (_error, stdout) => resolve(typeof stdout === 'string' ? stdout : '')
    )
  })
}
