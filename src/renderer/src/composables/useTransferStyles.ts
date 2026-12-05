import { ref } from 'vue'

/**
 * The transfer dialog's ghost-row comparison, cycled in the running app by the
 * development chord in `shared/transfer.ts` so the alternatives can be judged
 * against real transfers rather than imagined.
 *
 * - `outline` — found files as outlined rows, no track: "known, not started".
 * - `rail` — a plain list with a rail at the left, the newest one accented.
 * - `chips` — soft `surface-2` rows, card-like.
 * - `filled` — the thick empty bars the dialog first drew.
 */
export type GhostStyle = 'outline' | 'rail' | 'chips' | 'filled'

const GHOST_ORDER: GhostStyle[] = ['chips', 'outline', 'rail', 'filled']

/** The ghost presentation in use; the shipped one is the soft chips. */
export const ghostStyle = ref<GhostStyle>('chips')

/** The presentation just switched to, flashed for a moment so the chord is seen. */
export const ghostStyleNotice = ref<GhostStyle | null>(null)

let ghostTimer: number | null = null

/** Move to the next ghost presentation, and flash its name. */
export function cycleGhostStyle(): void {
  const at = GHOST_ORDER.indexOf(ghostStyle.value)
  ghostStyle.value = GHOST_ORDER[(at + 1) % GHOST_ORDER.length] ?? 'outline'
  ghostStyleNotice.value = ghostStyle.value
  if (ghostTimer !== null) window.clearTimeout(ghostTimer)
  ghostTimer = window.setTimeout(() => {
    ghostStyleNotice.value = null
  }, 1600)
}
