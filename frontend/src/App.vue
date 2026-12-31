<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { workPositionsKey } from '@/cloud/workPositions'
import { IonApp, IonRouterOutlet } from '@ionic/vue'
import { RouterView } from 'vue-router'

import { QUOTA_EXCEEDED_EVENT } from '@/api/cloudStorage'
import { storageCopy } from '@/content/cloudStorage'
import { apiErrorMessage } from '@/api/client'
import TotpLoginDialog from '@/components/TotpLoginDialog.vue'
import { settingsApi } from '@/api/settings'
import UserAgreementGate from '@/components/agreement/UserAgreementGate.vue'
import DesktopLegalReview from '@/components/agreement/DesktopLegalReview.vue'
import { desktopNotifications } from '@/cloud/desktopNotifications'
import NotificationCenter from '@/components/ui/NotificationCenter.vue'
import NotificationStack from '@/components/ui/NotificationStack.vue'
import UpdatePrompt from '@/components/ui/UpdatePrompt.vue'
import AppShell from '@/layouts/AppShell.vue'
import { isWorkspaceWindow } from '@/platform/workspaceWindows'
import { skipE2eLegalGate } from '@/platform/e2eLegalGate'
import { currentPlatform, isDesktopTestProfile, supportsUpdateChecks } from '@/platform/runtime'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { isSupportedLanguage, useLocaleStore } from '@/stores/locale'
import { isMotionPreference, useMotionStore } from '@/stores/motion'
import { useNotificationsStore } from '@/stores/notifications'
import { isThemePreference, useThemeStore } from '@/stores/theme'
import { useUpdaterStore } from '@/stores/updater'
import router from '@/router'
import { onAdminSessionInvalidated } from '@/api/admin'
import type { SettingsResponse } from '@/types/content'

type BootstrapState = 'loading' | 'agreement' | 'ready' | 'error'

const locale = useLocaleStore()
const theme = useThemeStore()
const motion = useMotionStore()
const notifications = useNotificationsStore()
const updater = useUpdaterStore()
const cloudSession = useCloudSessionStore()
provide(workPositionsKey, {
  connected: id => cloudSession.canLoadWorkPosition(id),
  load: (eventId, signal) => cloudSession.loadWorkPosition(eventId, signal),
})
const syncedHistory = desktopNotifications(
  (signal, mark) => cloudSession.notificationHistory(signal, mark),
  () => notifications.gameHistory,
)
const cloudHistoryEnabled = computed(() => currentPlatform() === 'tauri' && cloudSession.authenticated
  && cloudSession.canRunCycle && ['ready', 'syncing', 'completed', 'remaining_work', 'retryable_error'].includes(cloudSession.status))
const t = locale.translate
function bootstrapText(source: string): string {
  const label = t(source)
  return label.replace(/nfprogress|worta/gi, 'worta')
}
const appIcon = '/icons/icon-192.webp'
const bootstrapState = ref<BootstrapState>('loading')
const bootstrapError = ref<string | null>(null)
let updateTimer: number | null = null
const WebAccountPage = defineAsyncComponent(() => import('@/pages/WebAccountPage.vue'))

function finishStartup() {
  document.getElementById('worta-startup')?.remove()
}

function quotaRejected() {
  notifications.error(storageCopy(locale.language).rejected)
}

onMounted(() => {
  window.addEventListener(QUOTA_EXCEEDED_EVENT, quotaRejected)
  // The account page mounts asynchronously, after this root component.
  if (!router.currentRoute.value.meta.webAccount) finishStartup()
})
const workspaceWindow = isWorkspaceWindow()
const isStandaloneRoute = computed(() => router.currentRoute.value.meta.admin === true
  || router.currentRoute.value.meta.standalone === true)

function startAutomaticUpdateChecks(): void {
  if (!supportsUpdateChecks() || updateTimer !== null) return
  void updater.checkForUpdates()
  updateTimer = window.setInterval(() => {
    void updater.checkForUpdates()
  }, 60 * 60 * 1000)
}

async function applyBackendPreferences(settings: SettingsResponse): Promise<void> {
  if (isThemePreference(settings.values.frontend_theme)) {
    theme.setPreference(settings.values.frontend_theme)
  }
  motion.setPreference(
    isMotionPreference(settings.values.frontend_motion)
      ? settings.values.frontend_motion
      : 'full',
  )
  const language = isSupportedLanguage(settings.values.language)
    ? settings.values.language
    : locale.language
  notifications.setDurationSeconds(settings.values.notification_display_time)
  await locale.setLanguage(language)
}

async function bootstrapApplication(): Promise<void> {
  bootstrapState.value = 'loading'
  bootstrapError.value = null
  try {
    const settings = await settingsApi.get()
    await applyBackendPreferences(settings)
    bootstrapState.value = settings.values.user_agreement === true || isDesktopTestProfile() || skipE2eLegalGate() ? 'ready' : 'agreement'
    if (bootstrapState.value === 'ready') startAutomaticUpdateChecks()
  } catch (error) {
    await locale.initialize()
    bootstrapError.value = t(apiErrorMessage(error))
    bootstrapState.value = 'error'
  }
}

