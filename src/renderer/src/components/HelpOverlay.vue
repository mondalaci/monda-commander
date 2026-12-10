<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { HelpEntry, HelpPlacement } from '@renderer/lib/help'
import AppearanceSettings from '@renderer/components/AppearanceSettings.vue'

/**
 * The F1 help, drawn over the surface it explains rather than beside it. The
 * window takes one even veil, and each callout is a small tooltip with a pointer
 * to the element it is about — so the answer is attached to the thing the user
 * is looking at, not to a table of keys somewhere else, and nothing is boxed in.
 *
 * The content is `lib/help.ts`'s; this component only finds the elements, works
 * out where the cards fit, and draws. An entry names its element by a
 * `data-help` topic, so nothing here holds a ref into a component it does not
 * own. Placement is two-pass: the cards are rendered invisibly at first so they
 * can be measured, then each one is put in the first of its candidate positions
 * that is on screen and clear of the cards already placed.
 */
const props = defineProps<{ entries: HelpEntry[] }>()
const emit = defineEmits<{ (event: 'close'): void }>()

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface Spot {
  entry: HelpEntry
  /** The annotated element's box, in viewport coordinates. */
  rect: { left: number; top: number; width: number; height: number }
}

type ArrowSide = 'top' | 'bottom' | 'left' | 'right'

interface Placement {
  x: number
  y: number
  w: number
  h: number
  /** The side of the card the pointer leaves from. */
  side: ArrowSide
  /** Where along that side the pointer sits, from the card's own corner. */
  offset: number
  /** A card with no element to point at, placed in the quietest space instead. */
  free: boolean
}

interface Tip {
  left: number
  top: number
  width: number
  height: number
  path: string
}

const spots = ref<Spot[]>([])
const positions = ref<Record<string, Placement>>({})
const ready = ref(false)
/**
 * Whether the first placement has landed. The float is the *entrance*, not a
 * reaction to every re-layout: a resize re-measures the boxes without replaying
 * the whole choreography.
 */
const entered = ref(false)

/** The rendered cards, by entry id, for the measuring pass. */
const cards = new Map<string, HTMLElement>()

/**
 * The settings panel, which is a surface of its own rather than a callout: it is
 * fixed in the window's own corner, and the cards are placed around it as they
 * are around the exit badge.
 */
const settingsPanel = ref<HTMLElement | null>(null)

let frame: number | null = null
let poll: number | null = null
let panelObserver: ResizeObserver | null = null
let disposed = false
/** The entrance's two-frame wait is in progress; a later layout may measure but not restart it. */
let entrancePending = false

function setCard(id: string, el: unknown): void {
  if (el instanceof HTMLElement) cards.set(id, el)
  else cards.delete(id)
}

/** Every annotated element that is really on screen, freshly measured. */
function readSpots(): Spot[] {
  const next: Spot[] = []
  for (const entry of props.entries) {
    if (entry.free) {
      // A free card has no element of its own; its box is the whole surface it
      // floats over, and the placement pass finds its quiet corner.
      next.push({
        entry,
        rect: { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
      })
      continue
    }
    if (entry.selector === undefined) continue
    const el = document.querySelector(entry.selector)
    if (!(el instanceof HTMLElement)) continue
    const rect = el.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) continue
    next.push({
      entry,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    })
  }
  return next
}

function collect(): void {
  spots.value = readSpots()
  // A correction after the entrance — a resize, the font arriving, a poll that
  // noticed a moved row — must not blank the cards: clearing `ready` here made
  // every re-measure hide them and replay the final placement, which cut the
  // float off one frame in. Only the first placement starts from nothing.
  if (!entered.value && !entrancePending) {
    positions.value = {}
    ready.value = false
  }
}

