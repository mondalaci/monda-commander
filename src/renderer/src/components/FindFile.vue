<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { injectTargetApi } from '@renderer/lib/targetContext'
import { isArchivePath } from '@shared/archive'
import { readableLocation } from '@shared/find'
import type { FindOptions } from '@shared/types'

const props = defineProps<{
  /** The pane's current location — the directory the search starts at. */
  start: string
}>()

const emit = defineEmits<{
  (event: 'run', options: FindOptions): void
  (event: 'cancel'): void
}>()

const api = injectTargetApi()

/**
 * What the dialog asks next time. Like the group mask, these are one question
 * asked again, so the options the user chose for the last search are the ones
 * the next one opens with — for the session, since a fresh launch starts plain.
 */
const memory = {
  mask: '*',
  content: '',
  patterns: true,
  recursive: true,
  caseSensitive: false
}

const startLabel = readableLocation(props.start)
const start = ref(startLabel)
const mask = ref(memory.mask)
const content = ref(memory.content)
const patterns = ref(memory.patterns)
const recursive = ref(memory.recursive)
const caseSensitive = ref(memory.caseSensitive)

const startInput = ref<HTMLInputElement | null>(null)
const maskInput = ref<HTMLInputElement | null>(null)
const error = ref<string | null>(null)
let resolving = false

const patternHint = computed(() =>
  patterns.value
    ? '* matches any characters, ? one, and [abc] a set of them.'
    : 'The name is a plain substring; a name of nothing matches every entry.'
)

/**
 * Resolve what the Start at field says to the absolute location the walk begins
 * in. The pane's own location is taken as it stands, so leaving the field alone
 * is what searches where the pane is; a `~` is the target's home, an absolute
 * path is itself, and anything else is relative to the pane's directory.
 */
async function resolveStart(): Promise<string | null> {
  const typed = start.value
  if (typed === '') return null
  if (typed === startLabel) return props.start

  if (typed === '~' || typed.startsWith('~/')) {
    let home = ''
    try {
      home = await api.fs.home()
    } catch {
      home = ''
    }
    if (home === '') return null
    return typed === '~' ? home : joinPath(home, typed.slice(2))
  }
  // `~user` is not a path the target API can resolve (only the running user's
  // home is known), so it is refused rather than joined to the pane as a name.
  if (typed.startsWith('~')) return null

  if (typed.startsWith('/')) return typed
  // An archive location is not a directory a relative path can be joined to; the
  // search names a real path explicitly or not at all.
  if (isArchivePath(props.start)) return null
  return joinPath(props.start, typed)
}

function joinPath(base: string, rest: string): string {
  return base.endsWith('/') ? `${base}${rest}` : `${base}/${rest}`
}

/**
 * Ask for the search. The results take the pane's listing — that is the point of
 * the mode — so the dialog closes on the way out; the pane's title then says how
 * the search stands. Only a question the dialog can answer itself (an empty or
 * unresolvable start, an archive) keeps it open with a reason.
 */
async function run(): Promise<void> {
  if (resolving) return
  error.value = null

  resolving = true
  let root: string | null = null
  try {
    root = await resolveStart()
  } finally {
    resolving = false
  }
  if (root === null) {
    error.value = 'Choose a directory to start at'
    startInput.value?.focus()
    return
  }
  if (isArchivePath(root)) {
    error.value = 'Searching inside an archive is not supported yet'
    return
  }

  memory.mask = mask.value
  memory.content = content.value
  memory.patterns = patterns.value
  memory.recursive = recursive.value
  memory.caseSensitive = caseSensitive.value

  emit('run', {
    start: root,
    mask: mask.value,
    content: content.value,
    patterns: patterns.value,
    recursive: recursive.value,
    caseSensitive: caseSensitive.value
  })
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('cancel')
    return
  }
  if (event.key !== 'Enter') return
  // A focused button keeps its native Enter activation — Close and Find.
  if (event.target instanceof HTMLButtonElement) return
  event.preventDefault()
  void run()
}