async function handleAgreementAccepted(settings: SettingsResponse): Promise<void> {
  await applyBackendPreferences(settings)
  bootstrapState.value = 'ready'
  startAutomaticUpdateChecks()
}

watch(isStandaloneRoute, (standalone) => {
  if (standalone) {
    void locale.initialize()
  } else if (bootstrapState.value === 'loading') {
    void bootstrapApplication()
  }
  // Resource windows write to SQLite and notify the main window via Tauri.
  // Only the main window may restore the session and drain the shared outbox.
  if (!standalone && !workspaceWindow && currentPlatform() === 'tauri') cloudSession.initialize()
}, { immediate: true })
function sendPreferences() {
  void cloudSession.syncPreferences()
}
async function receivePreferences() {
  try {
    await applyBackendPreferences(await settingsApi.get())
  } catch (error) {
    notifications.error(locale.translate(apiErrorMessage(error)))
  }
}
if (currentPlatform() === 'tauri' && !workspaceWindow) {
  window.addEventListener('worta-settings-saved', sendPreferences)
  window.addEventListener('worta-settings-received', receivePreferences)
  window.addEventListener('focus', sendPreferences)
}
onAdminSessionInvalidated(() => {
  if (router.currentRoute.value.meta.admin === true) void router.replace('/admin/login')
})
onBeforeUnmount(() => {
  window.removeEventListener(QUOTA_EXCEEDED_EVENT, quotaRejected)
  if (updateTimer !== null) window.clearInterval(updateTimer)
  window.removeEventListener('worta-settings-saved', sendPreferences)
  window.removeEventListener('worta-settings-received', receivePreferences)
  window.removeEventListener('focus', sendPreferences)
  void cloudSession.dispose()
  onAdminSessionInvalidated(null)
})
</script>

<template>
  <IonApp>
    <TotpLoginDialog />
    <WebAccountPage v-if="router.currentRoute.value.meta.webAccount" @vue:mounted="finishStartup" />
    <RouterView v-else-if="router.currentRoute.value.meta.admin" />
    <IonRouterOutlet v-else-if="isStandaloneRoute" />
    <div
      v-else-if="bootstrapState === 'loading'"
      class="application-bootstrap"
      role="status"
      aria-live="polite"
    >
      <img class="application-bootstrap__mark" :src="appIcon" alt="" />
      <p>{{ bootstrapText('Запускаем nfprogress…') }}</p>
    </div>

    <div
      v-else-if="bootstrapState === 'error'"
      class="application-bootstrap"
      role="alert"
    >
      <img class="application-bootstrap__mark" :src="appIcon" alt="" />
      <h1>{{ bootstrapText('Не удалось открыть nfprogress') }}</h1>
      <p>{{ bootstrapError ?? t('Не удалось подключиться к приложению.') }}</p>
      <button class="nf-button" type="button" @click="bootstrapApplication">
        {{ t('Повторить') }}
      </button>
    </div>

    <UserAgreementGate
      v-else-if="bootstrapState === 'agreement'"
      @accepted="handleAgreementAccepted"
    />
    <template v-else>
      <div v-if="workspaceWindow" class="workspace-window">
        <IonRouterOutlet />
      </div>
      <template v-else>
        <DesktopLegalReview>
          <AppShell />
        </DesktopLegalReview>
        <NotificationCenter :key="cloudHistoryEnabled ? 'cloud:' + cloudSession.username : 'local'"
          :cloud="cloudHistoryEnabled ? syncedHistory : undefined"
          :cloud-refresh-failed="cloudHistoryEnabled && cloudSession.notificationSyncError" />
        <NotificationStack />
        <UpdatePrompt />
      </template>
    </template>
  </IonApp>
</template>

<style scoped>
.application-bootstrap {
  display: grid;
  min-height: 100dvh;
  gap: var(--nf-space-3);
  align-content: center;
  justify-items: center;
  padding: var(--nf-space-5);
  background: var(--nf-color-canvas);
  color: var(--nf-color-text);
  text-align: center;
}

.application-bootstrap h1,
.application-bootstrap p {
  max-width: 38rem;
  margin: 0;
}

.application-bootstrap h1 {
  font-family: var(--nf-font-serif);
  font-size: clamp(1.8rem, 5vw, 2.7rem);
}

.application-bootstrap p {
  color: var(--nf-color-text-muted);
  line-height: 1.5;
}

.application-bootstrap__mark {
  width: 4rem;
  height: 4rem;
  object-fit: contain;
}

.workspace-window {
  width: 100%;
  height: 100dvh;
  min-height: 100dvh;
  background: var(--nf-color-canvas);
  color: var(--nf-color-text);
}

.workspace-window :deep(ion-router-outlet) {
  display: block;
  width: 100%;
  height: 100%;
}
</style>
