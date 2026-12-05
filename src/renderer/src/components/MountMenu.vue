<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { usedPercent } from '@renderer/lib/diskUsage'
import DiskMeter from '@renderer/components/DiskMeter.vue'
import type { MountMenuAnchor } from '@renderer/lib/mountMenu'
import type { TargetApi } from '@renderer/lib/targetApi'
import type { MountUsage } from '@shared/types'

/**
 * The machine's filesystems, dropped down from the pane title's occupancy chip:
 * every mount a user can browse, each with the same bar and reading the chip
 * carries, so the whole machine's storage reads in one place. The list is read
 * when the menu opens rather than kept, because a disk fills between one look and
 * the next.
 *
 * The menu is the app's, like the pane menu: it is a surface the keyboard model
 * has to know about, so App.vue opens and closes it and this only draws it. A row
 * is a place, so picking one moves the asking pane there.
 */
const props = defineProps<{
  /** The chip's bottom-right corner, in client coordinates. */
  anchor: MountMenuAnchor
  /** The pane's own target: a host's mounts are the host's to list. */
  api: TargetApi
  /** The pane's path, so the mount it is on is offered whatever its type. */
  path: string
  /** The mount the chip is showing, marked in the list. */
  current: string | null
}>()

const emit = defineEmits<{
  (event: 'choose', mount: string): void
  (event: 'close'): void
}>()

const panel = ref<HTMLElement | null>(null)

/**
 * Whether the menu is still on screen. The mount list is a round trip on a host,
 * so an answer that lands after the menu was dismissed must not be written into
 * a component that is going away.
 */
let alive = true
onBeforeUnmount(() => {
  alive = false
})

const mounts = ref<MountUsage[] | null>(null)
const failure = ref<string | null>(null)
const rows = computed(() => mounts.value ?? [])

/** The row the keyboard is on. */
const active = ref(0)

/**
 * Where the menu ends up, and how tall it may be: it hangs under the chip and
 * never past the window's bottom, so a machine with many mounts scrolls its list
 * rather than losing the rows that fell off the screen. Placed only once it has
 * measured itself, drawn invisible for that one frame.
 */
const position = ref({ x: props.anchor.right, y: props.anchor.bottom + 8, maxHeight: 0 })
/** The point's centre, in the panel's own coordinates. */
const caret = ref(16)
const placed = ref(false)
const EDGE = 6
/** How far from the panel's corners the point may stand, so it never falls off one. */
const CARET_INSET = 14

async function place(): Promise<void> {
  await nextTick()
  const box = panel.value?.getBoundingClientRect()
  if (!box) return
  const y = props.anchor.bottom + 8
  const x = Math.max(EDGE, Math.min(props.anchor.right - box.width, window.innerWidth - box.width - EDGE))
  position.value = {
    x,
    y,
    maxHeight: Math.max(96, window.innerHeight - y - EDGE)
  }
  // The point aims at the chip's centre; when the panel had to be held inside
  // the window its corner no longer sits under the chip, so the point is kept
  // inside the panel rather than pointing at where the chip is not.
  caret.value = Math.max(CARET_INSET, Math.min(props.anchor.center - x, box.width - CARET_INSET))
  placed.value = true
}

onMounted(async () => {
  await place()
  // The focus waits for the placement: an invisible element cannot hold the
  // keyboard, and without it the arrows would drive the shell behind the menu.
  await nextTick()
  panel.value?.focus()

  try {
    const result = await props.api.fs.mounts(props.path)
    if (!alive) return
    if (result.ok) {
      mounts.value = result.data
      // The keyboard starts where the pane is, not at the top of the list.
      const at = result.data.findIndex((row) => row.mount === props.current)
      if (at >= 0) active.value = at
    } else {
      failure.value = `${result.error.code}: ${result.error.message}`
    }
  } catch (error) {
    if (!alive) return
    failure.value = error instanceof Error ? error.message : 'The mounts could not be read'
  }
  await place()
})

function step(delta: number): void {
  const count = rows.value.length
  if (count === 0) return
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
      active.value = Math.max(0, rows.value.length - 1)
      break
    case 'Enter':
      event.preventDefault()
      choose(active.value)
      break
    case 'Tab':
      // The menu is the whole of the keyboard while it is up, so Tab is not a way
      // out of it: Escape, or a click outside, is.
      event.preventDefault()
      break
  }
}

