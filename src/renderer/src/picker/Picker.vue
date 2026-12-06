<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, provide, ref } from 'vue'
import FilePanel from '@renderer/components/FilePanel.vue'
import { useDirectory, type PaneController } from '@renderer/composables/useDirectory'
import { createTargetApi } from '@renderer/lib/targetApi'
import { targetApiKey } from '@renderer/lib/targetContext'
import type { PickerRequest } from '@shared/portal'

/**
 * The file dialog another application asked for, as a window of its own: a dialog
 * header, one pane (the app's listing, marks, previews and all), and a footer
 * with the accept button.
 *
 * The pane is always this machine's. The asking app can only open a local file, so
 * a remote pane's path would be meaningless to it — the picker never offers one.
 *
 * What the keys mean is the one place the dialog differs from the browser: Enter
 * *answers* on a file rather than previewing it, and Escape cancels. Everything
 * else is the listing's own behaviour.
 */

const request = ref<PickerRequest | null>(null)

const target = {
  id: 'local',
  kind: 'local' as const,
  user: window.mc.targets.localUser,
  host: 'localhost'
}
const api = createTargetApi(target)
provide(targetApiKey, computed(() => api))

const pane: PaneController = useDirectory('left', {
  api,
  // The dialog never runs a file: Enter here is the answer, not the shell.
  run: async () => 'The file dialog does not run files'
})

const title = computed(() => request.value?.title ?? 'Open File')
const acceptLabel = computed(() => request.value?.acceptLabel ?? 'Open')

/** What the footer says will be returned, so the gesture is never a guess. */
const pendingPath = computed(() => {
  const wanted = request.value
  if (wanted === null) return ''
  if (wanted.directory) return pane.state.path
  const marked = wanted.multiple ? [...pane.state.selected] : []
  if (marked.length > 1) return `${marked.length} items`
  if (marked.length === 1) return marked[0] ?? ''
  const current = pane.current()
  // The `..` row is the parent folder and a folder is not a file to open: with
  // either under the cursor the dialog has nothing to answer yet, which is what
  // the disabled button says.
  if (current === undefined || current.isParent || current.kind === 'directory') return ''
  return current.path
})

const canAccept = computed(() => pendingPath.value !== '' && !pane.state.loading)

/**
 * The paths the answer carries. An archive's location is a NUL-joined string
 * rather than a path on disk, so it can never be the answer: a file inside an
 * archive is not a file the asking application could open.
 */
function pathsToReturn(): string[] {
  const wanted = request.value
  if (wanted === null) return []
  const real = (path: string): boolean => !path.includes('\0')

  if (wanted.directory) return [pane.state.path].filter(real)

  const marked = wanted.multiple ? [...pane.state.selected] : []
  if (marked.length > 0) return marked.filter(real)

  const current = pane.current()
  if (current === undefined || current.isParent || current.kind === 'directory') return []
  return [current.path]
}

function accept(): void {
  if (!canAccept.value) return
  const paths = pathsToReturn()
  if (paths.length === 0) return
  // A plain object, not a reactive proxy: the bridge refuses to clone one.
  void window.mc.portal.answer({ paths, choices: {}, filter: -1 })
}

function cancel(): void {
  void window.mc.portal.cancel()
}

/** Enter, or a double-click: descend into a folder, answer with a file. */
function activateRow(): void {
  const current = pane.current()
  if (current === undefined) return
  if (current.isParent) {
    void pane.goUp()
    return
  }
  if (current.kind === 'directory') {
    void pane.navigateTo(current.path)
    return
  }
  accept()
}

/**
 * The listing's keys, minus the shell's. Commander has no Backspace-to-parent
 * gesture — the `..` row is the way up — so Backspace keeps whatever text field
 * the pane put it in, exactly as it does in the browser.
 */
function onKey(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      pane.moveCursor(1)
      return
    case 'ArrowUp':
      event.preventDefault()
      pane.moveCursor(-1)
      return
    case 'PageDown':
      event.preventDefault()
      pane.movePage(1)
      return
    case 'PageUp':
      event.preventDefault()
      pane.movePage(-1)
      return
    case 'Home':
      event.preventDefault()
      pane.moveTo(0)
      return
    case 'End':
      event.preventDefault()
      pane.moveTo(pane.state.entries.length - 1)
      return
    case 'Enter':
      event.preventDefault()
      activateRow()
      return
    case 'Escape':
      event.preventDefault()
      cancel()
      return
    default:
      return
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onKey, true)
  const asked = await window.mc.portal.current()
  if (asked === null) {
    // A window not opened for a request has nothing to answer; closing it is
    // what its close button would do anyway.
    cancel()
    return
  }
  request.value = asked
  document.title = asked.title
  await pane.init()
  if (asked.currentFolder !== null) await pane.navigateTo(asked.currentFolder)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
})
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden bg-bg text-fg select-none">
    <header
      class="drag-region flex h-8 shrink-0 items-center gap-2 border-b border-border bg-surface px-3"
    >
      <span class="min-w-0 flex-1 truncate text-ui-sm text-fg-dim">{{ title }}</span>
      <button
        type="button"
        class="no-drag flex h-6 w-6 shrink-0 items-center justify-center rounded text-fg-dim hover:bg-hover hover:text-fg"
        title="Cancel (Esc)"
        @click="cancel"
      >
        <svg
          viewBox="0 0 24 24"
          class="h-3.5 w-3.5"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </header>

    <main class="flex min-h-0 flex-1">
      <FilePanel :controller="pane" :tab-target="target" active @activate="activateRow" />
    </main>

    <footer
      class="flex h-12 shrink-0 items-center gap-2 border-t border-border bg-surface px-3"
    >
      <span class="min-w-0 flex-1 truncate text-ui-sm text-fg-dim" :title="pendingPath">
        {{ pendingPath }}
      </span>
      <button
        type="button"
        class="rounded border border-border bg-surface px-3 py-1 text-ui text-fg hover:bg-hover"
        @click="cancel"
      >
        Cancel
      </button>
      <button
        type="button"
        class="rounded border border-accent-strong bg-accent-strong px-3 py-1 text-ui text-white hover:bg-accent disabled:border-border disabled:bg-surface disabled:text-fg-dim"
        :disabled="!canAccept"
        @click="accept"
      >
        {{ acceptLabel }}
      </button>
    </footer>
  </div>
</template>
