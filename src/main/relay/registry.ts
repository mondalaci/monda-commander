import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { app } from 'electron'
import { RelayClient } from './client'
import { TargetConnection } from './connection'
import { assertBundledRelay, ensureRemoteRelay, sshFailureReason } from './deploy'
import { PermanentRelayError, UserDecisionError } from './errors'
import { relayBinaryPath, RELAY_VERSION } from './paths'
import { closeSharedConnection, sshArgs } from './ssh'
import { HAS_RELAY } from '../platform'
import type { RelayProgress } from '@shared/api'
import { LOCAL_TARGET_ID, ROOT_TARGET_ID, type Target } from '@shared/target'

/**
 * The targets a workspace can run on, and the connections behind the non-local
 * ones. Local runs in main and needs no relay; root and ssh run the same Go
 * relay, launched differently. See docs/design.md, "One protocol, three
 * transports".
 *
 * A non-local target is a `TargetConnection`: it owns the relay behind the
 * target, keeps it up across a dropped channel, and re-attaches the shells when
 * it comes back. A connection is created on first use and kept for the app's
 * life.
 */

export type RelayEventSink = (targetId: string, event: Record<string, unknown>) => void

/**
 * What a build with no relay answers when asked to reach another machine. The
 * relay is a Go program of the machine it runs on, and only the Linux build
 * carries one a Linux host can run (see docs/platforms.md).
 */
const NO_RELAY_REASON =
  'This build has no relay, so it cannot reach another machine. Hosts are reachable from the Linux build.'


export class TargetRegistry {
  private readonly targets = new Map<string, Target>()
  private readonly connections = new Map<string, TargetConnection>()
  private sink: RelayEventSink | null = null
  private writeQueue: Promise<void> = Promise.resolve()

  async init(): Promise<void> {
    const user = os.userInfo().username
    this.targets.set(LOCAL_TARGET_ID, {
      id: LOCAL_TARGET_ID,
      kind: 'local',
      user,
      host: 'localhost'
    })
    // The root target is this machine's relay run as another user, and the
    // launch is `pkexec` — a Linux launcher with no counterpart elsewhere. Where
    // there is no relay there is no privileged pane either, and the host picker
    // is not offered one it cannot open.
    if (HAS_RELAY) {
      this.targets.set(ROOT_TARGET_ID, {
        id: ROOT_TARGET_ID,
        kind: 'root',
        user: 'root',
        host: 'localhost'
      })
    }

    const saved = await this.readSaved()
    for (const target of saved) this.targets.set(target.id, target)
  }

  setEventSink(sink: RelayEventSink): void {
    this.sink = sink
  }

  list(): Target[] {
    // Local first, then root, then saved remotes in the order they were added.
    const order: Target[] = []
    const local = this.targets.get(LOCAL_TARGET_ID)
    const root = this.targets.get(ROOT_TARGET_ID)
    if (local) order.push(local)
    if (root) order.push(root)
    for (const [id, target] of this.targets) {
      if (id === LOCAL_TARGET_ID || id === ROOT_TARGET_ID) continue
      order.push(target)
    }
    return order
  }

  get(id: string): Target | undefined {
    return this.targets.get(id)
  }

