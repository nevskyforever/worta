import { diagnostics } from './diagnostics/service'
import { reportFailure } from './diagnostics/reports'
import { safeError } from './diagnostics/events'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { IonicVue } from '@ionic/vue'

import '@ionic/vue/css/core.css'
import '@ionic/vue/css/normalize.css'
import '@ionic/vue/css/structure.css'
import '@ionic/vue/css/typography.css'
import '@ionic/vue/css/padding.css'
import '@ionic/vue/css/display.css'

import App from './App.vue'
import { initializePlatformRuntime } from './platform/runtime'
import router from './router'
import { useMotionStore } from './stores/motion'
import { useThemeStore } from './stores/theme'
import './theme/tokens.css'
import './theme/global.css'

export async function bootstrap(): Promise<void> {
  await initializePlatformRuntime()

  const app = createApp(App)
  const pinia = createPinia()

  app.use(pinia)
  diagnostics.record('application', 'runtime_start', 'succeeded')
  app.config.errorHandler = error => {
    reportFailure('vue_handler', 'application', 'load', error)
    diagnostics.record('application', 'runtime_start', 'failed', undefined, safeError(error), 'error')
  }
  window.addEventListener('unhandledrejection', event => {
    reportFailure('unhandled_rejection', 'application', 'load', event.reason)
    diagnostics.record('application', 'load', 'failed', undefined, safeError(event.reason), 'error')
  })
  window.addEventListener('error', event => {
    if (event.error) reportFailure('window_error', 'application', 'load', event.error)
  })
  router.onError(error => reportFailure('route_load', 'application', 'load', error))
  app.use(IonicVue)
  app.use(router)

  const theme = useThemeStore(pinia)
  theme.initialize()
  const motion = useMotionStore(pinia)
  motion.initialize()

  await router.isReady()
  app.mount('#app')
}
