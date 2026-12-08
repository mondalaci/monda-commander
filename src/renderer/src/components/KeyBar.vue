<script setup lang="ts">
import { KEY_BAR_ENTRIES, KEY_BAR_HIDE_TOOLTIP, KEY_BAR_SHOW_TOOLTIP } from '@shared/keyBar'

/**
 * The function key bar: the command row under the panes that the orthodox file
 * managers have always put there — F1 Help, F2 Menu, F3 View and so on, one slot
 * each, the whole width of the window.
 *
 * It is a door to the keyboard rather than a table of its own: a slot reports the
 * chord it is captioned with, and the app runs it through the same key model the
 * key does (`lib/keyBar.ts`). So the row can never promise a gesture the app would
 * not do in the pane that is in front, and it needs to know nothing about the
 * panes' state to stay honest.
 *
 * The chevron is the row's own toggle, pinned to its right end and *not* inside
 * the part that collapses: the height goes to nothing around it, so it stays in
 * the corner it was in — over the command line's right end while the row is away —
 * and is always the way back. The buttons take no focus (`mousedown.prevent`): the
 * row is pointer chrome over the panes' own keyboard, like a pane's title bar.
 */
defineProps<{
  /** Whether the row is open. Its own height is what changes; the chevron stays. */
  shown: boolean
}>()

const emit = defineEmits<{
  (event: 'run', chord: string): void
  (event: 'toggle'): void
}>()
</script>

<template>
  <div class="relative shrink-0" data-help="keybar">
    <!-- The row. `overflow-hidden` is what lets the height go to nothing without
         the slots being drawn over the command line; the transition is the
         terminal's own timing, since the two share the bottom of the window. -->
    <div
      class="overflow-hidden transition-[height] duration-150 ease-out"
      :class="shown ? 'h-6' : 'h-0'"
    >
      <div
        class="flex h-6 items-stretch divide-x divide-border-subtle border-t border-border bg-surface pr-8"
      >
        <button
          v-for="entry in KEY_BAR_ENTRIES"
          :key="entry.key"
          type="button"
          class="group flex min-w-0 flex-1 items-center justify-center gap-1.5 px-2 transition-colors hover:bg-hover"
          @mousedown.prevent
          @click="emit('run', entry.key)"
        >
          <!-- The key is drawn as the app's own key cap (the commit bar's), so a
               slot reads as the key it is rather than as a word to guess at. -->
          <kbd
            class="rounded border border-border bg-bg-alt px-1 py-0.5 font-mono text-2xs leading-none text-fg-dim transition-colors group-hover:border-fg-dim group-hover:text-fg"
            >{{ entry.key }}</kbd
          >
          <span class="truncate text-ui-sm text-fg-dim transition-colors group-hover:text-fg"
            >{{ entry.label }}</span
          >
        </button>
      </div>
    </div>

    <!-- The door back. Drawn over the last 24px of the column so it is in the same
         place whether the row is open or away: the bar collapses around it rather
         than carrying it down out of reach. -->
    <button
      type="button"
      class="absolute right-1 bottom-0.5 flex h-5 w-5 items-center justify-center rounded border border-border bg-surface text-fg-dim transition-colors hover:bg-hover hover:text-fg"
      :title="shown ? KEY_BAR_HIDE_TOOLTIP : KEY_BAR_SHOW_TOOLTIP"
      :aria-label="shown ? KEY_BAR_HIDE_TOOLTIP : KEY_BAR_SHOW_TOOLTIP"
      :aria-expanded="shown"
      @mousedown.prevent
      @click="emit('toggle')"
    >
      <svg
        viewBox="0 0 24 24"
        class="h-3 w-3 transition-transform duration-150 ease-out"
        :class="shown ? '' : 'rotate-180'"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M6 9l6 6 6-6" />
      </svg>
    </button>
  </div>
</template>