  async add(
    input: { user: string; host: string; port?: number; relayPath?: string },
    onProgress?: (progress: RelayProgress) => void
  ): Promise<Target> {
    // A remote target is reached by uploading this build's relay to it, and the
    // relay is compiled per platform: only the Linux build has one that a Linux
    // host can run. Refused here rather than at the first listing, so the host a
    // user typed is never remembered as one that works.
    if (!HAS_RELAY) throw new Error(NO_RELAY_REASON)

    const user = input.user.trim()
    const host = input.host.trim()
    if (!user || !host) throw new Error('A remote target needs a user and a host')
    const port = input.port && input.port > 0 ? input.port : undefined
    const id = `ssh-${user}-${host}${port ? `-${port}` : ''}`.replaceAll(/[^a-zA-Z0-9@._-]/g, '_')
    const existing = this.targets.get(id)
    if (existing) return existing

    const target: Target = {
      id,
      kind: 'ssh',
      user,
      host,
      ...(port ? { port } : {}),
      ...(input.relayPath?.trim() ? { relayPath: input.relayPath.trim() } : {})
    }

    // Reach it before it is remembered: the launch verifies the host's relay
    // (installing it if it is not there, and asking `hello` so a host that
    // answers ssh but not the protocol is a failure too). A target that cannot
    // be reached is never saved, and the reason is what the caller shows — a typo
    // does not become a permanent entry.
    const client = await this.launch(target, onProgress)

    // The connection adopts the client that was just verified rather than
    // dialling the host a second time.
    this.connectionFor(target).seed(client)
    this.targets.set(id, target)
    await this.persist()
    return target
  }

  async remove(id: string): Promise<void> {
    const target = this.targets.get(id)
    if (!target || target.kind === 'local' || target.kind === 'root') return
    this.connections.get(id)?.close()
    this.connections.delete(id)
    this.targets.delete(id)
    // Nothing else will use the host now, so its shared ssh connection goes too
    // rather than sitting authenticated until its persistence runs out.
    closeSharedConnection(target)
    await this.persist()
  }

  /**
   * Ask a target's relay something, reconnecting first if the channel has
   * dropped. Local is refused here because it has no relay — its operations go
   * through main's own bridge — so the caller reports that rather than a dead
   * pipe. Routing every request through the connection is what lets it track the
   * ptys it must re-attach and the offsets their output resumes from.
   */
  async request(
    id: string,
    op: string,
    args: Record<string, unknown>,
    blob?: Buffer
  ): Promise<{
    ok: boolean
    data?: unknown
    error?: { code: string; message: string }
    blob?: Buffer
  }> {
    const target = this.targets.get(id)
    if (!target) throw new Error(`Unknown target ${id}`)
    if (target.kind === 'local') {
      return {
        ok: false,
        error: { code: 'ELOCAL', message: 'The local target runs in main and has no relay' }
      }
    }
    return this.connectionFor(target).request(op, args, blob)
  }

  /**
   * Ask a target's relay for a stream. The chunks are handed to `onChunk` as
   * they arrive and the promise answers with the response that ends the stream.
   */
  async requestStream(
    id: string,
    op: string,
    args: Record<string, unknown>,
    onChunk: (chunk: Buffer) => void
  ): Promise<{
    ok: boolean
    data?: unknown
    error?: { code: string; message: string }
  }> {
    const target = this.targets.get(id)
    if (!target) throw new Error(`Unknown target ${id}`)
    if (target.kind === 'local') {
      return {
        ok: false,
        error: { code: 'ELOCAL', message: 'The local target runs in main and has no relay' }
      }
    }
    return this.connectionFor(target).requestStream(op, args, onChunk)
  }

  closeAll(): void {
    for (const connection of this.connections.values()) connection.close()
    this.connections.clear()
  }

  /**
   * Let a target that stopped for the user's answer try again. The privileged
   * relay's authorisation is the one thing that needs this: the connection
   * refuses to launch until the user asks, so this is the asking.
   */
  retry(id: string): void {
    this.connections.get(id)?.retry()
  }

  /** The connection for a target, created once and kept for the app's life. */
  private connectionFor(target: Target): TargetConnection {
    const existing = this.connections.get(target.id)
    if (existing) return existing
    const connection = new TargetConnection(
      target,
      (onProgress) => this.launch(target, onProgress),
      {
        onEvent: (event) => this.forward(target.id, event),
        onState: (state, message) =>
          this.forward(target.id, {
            type: 'target:status',
            state,
            ...(message ? { message } : {})
          })
      }
    )
    this.connections.set(target.id, connection)
    return connection
  }

