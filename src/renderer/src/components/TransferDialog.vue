<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatDuration, formatSize } from '@renderer/lib/format'
import { useProgressFill } from '@renderer/composables/useProgressFill'
import {
  transferPhrase,
  type TransferFileRow,
  type TransferTask
} from '@renderer/composables/useTransfers'
import {
  ghostStyle,
  ghostStyleNotice
} from '@renderer/composables/useTransferStyles'
import {
  TRANSFER_BACKGROUND_LABEL,
  TRANSFER_CLOSE_LABEL,
  TRANSFER_MEASURE_LABEL
} from '@shared/transfer'

const props = defineProps<{ task: TransferTask }>()

const emit = defineEmits<{
  (event: 'background'): void
  (event: 'stop'): void
  (event: 'dismiss'): void
}>()

const card = ref<HTMLElement | null>(null)
const footer = ref<HTMLElement | null>(null)

// The dialog holds the keyboard while it is up, so the app's own keys do not
// leak past it to the panes. Focus lands on the card rather than a button, so a
// stray Enter does not fire Background or Cancel unbidden.
onMounted(() => card.value?.focus())

// Left/Right (and Up/Down) reach the buttons from the card, wrapping, so the
// dialog is usable without the pointer.
function moveFocus(delta: number): void {
  const buttons = Array.from(footer.value?.querySelectorAll<HTMLButtonElement>('button') ?? [])
  if (buttons.length === 0) return
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
  const from = current < 0 ? 0 : current
  buttons[(from + delta + buttons.length) % buttons.length]?.focus()
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    event.preventDefault()
    moveFocus(-1)
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault()
    moveFocus(1)
  }
}

const isMove = computed(() => props.task.mode === 'move')
const isDelete = computed(() => props.task.mode === 'delete')
const isExtract = computed(() => props.task.mode === 'extract')
const isCompress = computed(() => props.task.mode === 'compress')
const phrase = computed(() => transferPhrase(props.task))

/**
 * The dialog's two steps: the walk that weighs the job, then the work itself. The
 * step is read from the task rather than from a timer — a known total means the
 * weighing is over — so an error during measuring leaves the first step current.
 */
const step = computed(() => (props.task.totalFiles > 0 || props.task.total > 0 ? 2 : 1))

/** The second step's own word, since the dialog serves copy, move, extract, compress and delete. */
const stageVerb = computed(() => {
  switch (props.task.mode) {
    case 'move':
      return 'Move'
    case 'delete':
      return 'Delete'
    case 'extract':
      return 'Extract'
    case 'compress':
      return 'Compress'
    default:
      return 'Copy'
  }
})

/**
 * The highlight hugs the active chip: measured from the chip itself rather than a
 * fixed width, because the two labels differ ("Measure" against "Compress") and the
 * pill has to resize as it travels. Its left, width and colour are transitioned, so
 * the move is one animation.
 */
const measureChip = ref<HTMLElement | null>(null)
const stageChip = ref<HTMLElement | null>(null)
const pillGeom = ref({ left: 0, width: 0 })

function placePill(): void {
  const chip = step.value === 1 ? measureChip.value : stageChip.value
  if (!chip) return
  pillGeom.value = { left: chip.offsetLeft, width: chip.offsetWidth }
}

watch(step, async () => {
  await nextTick()
  placePill()
})

/** A stop that has been asked for but not yet confirmed by main. */
const cancelling = computed(() => props.task.status === 'running' && props.task.stopRequested)

/** The line under the title: the state the job ended in, or why it failed. */
const detail = computed(() => {
  const task = props.task
  if (task.status === 'error') return task.error ?? 'The transfer failed'
  if (task.status === 'done' || task.status === 'cancelled') {
    // A delete has no destination, so it lands on the folder it emptied.
    return task.resolvedDestination || task.destination || task.source
  }
  return ''
})

const fraction = computed(() => {
  const { copied, total } = props.task
  return total > 0 ? Math.min(1, copied / total) : 0
})

