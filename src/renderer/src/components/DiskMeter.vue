<script setup lang="ts">
import { computed } from 'vue'
import {
  compactSize,
  DISK_LABEL,
  DISK_LABEL_DARK,
  DISK_LABEL_SHADOW,
  DISK_TRACK,
  diskFill,
  isBrightFill,
  usedFraction,
  usedPercent
} from '@renderer/lib/diskUsage'

/**
 * The occupancy bar, drawn the one way in both places it appears: the pane
 * title's chip and a row of the filesystems dropdown. The reading rides inside
 * the bar, so it costs no width of its own.
 *
 * The label's colour follows the fill under it. On the cursor band's blue/grey
 * the palette's ordinary ink is the right reading; on the warning gold and the
 * full red it is not — white on that gold was the one place this bar lost its
 * contrast — so the stretch of the label the fill covers is drawn near-black
 * instead, clipped at the fill's own edge. The rest of the label keeps the
 * palette's ink on the track, which is why the two halves can meet mid-word and
 * still read.
 */
const props = defineProps<{
  used: number
  total: number
  /** Whether the pane is focused, which sets the ordinary fill's hue. */
  active: boolean
  /** The bar's height: the title's chip is a row taller than a menu row's meter. */
  height?: string
}>()

const percent = computed(() => usedPercent({ used: props.used, total: props.total }))
const fraction = computed(() => usedFraction({ used: props.used, total: props.total }))

const usedLabel = computed(() => compactSize(props.used))
const totalLabel = computed(() => compactSize(props.total))
const fillWidth = computed(() => `${fraction.value * 100}%`)
const fill = computed(() => diskFill(percent.value, props.active))
const bright = computed(() => isBrightFill(percent.value))

/**
 * The fill's own edge, as a clip on the dark copy: everything left of it is the
 * filled stretch, so exactly the glyphs the fill is behind turn dark.
 */
const fillClip = computed(() => `inset(0 ${(1 - fraction.value) * 100}% 0 0)`)

/**
 * The other side of that edge, for the white copy. The two are complements, so
 * no glyph is ever drawn twice: a copy laid over the other would leave the
 * white text's antialiased edges showing round the dark one as a pale shadow.
 */
const trackClip = computed(() => `inset(0 0 0 ${fraction.value * 100}%)`)
</script>

<template>
  <span
    class="relative flex items-center justify-center overflow-hidden rounded-[3px] px-1.5 text-2xs leading-none whitespace-nowrap"
    :class="height ?? 'h-4'"
    :style="{ background: DISK_TRACK }"
  >
    <span
      class="absolute inset-y-0 left-0 transition-[width] duration-300"
      :style="{ width: fillWidth, backgroundColor: fill }"
    ></span>

    <!-- The reading: the sizer, and the only visible copy while the fill under
         it is dark. Hidden — not removed — when the fill is bright, because it
         is what gives the bar its width. -->
    <span
      class="relative z-10 flex items-center"
      :style="{
        visibility: bright ? 'hidden' : 'visible',
        color: DISK_LABEL,
        textShadow: DISK_LABEL_SHADOW
      }"
    >
      <span>{{ usedLabel }} / {{ totalLabel }}</span>
    </span>

    <template v-if="bright">
      <!-- The stretch of the reading over the fill, dark: the one the eye reads
           where the gold or the red would leave white unreadable. -->
      <span
        class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-1.5"
        :style="{ clipPath: fillClip }"
        aria-hidden="true"
      >
        <span class="flex items-center" :style="{ color: DISK_LABEL_DARK }">
          <span>{{ usedLabel }} / {{ totalLabel }}</span>
        </span>
      </span>
      <!-- The rest, over the track, in the palette's ink — clipped to exactly the
           other side of the fill's edge, so the two copies never overlap. -->
      <span
        class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-1.5"
        :style="{ clipPath: trackClip }"
        aria-hidden="true"
      >
        <span
          class="flex items-center"
          :style="{ color: DISK_LABEL, textShadow: DISK_LABEL_SHADOW }"
        >
          <span>{{ usedLabel }} / {{ totalLabel }}</span>
        </span>
      </span>
    </template>
  </span>
</template>
