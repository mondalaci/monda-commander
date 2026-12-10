import { createApp } from 'vue'
import App from '@renderer/App.vue'
import { installTooltips } from '@renderer/lib/tooltip'
import { loadAppearance } from '@renderer/composables/useAppearance'
import '@renderer/styles/main.css'

/**
 * The remembered palette is read before the window is mounted: the first paint
 * is then already the shade the app was left in, rather than a dark frame that
 * settles into a light window once the state file has answered.
 */
async function start(): Promise<void> {
  await loadAppearance()
  createApp(App).mount('#app')

  // Every hover text in the window is the app's own chip from here on: the native
  // `title` is a platform drawing, and the app has a language of its own for what
  // a pointer rests on (see `lib/tooltip.ts`).
  installTooltips()
}

void start()
