<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue'
import { formatSize } from '@renderer/lib/format'
import DiskMeter from '@renderer/components/DiskMeter.vue'
import type { DiskUsage } from '@shared/types'
import type { MountMenuAnchor, MountMenuRequest } from '@renderer/lib/mountMenu'

const props = defineProps<{
  usage: DiskUsage | null
  /** Whether this is the focused pane, which sets the ordinary fill's hue. */
  active: boolean
}>()

const emit = defineEmits<{
  /**
   * The chip was asked for the machine's filesystems: by a click, which engages
   * the menu, or by a hover, which only peeks. The app owns that menu — it is one
   * more surface the keyboard model has to know about — so this is only the
   * request, carrying the chip's box for the menu to hang from.
   */
  (event: 'mounts', request: MountMenuRequest): void
}>()

/** How long the pointer rests on the chip before its menu peeks out. */
const HOVER_OPEN_MS = 250

const total = computed(() => props.usage?.total ?? 0)
const used = computed(() => props.usage?.used ?? 0)

/** The reading is the button's own description; the hover text is the menu. */
const ariaLabel = computed(
  () => `Other filesystems — ${formatSize(used.value)} of ${formatSize(total.value)} used`
)

let hoverTimer: number | null = null

function cancelHover(): void {
  if (hoverTimer === null) return
  window.clearTimeout(hoverTimer)
  hoverTimer = null
}

onBeforeUnmount(cancelHover)

function anchorOf(element: HTMLElement): MountMenuAnchor {
  const box = element.getBoundingClientRect()
  return {
    left: box.left,
    top: box.top,
    right: box.right,
    bottom: box.bottom,
    center: box.left + box.width / 2
  }
}

/**
 * A click engages the menu: it takes the keyboard, and the arrows and Enter pick
 * with it. The pane's own pointer handling has already made the pane active.
 */
function clickMounts(event: MouseEvent): void {
  cancelHover()
  emit('mounts', { anchor: anchorOf(event.currentTarget as HTMLElement), focus: true })
}

/**
 * A hover only peeks — the menu opens under the pointer without taking the
 * keyboard from the shell — and the menu itself follows the pointer out. The wait
 * is what keeps the title bar from opening a menu on every pass across it.
 */
function hoverMounts(event: MouseEvent): void {
  if (hoverTimer !== null) return
  const element = event.currentTarget as HTMLElement
  hoverTimer = window.setTimeout(() => {
    hoverTimer = null
    emit('mounts', { anchor: anchorOf(element), focus: false })
  }, HOVER_OPEN_MS)
}
</script>

<template>
  <!-- The chip sits on the passive pane background and is the pointer door to
       the machine's other filesystems; the reading itself is the meter's. -->
  <button
    v-if="usage"
    type="button"
    data-mount-anchor
    class="flex shrink-0 items-center overflow-hidden rounded border border-border transition-colors hover:border-fg-dim"
    :style="{ background: 'var(--color-surface)' }"
    :aria-label="ariaLabel"
    aria-haspopup="menu"
    @click.stop="clickMounts"
    @mouseenter="hoverMounts"
    @mouseleave="cancelHover"
  >
    <!-- The meter is the chip's content box: 18px inside the 1px border above and
         below, so the chip stands 20px tall — the height of the pane title's other
         controls, which the 16px default (`h-4`) left it two pixels short of. -->
    <DiskMeter :used="used" :total="total" :active="active" height="h-[1.125rem]" />
  </button>
</template>