function choose(index: number): void {
  const row = rows.value[index]
  if (row) emit('choose', row.mount)
}

function percentOf(row: MountUsage): number {
  return usedPercent(row)
}

/**
 * Whether a key that reached the app is this menu's own. The menu drives itself
 * from the keys that land on it, which is what holding the focus means; App.vue
 * uses this to tell those from a key that arrived while the focus had gone
 * elsewhere, which it drops rather than let drive the pane behind the menu.
 */
function ownsKey(target: EventTarget | null): boolean {
  return target instanceof Node && panel.value?.contains(target) === true
}

defineExpose({ ownsKey })
</script>

<template>
  <!-- The whole window is the menu's backdrop: a press anywhere outside it is a
       dismissal, and nothing behind it is reachable while it is up. -->
  <div class="fixed inset-0 z-50" @mousedown="$emit('close')" @contextmenu.prevent>
    <div
      class="absolute"
      :class="placed ? '' : 'invisible'"
      :style="{ left: `${position.x}px`, top: `${position.y}px` }"
      @mousedown.stop
    >
      <div
        ref="panel"
        tabindex="-1"
        role="menu"
        class="flex w-72 flex-col overflow-hidden rounded-md border border-border bg-surface text-ui shadow-xl outline-none"
        :style="{ maxHeight: `${position.maxHeight}px` }"
        @keydown="onKey"
        @contextmenu.prevent
      >
        <p class="shrink-0 border-b border-border-subtle px-3 pb-1.5 pt-1 text-ui-sm text-fg-dim">
          Mounted filesystems
        </p>

        <p v-if="mounts === null && failure === null" class="px-3 py-2 text-ui-sm text-fg-dim">
          Reading the mounted filesystems…
        </p>
        <p v-else-if="failure" class="px-3 py-2 text-ui-sm text-danger">{{ failure }}</p>
        <p v-else-if="rows.length === 0" class="px-3 py-2 text-ui-sm text-fg-dim">
          This host does not list its filesystems.
        </p>

        <div v-else class="min-h-0 flex-1 overflow-y-auto">
          <button
            v-for="(row, index) in rows"
            :key="row.mount"
            type="button"
            role="menuitem"
            class="flex w-full flex-col gap-1 px-3 py-1.5 text-left"
            :class="index === active ? 'bg-accent/25 text-fg-bright' : 'text-fg hover:bg-hover'"
            @mouseenter="active = index"
            @click="choose(index)"
          >
            <span class="flex w-full items-baseline justify-between gap-2">
              <span class="min-w-0 truncate font-mono text-ui-sm">{{ row.mount }}</span>
              <span
                class="flex shrink-0 items-center gap-1.5 text-2xs"
                :class="index === active ? 'text-fg-bright' : 'text-fg-dim'"
              >
                <span v-if="row.mount === current" class="uppercase tracking-wide">current</span>
                <span>{{ percentOf(row) }}%</span>
              </span>
            </span>
            <!-- What the mount is and where it comes from, read in the tile rather
                 than in a hover text: a menu row is meant to be read at a glance,
                 and a tooltip over the list hides the rows underneath it. -->
            <span class="flex min-w-0 items-baseline gap-1 text-2xs text-fg-dim">
              <span class="shrink-0">{{ row.fsType }}</span>
              <span class="shrink-0 opacity-60">·</span>
              <span class="min-w-0 truncate font-mono">{{ row.source }}</span>
            </span>
            <!-- The same meter the chip draws, so a row and the title above it
                 can never disagree about what "full" looks like. -->
            <DiskMeter :used="row.used" :total="row.total" :active="true" height="h-3" />
          </button>
        </div>
      </div>

      <!-- The point: a diamond straddling the panel's top edge, aimed at the
           chip it dropped from — the same select's pointer the host picker has.
           It is drawn after the panel so its body covers the border line it
           stands on, rather than being cut by it. -->
      <span
        class="absolute -top-[5px] z-10 h-2.5 w-2.5 rotate-45 rounded-[2px] border-l border-t border-border bg-surface"
        :style="{ left: `${caret - 5}px` }"
        aria-hidden="true"
      ></span>
    </div>
  </div>
</template>