  /**
   * Launch the relay behind a target, verified before it is handed out.
   *
   * A remote daemon reports its own protocol version in its `hello` answer, so
   * the common case costs no bootstrap ssh at all: the connection is opened and
   * asked, and a daemon that is current is ready one round trip after the
   * handshake. `--connect` is a plain proxy to that daemon rather than the relay
   * itself, so even a stale one may be launched safely — the daemon answers, and
   * its answer is what says whether anything has to be installed. Everything else
   * (a missing binary, a daemon that is down or another version) takes the
   * bootstrap path, which names the host's own failure or installs the relay, and
   * then dials once more.
   *
   * A failure is thrown rather than hidden: the connection re-dials with a
   * backoff, and the caller's first attempt is turned into the error the pane
   * shows, so an unreachable host is a message and not an empty panel.
   */
  private async launch(
    target: Target,
    onProgress?: (progress: RelayProgress) => void
  ): Promise<RelayClient> {
    // A saved ssh target can still be in `targets.json` on a machine that cannot
    // run one; a permanent failure says so once instead of re-dialling a host
    // this build has no binary for.
    if (!HAS_RELAY) throw new PermanentRelayError(NO_RELAY_REASON)

    const report =
      onProgress ??
      ((progress: RelayProgress) =>
        this.forward(target.id, {
          type: 'target:progress',
          phase: progress.phase,
          value: progress.value
        }))

    if (target.kind === 'root') {
      // Root runs this machine's binary over pkexec, so the same check applies:
      // a relay of another protocol is no good here either. Asking `hello` before
      // the client is handed out is also what makes a refused authorisation a
      // failed launch rather than a connection that announces itself up and then
      // dies, which is the difference between one dialog and one per second.
      await assertBundledRelay()
      report({ phase: 'Starting the privileged relay…', value: 0.8 })
      const client = this.dial(target)
      if (await this.isCurrent(client)) return client

      const reason = privilegedFailureReason(client)
      client.close()
      // Nothing the app can do about this one on its own: a launch that `pkexec`
      // refused needs the person at the keyboard, and re-launching is what would
      // put the password dialog back up (see `UserDecisionError`). So the
      // connection holds it until the user asks again.
      throw new UserDecisionError(reason)
    }

    // One step per real operation, because the pane shows them as a log rather
    // than only the last one as a label: the ssh channel and the daemon's own
    // `hello` are one wait, and each thing done after them is named when it
    // starts.
    report({ phase: `Opening an ssh channel to ${target.user}@${target.host}…`, value: 0.45 })
    const client = this.dial(target)
    if (await this.isCurrent(client)) return client

    // The ssh itself can be what failed — a refused key, a host that does not
    // resolve, a timeout. Asking the host again would only spend another
    // ConnectTimeout to learn the same thing, so that answer is the error. A
    // relay that is merely missing leaves ssh's own stderr saying so, which is
    // not a connection failure and is what the bootstrap is for.
    const failure = sshFailureReason(client.lastStderr)
    client.close()
    if (failure !== null) {
      throw new Error(`Could not reach ${target.user}@${target.host}: ${failure}`)
    }

    await ensureRemoteRelay(target, report)
    report({ phase: 'Starting the relay…', value: 0.85 })
    const retried = this.dial(target)
    report({ phase: 'Checking the relay’s version…', value: 0.95 })
    if (!(await this.isCurrent(retried))) {
      retried.close()
      // The relay was just installed from this app's own binary and still does
      // not speak this protocol. Asking again would only repeat the install.
      throw new PermanentRelayError(
        `The relay on ${target.user}@${target.host} is not speaking protocol ${RELAY_VERSION} after it was installed`
      )
    }
    return retried
  }

  /** Spawn the relay's channel for a target, whichever kind it is. */
  private dial(target: Target): RelayClient {
    const { command, args } = this.launchFor(target)
    return new RelayClient(target, command, args)
  }

