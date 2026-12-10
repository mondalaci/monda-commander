import { ref } from 'vue'
import type { AppearanceState, ThemePreference } from '@shared/types'

/**
 * How the app looks: the palette and whether its animations are played.
 *
 * Both are the window's, like the hide mode — one answer for every pane, tab and
 * display — and both are remembered on disk, so a choice made once outlives the
 * launch. The palette is applied to the document element as `data-theme`, which
 * is what `styles/main.css` switches its tokens on, and the animations switch as
 * `data-animations`, which is the one rule every CSS transition and animation in
 * the app yields to.
 *
 * `system` is not a third palette: it is the desktop's preference, read through
 * `matchMedia` and watched, so a desktop that turns light overnight turns the app
 * with it. Naming a palette stops the following.
 */
export const themePreference = ref<ThemePreference>('dark')

/** Whether transitions, sweeps and mode morphs are played at all. */
export const animationsEnabled = ref(true)

/** The palette in force, which `system` resolves to. */
export const resolvedTheme = ref<'light' | 'dark'>('dark')

const systemLight = window.matchMedia('(prefers-color-scheme: light)')

function resolveTheme(): 'light' | 'dark' {
  if (themePreference.value === 'system') return systemLight.matches ? 'light' : 'dark'
  return themePreference.value
}

/**
 * Put the state on the document. Every token, and the animations switch, hangs
 * off the document element, so one assignment moves the whole window — including
 * anything already open, a display or an editor, which repaints from its own
 * colours rather than being rebuilt.
 */
function applyAppearance(): void {
  resolvedTheme.value = resolveTheme()
  const root = document.documentElement
  root.dataset.theme = resolvedTheme.value
  root.dataset.animations = animationsEnabled.value ? 'on' : 'off'
}

/**
 * Read the remembered appearance. Called before the window is mounted, so the
 * first paint is already the shade it was left in — a dark frame settling into a
 * light window is exactly what the wait is there to avoid.
 */
export async function loadAppearance(): Promise<void> {
  try {
    const state = await window.mc.appearance.get()
    themePreference.value = state.theme
    animationsEnabled.value = state.animations
  } catch {
    // A window that cannot read its state opens in the app's own palette, which
    // is what it would have been before the choice existed.
  }
  applyAppearance()
  // The desktop's answer changes under us while `system` is the choice; any
  // other preference ignores it.
  systemLight.addEventListener('change', () => {
    if (themePreference.value === 'system') applyAppearance()
  })
}

/** Write the state down, and draw whatever main says it really stored. */
async function persistAppearance(): Promise<void> {
  try {
    const stored: AppearanceState = await window.mc.appearance.set({
      theme: themePreference.value,
      animations: animationsEnabled.value
    })
    themePreference.value = stored.theme
    animationsEnabled.value = stored.animations
  } catch {
    // A preference that could not be written is still the one on screen; the
    // next change writes both again.
  }
  applyAppearance()
}

/** Choose a palette — one of the two, or the desktop's own. */
export async function setTheme(theme: ThemePreference): Promise<void> {
  if (theme === themePreference.value) return
  themePreference.value = theme
  applyAppearance()
  await persistAppearance()
}

/** Turn the app's motion on or off. */
export async function setAnimations(enabled: boolean): Promise<void> {
  if (enabled === animationsEnabled.value) return
  animationsEnabled.value = enabled
  applyAppearance()
  await persistAppearance()
}