function intersection(a: Box, b: Box): number {
  const width = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return width > 0 && height > 0 ? width * height : 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

/**
 * The nearest on-screen spot where a card of this size fits without touching
 * another. The side candidates are what a card *wants*; this is the guarantee
 * that no card is ever laid over another when there is anywhere else to put it —
 * a crowded corner loses to a little distance, never to an unreadable overlap.
 */
function freeSlot(
  from: { x: number; y: number },
  w: number,
  h: number,
  placed: Box[],
  vw: number,
  vh: number,
  margin: number
): { x: number; y: number } | null {
  const maxX = vw - w - margin
  const maxY = vh - h - margin
  if (maxX < margin || maxY < margin) return null

  let best: { x: number; y: number } | null = null
  let bestDistance = Infinity
  const step = 8
  for (let y = margin; y <= maxY; y += step) {
    for (let x = margin; x <= maxX; x += step) {
      const box: Box = { x, y, w, h }
      const crowded = placed.some(
        (other) =>
          intersection(box, {
            x: other.x - 10,
            y: other.y - 10,
            w: other.w + 20,
            h: other.h + 20
          }) > 0
      )
      if (crowded) continue
      const distance = (x - from.x) ** 2 + (y - from.y) ** 2
      if (distance < bestDistance) {
        bestDistance = distance
        best = { x, y }
      }
    }
  }
  return best
}

/**
 * The quietest place for a card that points at no element: the point of the
 * screen farthest from the bubbles already placed, nudged only a little toward
 * the middle so a big empty corner does not make it cling to the edge. This is
 * what lets a global card like file operations sit in the space between the
 * annotated controls rather than crowd the status bar.
 */
function freeSpot(
  w: number,
  h: number,
  placed: Box[],
  vw: number,
  vh: number,
  margin: number
): { x: number; y: number } | null {
  const maxX = vw - w - margin
  const maxY = vh - h - margin
  if (maxX < margin || maxY < margin) return null
  if (placed.length === 0) {
    return {
      x: clamp((vw - w) / 2, margin, maxX),
      y: clamp((vh - h) / 2, margin, maxY)
    }
  }

  let best: { x: number; y: number } | null = null
  let bestScore = -Infinity
  const step = 16
  for (let y = margin; y <= maxY; y += step) {
    for (let x = margin; x <= maxX; x += step) {
      const box: Box = { x, y, w, h }
      let blocked = false
      for (const other of placed) {
        if (
          intersection(box, {
            x: other.x - 12,
            y: other.y - 12,
            w: other.w + 24,
            h: other.h + 24
          }) > 0
        ) {
          blocked = true
          break
        }
      }
      if (blocked) continue

      let nearest = Infinity
      for (const other of placed) {
        const dx = x + w / 2 - (other.x + other.w / 2)
        const dy = y + h / 2 - (other.y + other.h / 2)
        nearest = Math.min(nearest, Math.hypot(dx, dy))
      }
      const centreDistance = Math.hypot(x + w / 2 - vw / 2, y + h / 2 - vh / 2)
      const score = nearest - centreDistance * 0.12
      if (score > bestScore) {
        bestScore = score
        best = { x, y }
      }
    }
  }
  return best
}

/**
 * Every position a card may take around its box, the wanted side first. Each
 * side offers several alignments — left/centre/right along a horizontal side,
 * top/centre/bottom along a vertical one — so a crowded corner can give way to a
 * free part of the same side. That is what keeps the callouts spread across the
 * window instead of all hanging off one edge of their elements.
 */
function candidates(
  rect: Spot['rect'],
  w: number,
  h: number,
  gap: number,
  preferred: HelpPlacement
): Array<{ x: number; y: number }> {
  const leftX = rect.left
  const centreX = rect.left + (rect.width - w) / 2
  const rightX = rect.left + rect.width - w
  const topY = rect.top
  const centreY = rect.top + (rect.height - h) / 2
  const bottomY = rect.top + rect.height - h
  const belowY = rect.top + rect.height + gap
  const aboveY = rect.top - h - gap
  const rightSideX = rect.left + rect.width + gap
  const leftSideX = rect.left - w - gap
  const insideX = [rect.left + 12, centreX, rect.left + rect.width - w - 12]
  const insideY = [rect.top + 12, centreY, rect.top + rect.height - h - 12]

  const sides: Record<HelpPlacement, Array<{ x: number; y: number }>> = {
    below: [leftX, centreX, rightX].map((x) => ({ x, y: belowY })),
    above: [leftX, centreX, rightX].map((x) => ({ x, y: aboveY })),
    right: [topY, centreY, bottomY].map((y) => ({ x: rightSideX, y })),
    left: [topY, centreY, bottomY].map((y) => ({ x: leftSideX, y })),
    // A big region has no outside room to spare, so it offers a grid inside
    // itself rather than only its four corners: when the top of a listing is
    // taken by the pane title, its card can still land in the middle of the
    // listing instead of being pushed below the footer's own callouts.
    inside: insideY.flatMap((y) => insideX.map((x) => ({ x, y })))
  }

  const order: HelpPlacement[] = [preferred, 'below', 'above', 'right', 'left', 'inside']
  const out: Array<{ x: number; y: number }> = []
  const seen = new Set<string>()
  for (const side of order) {
    for (const option of sides[side]) {
      const key = `${Math.round(option.x)}:${Math.round(option.y)}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(option)
    }
  }
  return out
}

/** The app's own chrome, placed after the pane cards so it yields the edges to them. */
const CHROME_TOPICS = new Set(['tabs', 'transfer-pill', 'terminal', 'divider'])

/**
 * Which card claims its space first. The pane's own regions go first — they are
 * the thing the user is looking at — then the inactive pane's one line, and the
 * window chrome last, where it can take a free edge rather than push the pane's
 * callouts out of the way.
 */
function layoutRank(entry: HelpEntry): number {
  // The tab strip sits at the very top and has only that one natural row; let
  // its card claim the row before the pane title, which has the whole title bar
  // across both panes to find another home in.
  if (entry.id === 'tabs') return -1
  // Free cards go last: they need the other bubbles' final boxes to find the
  // space between them.
  if (entry.free) return 3
  if (CHROME_TOPICS.has(entry.id)) return 2
  return entry.id === 'inactive-pane' ? 1 : 0
}

/**
 * Resolve after the browser has had a chance to paint the current state. Two
 * frames are deliberate: the first paints the card at its offset and invisible,
 * the second begins the transition from it. Without this the offset and the
 * final position are set in the same tick, so there is nothing for the browser
 * to transition *from* and the entrance is silently skipped.
 */
function paintedFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

/**
 * Measure the card, choose a side, and place it. Runs after the cards exist so
 * their real size is known rather than guessed: a wrapped hint group makes a
 * card taller than its text suggests, and a guess would overlap the next one.
 */
async function layout(): Promise<void> {
  if (disposed) return
  await nextTick()
  if (disposed) return

  const vw = window.innerWidth
  const vh = window.innerHeight
  const gap = 8
  const margin = 10
  const placed: Box[] = []
  const next: Record<string, Placement> = {}
  // The exit badge is fixed at the bottom centre and drawn above the cards, so
  // its space is reserved before anything is laid out; a card may not sit under
  // it and lose half its text.
  placed.push({ x: vw / 2 - 150, y: vh - 36, w: 300, h: 28 })

  // The settings panel is the other fixed surface, in the window's top-right
  // corner, so a card is placed around it rather than over it.
  if (settingsPanel.value !== null) {
    const panel = settingsPanel.value.getBoundingClientRect()
    placed.push({ x: panel.left, y: panel.top, w: panel.width, h: panel.height })
  }

  const ordered = [...spots.value].sort((a, b) => layoutRank(a.entry) - layoutRank(b.entry))

  for (const spot of ordered) {
    const card = cards.get(spot.entry.id)
    if (!card) continue

    const w = card.offsetWidth
    const h = card.offsetHeight

    if (spot.entry.free) {
      const cozy = freeSpot(w, h, placed, vw, vh, margin)
      const x = cozy?.x ?? margin
      const y = cozy?.y ?? margin
      next[spot.entry.id] = { x, y, w, h, side: 'top', offset: 0, free: true }
      placed.push({ x, y, w, h })
      continue
    }

    const options = candidates(spot.rect, w, h, gap, spot.entry.placement ?? 'below')

    let best: { x: number; y: number; score: number } | null = null
    for (let index = 0; index < options.length; index++) {
      const option = options[index]!
      const x = clamp(option.x, margin, vw - w - margin)
      const y = clamp(option.y, margin, vh - h - margin)
      const box: Box = { x, y, w, h }
      // The side is worth something, and so is not sitting on a card already
      // placed; a card that has to go off screen loses out to any that does not.
      // The padded intersection asks for a little air between neighbours too,
      // which is what keeps a run of callouts from clumping into one block.
      let score = index * 5
      for (const other of placed) {
        score += intersection(box, other) * 3
        score +=
          intersection(box, {
            x: other.x - 12,
            y: other.y - 12,
            w: other.w + 24,
            h: other.h + 24
          }) * 0.5
      }
      // Only real viewport overflow is penalised: being nudged in by the edge
      // margin is not a worse position, it is the edge margin doing its job.
      const overX = Math.max(0, -option.x) + Math.max(0, option.x + w - vw)
      const overY = Math.max(0, -option.y) + Math.max(0, option.y + h - vh)
      score += (overX + overY) * 5
      if (best === null || score < best.score) best = { x, y, score }
    }

    if (best === null) continue

    let x = best.x
    let y = best.y
    // A card may still be forced to overlap when every side is crowded. Walk
    // out to the nearest free spot rather than leaving two bubbles on top of
    // each other; its pointer tells the reader where it belongs from there.
    if (placed.some((other) => intersection({ x, y, w, h }, other) > 0)) {
      const free = freeSlot({ x, y }, w, h, placed, vw, vh, margin)
      if (free !== null) {
        x = free.x
        y = free.y
      }
    }

    // The pointer leaves the card on the side the element is on, and rides
    // along that side toward the element's centre so the arrow lands on it
    // rather than merely near it. A card that sits *inside* a big region has no
    // outside side to point from, so it points toward the region's middle.
    const centreX = spot.rect.left + spot.rect.width / 2
    const centreY = spot.rect.top + spot.rect.height / 2
    const right = x + w
    const bottom = y + h
    let side: ArrowSide
    let offset: number

    if (bottom <= spot.rect.top) {
      side = 'bottom'
      offset = clamp(centreX - x, 14, w - 14)
    } else if (y >= spot.rect.top + spot.rect.height) {
      side = 'top'
      offset = clamp(centreX - x, 14, w - 14)
    } else if (right <= spot.rect.left) {
      side = 'right'
      offset = clamp(centreY - y, 14, h - 14)
    } else if (x >= spot.rect.left + spot.rect.width) {
      side = 'left'
      offset = clamp(centreY - y, 14, h - 14)
    } else {
      const dx = centreX - (x + w / 2)
      const dy = centreY - (y + h / 2)
      const horizontal = Math.abs(dx) >= Math.abs(dy)
      side = horizontal ? (dx >= 0 ? 'right' : 'left') : dy >= 0 ? 'bottom' : 'top'
      offset = horizontal ? clamp(centreY - y, 14, h - 14) : clamp(centreX - x, 14, w - 14)
    }

    next[spot.entry.id] = { x, y, w, h, side, offset, free: false }
    placed.push({ x, y, w, h })
  }

  positions.value = next

  // The first placement is the entrance: let the offset, invisible state hit the
  // screen before revealing and settling the cards. Later layouts (a resize, a
  // row that moved) are just corrections and must not replay the choreography.
  if (!entered.value) {
    if (entrancePending) return
    entrancePending = true
    await paintedFrame()
    if (disposed) return
    entered.value = true
    ready.value = true
    entrancePending = false
    return
  }

  ready.value = true
}

/**
 * The pointer itself, in coordinates relative to the card it is a child of: a
 * small triangle whose base sits on the card's edge and whose tip points at the
 * element. Its base is left out of the path on purpose — the two slanted sides
 * are stroked, the base is not — so the arrow reads as part of the card's border
 * rather than as a box stuck to it. Being a child is also what lets card and
 * pointer float into place as one piece.
 */
function tipFor(placement: Placement): Tip {
  const { w, h, offset } = placement
  switch (placement.side) {
    // The card's absolute children are placed against its padding box, one
    // pixel inside its 1px border on every side; the -9/-8 and -3 shifts below
    // put the triangle's base on the border so it covers the border where it
    // joins the card.
    case 'top':
      return { left: offset - 9, top: -8, width: 16, height: 9, path: 'M1 8 L8 1 L15 8' }
    case 'bottom':
      return { left: offset - 9, top: h - 3, width: 16, height: 9, path: 'M1 1 L8 8 L15 1' }
    case 'left':
      return { left: -8, top: offset - 9, width: 9, height: 16, path: 'M8 1 L1 8 L8 15' }
    case 'right':
      return { left: w - 3, top: offset - 9, width: 9, height: 16, path: 'M1 1 L8 8 L1 15' }
  }
}

const tips = computed<Record<string, Tip>>(() => {
  const out: Record<string, Tip> = {}
  for (const spot of spots.value) {
    const placement = positions.value[spot.entry.id]
    if (placement && !placement.free) out[spot.entry.id] = tipFor(placement)
  }
  return out
})

/**
 * The short distance a card starts away from its resting place, opposite its
 * pointer. Opening moves it from there toward the arrow's tip; closing reverses
 * it. Every card therefore floats along its own arrow rather than sliding.
 */
function shiftFor(side: ArrowSide): { x: number; y: number } {
  switch (side) {
    case 'top':
      return { x: 0, y: 12 }
    case 'bottom':
      return { x: 0, y: -12 }
    case 'left':
      return { x: 12, y: 0 }
    case 'right':
      return { x: -12, y: 0 }
  }
}

function scheduleLayout(): void {
  if (disposed) return
  if (frame !== null) cancelAnimationFrame(frame)
  frame = requestAnimationFrame(() => {
    frame = null
    // A resize moves the annotated elements as well as the cards, so the boxes
    // are read again rather than re-used from the last pass.
    collect()
    void layout()
  })
}

function cardStyle(id: string): Record<string, string | number> {
  const position = positions.value[id]
  const shift = position && !position.free ? shiftFor(position.side) : { x: 0, y: 0 }
  return {
    left: `${position?.x ?? 0}px`,
    top: `${position?.y ?? 0}px`,
    opacity: ready.value && position ? 1 : 0,
    '--help-x': `${shift.x}px`,
    '--help-y': `${shift.y}px`
  }
}

watch(
  () => props.entries,
  async () => {
    if (disposed) return
    collect()
    await nextTick()
    await layout()
  }
)

/**
 * A card whose element has gone — a background transfer that finished while the
 * help was open, a row the listing replaced under the cursor — must not stay on
 * screen pointing at nothing, and a box that moved must be re-anchored. Re-reading
 * the boxes catches both (and a new element, such as a preview that just appeared)
 * without re-rendering the surface; `entries` changing is the other door, for when
 * the *subject* changes (a display, a mode).
 */
function refreshIfStale(): void {
  if (disposed) return
  const next = readSpots()
  const changed =
    next.length !== spots.value.length ||
    next.some((spot, index) => {
      const previous = spots.value[index]
      if (previous === undefined || previous.entry.id !== spot.entry.id) return true
      return (
        Math.abs(previous.rect.left - spot.rect.left) > 1 ||
        Math.abs(previous.rect.top - spot.rect.top) > 1 ||
        Math.abs(previous.rect.width - spot.rect.width) > 1 ||
        Math.abs(previous.rect.height - spot.rect.height) > 1
      )
    })
  if (!changed) return
  spots.value = next
  if (!entered.value && !entrancePending) {
    positions.value = {}
    ready.value = false
  }
  void layout()
}

onMounted(async () => {
  collect()
  await nextTick()
  await layout()
  window.addEventListener('resize', scheduleLayout)
  poll = window.setInterval(refreshIfStale, 500)
  // The panel's own height follows its words — the resolved palette is named only
  // while `System` is chosen, and wraps — so a card placed under the old box has
  // to be asked to move when the box changes.
  if (settingsPanel.value !== null) {
    panelObserver = new ResizeObserver(scheduleLayout)
    panelObserver.observe(settingsPanel.value)
  }
  // A font that arrives after the first measure changes how the cards wrap. If
  // it is already loaded the first measure used it, and re-laying out merely for
  // its sake would put a needless correction on top of the entrance.
  if (document.fonts.status !== 'loaded') {
    void document.fonts.ready.then(scheduleLayout)
  }
})

onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('resize', scheduleLayout)
  if (frame !== null) cancelAnimationFrame(frame)
  if (poll !== null) window.clearInterval(poll)
  panelObserver?.disconnect()
  panelObserver = null
})
</script>

<template>
  <div
    class="no-drag fixed inset-0 z-[100] select-none"
    :class="{ 'help-prepare': !entered }"
    role="dialog"
    aria-modal="true"
    aria-label="Interface help"
    @contextmenu.prevent
    @wheel.prevent
  >
    <!-- One even veil over the surface. Nothing is boxed in: the pointer on each
         card is what says which element the card belongs to. A press anywhere
         but a card leaves the mode, as the keyboard's F1 does. -->
    <div class="absolute inset-0 bg-black/35" @click="emit('close')"></div>

    <div
      v-for="spot in spots"
      :key="spot.entry.id"
      :ref="(el) => setCard(spot.entry.id, el)"
      class="help-card absolute w-max rounded-md border border-accent-strong/70 bg-surface shadow-2xl ring-1 ring-black/50"
      :class="[
        spot.entry.wide ? 'max-w-[340px]' : 'max-w-[260px]',
        ready ? 'pointer-events-auto' : 'pointer-events-none'
      ]"
      :style="cardStyle(spot.entry.id)"
    >
      <div class="px-2.5 py-1.5">
        <div class="mb-1 text-2xs font-medium tracking-wide text-fg-bright">
          {{ spot.entry.title }}
        </div>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-sm leading-tight">
          <span
            v-for="(hint, index) in spot.entry.hints"
            :key="index"
            class="inline-flex items-center gap-1.5"
          >
            <span v-if="hint.keys.length > 0" class="flex items-center gap-1">
              <kbd
                v-for="cap in hint.keys"
                :key="cap"
                class="rounded border border-border bg-bg-alt px-1 py-0.5 font-mono text-2xs text-fg-bright shadow-sm"
                >{{ cap }}</kbd
              >
            </span>
            <span class="text-fg">{{ hint.text }}</span>
          </span>
        </div>
      </div>

      <!-- The pointer is part of the card, so the two float and fade as one. -->
      <svg
        v-if="tips[spot.entry.id]"
        class="pointer-events-none absolute overflow-visible"
        :width="tips[spot.entry.id]?.width"
        :height="tips[spot.entry.id]?.height"
        :style="{
          left: `${tips[spot.entry.id]?.left ?? 0}px`,
          top: `${tips[spot.entry.id]?.top ?? 0}px`
        }"
        aria-hidden="true"
      >
        <path
          :d="tips[spot.entry.id]?.path"
          :style="{
            fill: 'var(--color-surface)',
            stroke: 'var(--color-accent-strong)',
            strokeOpacity: 0.7
          }"
          stroke-width="1"
          stroke-linejoin="round"
        />
      </svg>
    </div>

    <!-- The settings live on the help screen: one panel, in the corner the cards
         are placed around. It is interactive — the only part of this mode that
         is — so the keyboard lets its own keys through (`App.vue`). -->
    <div
      ref="settingsPanel"
      class="absolute right-3 top-3 rounded-md border border-accent-strong/70 bg-surface shadow-2xl ring-1 ring-black/50"
      role="group"
      aria-label="Settings"
    >
      <AppearanceSettings />
    </div>

    <!-- How to leave, always where the eye can find it, whatever else is on. -->
    <div
      class="pointer-events-none absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-accent-strong/60 bg-surface/95 px-3 py-1 text-2xs text-fg shadow-lg"
    >
      <span class="font-medium text-fg-bright">Help</span>
      <span class="text-fg-dim">F1 or Esc to close · click outside</span>
    </div>
  </div>
</template>
