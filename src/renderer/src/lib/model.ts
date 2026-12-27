import type { ModelBlueprint, SerializedScene } from './modelBlueprint'
import ModelParseWorker from '@renderer/lib/modelParse.worker?worker'
import type { Result } from '@shared/types'
import type { ModelFormat } from '@shared/types'
import type { TargetApi } from '@renderer/lib/targetApi'

export type { ModelBlueprint }

/**
 * Model parsing and loading.
 *
 * The parse itself runs in a Web Worker (see `modelParse.worker.ts`): all three.js
 * loaders parse synchronously for most formats, and a large STL or GLB parsed on
 * the renderer's main thread is enough of a stall to hold up the next cursor
 * keystroke. The worker returns a transferable blueprint; instantiating a
 * viewer from it is only object wrapping.
 *
 * A parsed blueprint is cached by the file's identity (path, size and mtime,
 * scoped to its target) and an in-flight read is shared between callers — the
 * footer and the display can ask for the same model at once. A caller's signal
 * cancels its interest; when no caller is left the worker job is aborted and a
 * CAD conversion in main is killed, so a cursor passing over a folder of
 * models does not leave a pile of stale work behind it.
 */

type WorkerParseResponse = {
  id: number
  ok: boolean
  scene?: SerializedScene
  error?: string
}

interface ParseJob {
  id: number
  format: ModelFormat
  bytes: Uint8Array
  signal?: AbortSignal
  onAbort?: () => void
  settled: boolean
  resolve: (blueprint: ModelBlueprint) => void
  reject: (error: unknown) => void
  slot: WorkerSlot | null
}

interface WorkerSlot {
  worker: Worker
  job: ParseJob | null
}

/** Two workers let a visible model parse while another finishes, without a crowd. */
const PARSE_WORKERS = 2

const slots: WorkerSlot[] = []
const queue: ParseJob[] = []
let nextParseId = 1

function abortError(): Error {
  const error = new Error('The model read was cancelled')
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function byteLengthOf(scene: SerializedScene): number {
  let total = 0
  for (const buffer of scene.buffers) total += buffer.byteLength
  for (const image of scene.images) total += Math.max(1, image.width * image.height * 4)
  return total
}

function settleParseJob(job: ParseJob): void {
  if (job.onAbort && job.signal) job.signal.removeEventListener('abort', job.onAbort)
  job.onAbort = undefined
}

function discardSlot(slot: WorkerSlot): void {
  slot.worker.onmessage = null
  slot.worker.onerror = null
  slot.worker.terminate()
  const index = slots.indexOf(slot)
  if (index >= 0) slots.splice(index, 1)
}

function createSlot(): WorkerSlot {
  const worker = new ModelParseWorker()
  const slot: WorkerSlot = { worker, job: null }

  worker.onmessage = (event: MessageEvent<WorkerParseResponse>) => {
    const job = slot.job
    if (!job || job.settled || job.id !== event.data.id) return
    job.settled = true
    settleParseJob(job)
    slot.job = null
    const response = event.data
    if (response.ok && response.scene) {
      job.resolve({
        ...response.scene,
        byteLength: byteLengthOf(response.scene)
      })
    } else {
      job.reject(new Error(response.error ?? 'Could not parse the model'))
    }
    dispatch()
  }

  worker.onerror = (event) => {
    const job = slot.job
    if (job && !job.settled) {
      job.settled = true
      settleParseJob(job)
      slot.job = null
      job.reject(new Error(event.message || 'Could not parse the model'))
    }
    discardSlot(slot)
    dispatch()
  }

  slots.push(slot)
  return slot
}

function assignSlot(slot: WorkerSlot, job: ParseJob): void {
  slot.job = job
  job.slot = slot
  const buffer = job.bytes.buffer as ArrayBuffer
  try {
    slot.worker.postMessage(
      {
        id: job.id,
        format: job.format,
        buffer,
        byteOffset: job.bytes.byteOffset,
        byteLength: job.bytes.byteLength
      },
      [buffer]
    )
  } catch (error) {
    job.settled = true
    settleParseJob(job)
    slot.job = null
    job.reject(error instanceof Error ? error : new Error('Could not send the model to the parser'))
    dispatch()
  }
}

function dispatch(): void {
  while (queue.length > 0) {
    const job = queue.shift()!
    if (job.settled) continue
    const idle = slots.find((slot) => slot.job === null)
    if (idle) {
      assignSlot(idle, job)
      continue
    }
    if (slots.length < PARSE_WORKERS) {
      assignSlot(createSlot(), job)
      continue
    }
    queue.unshift(job)
    break
  }
}

function cancelParseJob(job: ParseJob): void {
  if (job.settled) return
  job.settled = true
  settleParseJob(job)
  if (job.slot) {
    const slot = job.slot
    job.slot = null
    if (slot.job === job) slot.job = null
    discardSlot(slot)
  } else {
    const index = queue.indexOf(job)
    if (index >= 0) queue.splice(index, 1)
  }
  job.reject(abortError())
  dispatch()
}

/**
 * Parse one model file off the UI thread. The bytes' buffer is transferred to
 * the worker, so the caller's `Uint8Array` is detached afterwards; the result
 * is a blueprint the viewer can instantiate cheaply.
 */
function parseModelData(
  format: ModelFormat,
  bytes: Uint8Array,
  signal?: AbortSignal
): Promise<ModelBlueprint> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const job: ParseJob = {
      id: nextParseId++,
      format,
      bytes,
      signal,
      settled: false,
      resolve,
      reject,
      slot: null
    }
    if (signal) {
      const onAbort = (): void => cancelParseJob(job)
      job.onAbort = onAbort
      signal.addEventListener('abort', onAbort, { once: true })
    }
    queue.push(job)
    dispatch()
  })
}

