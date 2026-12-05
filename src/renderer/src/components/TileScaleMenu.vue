<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { THUMB_SCALE_STEPS, thumbScaleLabel } from '@shared/viewMode'
import type { TileScaleMenuAnchor } from '@renderer/lib/tileScaleMenu'

/**
 * The thumbnail wall's tile sizes, dropped down from the magnifier in the pane
 * title. It is the same ladder `Ctrl+=` / `Ctrl+-` walk and `Ctrl+0` resets, so
 * the list is a pointer door to the same state rather than a second scale.
 *
 * The list is the app's, as the filesystems menu and the row menu are: it is a
 * surface the keyboard model has to know about, so App.vue opens and closes it
 * and this only draws it, picks a rung and reports when the pointer has gone.
 */
const props = defineProps<{
  /** The trigger's box, in client coordinates. */
  anchor: TileScaleMenuAnchor
  /** The rung the wall is on, marked in the list. */
  current: number
}>()

const emit = defineEmits<{
  (event: 'choose', step: number): void
  (event: 'close'): void
}>()

const panel = ref<HTMLElement | null>(null)

/** The row the keyboard is on. */
const active = ref(Math.min(Math.max(props.current, 0), THUMB_SCALE_STEPS.length - 1))

/**
 * Where the list ends up: centred under the trigger, and flipped above it when
 * there is no room below. Placed only once it has measured itself, drawn
 * invisible for that one frame.
 */
const position = ref({ x: 0, y: 0 })
/** The point's centre, in the panel's own coordinates. */
const caret = ref(16)
const placed = ref(false)
/** Whether the list had to open above the trigger rather than below it. */
const flipped = ref(false)
const EDGE = 6
const CARET_INSET = 12
const GAP = 6

async function place(): Promise<void> {
  await nextTick()
  const box = panel.value?.getBoundingClientRect()
  if (!box) return
  const x = Math.max(EDGE, Math.min(props.anchor.center - box.width / 2, window.innerWidth - box.width - EDGE))
  const below = props.anchor.bottom + GAP
  flipped.value = below + box.height > window.innerHeight - EDGE
  const y = flipped.value
    ? Math.max(EDGE, props.anchor.top - box.height - GAP)
    : below
  position.value = { x, y }
  caret.value = Math.max(CARET_INSET, Math.min(props.anchor.center - x, box.width - CARET_INSET))
  placed.value = true
}

onMounted(async () => {
  await place()
  // The focus waits for the placement: an invisible element cannot hold the
  // keyboard, and without it the arrows would drive the pane behind the list.
  await nextTick()
  panel.value?.focus()

  document.addEventListener('pointerdown', onDocumentPointerDown)
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('blur', onWindowBlur)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('blur', onWindowBlur)
})

/**
 * A press anywhere else puts the list away and is otherwise left to do what it
 * would have done — a popover, not a modal layer. The trigger is exempt: its
 * own handler is what closes the list as a second click.
 */
function onDocumentPointerDown(event: PointerEvent): void {
  const target = event.target
  if (!(target instanceof Node)) return
  if (panel.value?.contains(target)) return
  if (target instanceof Element && target.closest('[data-tile-scale-anchor]') !== null) return
  emit('close')
}

/** A moved window takes the trigger with it; the list would be left pointing at air. */
function onWindowResize(): void {
  emit('close')
}

function onWindowBlur(): void {
  emit('close')
}

function step(delta: number): void {
  const count = THUMB_SCALE_STEPS.length
  active.value = (active.value + delta + count) % count
}

function onKey(event: KeyboardEvent): void {
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      step(1)
      break
    case 'ArrowUp':
      event.preventDefault()
      step(-1)
      break
    case 'Home':
      event.preventDefault()
      active.value = 0
      break
    case 'End':
      event.preventDefault()
      active.value = THUMB_SCALE_STEPS.length - 1
      break
    case 'Enter':
    case ' ':
      event.preventDefault()
      choose(active.value)
      break
    case 'Escape':
      event.preventDefault()
      emit('close')
      break
    case 'Tab':
      // The list is the whole of the keyboard while it is up, so Tab is not a
      // way out of it: Escape, or a click outside, is.
      event.preventDefault()
      break
  }
}

function choose(index: number): void {
  if (index < 0 || index >= THUMB_SCALE_STEPS.length) return
  emit('choose', index)
}

/**
 * Whether a key that reached the app is this list's own. The list drives itself
 * from the keys that land on it, which is what holding the focus means; App.vue
 * uses this to tell those from a key that arrived while the focus had gone
 * elsewhere, which it drops rather than let drive the pane behind the list.
 */
function ownsKey(target: EventTarget | null): boolean {
  return target instanceof Node && panel.value?.contains(target) === true
}

defineExpose({ ownsKey })
</script>

<template>
  <!-- The list is a popover, not a layer: a press elsewhere dismisses it and
       still lands where it was aimed. The point below the panel is what ties it
       to the magnifier it dropped from. -->
  <div
    class="fixed z-50"
    :class="placed ? '' : 'invisible'"
    :style="{ left: `${position.x}px`, top: `${position.y}px` }"
    @pointerdown.stop
    @contextmenu.prevent
  >
    <div
      ref="panel"
      tabindex="-1"
      role="menu"
      aria-label="Tile size"
      class="flex w-28 flex-col overflow-hidden rounded-md border border-border bg-surface py-1 text-ui shadow-xl outline-none"
      @keydown="onKey"
      @contextmenu.prevent
    >
      <p class="shrink-0 px-3 pb-1 text-2xs uppercase tracking-wide text-fg-dim">Tile size</p>
      <button
        v-for="(_, index) in THUMB_SCALE_STEPS"
        :key="index"
        type="button"
        role="menuitemradio"
        class="flex h-6 w-full shrink-0 items-center justify-between px-3 text-left text-ui-sm tabular-nums"
        :class="
          index === active ? 'bg-accent/25 text-fg-bright' : 'text-fg hover:bg-hover'
        "
        :aria-checked="index === current"
        @mouseenter="active = index"
        @click="choose(index)"
      >
        <span>{{ thumbScaleLabel(index) }}</span>
        <svg
          v-if="index === current"
          viewBox="0 0 24 24"
          class="h-3 w-3 shrink-0"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m5 12.5 4.5 4.5L19 7" />
        </svg>
      </button>
    </div>

    <!-- The point: a diamond straddling the panel's edge nearest the trigger,
         aimed at the magnifier it dropped from. It is drawn after the panel so
         its body covers the border line it stands on, rather than being cut by
         it. -->
    <span
      class="absolute z-10 h-2.5 w-2.5 rotate-45 rounded-[2px] bg-surface"
      :class="
        flipped
          ? '-bottom-[5px] border-r border-b border-border'
          : '-top-[5px] border-l border-t border-border'
      "
      :style="{ left: `${caret - 5}px` }"
      aria-hidden="true"
    ></span>
  </div>
</template>
