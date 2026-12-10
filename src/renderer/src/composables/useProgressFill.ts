import { onBeforeUnmount, watch, type Ref } from 'vue'
import { animationsEnabled } from '@renderer/composables/useAppearance'

/** One real progress report: bytes done, the total, and what the transfer is. */
export interface ProgressReport {
  loaded: number
  total: number
  /** A new key (another file, another copy) starts the fill over. */
  key: string
}

/**
 * A byte bar that keeps moving between progress reports.
 *
 * Progress arrives when a frame or a chunk has been read; the bytes still inside
 * it are not known here, and making the network unit small enough to see would
 * buy round trips or frame overhead. So the fill creeps toward the last report at
 * the rate the transfer has shown, held to a short lead past it, and never claims
 * the end before the bytes are there. The value is written to `host` as a CSS
 * custom property every frame rather than through a reactive ref, so a smooth bar
 * never re-renders the view around it.
 */
export function useProgressFill(
  progress: () => ProgressReport | null,
  host: Ref<HTMLElement | null>,
  property: string
): void {
  let value = 0
  let frame = 0
  let lastLoaded = 0
  let lastTime = 0
  let rate = 0
  let key: string | null = null

  function paint(): void {
    host.value?.style.setProperty(property, String(value))
  }

  function reset(report: ProgressReport, now: number): void {
    key = report.key
    value = 0
    lastLoaded = report.loaded
    lastTime = now
    rate = 0
  }

  function step(now: number): void {
    const report = progress()
    if (report === null) {
      frame = 0
      return
    }
    if (report.key !== key || report.loaded < lastLoaded) reset(report, now)

    const done = report.total > 0 && report.loaded >= report.total
    if (done) {
      value = 1
      paint()
      frame = 0
      return
    }
    const real = report.total > 0 ? Math.min(1, report.loaded / report.total) : 0
    // With the animations off the bar is a reading of the last report rather
    // than a walk toward the next one: it steps when there is news.
    if (!animationsEnabled.value) {
      value = real
      paint()
      frame = 0
      return
    }
    // The report is the floor; the lead covers the bytes still in flight. It is
    // held to a few per cent of the job so a fast link cannot run far ahead.
    const lead = Math.min(rate * 0.35, report.total * 0.03)
    const ceiling = report.total > 0 ? Math.min(1, (report.loaded + lead) / report.total) : 0
    value = Math.max(real, Math.min(0.995, value + (ceiling - value) * 0.08))
    paint()
    frame = requestAnimationFrame(step)
  }

  function start(): void {
    if (frame === 0) frame = requestAnimationFrame(step)
  }

  function stop(): void {
    if (frame !== 0) cancelAnimationFrame(frame)
    frame = 0
    value = 0
    key = null
    lastLoaded = 0
    lastTime = 0
    rate = 0
    paint()
  }

  watch(
    progress,
    (report) => {
      if (report === null) {
        stop()
        return
      }
      const now = performance.now()
      if (report.key !== key || report.loaded < lastLoaded) {
        reset(report, now)
      } else {
        const moved = report.loaded - lastLoaded
        const elapsed = now - lastTime
        if (moved > 0 && elapsed > 0) rate = moved / elapsed
        lastLoaded = report.loaded
        lastTime = now
      }
      start()
    },
    { immediate: true }
  )

  onBeforeUnmount(stop)
}
