<script setup lang="ts">
import { computed } from 'vue'
import { formatSize } from '@renderer/lib/format'
import { usedPercent } from '@renderer/lib/diskUsage'
import DiskMeter from '@renderer/components/DiskMeter.vue'
import type { DiskUsage } from '@shared/types'
import type { MountMenuAnchor } from '@renderer/lib/mountMenu'

const props = defineProps<{
  usage: DiskUsage | null
  /** Whether this is the focused pane, which sets the ordinary fill's hue. */
  active: boolean
}>()

const emit = defineEmits<{
  /**
   * The chip was clicked: drop the machine's filesystems down from it. The app
   * owns that menu — it is one more surface the keyboard model has to know about
   * — so this is only the request, carrying the chip's bottom-right corner for
   * the menu to hang from.
   */
  (event: 'mounts', anchor: MountMenuAnchor): void
}>()

const total = computed(() => props.usage?.total ?? 0)
const used = computed(() => props.usage?.used ?? 0)
const free = computed(() => props.usage?.free ?? 0)

const percent = computed(() => usedPercent(props.usage))

const fullTitle = computed(() => {
  const parts = [
    `${formatSize(used.value)} of ${formatSize(total.value)} used (${percent.value}%)`,
    `${formatSize(free.value)} free`
  ]
  if (props.usage?.mount) parts.push(`mounted at ${props.usage.mount}`)
  parts.push('', 'Other filesystems…')
  return parts.join('\n')
})

/**
 * The chip's bottom-right corner in client coordinates. The menu is drawn at the
 * window's level rather than in the title bar, because the pane's content is
 * clipped to its own box (a display's blur is not), and a dropdown inside it
 * would be cut off at the title's edge.
 */
function requestMounts(event: MouseEvent): void {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  emit('mounts', {
    right: box.right,
    bottom: box.bottom,
    center: box.left + box.width / 2
  })
}
</script>

<template>
  <!-- The chip sits on the passive pane background and is the pointer door to
       the machine's other filesystems; the reading itself is the meter's. -->
  <button
    v-if="usage"
    type="button"
    class="flex shrink-0 items-center overflow-hidden rounded-[2px] border border-border transition-colors hover:border-fg-dim"
    :style="{ background: 'var(--color-surface)' }"
    :title="fullTitle"
    aria-label="Other filesystems"
    aria-haspopup="menu"
    @click.stop="requestMounts"
  >
    <DiskMeter :used="used" :total="total" :active="active" />
  </button>
</template>
