<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatDuration, formatSize } from '@renderer/lib/format'
import { useProgressFill } from '@renderer/composables/useProgressFill'
import { transferPhrase, type TransferTask } from '@renderer/composables/useTransfers'
import { TRANSFER_BACKGROUND_LABEL, TRANSFER_CLOSE_LABEL } from '@shared/transfer'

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

/** A stop that has been asked for but not yet confirmed by main. */
const cancelling = computed(() => props.task.status === 'running' && props.task.stopRequested)

/** The line under the title: the entry being written, or the state it ended in. */
const detail = computed(() => {
  const task = props.task
  if (task.status === 'error') return task.error ?? 'The transfer failed'
  if (task.status === 'done' || task.status === 'cancelled') {
    // A delete has no destination, so it lands on the folder it emptied.
    return task.resolvedDestination || task.destination || task.source
  }
  if (task.total === 0 && task.copied === 0 && task.totalFiles === 0) return 'Measuring…'
  return task.current ?? 'Preparing…'
})

const fraction = computed(() => {
  const { copied, total } = props.task
  return total > 0 ? Math.min(1, copied / total) : 0
})

/** Unknown total — the transfer is still being weighed, or one that never says. */
const indeterminate = computed(() => props.task.status === 'running' && props.task.total === 0)

const percent = computed(() => Math.floor(fraction.value * 100))

/**
 * The current file's own bar, the one an orthodox copy dialog sets beside the
 * whole job's (`File` / `Total`, as mc and Double Commander draw it): a single
 * slow file shows it filling while the total barely moves. It is only drawn when
 * there is more than one file to tell apart — a lone file's two bars would be
 * the same bar twice.
 */
const showFileBar = computed(() => props.task.mode !== 'delete' && props.task.totalFiles > 1)

const fileFraction = computed(() => {
  const { fileCopied, fileTotal } = props.task
  return fileTotal > 0 ? Math.min(1, fileCopied / fileTotal) : 0
})

const fileIndeterminate = computed(() => props.task.status === 'running' && props.task.fileTotal === 0)

const filePercent = computed(() => Math.floor(fileFraction.value * 100))

/** The two fills, in the shape the progress composable draws between reports. */
const totalProgress = computed(() =>
  props.task.total > 0
    ? { loaded: props.task.copied, total: props.task.total, key: props.task.id }
    : null
)
const fileProgress = computed(() =>
  props.task.fileTotal > 0
    ? {
        loaded: props.task.fileCopied,
        total: props.task.fileTotal,
        key: props.task.current ?? ''
      }
    : null
)
useProgressFill(() => totalProgress.value, card, '--transfer-total')
useProgressFill(() => fileProgress.value, card, '--transfer-file')

/**
 * The whole job's two readings — how many of the files are done, and how many
 * bytes of the whole — kept apart so the Total bar can put them at its two ends:
 * a run of small files reads as progress on the left, the weight of the job on
 * the right, and neither runs into the other in one long line.
 */
const fileCountText = computed(() => {
  const task = props.task
  return task.totalFiles > 1 ? `${task.files} of ${task.totalFiles} files` : ''
})

const byteText = computed(() => {
  const task = props.task
  if (task.total > 0) return `${formatSize(task.copied)} of ${formatSize(task.total)}`
  return task.copied > 0 ? formatSize(task.copied) : ''
})

/** The same two in one line, for the bar's hover text. */
const summary = computed(() => [fileCountText.value, byteText.value].filter(Boolean).join(' · '))

/**
 * The dialog's own clock. Progress only arrives when main has something to say,
 * so the elapsed time would stand still between reports; a half-second tick keeps
 * it and the estimate honest while the transfer is quiet.
 */
const now = ref(Date.now())
let ticker: number | null = null

/**
 * The pace over the last few seconds, and the samples it is read from. A lifetime
 * average is steady but stale: after a slow folder and a fast file it still
 * describes the start, and a time bar drawn from it would just trace the byte
 * bar. A short window answers "at the speed it is going now", which is what a
 * remaining time is about; the average is the fallback for the first moments,
 * when the window is not yet wide enough to mean anything.
 */
const RATE_WINDOW_MS = 8000
const RATE_MIN_SPAN_MS = 1500
const recentRate = ref<number | null>(null)
let samples: { at: number; copied: number }[] = []

