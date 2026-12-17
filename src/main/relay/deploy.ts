import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import type { RelayProgress } from '@shared/api'
import type { Target } from '@shared/target'
import { PermanentRelayError } from './errors'
import { RELAY_VERSION, relayBinaryPath } from './paths'
import { sshArgs } from './ssh'

/**
 * A remote target is only useful if its relay is there and the same version as
 * the app's, so the connection bootstraps it: one ssh round trip reads the
 * host's home and XDG data directory and checks the installed relay's
 * `--version`, and a mismatch or a missing file uploads the built binary to
 * `$XDG_DATA_HOME/monda/monda-relay` (usually `~/.local/share/monda/monda-relay`)
 * before the real connection opens.
 *
 * This is the *slow* path, and it is deliberately off the common one. A daemon
 * that is already running tells the connection its own version in its `hello`
 * answer, so a host that is up to date costs no bootstrap at all (see
 * `registry.launch`); this runs when that answer is missing or stale, which is
 * exactly when an ssh of its own is needed. It is still one invocation for both
 * questions rather than one each, and every invocation shares the one
 * authenticated connection (see `ssh.ts`).
 *
 * A failure is never hidden: an unreachable host, a refused key or a read-only
 * home comes back as the ssh error, which the pane shows, rather than as a
 * connection that silently has nothing in it.
 */

/**
 * The short reason ssh failed, not its whole transcript. ssh repeats its askpass
 * noise and "Permission denied, please try again." several times before the line
 * that actually says why, so the raw stderr is a mouthful; this names the cause in
 * a few words.
 *
 * `sshFailureReason` is the same reading with "did ssh itself fail?" as the
 * question, for a caller that has to decide whether a second attempt is worth
 * making: an unreachable host or a refused key will not become reachable by
 * asking again, while a missing relay binary will.
 */
const FAILURES: ReadonlyArray<readonly [RegExp, string]> = [
  [/permission denied/i, 'Permission denied — the key was rejected'],
  [/could not resolve hostname/i, 'Could not resolve the hostname'],
  [/connection refused/i, 'Connection refused'],
  [/host key verification failed/i, 'Host key verification failed'],
  [/timed out|timeout/i, 'Timed out']
]

export function sshFailureReason(stderr: string): string | null {
  for (const [pattern, reason] of FAILURES) {
    if (pattern.test(stderr)) return reason
  }
  return null
}

function sshReason(stderr: string): string {
  const text = stderr.replace(/\s+/g, ' ').trim()
  const failure = sshFailureReason(text)
  if (failure !== null) return failure
  if (text === '') return 'ssh failed'
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

interface SshResult {
  code: number
  stdout: string
  stderr: string
}

function sshRun(target: Target, command: string, stdin?: Buffer): Promise<SshResult> {
  return new Promise((resolve) => {
    const child = spawn('ssh', sshArgs(target, command), {
      stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: error.message }))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
    if (stdin && child.stdin) {
      child.stdin.write(stdin)
      child.stdin.end()
    }
  })
}

/**
 * Where the relay lives on the host. An absolute `relayPath` is used as it is;
 * anything else goes under the XDG data directory the host reported, in the
 * app's own subdirectory.
 */
function remotePathFor(target: Target, dataHome: string): string {
  const given = target.relayPath?.trim()
  if (given && given.startsWith('/')) return given
  return `${dataHome}/monda/monda-relay`
}

/**
 * The default remote install spelled as a shell expression, so the host's own
 * `$XDG_DATA_HOME` (default `~/.local/share`) decides where it lives. This is
 * the same path `remotePathFor` computes from the probe's answer.
 */
const REMOTE_RELAY = '"${XDG_DATA_HOME:-$HOME/.local/share}/monda/monda-relay"'
const REMOTE_DATA_HOME = '"${XDG_DATA_HOME:-$HOME/.local/share}"'

/**
 * The markers that make the answer readable: ssh's stdout on a login shell is
 * the shell's, and a profile that prints something of its own would otherwise
 * read as the home or data directory. Everything before a marker is ignored, and
 * a missing home marker is a failure to reach the host rather than an empty
 * `$HOME`.
 */
const HOME_MARKER = 'monda-home '
const DATA_MARKER = 'monda-data '

/**
 * The one bootstrap command: it answers both questions in a single round trip,
 * then hands the rest of the channel to the relay's `--version`. A relay that is
 * missing, not executable or too old answers with no version line (and a
 * non-zero code for the first two), which is what says to install it.
 */
