<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { expandHomePath } from '@renderer/lib/paths'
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
const contentInput = ref<HTMLInputElement | null>(null)
const patternsInput = ref<HTMLInputElement | null>(null)
const recursiveInput = ref<HTMLInputElement | null>(null)
const caseInput = ref<HTMLInputElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const findButton = ref<HTMLButtonElement | null>(null)
const error = ref<string | null>(null)
let resolving = false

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
    return expandHomePath(typed, home)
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

/**
 * The dialog's mnemonics, midnight commander's own idiom: the underlined letter
 * is pressed with Alt. The three options carry one — **P** for Shell patterns,
 * **C** for Case sensitive, **R** for Find recursively — while the buttons need
 * none: Enter and Escape are what find and close already are, and a second letter
 * for either would be a key to learn for nothing. The three fields have no
 * mnemonic either: a field is reached with the up/down arrows instead (see
 * `moveControl`), which is what keeps Alt+C for the Case checkbox rather than the
 * pane's quick cd behind the dialog.
 *
 * `code` rather than `key` is what is matched: with Alt held, a keyboard layout
 * may produce a character of its own, while the physical key is still the letter
 * the label underlines.
 */
function onMnemonic(event: KeyboardEvent): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false

  switch (event.code) {
    case 'KeyP':
      patterns.value = !patterns.value
      break
    case 'KeyC':
      caseSensitive.value = !caseSensitive.value
      break
    case 'KeyR':
      recursive.value = !recursive.value
      break
    default:
      return false
  }

  event.preventDefault()
  event.stopPropagation()
  return true
}

/**
 * Move the keyboard through the dialog's controls with the up and down arrows,
 * wrapping at the ends — the step Tab takes, in the order the controls are laid
 * out: the three fields, the three checkboxes, then Close and Find. Claimed only
 * while one of them is focused, so the arrows keep whatever meaning they have
 * anywhere else in the dialog.
 */
function moveControl(event: KeyboardEvent, delta: 1 | -1): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  const controls: (HTMLElement | null)[] = [
    startInput.value,
    maskInput.value,
    contentInput.value,
    patternsInput.value,
    recursiveInput.value,
    caseInput.value,
    closeButton.value,
    findButton.value
  ]
  const at = controls.indexOf(event.target as HTMLElement)
  if (at < 0) return false
  controls[(at + delta + controls.length) % controls.length]?.focus()
  event.preventDefault()
  return true
}

function onKey(event: KeyboardEvent): void {
  if (onMnemonic(event)) return
  if (event.key === 'ArrowUp' && moveControl(event, -1)) return
  if (event.key === 'ArrowDown' && moveControl(event, 1)) return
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
            ref="contentInput"
            v-model="content"
            type="text"
            class="w-full rounded border border-border bg-bg-alt px-2 py-1 font-mono text-ui text-fg outline-none focus:border-accent-strong"
            spellcheck="false"
            autocomplete="off"
            placeholder="Text the file must contain (optional)"
          />
        </div>

        <div class="flex flex-wrap items-center gap-x-5 gap-y-2">
          <label
            class="flex cursor-pointer items-center gap-2 rounded-sm text-ui-sm text-fg focus-within:text-fg-bright focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent-strong"
          >
            <input
              ref="patternsInput"
              v-model="patterns"
              type="checkbox"
              class="h-3.5 w-3.5 accent-[var(--color-accent-strong)] focus:outline-none"
            />
            <span>Shell <span class="underline">p</span>atterns</span>
          </label>
          <label
            class="flex cursor-pointer items-center gap-2 rounded-sm text-ui-sm text-fg focus-within:text-fg-bright focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent-strong"
          >
            <input
              ref="recursiveInput"
              v-model="recursive"
              type="checkbox"
              class="h-3.5 w-3.5 accent-[var(--color-accent-strong)] focus:outline-none"
            />
            <span>Find <span class="underline">r</span>ecursively</span>
          </label>
          <label
            class="flex cursor-pointer items-center gap-2 rounded-sm text-ui-sm text-fg focus-within:text-fg-bright focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent-strong"
          >
            <input
              ref="caseInput"
              v-model="caseSensitive"
              type="checkbox"
              class="h-3.5 w-3.5 accent-[var(--color-accent-strong)] focus:outline-none"
            />
            <span><span class="underline">C</span>ase sensitive</span>
          </label>
        </div>

        <p v-if="error" class="text-ui-sm text-danger">{{ error }}</p>
      </div>

      <div class="flex items-center justify-end gap-2 border-t border-border-subtle px-4 py-3">
        <button
          ref="closeButton"
          type="button"
          class="rounded border border-border bg-surface px-3 py-1 text-ui text-fg hover:bg-hover focus:border-accent-strong focus:bg-accent-strong focus:text-white"
          @click="$emit('cancel')"
        >
          Close
        </button>
        <button
          ref="findButton"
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
