import { spawn, type ChildProcess } from 'node:child_process'
import type { Target } from '@shared/target'

/**
 * A connection to one relay, speaking the length-prefixed protocol in
 * `relay/protocol.go`. The relay is launched by the registry with a command
 * line chosen for the target's kind; this class only owns the pipe, the frame
 * codec and the request table.
 *
 * Frames: a 9-byte header (u32 length, u8 type, u32 id) followed by the payload.
 * Control frames are JSON; blobs are raw bytes. See docs/design.md, "One
 * protocol, three transports".
 */

const FRAME_REQUEST = 0
const FRAME_RESPONSE = 1
const FRAME_BLOB = 2
const FRAME_EVENT = 3

const MAX_FRAME = 64 * 1024 * 1024

/** Operations whose answer carries a BLOB after its JSON response. */
const BLOB_RESPONSE_OPS = new Set(['fs:read', 'fs:readImage', 'fs:readChunk', 'pty:create', 'pty:attach'])
/** Operations whose request carries a BLOB after its JSON frame. */
const BLOB_REQUEST_OPS = new Set(['fs:write', 'fs:writeChunk', 'fs:unpackChunk'])

export interface RelayResponse {
  ok: boolean
  data?: unknown
  error?: { code: string; message: string }
  blob?: Buffer
}

interface Pending {
  expectBlob: boolean
  /** A stream's consumer: each BLOB frame belongs to it and the request stays open. */
  onBlob?: (chunk: Buffer) => void
  meta?: unknown
  resolve: (response: RelayResponse) => void
}

export type RelayEventHandler = (event: Record<string, unknown>) => void

export class RelayClient {
  readonly target: Target
  private readonly process: ChildProcess
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Map<string, Set<RelayEventHandler>>()
  private nextId = 1
  private buffer: Buffer = Buffer.alloc(0)
  private closed = false
  private writeQueue: Promise<void> = Promise.resolve()
  /** The tail of the child's stderr, kept only to say why a launch failed. */
  private stderrTail = ''
  /** How the child ended, kept for the same reason `stderrTail` is. */
  private exitStatus: number | null = null
  /** Whether the child could not even be spawned — a missing binary. */
  private unspawnable = false

  /** Called once when the connection ends, so the registry can forget it. */
  onClose: (() => void) | null = null