  /**
   * Whether the relay behind a client is the one this app speaks to. This is the
   * protocol version check — the same number the bootstrap compares with
   * `--version`, asked of the daemon that would actually serve the requests
   * instead of of the file on disk.
   */
  private async isCurrent(client: RelayClient): Promise<boolean> {
    const hello = await client.request('hello', {})
    if (!hello.ok) return false
    const info = (hello.data ?? {}) as { version?: number }
    return info.version === RELAY_VERSION
  }

  private forward(targetId: string, event: Record<string, unknown>): void {
    this.sink?.(targetId, event)
  }

  private launchFor(target: Target): { command: string; args: string[] } {
    if (target.kind === 'root') {
      // Root stays a plain in-process relay: a persistent root daemon would be
      // an always-on privileged server, which the session-scoped launch avoids.
      return { command: 'pkexec', args: [relayBinaryPath(), '--stdio'] }
    }
    // The same path deploy.ts put the binary at: an absolute `relayPath` if one
    // was given, otherwise the per-user install the deploy wrote. Never a bare
    // `monda-relay`, which would only exist if the user installed it by hand.
    const remoteRelay =
      target.relayPath && target.relayPath.startsWith('/')
        ? target.relayPath
        : '"${XDG_DATA_HOME:-$HOME/.local/share}/monda/monda-relay"'
    // `--connect` reaches the persistent daemon on the host (starting it if it
    // is not up) rather than being the relay itself, which is what lets a
    // dropped channel be redialled without taking the sessions with it.
    return { command: 'ssh', args: sshArgs(target, `${remoteRelay} --connect`) }
  }

  private savedFile(): string {
    return path.join(app.getPath('userData'), 'targets.json')
  }

  private async readSaved(): Promise<Target[]> {
    try {
      const text = await fs.readFile(this.savedFile(), 'utf8')
      const parsed = JSON.parse(text) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed.filter((entry): entry is Target => {
        if (typeof entry !== 'object' || entry === null) return false
        const value = entry as Partial<Target>
        return (
          typeof value.id === 'string' &&
          value.kind === 'ssh' &&
          typeof value.user === 'string' &&
          typeof value.host === 'string'
        )
      })
    } catch {
      return []
    }
  }

  /** Writes are serialized so two quick adds cannot interleave and lose one. */
  private persist(): Promise<void> {
    const write = async (): Promise<void> => {
      const saved = this.list().filter((target) => target.kind === 'ssh')
      await fs.mkdir(path.dirname(this.savedFile()), { recursive: true })
      await fs.writeFile(this.savedFile(), JSON.stringify(saved, null, 2), 'utf8')
    }
    this.writeQueue = this.writeQueue.then(write, write)
    return this.writeQueue
  }
}

export const targetRegistry = new TargetRegistry()

/**
 * Why a privileged relay did not come up, in the user's words. `pkexec` answers a
 * dialog the user dismissed with 126, and an authorisation polkit could not
 * obtain — a password it gave up on, or none it could ask for — with 127. Both
 * are the same answer from the app's side: access was not granted, and only the
 * person at the keyboard can change that. A program it could not run ends 127
 * too, which for a binary the app ships itself is a build problem rather than a
 * password one, and `pkexec`'s own stderr is the only thing that tells them apart.
 */
function privilegedFailureReason(client: RelayClient): string {
  if (client.spawnFailed) return 'pkexec could not be run, so the relay cannot start as root'
  if (client.exitCode === 126 || client.exitCode === 127) {
    return 'Root access was not granted — press Ctrl+R to ask for it again'
  }
  const stderr = client.lastStderr.trim()
  if (stderr !== '') return stderr
  // Still running and silent: it answered `hello`, just not with this build's
  // protocol. `assertBundledRelay` makes that the app's own fault.
  if (!client.isClosed) {
    return `The privileged relay is not speaking protocol ${RELAY_VERSION}`
  }
  return 'The privileged relay did not start'
}
