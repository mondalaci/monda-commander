<script setup lang="ts">
/**
 * The operations a relay's connect has gone through, one per line: the finished
 * steps checked in green and the one under way marked in the accent and bright.
 * The log itself belongs to whoever is waiting — `useWorkspace`'s per-pane log
 * while a pane comes up (drawn across the row for a tab opening, in the pane for
 * a host change), the target picker while a new host is added — and all draw it
 * the same way, so a step reads the same wherever the wait is happening.
 */
defineProps<{
  /** The operations, in the order they started; the last is the one under way. */
  steps: string[]
}>()
</script>

<template>
  <div class="flex min-w-0 flex-col gap-1 font-mono text-ui-sm">
    <div
      v-for="(step, index) in steps"
      :key="`${index}:${step}`"
      class="flex min-w-0 items-baseline gap-2"
    >
      <span
        class="w-2 shrink-0 text-center"
        :class="index === steps.length - 1 ? 'text-accent-strong' : 'text-runnable'"
        aria-hidden="true"
        >{{ index === steps.length - 1 ? '›' : '✓' }}</span
      >
      <span
        class="min-w-0 truncate"
        :class="index === steps.length - 1 ? 'text-fg-bright' : 'text-fg-dim'"
        >{{ step }}</span
      >
    </div>
  </div>
</template>