  constructor(target: Target, command: string, args: string[]) {
    this.target = target
    this.process = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    this.process.stdout?.on('data', (chunk: Buffer) => this.onData(chunk))
    this.process.stderr?.on('data', (chunk: Buffer) => {
      // The relay's diagnostics are not protocol bytes; dropping them keeps the
      // frame stream clean. The tail is kept for the registry: when a launch
      // fails, ssh's own words ("Permission denied", "Could not resolve
      // hostname") are the only explanation there is.
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4096)
    })
    // A process that exits for any reason — a bad host, a missing binary, an
    // ssh that refused — must fail the requests in flight *and* every request
    // after it, instead of leaving a pane waiting on an answer that cannot come.
    // `close` rather than `exit`: the last of stderr must be in hand before the
    // failure is reported, since that is what says what went wrong.
    this.process.on('close', (code) => {
      this.exitStatus = code
      this.die('The relay connection ended')
    })
    this.process.on('error', (error) => {
      this.unspawnable = true
      this.die(error.message)
    })
  }

  /** What the child wrote to stderr, which for ssh is why it could not go on. */
  get lastStderr(): string {
    return this.stderrTail
  }

  /**
   * How the child ended, which for `pkexec` is the whole answer: 126 is a dialog
   * the user dismissed, 127 an authorisation it could not obtain — or a program
   * it could not run. Null while it runs, and after a spawn failure, which says
   * the same thing before there is a status to report.
   */
  get exitCode(): number | null {
    return this.exitStatus
  }

  /** Whether the process could not be started at all — no `pkexec`, say. */
  get spawnFailed(): boolean {
    return this.unspawnable
  }

  onEvent(type: string, handler: RelayEventHandler): () => void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(handler)
    return () => set?.delete(handler)
  }

  request(op: string, args: Record<string, unknown>, blob?: Buffer): Promise<RelayResponse> {
    if (this.closed) {
      return Promise.resolve({ ok: false, error: { code: 'ECLOSED', message: 'relay is closed' } })
    }
    const id = this.nextId++
    const expectBlob = BLOB_RESPONSE_OPS.has(op)
    const promise = new Promise<RelayResponse>((resolve) => {
      this.pending.set(id, { expectBlob, resolve })
    })

    const send = async (): Promise<void> => {
      await this.writeFrame(FRAME_REQUEST, id, Buffer.from(JSON.stringify({ op, ...args })))
      if (BLOB_REQUEST_OPS.has(op)) {
        await this.writeFrame(FRAME_BLOB, id, blob ?? Buffer.alloc(0))
      }
    }
    this.writeQueue = this.writeQueue.then(send, send)
    return promise
  }

  /**
   * Ask for a stream. The BLOB frames that follow belong to `onBlob` and the
   * request stays open until the response that ends them arrives — a packed tree
   * is one request and many chunks, not one request per file.
   */
  requestStream(op: string, args: Record<string, unknown>, onBlob: (chunk: Buffer) => void): Promise<RelayResponse> {
    if (this.closed) {
      return Promise.resolve({ ok: false, error: { code: 'ECLOSED', message: 'relay is closed' } })
    }
    const id = this.nextId++
    const promise = new Promise<RelayResponse>((resolve) => {
      this.pending.set(id, { expectBlob: true, onBlob, resolve })
    })

    const send = async (): Promise<void> => {
      await this.writeFrame(FRAME_REQUEST, id, Buffer.from(JSON.stringify({ op, ...args })))
    }
    this.writeQueue = this.writeQueue.then(send, send)
    return promise
  }

  close(): void {
    this.process.kill()
    this.die('relay closed')
  }

  /** Whether the process has ended, so a caller can tell a live client from a corpse. */
  get isClosed(): boolean {
    return this.closed
  }

  private die(message: string): void {
    if (this.closed) return
    this.closed = true
    this.failAll(message)
    this.onClose?.()
  }

  private failAll(message: string): void {
    for (const [, pending] of this.pending) {
      pending.resolve({ ok: false, error: { code: 'ECLOSED', message } })
    }
    this.pending.clear()
  }

  private async writeFrame(type: number, id: number, payload: Buffer): Promise<void> {
    if (payload.length > MAX_FRAME) {
      throw new Error(`frame too large: ${payload.length}`)
    }
    const header = Buffer.alloc(9)
    header.writeUInt32BE(payload.length, 0)
    header[4] = type
    header.writeUInt32BE(id, 5)
    this.process.stdin?.write(header)
    this.process.stdin?.write(payload)
  }

  /**
   * Frames are length-prefixed, so a read can deliver a fragment of a frame or
   * several at once. The buffer holds the tail until the rest arrives.
   */
  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 9) {
      const length = this.buffer.readUInt32BE(0)
      if (length > MAX_FRAME) {
        this.failAll('frame too large from relay')
        this.close()
        return
      }
      if (this.buffer.length < 9 + length) return
      const type = this.buffer[4]!
      const id = this.buffer.readUInt32BE(5)
      const payload = this.buffer.subarray(9, 9 + length)
      this.buffer = this.buffer.subarray(9 + length)
      this.handleFrame(type, id, payload)
    }
  }

  private handleFrame(type: number, id: number, payload: Buffer): void {
    if (type === FRAME_EVENT) {
      try {
        const event = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
        const eventType = typeof event.type === 'string' ? event.type : ''
        for (const handler of this.listeners.get(eventType) ?? []) handler(event)
      } catch {
        // A malformed event is dropped rather than taking the connection down.
      }
      return
    }

    const pending = this.pending.get(id)
    if (!pending) return

    if (type === FRAME_BLOB) {
      if (pending.onBlob) {
        // A stream: the request stays open for the chunks still to come.
        pending.onBlob(Buffer.from(payload))
        return
      }
      this.pending.delete(id)
      pending.resolve({ ok: true, data: pending.meta, blob: Buffer.from(payload) })
      return
    }

    if (type !== FRAME_RESPONSE) return

    let response: RelayResponse
    try {
      response = JSON.parse(payload.toString('utf8')) as RelayResponse
    } catch {
      this.pending.delete(id)
      pending.resolve({ ok: false, error: { code: 'EPROTO', message: 'invalid response' } })
      return
    }

    if (response.ok && pending.expectBlob && !pending.onBlob) {
      // The BLOB for this id follows; keep the request open until it arrives.
      pending.meta = response.data
      return
    }

    this.pending.delete(id)
    pending.resolve(response)
  }
}
