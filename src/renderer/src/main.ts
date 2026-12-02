import { createApp } from 'vue'
import App from '@renderer/App.vue'
import { installTooltips } from '@renderer/lib/tooltip'
import '@renderer/styles/main.css'

createApp(App).mount('#app')

// Every hover text in the window is the app's own chip from here on: the native
// `title` is a platform drawing, and the app has a language of its own for what
// a pointer rests on (see `lib/tooltip.ts`).
installTooltips()