/** Unknown total — the transfer is still being weighed, or one that never says. */
const indeterminate = computed(() => props.task.status === 'running' && props.task.total === 0)

/**
 * Before the source has been weighed there is no total to show: the job is a walk
 * with no count yet, so the bar says `Measuring…` in its own place rather than
 * drawing a Total of zero.
 */
const measuring = computed(
  () => props.task.status === 'running' && props.task.total === 0 && props.task.totalFiles === 0
)

const percent = computed(() => Math.floor(fraction.value * 100))

/**
 * The log of individual files, the container under the Total bar. It is left out
 * when the job is one file — there its row would be the Total bar twice — and for
 * a delete, where each unlink is a single step and a bar per entry would say
 * nothing. Everything else appends a row as a file starts, so the container shows
 * the stream the job is really made of, which a stream of `current` names alone
 * could not.
 */
const showFileRows = computed(() => props.task.mode !== 'delete' && props.task.totalFiles > 1)

/** The total fill, left creeping between reports by the progress composable. */
const totalProgress = computed(() =>
  props.task.total > 0
    ? { loaded: props.task.copied, total: props.task.total, key: props.task.id }
    : null
)
useProgressFill(() => totalProgress.value, card, '--transfer-total')

/**
 * The whole job's two readings — how many of the files are done, and how many
 * bytes of the whole — kept apart so the Total bar can put them at its two ends:
 * a run of small files reads as progress on the left, the weight of the job on
 * the right, and neither runs into the other in one long line.
 */
const fileCountText = computed(() => {
  const task = props.task
  return task.totalFiles > 1
    ? `${task.files.toLocaleString()} of ${task.totalFiles.toLocaleString()} files`
    : ''
})

const byteText = computed(() => {
  const task = props.task
  if (task.total > 0) return `${formatSize(task.copied)} of ${formatSize(task.total)}`
  return task.copied > 0 ? formatSize(task.copied) : ''
})

/** The same two in one line, for the bar's hover text. */
const summary = computed(() => [fileCountText.value, byteText.value].filter(Boolean).join(' · '))

/**
 * The newest measuring row, ringed as the head of the found stream — the same
 * moving marker the copy log gives its file in flight.
 */
const lastMeasureRowKey = computed(
  () => props.task.measureRows[props.task.measureRows.length - 1]?.key ?? 0
)

/** The measuring log follows its newest row unless the pointer scrolled it away. */
const measureLog = ref<HTMLElement | null>(null)
let followMeasureLog = true

function onMeasureLogScroll(): void {
  const box = measureLog.value
  if (!box) return
  followMeasureLog = box.scrollHeight - box.scrollTop - box.clientHeight <= 8
}

watch(lastMeasureRowKey, async () => {
  await nextTick()
  const box = measureLog.value
  if (box && followMeasureLog) box.scrollTop = box.scrollHeight
})

/**
 * The dialog's own clock. Progress only arrives when main has something to say,
 * so the elapsed time would stand still between reports; a half-second tick keeps
 * it and the estimate honest while the transfer is quiet.
 */
const now = ref(Date.now())
let ticker: number | null = null

/**
 * The pace the estimate is drawn from, and the samples it is read from. A lifetime
 * average is steady but stale: after a slow folder and a fast file it still
 * describes the start. A short recent window answers "at the speed it is going
 * now", but it jitters with every folder of small files, so the window grows with
 * the job — five seconds at the start, then a third of the elapsed time, up to a
 * minute. That is the compromise between an estimate that reacts to a real
 * slowdown and one that does not chase every change of workload.
 */
const RATE_MIN_WINDOW_MS = 5_000
const RATE_MAX_WINDOW_MS = 60_000
const RATE_MIN_SPAN_MS = 1_500
const recentRate = ref<number | null>(null)
let samples: { at: number; copied: number }[] = []
/** When the first byte went through, so the window does not count the weighing. */
const copyStartedAt = ref<number | null>(null)

