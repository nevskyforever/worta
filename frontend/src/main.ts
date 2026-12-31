import { applicationFailure, diagnostics } from './diagnostics/service'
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
  app.config.errorHandler = error => applicationFailure('vue_handler', error)
  window.addEventListener('unhandledrejection', event => applicationFailure('unhandled_rejection', event.reason))
  window.addEventListener('error', event => {
    if (event.error) applicationFailure('window_error', event.error)
  })
  router.onError(error => applicationFailure('route_load', error))
  app.use(IonicVue)
  app.use(router)

  const theme = useThemeStore(pinia)
  theme.initialize()
  const motion = useMotionStore(pinia)
  motion.initialize()

  await router.isReady()
  app.mount('#app')
  if (!window.__NFPROGRESS_RUNTIME__?.startupError) diagnostics.record('application', 'runtime_start', 'succeeded')
}