// --- The blueprint cache and shared loads ----------------------------------

/** Bound on what parsed blueprints may hold in the renderer. */
const BLUEPRINT_CACHE_MAX_BYTES = 128 * 1024 * 1024

const blueprintCache = new Map<string, ModelBlueprint>()
let cachedBytes = 0

function readBlueprintCache(key: string): ModelBlueprint | null {
  const hit = blueprintCache.get(key)
  if (!hit) return null
  blueprintCache.delete(key)
  blueprintCache.set(key, hit)
  return hit
}

function writeBlueprintCache(key: string, blueprint: ModelBlueprint): void {
  if (blueprint.byteLength > BLUEPRINT_CACHE_MAX_BYTES) return
  const previous = blueprintCache.get(key)
  if (previous) {
    cachedBytes -= previous.byteLength
    blueprintCache.delete(key)
  }
  blueprintCache.set(key, blueprint)
  cachedBytes += blueprint.byteLength
  while (cachedBytes > BLUEPRINT_CACHE_MAX_BYTES && blueprintCache.size > 1) {
    const oldest = blueprintCache.keys().next()
    if (oldest.done) break
    const evicted = blueprintCache.get(oldest.value)
    blueprintCache.delete(oldest.value)
    if (evicted) cachedBytes -= evicted.byteLength
  }
}

function aborted(): Result<never> {
  return { ok: false, error: { code: 'EABORTED', message: 'The model read was cancelled' } }
}

interface BlueprintWaiter {
  signal?: AbortSignal
  onAbort?: () => void
  resolve: (result: Result<ModelBlueprint>) => void
}

interface BlueprintJob {
  key: string
  waiters: Set<BlueprintWaiter>
  done: boolean
  cancel: () => void
}

const blueprintJobs = new Map<string, BlueprintJob>()
let modelRequestSeq = 0

function releaseWaiter(job: BlueprintJob, waiter: BlueprintWaiter): void {
  if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener('abort', waiter.onAbort)
  waiter.onAbort = undefined
  job.waiters.delete(waiter)
}

/**
 * One model's blueprint, shared by key: a cache hit is synchronous, an in-flight
 * read is joined rather than duplicated, and cancelling the last interested
 * caller aborts both the IPC read (including a FreeCAD conversion in main) and
 * the worker parse.
 */
export function loadModelBlueprint(
  api: TargetApi,
  path: string,
  key: string,
  signal?: AbortSignal
): Promise<Result<ModelBlueprint>> {
  if (signal?.aborted) return Promise.resolve(aborted())

  const scopedKey = `${api.target.id}\u0000${key}`
  const cached = readBlueprintCache(scopedKey)
  if (cached) return Promise.resolve({ ok: true, data: cached })

  let job = blueprintJobs.get(scopedKey)
  if (!job) {
    const abort = new AbortController()
    const requestId = `model-${Date.now()}-${modelRequestSeq++}`
    let requestLive = true

    job = {
      key: scopedKey,
      waiters: new Set(),
      done: false,
      cancel: () => {
        abort.abort()
        if (requestLive) {
          requestLive = false
          void api.fs.cancelModelRead(requestId).catch(() => {})
        }
      }
    }
    const created = job
    blueprintJobs.set(scopedKey, created)

    const run = async (): Promise<Result<ModelBlueprint>> => {
      try {
        const result = await api.fs.readModel(path, requestId)
        if (abort.signal.aborted) return aborted()
        if (!result.ok) return { ok: false, error: result.error }
        try {
          const blueprint = await parseModelData(result.data.format, result.data.bytes, abort.signal)
          if (abort.signal.aborted) return aborted()
          writeBlueprintCache(scopedKey, blueprint)
          return { ok: true, data: blueprint }
        } catch (error) {
          if (abort.signal.aborted || isAbortError(error)) return aborted()
          return {
            ok: false,
            error: {
              code: 'EPARSE',
              message: error instanceof Error ? error.message : 'Could not parse the model'
            }
          }
        }
      } catch (error) {
        if (abort.signal.aborted || isAbortError(error)) return aborted()
        return {
          ok: false,
          error: {
            code: 'EREAD',
            message: error instanceof Error ? error.message : 'Could not read the model'
          }
        }
      } finally {
        created.done = true
        if (blueprintJobs.get(scopedKey) === created) blueprintJobs.delete(scopedKey)
      }
    }

    void run().then((result) => {
      const waiters = [...created.waiters]
      created.waiters.clear()
      for (const waiter of waiters) {
        releaseWaiter(created, waiter)
        waiter.resolve(result)
      }
    })
  }

  return new Promise<Result<ModelBlueprint>>((resolve) => {
    const current = job!
    const waiter: BlueprintWaiter = { signal, resolve }
    if (signal) {
      const onAbort = (): void => {
        if (current.done || !current.waiters.has(waiter)) return
        releaseWaiter(current, waiter)
        if (current.waiters.size === 0) {
          current.cancel()
          if (blueprintJobs.get(scopedKey) === current) blueprintJobs.delete(scopedKey)
        }
        resolve(aborted())
      }
      waiter.onAbort = onAbort
      signal.addEventListener('abort', onAbort, { once: true })
    }
    current.waiters.add(waiter)
  })
}

/** A cache key for a model: the file's content identity (the host is added by the loader). */
export function modelKeyFor(target: { path: string; size: number; mtimeMs: number }): string {
  return `${target.path}\u0000${target.size}:${target.mtimeMs}`
}