function sampleRate(): void {
  const at = Date.now()
  const copied = props.task.copied
  if (copied > 0 && copyStartedAt.value === null) {
    // The weighing's idle samples are not part of the copy's pace.
    copyStartedAt.value = at
    samples = [{ at, copied }]
  }
  const last = samples[samples.length - 1]
  if (!last || last.copied !== copied || at - last.at >= 1000) {
    samples.push({ at, copied })
  }
  // Keep a minute of history: the window is a view onto it, not its length.
  const cutoff = at - RATE_MAX_WINDOW_MS
  while (samples.length > 2 && (samples[0]?.at ?? at) < cutoff) samples.shift()

  const elapsed = copyStartedAt.value === null ? 0 : at - copyStartedAt.value
  const windowMs = Math.min(RATE_MAX_WINDOW_MS, Math.max(RATE_MIN_WINDOW_MS, elapsed / 3))
  const from = at - windowMs
  const first = samples.find((sample) => sample.at >= from) ?? samples[0]
  const newest = samples[samples.length - 1]
  if (!first || !newest || newest.at - first.at < RATE_MIN_SPAN_MS) {
    recentRate.value = null
    return
  }
  const seconds = (newest.at - first.at) / 1000
  const bytes = newest.copied - first.copied
  // A window with no bytes in it is a pause (a collision being answered, a slow
  // file), not a pace of zero: keep the last pace rather than divide by it.
  if (seconds > 0 && bytes > 0) recentRate.value = bytes / seconds
}

/**
 * The weighing walk's pace, read the same way the copy's is. A walk has no total
 * to divide by, so the files it is finding per second are the one quantitative
 * sense of progress it can give — the count alone grows, this says how fast.
 */
const MEASURE_RATE_WINDOW_MS = 5000
const MEASURE_RATE_MIN_SPAN_MS = 1200
const recentMeasureRate = ref<number | null>(null)
let measureSamples: { at: number; files: number }[] = []

function sampleMeasureRate(): void {
  const measure = props.task.measure
  if (!measure || !measuring.value) {
    measureSamples = []
    recentMeasureRate.value = null
    return
  }
  const at = Date.now()
  const last = measureSamples[measureSamples.length - 1]
  if (!last || last.files !== measure.files || at - last.at >= 1000) {
    measureSamples.push({ at, files: measure.files })
  }
  const cutoff = at - MEASURE_RATE_WINDOW_MS
  while (measureSamples.length > 2 && (measureSamples[0]?.at ?? at) < cutoff) {
    measureSamples.shift()
  }

  const first = measureSamples[0]
  const newest = measureSamples[measureSamples.length - 1]
  if (!first || !newest || newest.at - first.at < MEASURE_RATE_MIN_SPAN_MS) {
    recentMeasureRate.value = null
    return
  }
  const seconds = (newest.at - first.at) / 1000
  const files = newest.files - first.files
  if (seconds > 0 && files > 0) recentMeasureRate.value = files / seconds
}

/** The walk's count, as the measuring row writes it at its left end. */
const measureCountText = computed(() => {
  const measure = props.task.measure
  if (!measure) return ''
  return measure.files > 0
    ? `${measure.files.toLocaleString()} files`
    : `${measure.directories.toLocaleString()} folders`
})

/** The weighing pace's number, as the measuring row writes its right-hand reading. */
const measureRateValue = computed(() => {
  const rate = recentMeasureRate.value
  return rate === null ? '' : Math.round(rate).toLocaleString()
})

onMounted(() => {
  now.value = Date.now()
  sampleRate()
  ticker = window.setInterval(() => {
    now.value = Date.now()
    sampleRate()
    sampleMeasureRate()
  }, 500)
})
onBeforeUnmount(() => {
  if (ticker !== null) window.clearInterval(ticker)
})

// A report can land between two ticks; sampling it keeps the window honest even
// if the transfer is over before the next tick.
watch(
  () => props.task.copied,
  () => sampleRate()
)

// The measure events are the only thing moving while the walk runs, so the pace is
// sampled on them as well as on the tick.
watch(
  () => props.task.measure,
  () => sampleMeasureRate()
)

