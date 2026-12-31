import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { safeError } from '@/diagnostics/events'
import { diagnostics } from '@/diagnostics/service'
import type { Update } from '@tauri-apps/plugin-updater'

import {
  supportsMacUpdateChecks,
  supportsNativeUpdates,
} from '@/platform/runtime'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'current'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'restarting'
  | 'error'

const CHECK_TIMEOUT_MS = 10_000
const RETRY_DELAY_MS = 500

function withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      reject(Object.assign(new Error('Превышено время ожидания проверки обновлений.'), { code: 'request_timeout' }))
    }, timeout)
    promise.then(resolve, reject).finally(() => window.clearTimeout(timeoutId))
  })
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '')
}

function isNewerVersion(latest: string, current: string): boolean {
  const parts = (value: string) => value.split('.').map((part) => Number.parseInt(part, 10) || 0)
  const latestParts = parts(latest)
  const currentParts = parts(current)
  const length = Math.max(latestParts.length, currentParts.length)
  for (let index = 0; index < length; index += 1) {
    const latestPart = latestParts[index] ?? 0
    const currentPart = currentParts[index] ?? 0
    if (latestPart !== currentPart) return latestPart > currentPart
  }
  return false
}

export const useUpdaterStore = defineStore('updater', () => {
  const locale = useLocaleStore()
  const notifications = useNotificationsStore()
  const status = ref<UpdaterStatus>('idle')
  const availableVersion = ref('')
  const releaseNotes = ref('')
  const downloadedBytes = ref(0)
  const totalBytes = ref<number | null>(null)
  const errorMessage = ref('')
  const dismissed = ref(false)
  let pendingUpdate: Update | null = null
  let pendingMacUrl = ''
  let pendingMacSha256 = ''
  let pendingMacSize = 0
  let interruptedCheck: string | undefined

  const supported = computed(() => supportsNativeUpdates())
  const busy = computed(() => (
    ['checking', 'downloading', 'installing', 'restarting'] as UpdaterStatus[]
  ).includes(status.value))
  const promptVisible = computed(() => (
    !dismissed.value
    && (['available', 'downloading', 'installing', 'restarting'] as UpdaterStatus[])
      .includes(status.value)
  ))
  const progressPercent = computed<number | null>(() => {
    if (!totalBytes.value || totalBytes.value <= 0) return null
    return Math.min(100, Math.round((downloadedBytes.value / totalBytes.value) * 100))
  })

  // Only retry failed reads. Never repeat a download, an installation or a verification failure.
  async function checkOnceMoreOnNetworkFailure<T>(read: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + CHECK_TIMEOUT_MS
    try { return await withTimeout(read(), CHECK_TIMEOUT_MS) }
    catch (error) {
      const details = safeError(error)
      const network = ['connection_failed', 'network_error', 'request_timeout', 'http_5xx'].includes(String(details.error_code))
        || (typeof error === 'string' && error.startsWith('Не удалось получить манифест обновления:'))
      if (!network || Date.now() + RETRY_DELAY_MS >= deadline) throw error
      interruptedCheck = diagnostics.record('application', 'load', 'retrying', interruptedCheck, { ...details, step: 1 }, 'warning')
      await new Promise(resolve => window.setTimeout(resolve, RETRY_DELAY_MS))
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw error
      return withTimeout(read(), remaining)
    }
  }

  async function checkForUpdates(manual = false): Promise<boolean> {
    if ((!supportsNativeUpdates() && !supportsMacUpdateChecks()) || busy.value) return false
    status.value = 'checking'
    errorMessage.value = ''
    pendingUpdate = null
    pendingMacUrl = ''
    if (interruptedCheck) diagnostics.record('application', 'load', 'retrying', interruptedCheck)
    if (manual) dismissed.value = false

    try {
      if (supportsMacUpdateChecks()) {
        const [{ getVersion }, { invoke }] = await Promise.all([
          import('@tauri-apps/api/app'),
          import('@tauri-apps/api/core'),
        ])
        const [currentVersion, manifest] = await checkOnceMoreOnNetworkFailure(() => Promise.all([
          getVersion(),
          invoke<{
            version?: string
            notes?: string
            macos_arm?: { version?: string; url?: string; sha256?: string; size?: number }
            macos_intel?: { version?: string; url?: string; sha256?: string; size?: number }
          }>('fetch_update_manifest'),
        ]))
        const platformSection = /arm64|aarch64/i.test(
          window.__NFPROGRESS_RUNTIME__?.architecture ?? '',
        )
          ? manifest.macos_arm
          : manifest.macos_intel
        const updateVersion = platformSection?.version ?? manifest.version ?? ''
        if (!/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(updateVersion) || !platformSection?.url
          || !platformSection.sha256 || !/^[a-f\d]{64}$/i.test(platformSection.sha256)
          || !platformSection.size || !Number.isSafeInteger(platformSection.size) || platformSection.size < 1) {
          throw Object.assign(new Error(locale.translate('Не удалось проверить обновления.')), { code: 'InvalidState' })
        }
        if (!isNewerVersion(updateVersion, currentVersion)) {
          availableVersion.value = ''
          releaseNotes.value = ''
          status.value = 'current'
          if (manual) notifications.success(locale.translate('Установлена актуальная версия приложения.'))
          return false
        }
        pendingMacUrl = platformSection.url
        pendingMacSha256 = platformSection.sha256
        pendingMacSize = platformSection.size
        availableVersion.value = updateVersion
        releaseNotes.value = manifest.notes?.trim() ?? ''
        status.value = 'available'
        return true
      }

      const { check } = await import('@tauri-apps/plugin-updater')
      const update = await checkOnceMoreOnNetworkFailure(() => check({ timeout: CHECK_TIMEOUT_MS }))
      pendingUpdate = update
      if (!update) {
        availableVersion.value = ''
        releaseNotes.value = ''
        status.value = 'current'
        if (manual) {
          notifications.success(locale.translate('Установлена актуальная версия приложения.'))
        }
        return false
      }

      availableVersion.value = update.version
      releaseNotes.value = update.body?.trim() ?? ''
      status.value = 'available'
      return true
    } catch (error) {
      interruptedCheck = diagnostics.failure('application', 'load', error, interruptedCheck, {}, 'desktop_updater')
      errorMessage.value = errorText(error)
      status.value = 'error'
      if (manual) notifications.error(locale.translate('Не удалось проверить обновления.'))
      return false
    } finally {
      if (interruptedCheck && (status.value === 'available' || status.value === 'current')) {
        diagnostics.record('application', 'load', 'recovered', interruptedCheck)
        interruptedCheck = undefined
      }
    }
  }

  async function installUpdate(): Promise<void> {
    if (status.value !== 'available' || busy.value) return
    if (pendingMacUrl) {
      try {
        status.value = 'downloading'
        downloadedBytes.value = 0
        totalBytes.value = pendingMacSize
        errorMessage.value = ''
        const [{ invoke }, { listen }] = await Promise.all([
          import('@tauri-apps/api/core'),
          import('@tauri-apps/api/event'),
        ])
        const unlisten = await listen<{
          downloadedBytes: number
          totalBytes: number
        }>('macos-update-progress', ({ payload }) => {
          downloadedBytes.value = payload.downloadedBytes
          totalBytes.value = payload.totalBytes
        })
        let installationStarted = false
        try {
          installationStarted = await invoke<boolean>(
            'install_macos_update',
            {
              url: pendingMacUrl,
              sha256: pendingMacSha256,
              size: pendingMacSize,
            },
          )
        } finally {
          unlisten()
        }
        if (!installationStarted) {
          throw new Error('Не удалось определить приложение для установки обновления.')
        }
        status.value = 'installing'
        const { exit } = await import('@tauri-apps/plugin-process')
        await exit(0)
      } catch (error) {
        diagnostics.failure('application', 'update', error, undefined, {}, 'desktop_updater')
        errorMessage.value = errorText(error)
        status.value = 'error'
        notifications.error(locale.translate('Не удалось установить обновление.'))
      }
      return
    }
    if (!pendingUpdate) return
    status.value = 'downloading'
    downloadedBytes.value = 0
    totalBytes.value = null
    errorMessage.value = ''

    try {
      await pendingUpdate.downloadAndInstall((event) => {
        if (event.event === 'Started') {
          totalBytes.value = event.data.contentLength ?? null
          return
        }
        if (event.event === 'Progress') {
          downloadedBytes.value += event.data.chunkLength
          return
        }
        status.value = 'installing'
      })
      status.value = 'restarting'
      const { relaunch } = await import('@tauri-apps/plugin-process')
      await relaunch()
    } catch (error) {
      diagnostics.failure('application', 'update', error, undefined, {}, 'desktop_updater')
      errorMessage.value = errorText(error)
      status.value = 'error'
      notifications.error(locale.translate('Не удалось установить обновление.'))
    }
  }

  function dismissPrompt(): void {
    dismissed.value = true
  }

  return {
    status,
    availableVersion,
    releaseNotes,
    downloadedBytes,
    totalBytes,
    errorMessage,
    supported,
    busy,
    promptVisible,
    progressPercent,
    checkForUpdates,
    installUpdate,
    dismissPrompt,
  }
})
