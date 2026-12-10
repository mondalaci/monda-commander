import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Where the app's own files sit relative to the built main process. electron-vite
 * bundles every main module into one file under `out/main`, so `import.meta.dirname`
 * is the same whoever asks — which is what lets the picker window and the main
 * window resolve the same preload and icon without one importing the other.
 */
export const APP_BACKGROUND = '#1e1e1e'
export const APP_BACKGROUND_LIGHT = '#f3f3f3'
export const APP_ICON = join(import.meta.dirname, '..', '..', 'resources', 'icon.png')

/** The preload the windows share: ESM when the build produced it, CJS otherwise. */
export function resolvePreload(): string {
  const candidates = ['index.mjs', 'index.js'].map((file) =>
    join(import.meta.dirname, '..', 'preload', file)
  )
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[1]!
}