const elapsedSeconds = computed(() => {
  const end = props.task.finishedAt ?? now.value
  return Math.max(0, (end - props.task.startedAt) / 1000)
})

/** How long the copying itself has run, leaving the weighing out of the average. */
const copyElapsedSeconds = computed(() => {
  const start = copyStartedAt.value ?? props.task.startedAt
  const end = props.task.finishedAt ?? now.value
  return Math.max(0, (end - start) / 1000)
})

/** The pace over the whole job, and the fallback while the window fills. */
const averageRate = computed(() => {
  const seconds = copyElapsedSeconds.value
  if (seconds < 0.5 || props.task.copied <= 0) return null
  return props.task.copied / seconds
})

/** The pace the estimate is drawn from: now, or the lifetime average at first. */
const bytesPerSecond = computed(() => recentRate.value ?? averageRate.value)

/** What is left at the pace so far; null while there is nothing to divide by. */
const etaSeconds = computed(() => {
  const task = props.task
  if (task.status !== 'running' || task.total <= 0 || bytesPerSecond.value === null) return null
  return Math.max(0, (task.total - task.copied) / bytesPerSecond.value)
})

/**
 * The remaining time as a stable reading. An estimate carries second-level noise
 * that means nothing, so the displayed value is quantized: 5 s steps under a
 * minute, 15 s under ten, a whole minute above. The ETA then changes only when the
 * job really has, instead of chasing every progress report.
 */
function formatEta(seconds: number): string {
  const step = seconds >= 600 ? 60 : seconds >= 60 ? 15 : 5
  return formatDuration(Math.max(step, Math.round(seconds / step) * step))
}

/** How long is left, folded into the Total bar beside its percentage. */
const timeRemaining = computed(() =>
  etaSeconds.value === null ? '' : formatEta(etaSeconds.value)
)

/**
 * The elapsed time, one line at the end of the dialog. While the source is being
 * weighed the pace is the measuring row's own right-hand reading (`files/s`), so it
 * is not repeated here; once copying starts the pace is the copy's bytes per second.
 */
const timing = computed(() => {
  const parts = [`Elapsed ${formatDuration(elapsedSeconds.value)}`]
  if (!measuring.value && bytesPerSecond.value !== null) {
    parts.push(`${formatSize(bytesPerSecond.value)}/s`)
  }
  return parts.join(' · ')
})

/**
 * The log's rows as bars. A row's own fill is its file's share of itself; a file
 * whose size the reporter never had (a compression entry) slides while it is in
 * flight, since there is no fraction to claim. A finished row is whole whatever
 * its size was — the next file starting is what finished it.
 */
function rowFraction(row: TransferFileRow): number {
  if (row.done) return 1
  return row.total > 0 ? Math.min(1, row.copied / row.total) : 0
}

function rowPercent(row: TransferFileRow): number {
  return Math.floor(rowFraction(row) * 100)
}

function rowIndeterminate(row: TransferFileRow): boolean {
  return !row.done && row.total === 0
}

function rowTooltip(row: TransferFileRow): string {
  if (row.total <= 0) return row.name
  if (row.done) return `${row.name}\n${formatSize(row.total)}`
  return `${row.name}\n${formatSize(row.copied)} of ${formatSize(row.total)}`
}

/**
 * The log follows its newest row, unless the pointer's own scrolling took it
 * away: a reader who scrolled back through the stream keeps their place while the
 * job goes on appending under them.
 */
const log = ref<HTMLElement | null>(null)
let followLog = true

function onLogScroll(): void {
  const box = log.value
  if (!box) return
  followLog = box.scrollHeight - box.scrollTop - box.clientHeight <= 8
}

const newestRowKey = computed(() => props.task.fileRows[props.task.fileRows.length - 1]?.key ?? 0)

watch(newestRowKey, async () => {
  await nextTick()
  const box = log.value
  if (box && followLog) box.scrollTop = box.scrollHeight
})

