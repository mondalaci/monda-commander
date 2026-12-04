<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  COMPRESS_FORMATS,
  formatForName,
  withArchiveExtension,
  type CompressFormat
} from '@shared/archive'
import type { PaneEntry } from '@renderer/composables/useDirectory'

/**
 * The compress dialog: a name and a format for a new archive of the pane's
 * selection. The place is the pane's own folder — compressing is a "make this
 * here" gesture, like every other row operation — so the dialog only asks what
 * to call it and which format, and shows the path it resolves to.
 */
const props = defineProps<{
  entries: PaneEntry[]
  dir: string
  name: string
  format: CompressFormat
}>()

const emit = defineEmits<{
  (event: 'confirm', name: string, format: CompressFormat): void
  (event: 'cancel'): void
}>()

const nameInput = ref<HTMLInputElement | null>(null)
const cancelButton = ref<HTMLButtonElement | null>(null)
const actionButton = ref<HTMLButtonElement | null>(null)

const name = ref(props.name)
const format = ref<CompressFormat>(props.format)
const error = ref<string | null>(null)

const title = computed(() => {
  const [first] = props.entries
  if (props.entries.length === 1 && first) return `Compress ${first.name}?`
  return `Compress ${props.entries.length} items?`
})

/** The file the name resolves to, shown under the field so the place is explicit. */
const destination = computed(() => {
  const file = withArchiveExtension(name.value.trim() || props.name, format.value)
  const dir = props.dir.replace(/[\\/]+$/, '')
  return dir === '' ? `/${file}` : `${dir}/${file}`
})

// The name is the field to edit, so it starts focused with its text selected:
// typing replaces the proposed name the way the transfer dialogs do.
onMounted(() => {
  nameInput.value?.focus()
  nameInput.value?.select()
})

function setFormat(next: CompressFormat): void {
  format.value = next
  // The extension follows the format, so choosing 7z over Zip renames the archive
  // rather than producing `package.zip.7z`.
  name.value = withArchiveExtension(name.value, next)
}

/**
 * The other direction: the format follows an extension the user types. `pkg.7z`
 * selects 7z as plainly as clicking it does, so the two fields never disagree
 * about what is about to be written. The name itself is left exactly as typed —
 * only the choice moves.
 */
function onNameInput(event: Event): void {
  const detected = formatForName((event.target as HTMLInputElement).value)
  if (detected !== null) format.value = detected
}

function commit(): void {
  const clean = name.value.trim()
  if (clean === '') {
    error.value = 'The archive needs a name'
    nameInput.value?.focus()
    return
  }
  if (clean.includes('/') || clean.includes('\\')) {
    error.value = 'A name cannot contain a path separator'
    nameInput.value?.focus()
    return
  }
  error.value = null
  emit('confirm', withArchiveExtension(clean, format.value), format.value)
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    // Enter in the field confirms; a focused button keeps its native activation.
    if (document.activeElement === nameInput.value) {
      event.preventDefault()
      commit()
    }
    return
  }

  // The field and the format buttons own their own keys; only the footer's
  // buttons take the arrows.
  if (document.activeElement === nameInput.value) return

  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowUp':
      event.preventDefault()
      cancelButton.value?.focus()
      break
    case 'ArrowRight':
    case 'ArrowDown':
      event.preventDefault()
      actionButton.value?.focus()
      break
  }
}
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6"
    @mousedown.self="$emit('cancel')"
  >
    <div
      class="flex w-full max-w-md flex-col overflow-hidden rounded-md border border-border bg-surface shadow-xl"
      role="dialog"
      aria-modal="true"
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
          <path d="M3 8h18v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          <path d="M3 8l2-4h14l2 4M12 18v-6M9 15l3-3 3 3" />
        </svg>
        <span class="min-w-0 flex-1 truncate text-ui-lg text-fg-bright" :title="title">
          {{ title }}
        </span>
      </div>

      <div class="flex flex-col gap-2 px-4 py-3">
        <p class="text-ui-sm text-fg-dim">Archive name</p>
        <input
          ref="nameInput"
          v-model="name"
          type="text"
          class="w-full rounded border border-border bg-bg-alt px-2 py-1 font-mono text-ui text-fg outline-none focus:border-accent-strong"
          spellcheck="false"
          autocomplete="off"
          @input="onNameInput"
        />

        <!-- Every format the writer can make, visible at once: a picker that hid
             the alternatives behind a dropdown made the set look like one choice
             plus a secret. The chosen one is the pressed chip. -->
        <div class="mt-1 flex flex-wrap items-center gap-1.5">
          <button
            v-for="candidate in COMPRESS_FORMATS"
            :key="candidate.id"
            type="button"
            class="rounded border px-2 py-0.5 text-ui-sm"
            :class="
              format === candidate.id
                ? 'border-accent-strong bg-accent-strong/20 text-fg-bright'
                : 'border-border bg-bg-alt text-fg-dim hover:bg-hover hover:text-fg'
            "
            @click="setFormat(candidate.id)"
          >
            {{ candidate.label }}
          </button>
        </div>

        <p class="min-w-0 truncate font-mono text-ui-sm text-fg-dim" :title="destination">
          {{ destination }}
        </p>
        <p v-if="error" class="text-ui-sm text-danger">{{ error }}</p>
      </div>

      <div class="flex justify-end gap-2 border-t border-border-subtle px-4 py-3">
        <button
          ref="cancelButton"
          type="button"
          class="rounded border border-border bg-surface px-3 py-1 text-ui text-fg hover:bg-hover focus:border-accent-strong focus:bg-accent-strong focus:text-white"
          @click="$emit('cancel')"
        >
          Cancel
        </button>
        <button
          ref="actionButton"
          type="button"
          class="rounded border border-accent-strong bg-accent-strong/15 px-3 py-1 text-ui text-accent-strong hover:bg-accent-strong/25 focus:border-accent-strong focus:bg-accent-strong focus:text-white focus:outline-2 focus:outline-accent-strong"
          @click="commit"
        >
          Compress
        </button>
      </div>
    </div>
  </div>
</template>