// The name is the field a search usually starts with, and it opens selected so
// typing replaces the remembered mask rather than appending to it.
onMounted(() => {
  maskInput.value?.focus()
  maskInput.value?.select()
})
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6"
    @mousedown.self="$emit('cancel')"
  >
    <div
      class="flex max-h-full w-full max-w-xl flex-col overflow-hidden rounded-md border border-border bg-surface shadow-xl"
      role="dialog"
      aria-modal="true"
      aria-labelledby="find-file-title"
      @keydown="onKey"
    >
      <div class="flex items-center gap-2 border-b border-border-subtle px-4 py-3">
        <svg
          viewBox="0 0 24 24"
          class="h-4 w-4 shrink-0 text-accent-strong"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="m15.5 15.5 4 4" />
        </svg>
        <span id="find-file-title" class="min-w-0 flex-1 truncate text-ui-lg text-fg-bright">
          Find file
        </span>
      </div>

      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        <div class="grid grid-cols-[5.5rem_1fr] items-center gap-x-2 gap-y-2">
          <label class="text-ui-sm text-fg-dim" for="find-start">Start at</label>
          <input
            id="find-start"
            ref="startInput"
            v-model="start"
            type="text"
            class="w-full rounded border border-border bg-bg-alt px-2 py-1 font-mono text-ui text-fg outline-none focus:border-accent-strong"
            spellcheck="false"
            autocomplete="off"
          />

          <label class="text-ui-sm text-fg-dim" for="find-mask">File name</label>
          <input
            id="find-mask"
            ref="maskInput"
            v-model="mask"
            type="text"
            class="w-full rounded border border-border bg-bg-alt px-2 py-1 font-mono text-ui text-fg outline-none focus:border-accent-strong"
            spellcheck="false"
            autocomplete="off"
            placeholder="*"
          />

          <label class="text-ui-sm text-fg-dim" for="find-content">Content</label>
          <input
            id="find-content"
            v-model="content"
            type="text"
            class="w-full rounded border border-border bg-bg-alt px-2 py-1 font-mono text-ui text-fg outline-none focus:border-accent-strong"
            spellcheck="false"
            autocomplete="off"
            placeholder="Text the file must contain (optional)"
          />
        </div>

        <div class="flex flex-wrap items-center gap-x-5 gap-y-2">
          <label class="flex cursor-pointer items-center gap-2 text-ui-sm text-fg">
            <input
              v-model="patterns"
              type="checkbox"
              class="h-3.5 w-3.5 accent-[var(--color-accent-strong)]"
            />
            <span>Using shell patterns</span>
          </label>
          <label class="flex cursor-pointer items-center gap-2 text-ui-sm text-fg">
            <input
              v-model="recursive"
              type="checkbox"
              class="h-3.5 w-3.5 accent-[var(--color-accent-strong)]"
            />
            <span>Find recursively</span>
          </label>
          <label class="flex cursor-pointer items-center gap-2 text-ui-sm text-fg">
            <input
              v-model="caseSensitive"
              type="checkbox"
              class="h-3.5 w-3.5 accent-[var(--color-accent-strong)]"
            />
            <span>Case sensitive</span>
          </label>
        </div>
        <p class="-mt-1 text-ui-sm text-fg-dim">{{ patternHint }}</p>

        <p class="text-ui-sm text-fg-dim">
          The matches replace this pane's listing. <span class="font-mono">Escape</span> stops a
          running search, then gives the listing back; F3/F4 and the transfer keys work on the
          results.
        </p>
        <p v-if="error" class="text-ui-sm text-danger">{{ error }}</p>
      </div>

      <div class="flex items-center justify-end gap-2 border-t border-border-subtle px-4 py-3">
        <button
          type="button"
          class="rounded border border-border bg-surface px-3 py-1 text-ui text-fg hover:bg-hover focus:border-accent-strong focus:bg-accent-strong focus:text-white"
          @click="$emit('cancel')"
        >
          Close
        </button>
        <button
          type="button"
          class="rounded border border-accent-strong bg-accent-strong/15 px-3 py-1 text-ui text-accent-strong hover:bg-accent-strong/25 focus:border-accent-strong focus:bg-accent-strong focus:text-white focus:outline-2 focus:outline-accent-strong"
          @click="run"
        >
          Find
        </button>
      </div>
    </div>
  </div>
</template>
