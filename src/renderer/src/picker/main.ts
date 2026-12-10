import { createApp } from 'vue'
import Picker from '@renderer/picker/Picker.vue'
import { installTooltips } from '@renderer/lib/tooltip'
import { loadAppearance } from '@renderer/composables/useAppearance'
import '@renderer/styles/main.css'

// A window of its own, not `App.vue` in a mode: the picker has no workspace, no
// shell and no second pane, and the keyboard model it needs is three keys long.
// It shares the preload, the styles and the pane; see docs/design.md, "The file
// picker". The palette is read first for the reason `main.ts` gives: the dialog
// opens in the shade the app was left in.
async function start(): Promise<void> {
  await loadAppearance()
  createApp(Picker).mount('#app')

  installTooltips()
}

void start()
