<script setup lang="ts">
import type { ThemePreference } from '@shared/types'
import {
  animationsEnabled,
  resolvedTheme,
  setAnimations,
  setTheme,
  themePreference
} from '@renderer/composables/useAppearance'

/**
 * The app's appearance settings: the palette and whether its animations are
 * played. One component, drawn once — in the F1 help, which is where the app
 * keeps its settings — and reading the one state `useAppearance` owns.
 *
 * The palette is three answers, not two: a light window, a dark one, or the
 * desktop's own, which is the one that keeps following the desktop after it has
 * been chosen. The resolved palette is named beneath the row only while the
 * third is in force, since that is the one whose answer the user did not give.
 */
const THEMES: ReadonlyArray<{ value: ThemePreference; label: string; title: string }> = [
  { value: 'light', label: 'Light', title: 'Draw the window in the light palette' },
  { value: 'dark', label: 'Dark', title: 'Draw the window in the dark palette' },
  { value: 'system', label: 'System', title: 'Follow the desktop’s light or dark appearance' }
]
</script>

<template>
  <div data-help-settings class="flex w-72 flex-col gap-3 p-3 text-ui-sm">
    <div class="text-2xs font-medium tracking-wide text-fg-bright">Appearance</div>

    <div class="flex flex-col gap-1.5">
      <div class="text-fg">Theme</div>
      <div class="flex gap-1" role="group" aria-label="Theme">
        <button
          v-for="option in THEMES"
          :key="option.value"
          type="button"
          class="flex-1 rounded border px-1.5 py-1 transition-colors"
          :class="
            themePreference === option.value
              ? 'border-accent-strong bg-cursor-band text-fg-bright'
              : 'border-border bg-surface text-fg hover:bg-hover'
          "
          :title="option.title"
          :aria-pressed="themePreference === option.value"
          @click="setTheme(option.value)"
        >
          {{ option.label }}
        </button>
      </div>
      <p class="text-ui-sm text-fg-dim">
        <template v-if="themePreference === 'system'">
          The desktop asks for the {{ resolvedTheme }} palette; the app follows it as it changes.
        </template>
        <template v-else>
          System follows the desktop’s own light or dark appearance.
        </template>
      </p>
    </div>

    <div class="flex items-center justify-between gap-3 border-t border-border-subtle pt-2.5">
      <div class="min-w-0">
        <div id="appearance-animations-label" class="text-fg">Enable animations</div>
        <p class="text-ui-sm text-fg-dim">
          Transitions, sweeps and mode morphs.
        </p>
      </div>
      <button
        type="button"
        role="switch"
        :aria-checked="animationsEnabled"
        aria-labelledby="appearance-animations-label"
        class="relative h-4 w-7 shrink-0 rounded-full transition-colors"
        :class="animationsEnabled ? 'bg-accent-strong' : 'bg-border'"
        @click="setAnimations(!animationsEnabled)"
      >
        <!-- `left-0.5` is not decoration: an absolutely positioned child of a
             button would otherwise take its static position from the button's
             centred text, and the knob would ride off the track's right end. -->
        <span
          class="absolute left-0.5 top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-transform"
          :class="animationsEnabled ? 'translate-x-3' : 'translate-x-0'"
        ></span>
      </button>
    </div>
  </div>
</template>
