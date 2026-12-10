import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, nativeTheme } from 'electron'
import type { AppearanceState, ThemePreference } from '@shared/types'
import { APP_BACKGROUND, APP_BACKGROUND_LIGHT } from './appPaths'

/**
 * How the app looks, kept on disk so the window opens the way it was left: the
 * palette and whether the app's animations are played. Both are deliberate
 * answers — a light window that came back dark would make the choice look like it
 * did not stick — so they live beside the hide mode and the quick cd list rather
 * than in a workspace.
 *
 * `system` is the desktop's preference, resolved here for the window's own
 * background as well as in the renderer for the page: the two must agree, or a
 * light window would flash its dark backing between a resize and the repaint.
 */
const DEFAULT_APPEARANCE: AppearanceState = { theme: 'dark', animations: true }

function statePath(): string {
  return join(app.getPath('userData'), 'appearance.json')
}

/** A state holding only the values this build knows. */
function sanitizeAppearance(state: Partial<AppearanceState> | null | undefined): AppearanceState {
  const theme: ThemePreference =
    state?.theme === 'light' || state?.theme === 'system' || state?.theme === 'dark'
      ? state.theme
      : DEFAULT_APPEARANCE.theme
  return { theme, animations: state?.animations !== false }
}

/**
 * The remembered appearance. Absent or unreadable state answers the app's own
 * dark palette with its animations on — what the window was before the choice
 * existed.
 */
export function readAppearance(): AppearanceState {
  try {
    return sanitizeAppearance(JSON.parse(readFileSync(statePath(), 'utf8')) as Partial<AppearanceState>)
  } catch {
    return { ...DEFAULT_APPEARANCE }
  }
}

export function writeAppearance(state: Partial<AppearanceState> | null | undefined): AppearanceState {
  const appearance = sanitizeAppearance(state)
  try {
    const file = statePath()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(appearance))
  } catch {
    // A preference that cannot be written is not worth failing the gesture over;
    // the next change tries again.
  }
  return appearance
}

/** The palette a preference resolves to, with `system` asked of the desktop. */
export function resolvedTheme(theme: ThemePreference): 'light' | 'dark' {
  if (theme === 'system') return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  return theme
}

/**
 * The colour the window is backed with before the page paints, and wherever it
 * can show through. It follows the resolved palette, so the moment before the
 * renderer draws is the same shade as the page arriving.
 */
export function windowBackground(state: AppearanceState = readAppearance()): string {
  return resolvedTheme(state.theme) === 'light' ? APP_BACKGROUND_LIGHT : APP_BACKGROUND
}