function sampleRate(): void {
  const at = Date.now()
  const copied = props.task.copied
  const last = samples[samples.length - 1]
  if (!last || last.copied !== copied || at - last.at >= 1000) {
    samples.push({ at, copied })
  }
  const cutoff = at - RATE_WINDOW_MS
  while (samples.length > 2 && (samples[0]?.at ?? at) < cutoff) samples.shift()

  const first = samples[0]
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

onMounted(() => {
  now.value = Date.now()
  sampleRate()
  ticker = window.setInterval(() => {
    now.value = Date.now()
    sampleRate()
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

const elapsedSeconds = computed(() => {
  const end = props.task.finishedAt ?? now.value
  return Math.max(0, (end - props.task.startedAt) / 1000)
})

/** The pace over the whole job, and the fallback while the window fills. */
const averageRate = computed(() => {
  const seconds = elapsedSeconds.value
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
 * The time so far against the time the estimate says is left, as the fraction a
 * bar is filled by: `elapsed / (elapsed + eta)`. Null while there is no estimate,
 * which is the measuring moment and the end of the job.
 */
const timeFraction = computed(() => {
  const eta = etaSeconds.value
  const elapsed = elapsedSeconds.value
  if (eta === null) return null
  const whole = elapsed + eta
  return whole > 0 ? Math.min(1, elapsed / whole) : 0
})

/** How long is left, as the bar's own reading. */
const timeRemaining = computed(() =>
  etaSeconds.value === null ? '' : formatDuration(etaSeconds.value)
)

/**
 * The elapsed time and the speed, one line under the bars: `Elapsed 0:12 · 4.2
 * MB/s`. The estimate has a bar of its own above (its right-hand reading is the
 * time left), so it is not repeated here; while the transfer is still being
 * weighed there is no speed to give either.
 */
const timing = computed(() => {
  const parts = [`Elapsed ${formatDuration(elapsedSeconds.value)}`]
  if (bytesPerSecond.value !== null) parts.push(`${formatSize(bytesPerSecond.value)}/s`)
  return parts.join(' · ')
})

/** The file in flight, and its own bytes — the reading inside its bar. */
const fileSummary = computed(() => {
  const task = props.task
  if (task.fileTotal <= 0) return ''
  return `${formatSize(task.fileCopied)} of ${formatSize(task.fileTotal)}`
})

/** What was left alone or failed, so neither hides behind the backdrop. */
const notes = computed(() => {
  const task = props.task
  const parts: string[] = []
  if (task.skipped > 0) parts.push(`${task.skipped} skipped`)
  if (task.failed > 0) parts.push(`${task.failed} failed`)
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
          class="min-w-0 truncate text-ui-sm"
          :class="task.status === 'error' ? 'text-danger' : 'text-fg-dim'"
          :title="detail"
        >
          {{ detail }}
        </div>

        <!-- The bars an orthodox copy dialog draws: the file in flight, the whole
             job, and — the job's own clock — how much of the estimated time has
             gone against what is left. The `Total` bar carries the job's own
             summary and the `Time` bar its readings, so each is a little taller
             than a plain strip; the `File` row is left out when there is only one
             file, where it would be the `Total` bar twice, and the `Time` row
             when there is no estimate yet. -->
        <div class="grid grid-cols-[2.75rem_1fr_5rem] items-center gap-x-3 gap-y-2">
          <template v-if="showFileBar">
            <span class="text-ui-sm text-fg-dim">File</span>
            <div class="relative h-5 overflow-hidden rounded-xs bg-bg-alt" :title="fileSummary">
              <div
                v-if="fileIndeterminate"
                class="transfer-bar-running absolute inset-y-0 left-0 w-1/3 rounded-xs bg-accent-strong"
              ></div>
              <div
                v-else
                class="absolute inset-y-0 left-0 rounded-xs"
                :class="task.status === 'error' ? 'bg-danger' : 'bg-accent-strong'"
                :style="{ width: 'calc(var(--transfer-file, 0) * 100%)' }"
              ></div>
              <span
                v-if="fileSummary"
                class="pointer-events-none absolute inset-y-0 left-2 right-2 flex items-center"
              >
                <span class="w-full truncate tabular-nums text-ui-sm text-fg-bright">
                  {{ fileSummary }}
                </span>
              </span>
            </div>
            <span class="text-right tabular-nums text-ui-sm text-fg-dim">
              {{ fileIndeterminate ? '' : `${filePercent}%` }}
            </span>
          </template>

          <!-- The whole job, and its own readings inside it: how many files of
               how many at one end, how many bytes of the whole at the other, so
               the two never run together in one long line. The line is the bar. -->
          <span class="text-ui-sm text-fg-dim">Total</span>
          <div class="relative h-5 overflow-hidden rounded-xs bg-bg-alt" :title="summary">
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
          <span class="text-right tabular-nums text-ui-sm text-fg-bright">
            {{ indeterminate ? '' : `${percent}%` }}
          </span>

          <!-- The time bar is the job's clock, so its readings live on it: the
               elapsed time at its head, the pace at its tail, and the time left
               labelled in the row's own reading. A share of an estimate says
               little, so that reading is a duration; the fill is how much of the
               estimate has gone, in the same accent the other bars use — the
               readings ride over it in the bright text the accent is paired
               with. -->
          <template v-if="timeFraction !== null">
            <span class="text-ui-sm text-fg-dim">Time</span>
            <div
              class="relative h-5 overflow-hidden rounded-xs bg-bg-alt"
              :title="`Elapsed ${formatDuration(elapsedSeconds)} · ${formatSize(bytesPerSecond ?? 0)}/s · ETA ${timeRemaining}`"
            >
              <div
                class="absolute inset-y-0 left-0 rounded-xs bg-accent-strong transition-[width] duration-500 ease-linear"
                :style="{ width: `${timeFraction * 100}%` }"
              ></div>
              <span
                class="absolute inset-y-0 left-2 flex items-center tabular-nums text-ui-sm text-fg-bright"
              >
                {{ formatDuration(elapsedSeconds) }}
              </span>
              <span
                class="absolute inset-y-0 right-2 flex items-center tabular-nums text-ui-sm text-fg-bright"
              >
                {{ formatSize(bytesPerSecond ?? 0) }}/s
              </span>
            </div>
            <span
              class="truncate text-right tabular-nums text-ui-sm text-fg-bright"
              :title="`${timeRemaining} left`"
            >
              ETA {{ timeRemaining }}
            </span>
          </template>
        </div>

        <!-- While the job is being weighed there is no estimate to draw a bar
             from, and once it is over only the time it took is left to say. -->
        <div v-if="timeFraction === null" class="tabular-nums text-ui-sm text-fg-dim">
          {{ timing }}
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