// A dialog brought back from the title bar opens with the stream already behind
// it, and the newest row is the one to show.
onMounted(async () => {
  await nextTick()
  const box = log.value
  if (box) box.scrollTop = box.scrollHeight
  const measureBox = measureLog.value
  if (measureBox) measureBox.scrollTop = measureBox.scrollHeight
  placePill()
})

/** What was left alone or failed, so neither hides behind the backdrop. */
const notes = computed(() => {
  const task = props.task
  const parts: string[] = []
  if (task.skipped > 0) parts.push(`${task.skipped.toLocaleString()} skipped`)
  if (task.failed > 0) parts.push(`${task.failed.toLocaleString()} failed`)
  return parts.join(' · ')
})
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6"
    @mousedown.self="task.status === 'running' ? $emit('background') : $emit('dismiss')"
  >
    <div
      ref="card"
      tabindex="-1"
      class="flex w-full max-w-md flex-col overflow-hidden rounded-md border border-border bg-surface shadow-xl outline-none"
      :style="{ 'view-transition-name': `transfer-${task.id}` }"
      role="dialog"
      aria-modal="true"
      @keydown="onKey"
    >
      <div class="flex items-center gap-2 border-b border-border-subtle px-4 py-3">
        <svg
          viewBox="0 0 24 24"
          class="h-4 w-4 shrink-0"
          :class="isDelete ? 'text-danger' : 'text-accent-strong'"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <template v-if="isDelete">
            <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5" />
          </template>
          <template v-else-if="isMove">
            <path d="M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8" />
            <path d="M15 7l5 5-5 5M20 12H9" />
          </template>
          <template v-else-if="isExtract">
            <path d="M3 8h18v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            <path d="M3 8l2-4h14l2 4M12 11v6M9 14l3 3 3-3" />
          </template>
          <template v-else-if="isCompress">
            <path d="M3 8h18v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            <path d="M3 8l2-4h14l2 4M12 18v-6M9 15l3-3 3 3" />
          </template>
          <template v-else>
            <rect x="9" y="9" width="11" height="11" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </template>
        </svg>
        <span class="min-w-0 flex-1 truncate text-ui-lg text-fg-bright" :title="phrase">
          {{ phrase }}
        </span>
        <div class="relative flex shrink-0 items-center gap-1.5 text-2xs" aria-hidden="true">
          <span
            class="absolute inset-y-0 rounded-full transition-[left,width,background-color] duration-[400ms] ease-out"
            :class="step === 2 ? 'bg-accent-strong/15' : 'bg-warning/15'"
            :style="{ left: `${pillGeom.left}px`, width: `${pillGeom.width}px` }"
          ></span>
          <span
            ref="measureChip"
            class="relative z-10 flex h-[18px] items-center gap-1 rounded-full border px-2 transition-colors duration-[400ms] ease-out"
            :class="
              step === 1
                ? 'border-warning/30 text-warning'
                : 'border-border-subtle text-fg-dim'
            "
          >
            <span class="tabular-nums">1</span>
            <span>Measure</span>
          </span>
          <svg
            viewBox="0 0 24 24"
            class="relative z-10 h-3 w-3 shrink-0 text-fg-dim"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M5 12h13M12 6l6 6-6 6" />
          </svg>
          <span
            ref="stageChip"
            class="relative z-10 flex h-[18px] items-center gap-1 rounded-full border px-2 transition-colors duration-[400ms] ease-out"
            :class="
              step === 2
                ? 'border-accent-strong/30 text-accent-strong'
                : 'border-border-subtle text-fg-dim'
            "
          >
            <span class="tabular-nums">2</span>
            <span>{{ stageVerb }}</span>
          </span>
        </div>
        <svg
          v-if="task.status === 'done'"
          viewBox="0 0 24 24"
          class="h-4 w-4 shrink-0 text-runnable"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M5 13l4 4L19 7" />
        </svg>
      </div>

      <div class="flex flex-col gap-3 px-4 py-3">
        <div
          v-if="detail"
          class="min-w-0 truncate text-ui-sm"
          :class="task.status === 'error' ? 'text-danger' : 'text-fg-dim'"
          :title="detail"
        >
          {{ detail }}
        </div>

        <!-- The weighing phase wears the Total row's shape: a label, a readout bar
             carrying what the walk has found and its bytes, and the pace at its right
             — the measuring counterpart of the copy's percentage and ETA. The rows
             below are an accumulating log of the files found, scrollable like the
             copy log, in one of the four presentations the development chord selects;
             before the first file (or for a relayed source, weighed in one request)
             they are pulsing shapes. The phase's accent is the warning orange, quiet
             enough not to shout, so measuring and copying read as two phases. -->
        <div v-if="measuring" class="flex flex-col gap-3">
          <div
            class="grid grid-cols-[2.75rem_minmax(0,1fr)_4.5rem] items-center gap-x-3"
          >
            <span class="text-ui-sm text-fg-dim">Found</span>
            <div
              class="relative h-6 overflow-hidden rounded-xs bg-bg-alt"
              title="Measuring the transfer…"
            >
              <div
                class="transfer-bar-running absolute inset-y-0 left-0 w-1/3 rounded-xs bg-warning/70"
              ></div>
              <span
                v-if="task.measure"
                class="pointer-events-none absolute inset-y-0 left-2 right-2 flex items-center justify-between gap-3"
              >
                <span class="min-w-0 truncate tabular-nums text-ui-sm text-fg-bright">
                  {{ measureCountText }}
                </span>
                <span class="shrink-0 tabular-nums text-ui-sm text-fg-bright">
                  {{ formatSize(task.measure.bytes) }}
                </span>
              </span>
              <span
                v-else
                class="pointer-events-none absolute inset-y-0 left-2 flex items-center text-ui-sm text-fg-bright"
              >
                Measuring…
              </span>
            </div>
            <span v-if="measureRateValue" class="flex flex-col items-end self-center">
              <span class="tabular-nums text-ui-sm text-fg-bright">{{ measureRateValue }}</span>
              <span class="text-2xs text-fg-dim">files/s</span>
            </span>
            <span v-else></span>
          </div>

          <div
            ref="measureLog"
            class="max-h-52 space-y-1 overflow-y-auto pr-1"
            @scroll.passive="onMeasureLogScroll"
          >
            <div v-if="task.measureRows.length === 0" class="space-y-1">
              <div
                v-for="n in 4"
                :key="n"
                class="flex h-5 animate-pulse items-center justify-between gap-3 rounded-xs border border-border-subtle px-2"
                :style="{ animationDelay: `${n * 130}ms` }"
              >
                <div class="h-2.5 rounded-xs bg-fg/10" :style="{ width: `${46 + n * 10}%` }"></div>
                <div class="h-2 w-8 shrink-0 rounded-xs bg-fg/10"></div>
              </div>
            </div>

            <template v-else-if="ghostStyle === 'filled'">
              <div
                v-for="row in task.measureRows"
                :key="row.key"
                v-memo="[row.name, row.size]"
                class="relative h-5 overflow-hidden rounded-xs bg-bg-alt"
                :title="row.name"
              >
                <span
                  class="pointer-events-none absolute inset-y-0 left-2 right-2 flex items-center justify-between gap-3"
                >
                  <span class="min-w-0 truncate text-ui-sm text-fg-dim">{{ row.name }}</span>
                  <span class="shrink-0 tabular-nums text-2xs text-fg-dim">
                    {{ formatSize(row.size) }}
                  </span>
                </span>
              </div>
            </template>

            <template v-else-if="ghostStyle === 'rail'">
              <div
                v-for="row in task.measureRows"
                :key="row.key"
                v-memo="[row.name, row.size]"
                class="group flex h-5 items-center gap-2"
                :title="row.name"
              >
                <span
                  class="h-3.5 w-0.5 shrink-0 rounded-full bg-border group-last:bg-warning/70"
                ></span>
                <span class="min-w-0 flex-1 truncate text-ui-sm text-fg-dim">{{ row.name }}</span>
                <span class="shrink-0 tabular-nums text-2xs text-fg-dim/70">
                  {{ formatSize(row.size) }}
                </span>
              </div>
            </template>

            <template v-else-if="ghostStyle === 'chips'">
              <div
                v-for="row in task.measureRows"
                :key="row.key"
                v-memo="[row.name, row.size]"
                class="flex h-5 items-center justify-between gap-3 rounded-xs bg-warning/10 px-2"
                :title="row.name"
              >
                <span class="min-w-0 truncate text-ui-sm text-fg-dim">{{ row.name }}</span>
                <span class="shrink-0 tabular-nums text-2xs text-fg-dim/70">
                  {{ formatSize(row.size) }}
                </span>
              </div>
            </template>

            <template v-else>
              <div
                v-for="row in task.measureRows"
                :key="row.key"
                v-memo="[row.name, row.size]"
                class="flex h-5 items-center justify-between gap-3 rounded-xs border border-border-subtle px-2"
                :title="row.name"
              >
                <span class="min-w-0 truncate text-ui-sm text-fg-dim">{{ row.name }}</span>
                <span class="shrink-0 tabular-nums text-2xs text-fg-dim/70">
                  {{ formatSize(row.size) }}
                </span>
              </div>
            </template>
          </div>
        </div>
        <div
          v-else
          class="grid grid-cols-[2.75rem_minmax(0,1fr)_4.5rem] items-center gap-x-3"
        >
          <span class="text-ui-sm text-fg-dim">Total</span>
          <div
            class="relative h-6 overflow-hidden rounded-xs bg-bg-alt"
            :title="timeRemaining ? `${summary}\nETA ${timeRemaining}` : summary"
          >
            <div
              v-if="indeterminate"
              class="transfer-bar-running absolute inset-y-0 left-0 w-1/3 rounded-xs bg-accent-strong"
            ></div>
            <div
              v-else
              class="absolute inset-y-0 left-0 rounded-xs"
              :class="task.status === 'error' ? 'bg-danger' : 'bg-accent-strong'"
              :style="{ width: 'calc(var(--transfer-total, 0) * 100%)' }"
            ></div>
            <span
              v-if="fileCountText || byteText"
              class="pointer-events-none absolute inset-y-0 left-2 right-2 flex items-center justify-between gap-3"
            >
              <span class="min-w-0 truncate tabular-nums text-ui-sm text-fg-bright">
                {{ fileCountText }}
              </span>
              <span class="shrink-0 tabular-nums text-ui-sm text-fg-bright">{{ byteText }}</span>
            </span>
          </div>
          <span class="flex flex-col items-end self-center">
            <span class="tabular-nums text-ui-sm text-fg-bright">
              {{ indeterminate ? '' : `${percent}%` }}
            </span>
            <span
              v-if="timeRemaining"
              class="whitespace-nowrap tabular-nums text-2xs text-fg-dim"
              :title="`${timeRemaining} left`"
            >
              ETA {{ timeRemaining }}
            </span>
          </span>
        </div>

        <!-- The individual files, appended as they start: each the row itself as a
             thick bar, its fill running the whole width under the path and size. The
             track is a near-invisible tint rather than a black slab, the finished
             fills are quiet blue and the row in flight is brighter, so the eye
             follows the current file. The newest row is the one in flight — unless
             the pointer scrolled back through the stream, which keeps its place
             while the job appends under it. -->
        <div
          v-if="showFileRows"
          ref="log"
          class="max-h-52 space-y-1 overflow-y-auto rounded border border-border-subtle bg-bg-alt/30 px-1.5 py-1"
          @scroll.passive="onLogScroll"
        >
          <div v-if="task.fileRows.length === 0" class="px-1 py-0.5 text-ui-sm text-fg-dim">
            Waiting for the first file…
          </div>
          <div
            v-for="row in task.fileRows"
            :key="row.key"
            v-memo="[row.name, row.copied, row.total, row.done]"
            class="relative h-5 overflow-hidden rounded-xs bg-fg/[0.05]"
            :title="rowTooltip(row)"
          >
            <div
              v-if="rowIndeterminate(row)"
              class="transfer-bar-running absolute inset-y-0 left-0 w-1/3 rounded-xs bg-accent-strong"
            ></div>
            <div
              v-else
              class="absolute inset-y-0 left-0 rounded-xs"
              :class="row.done ? 'bg-accent-strong/20' : 'bg-accent-strong/55'"
              :style="{ width: `${rowPercent(row)}%` }"
            ></div>
            <span
              class="pointer-events-none absolute inset-y-0 left-2 right-2 flex items-center justify-between gap-3"
            >
              <span
                class="min-w-0 truncate text-ui-sm"
                :class="row.done ? 'text-fg' : 'text-fg-bright'"
              >
                {{ row.name }}
              </span>
              <span
                class="shrink-0 tabular-nums text-2xs"
                :class="row.done ? 'text-fg-dim' : 'text-fg-bright'"
              >
                {{ row.total > 0 ? formatSize(row.total) : '' }}
              </span>
            </span>
          </div>
        </div>

        <!-- The elapsed time and the pace, after the list: the Total row carries
             the estimate, and this is the job's clock read at the end of what it
             has done. The ghost flash rides here so the development chord is visible
             even while no weighing is running. -->
        <div class="tabular-nums text-ui-sm text-fg-dim">
          {{ timing }}
          <span v-if="ghostStyleNotice" class="text-accent-strong">
            · ghost: {{ ghostStyleNotice }} ({{ TRANSFER_MEASURE_LABEL }})
          </span>
        </div>

        <div v-if="notes" class="tabular-nums text-ui-sm text-fg-dim">{{ notes }}</div>
        <div
          v-if="task.error && task.status !== 'error'"
          class="min-w-0 truncate text-ui-sm text-danger"
          :title="task.error"
        >
          {{ task.error }}
        </div>
      </div>

      <div
        v-if="task.status === 'running' || task.status === 'error'"
        ref="footer"
        class="flex justify-end gap-2 border-t border-border-subtle px-4 py-3"
      >
        <template v-if="task.status === 'running'">
          <button
            v-if="task.cancellable"
            type="button"
            :disabled="cancelling"
            class="flex items-center rounded border border-border bg-surface px-3 py-1 text-ui text-fg hover:bg-hover focus:border-accent-strong focus:bg-accent-strong focus:text-white disabled:cursor-default disabled:opacity-50"
            @click="$emit('stop')"
          >
            {{ cancelling ? 'Cancelling…' : 'Cancel' }}
            <span
              v-if="!cancelling"
              class="ml-1.5 rounded border border-border bg-bg-alt px-1 text-2xs leading-4"
            >
              {{ TRANSFER_CLOSE_LABEL }}
            </span>
          </button>
          <button
            type="button"
            class="flex items-center rounded border border-accent-strong bg-accent-strong/15 px-3 py-1 text-ui text-accent-strong hover:bg-accent-strong/25 focus:border-accent-strong focus:bg-accent-strong focus:text-white"
            @click="$emit('background')"
          >
            Background
            <span
              class="ml-1.5 rounded border border-border bg-bg-alt px-1 text-2xs leading-4"
            >
              {{ TRANSFER_BACKGROUND_LABEL }}
            </span>
          </button>
        </template>
        <button
          v-else
          type="button"
          class="flex items-center rounded border border-border bg-surface px-3 py-1 text-ui text-fg hover:bg-hover focus:border-accent-strong focus:bg-accent-strong focus:text-white"
          @click="$emit('dismiss')"
        >
          Close
          <span class="ml-1.5 rounded border border-border bg-bg-alt px-1 text-2xs leading-4">
            {{ TRANSFER_CLOSE_LABEL }}
          </span>
        </button>
      </div>
    </div>
  </div>
</template>
