import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Target } from '@shared/target'

/**
 * How the app reaches an ssh target, spelled once.
 *
 * A remote connection is not one ssh but a small sequence of them — a bootstrap
 * that checks the relay on the host and possibly installs it, and the channel
 * the protocol itself runs on — and each `ssh` used to be a full TCP handshake,
 * key exchange and authentication of its own. That is the bulk of the delay
 * before a remote pane shows anything: measured against a host 44 ms away, every
 * invocation cost ~0.72 s, of which the command itself was one round trip.
 *
 * So every invocation shares one authenticated connection: OpenSSH's own
 * multiplexing (`ControlMaster`), with the control sockets in a private
 * directory of our own rather than in the user's `~/.ssh`, so the app never
 * adopts — or interferes with — a connection the user's own shells are using.
 * `%C` is OpenSSH's hash of exactly the fields that decide whether two
 * invocations may share (host, port, user, local host), so the path needs no
 * escaping and can never disagree with the decision ssh itself makes. A
 * subsequent invocation on a live master costs one round trip instead of a
 * handshake (~0.09 s rather than ~0.72 s here), and `ControlPersist` keeps the
 * master up long enough that reopening the host — or reconnecting after a drop —
 * is cheap too.
 *
 * `-C` is the other half: what travels on this connection is listings, JSON and
 * terminal output, all of it text. SSH's own compressor sends a packet
 * uncompressed when compressing would enlarge it, so a binary read costs nothing
 * for having asked.
 */

/**
 * How long a shared connection outlives the last command that used it. Long
 * enough to cover a reconnect or a re-open; short enough that a host is not left
 * holding an idle session the user has forgotten about.
 */
const CONTROL_PERSIST_SECONDS = 120

/** A control socket path is a unix socket path: bounded, and ssh refuses a long one. */
const MAX_SOCKET_PATH = 100

/** OpenSSH appends `/%C`, a 40-character hash, to whatever directory is given. */
const HASHED_NAME_LENGTH = 41

let controlDirCache: string | null | undefined

/**
 * The directory holding this user's control sockets, or null when sharing is not
 * possible here — a temporary directory whose path is too long for a socket, or
 * one that cannot be created. Null is not a failure: the ssh invocations are
 * then simply independent connections, as they were before.
 */
function controlDir(): string | null {
  if (controlDirCache !== undefined) return controlDirCache
  // The uid only tells one user's sockets from another's on a shared /tmp;
  // a platform without `getuid` gets a name of its own rather than a throw.
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  const dir = path.join(os.tmpdir(), `monda-ssh-${uid}`)
  if (dir.length + HASHED_NAME_LENGTH > MAX_SOCKET_PATH) {
    controlDirCache = null
    return null
  }
  try {
    // 0700: the sockets are this user's, and ssh refuses a path others can use.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    controlDirCache = dir
  } catch {
    controlDirCache = null
  }
  return controlDirCache
}

/** The multiplexing options, or nothing where a control socket cannot live. */
function sharingOptions(): string[] {
  const dir = controlDir()
  if (dir === null) return []
  return [
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPath=${path.join(dir, '%C')}`,
    '-o',
    `ControlPersist=${CONTROL_PERSIST_SECONDS}`
  ]
}

/**
 * The argv of an ssh invocation that runs one command on the target's host. The
 * same options for the bootstrap and for the protocol channel, so they share the
 * one connection: a difference in any of them would keep the next invocation
 * from joining.
 */
export function sshArgs(target: Target, command: string): string[] {
  const port = target.port ? ['-p', String(target.port)] : []
  return [
    '-T',
    '-C',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    ...sharingOptions(),
    ...port,
    `${target.user}@${target.host}`,
    command
  ]
}

/**
 * End a target's shared connection, if one is up. Called when a target is
 * removed, so the master does not sit on an authenticated connection until its
 * persistence runs out.
 */
export function closeSharedConnection(target: Target): void {
  const dir = controlDir()
  if (dir === null) return
  const port = target.port ? ['-p', String(target.port)] : []
  const child = spawn(
    'ssh',
    [
      '-o',
      `ControlPath=${path.join(dir, '%C')}`,
      ...port,
      `${target.user}@${target.host}`,
      '-O',
      'exit'
    ],
    { stdio: 'ignore' }
  )
  child.on('error', () => child.kill())
}