function probeCommand(target: Target): string {
  const given = target.relayPath?.trim()
  const binary = given && given.startsWith('/') ? quote(given) : REMOTE_RELAY
  return `printf '${HOME_MARKER}%s\\n' "$HOME"; printf '${DATA_MARKER}%s\\n' ${REMOTE_DATA_HOME}; exec ${binary} --version`
}

/** The protocol a locally run relay answers with, or null when it cannot say. */
function askVersion(binary: string): Promise<number | null> {
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const child = spawn(binary, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
    const finish = (version: number | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(version)
    }
    timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, 3000)
    child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.on('error', () => finish(null))
    child.on('close', () => {
      const match = /version (\d+)/.exec(output)
      finish(match ? Number(match[1]) : null)
    })
  })
}

let bundledVersion: number | null | undefined

/**
 * The protocol the relay binary *this app would upload* speaks — asked of the
 * binary itself rather than assumed from `RELAY_VERSION`, because the two can
 * disagree: the constant is compiled into main, the binary is a file that a
 * version bump has to rebuild (`npm run build:relay`) and a package has to carry.
 * Uploading one that answers an older number never comes up, so it is checked
 * here, before an ssh is spent and 4 MB are written to the host. Memoized: the
 * file does not change under a running app.
 *
 * Null means the binary would not answer at all — a platform that cannot execute
 * it, a broken build — and the bootstrap carries on, because the ssh probe below
 * reports that in the host's own words.
 */
export async function bundledRelayVersion(): Promise<number | null> {
  if (bundledVersion !== undefined) return bundledVersion
  const binary = relayBinaryPath()
  bundledVersion = existsSync(binary) ? await askVersion(binary) : null
  return bundledVersion
}

function markedValue(stdout: string, marker: string): string | null {
  for (const line of stdout.split('\n')) {
    if (line.startsWith(marker)) {
      const value = line.slice(marker.length).trim()
      return value === '' ? null : value
    }
  }
  return null
}

function homeFrom(stdout: string): string | null {
  return markedValue(stdout, HOME_MARKER)
}

/**
 * Refuse a relay binary this build cannot use, before it is launched or shipped.
 *
 * Asked of every target, local root included: a binary that answers another
 * protocol is the app's own fault and works nowhere, and it is cheaper to say so
 * than to launch it over pkexec, or upload it to a host and ask it again.
 */
export async function assertBundledRelay(): Promise<void> {
  if (!existsSync(relayBinaryPath())) {
    throw new Error('The relay binary is missing — run `npm run build:relay`')
  }
  const bundled = await bundledRelayVersion()
  if (bundled !== null && bundled !== RELAY_VERSION) {
    throw new PermanentRelayError(
      `This build speaks protocol ${RELAY_VERSION} but its relay is ${bundled} — rebuild it with \`npm run build:relay\``
    )
  }
}

export async function ensureRemoteRelay(
  target: Target,
  onProgress?: (progress: RelayProgress) => void
): Promise<void> {
  const binary = relayBinaryPath()
  await assertBundledRelay()

  onProgress?.({ phase: 'Checking the host’s relay…', value: 0.55 })
  const probe = await sshRun(target, probeCommand(target))
  const home = homeFrom(probe.stdout)
  if (home === null) {
    throw new Error(`Could not reach ${target.user}@${target.host}: ${sshReason(probe.stderr)}`)
  }
  const dataHome = markedValue(probe.stdout, DATA_MARKER) ?? `${home}/.local/share`

  if (probe.code === 0 && probe.stdout.includes(`version ${RELAY_VERSION}`)) return

  // The size is named because this is the one step that can take seconds on a
  // slow uplink, and "uploading" alone gives no sense of how much it is.
  const payload = readFileSync(binary)
  onProgress?.({
    phase: `Uploading the relay (${megabytes(payload.length)})…`,
    value: 0.7
  })
  const remotePath = remotePathFor(target, dataHome)
  const dir = remotePath.slice(0, remotePath.lastIndexOf('/'))
  const quotedPath = quote(remotePath)
  const upload = `mkdir -p ${quote(dir)} && cat > ${quotedPath}.tmp && chmod +x ${quotedPath}.tmp && mv ${quotedPath}.tmp ${quotedPath}`
  const result = await sshRun(target, upload, payload)
  if (result.code !== 0) {
    throw new Error(
      `Could not install the relay on ${target.user}@${target.host}: ${sshReason(result.stderr)}`
    )
  }
}

/** A byte count the connect log can read in one glance. */
function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
