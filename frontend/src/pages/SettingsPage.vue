<script setup lang="ts">
import { writingDayIsoDate } from '@/utils/projectPlanning'
import { maxActivitySymbols, validThreshold } from '@/core/progress/streakPreferences'
import { announceDataChange, onDataChange } from '@/services/dataChanges'
import { displayVersion } from '@/platform/displayVersion'
import { webSettingsKey } from '@/platform/web/webSettingsAdapter'
import { inject, computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { IonContent, IonIcon, IonPage, IonSpinner } from '@ionic/vue'
import {
  alertCircleOutline,
  checkmarkCircleOutline,
  logoGithub,
  refreshOutline,
  settingsOutline,
} from 'ionicons/icons'

import { apiErrorMessage } from '@/api/client'
import { settingsApi } from '@/api/settings'
import PublicLegalFooter from '@/components/agreement/PublicLegalFooter.vue'
import DeveloperModeDialog from '@/components/developer/DeveloperModeDialog.vue'
import CloudSyncSettingsCard from '@/components/settings/CloudSyncSettingsCard.vue'
import { desktopCloudEnabled } from '@/platform/desktopCloud'
import BrowserCloudAccountCard from '@/components/settings/BrowserCloudAccountCard.vue'
import DiagnosticsCard from '@/components/settings/DiagnosticsCard.vue'
import SettingToggle from '@/components/settings/SettingToggle.vue'
import StatePanel from '@/components/ui/StatePanel.vue'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import { useMotionStore, type MotionPreference } from '@/stores/motion'
import { useNotificationsStore } from '@/stores/notifications'
import { useThemeStore, type ThemePreference } from '@/stores/theme'
import { useUpdaterStore } from '@/stores/updater'
import { currentPlatform, supportsUpdateChecks } from '@/platform/runtime'
import type {
  FrontendMotion,
  FrontendTheme,
  SettingKey,
  SettingsResponse,
  SettingsValues,
} from '@/types/content'
import type { SupportedLanguage } from '@/types/api'

interface SettingsForm {
  language: SupportedLanguage
  frontend_theme: FrontendTheme
  frontend_motion: FrontendMotion
  start_day_time: string
  notification_display_time: number
  game_mode: boolean
  inf_project: boolean
  global_streak: boolean
  streak_mode: 'activity' | 'goal'
  streak_min_symbols: number
  show_written_today_in_all_projects: boolean
  background_synch: boolean
}

const GENERAL_KEYS: ReadonlyArray<keyof SettingsForm> = [
  'language',
  'frontend_theme',
  'frontend_motion',
  'start_day_time',
  'notification_display_time',
  'game_mode',
  'inf_project',
  'global_streak',
  'streak_mode',
  'streak_min_symbols',
  'show_written_today_in_all_projects',
]
const DESKTOP_KEYS: ReadonlyArray<keyof SettingsForm> = ['background_synch']

const cloudSettings = inject(webSettingsKey,null)
const adapter = cloudSettings ?? settingsApi
const webAccount = cloudSettings?.appearanceScope
const locale = useLocaleStore()
const theme = useThemeStore()
const motion = useMotionStore()
const notifications = useNotificationsStore()
const updater = useUpdaterStore()
const t = locale.translate
const response = ref<SettingsResponse | null>(null)
const loading = ref(true)
const saving = ref(false)
const refreshing = ref(false)
let refreshPending = false
const error = ref<string | null>(null)
const savedMessage = ref('')
const developerDialogOpen = ref(false)
const originalValues = ref<Record<string, unknown>>({})
const controller = new AbortController()

const form = reactive<SettingsForm>({
  language: locale.language,
  frontend_theme: theme.preference,
  frontend_motion: motion.preference,
  start_day_time: '00:00',
  notification_display_time: 10,
  game_mode: false,
  inf_project: false,
  global_streak: false,
  streak_mode: 'goal',
  streak_min_symbols: 1,
  show_written_today_in_all_projects: false,
  background_synch: false,
})

const editable = computed(() => new Set<SettingKey>(response.value?.editable_keys ?? []))
const pendingRuleDate = computed(() => {
  const values = response.value?.values
  if (!values?.streak_change_day || form.streak_mode !== originalValues.value.streak_mode
    || form.streak_min_symbols !== originalValues.value.streak_min_symbols) return
  const today = cloudSettings?.planningDay.value ?? values.streak_writing_day ?? writingDayIsoDate(values.start_day_time)
  if (values.streak_change_day < today || !Number.isFinite(Date.parse(values.streak_change_day))) return
  return new Date(Date.parse(values.streak_change_day) + 86_400_000).toISOString().slice(0, 10)
})
const isDesktop = computed(() => response.value?.platform === 'desktop')
const updaterAvailable = computed(() => isDesktop.value && supportsUpdateChecks())
const developerAvailable = computed(
  () => response.value?.capabilities.developer_mode_available === true,
)
const visibleKeys = computed<ReadonlyArray<keyof SettingsForm>>(() => [
  ...GENERAL_KEYS.filter((key) => editable.value.has(key)),
  ...(isDesktop.value ? DESKTOP_KEYS.filter((key) => editable.value.has(key)) : []),
])

const dirty = computed(() =>
  visibleKeys.value.some((key) => form[key] !== originalValues.value[key]),
)

function booleanValue(values: SettingsValues, key: keyof SettingsForm): boolean {
  return values[key] === true
}

function notificationDuration(values: SettingsValues): number {
  const value = values.notification_display_time
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3600
    ? value
    : 10
}

function applySettings(settings: SettingsResponse): void {
  const values = settings.values
  form.language = typeof values.language === 'string' ? values.language : 'ru'
  form.frontend_theme =
    values.frontend_theme === 'light' || values.frontend_theme === 'dark'
      ? values.frontend_theme
      : 'system'
  form.frontend_motion =
    values.frontend_motion === 'system' || values.frontend_motion === 'reduced'
      ? values.frontend_motion
      : 'full'
  form.start_day_time =
    typeof values.start_day_time === 'string' ? values.start_day_time.slice(0, 5) : '00:00'
  form.notification_display_time = notificationDuration(values)
  form.game_mode = booleanValue(values, 'game_mode')
  form.inf_project = booleanValue(values, 'inf_project')
  form.global_streak = booleanValue(values, 'global_streak')
  form.streak_mode = values.streak_mode === 'activity' ? 'activity' : 'goal'
  form.streak_min_symbols = validThreshold(values.streak_min_symbols) ? values.streak_min_symbols : 1
  form.show_written_today_in_all_projects = booleanValue(
    values,
    'show_written_today_in_all_projects',
  )
  form.background_synch = booleanValue(values, 'background_synch')
  response.value = settings
  originalValues.value = Object.fromEntries(
    [...GENERAL_KEYS, ...DESKTOP_KEYS].map((key) => [key, form[key]]),
  )
}

function currentSession(): boolean {
  if (controller.signal.aborted) return false
  if (cloudSettings?.appearanceScope === webAccount) return true
  // Never transfer a draft or an old request's result to another account.
  response.value = null
  error.value = t('Сеанс аккаунта изменился. Войдите снова.')
  return false
}

async function applyWithDraft(settings: SettingsResponse, baseline = originalValues.value): Promise<void> {
  // Read the draft after the request so edits made while waiting also survive.
  const draft = Object.fromEntries(visibleKeys.value
    .filter(key => form[key] !== baseline[key]).map(key => [key, form[key]]))
  applySettings(settings)
  const confirmed = { ...form }
  Object.assign(form, draft)
  theme.setPreference(confirmed.frontend_theme as ThemePreference)
  motion.setPreference(confirmed.frontend_motion as MotionPreference)
  if (locale.language !== confirmed.language) await locale.setLanguage(confirmed.language)
}

async function loadSettings(keepError = false): Promise<void> {
  if (refreshing.value || saving.value) {
    refreshPending = true
    return
  }
  refreshPending = false
  refreshing.value = true
  loading.value = !response.value
  savedMessage.value = ''
  if (!keepError) error.value = null
  try {
    if (!currentSession()) return
    const settings = await adapter.get(controller.signal)
    if (currentSession()) await applyWithDraft(settings)
  } catch (loadError) {
    if (!currentSession() || loadError instanceof DOMException && loadError.name === 'AbortError') return
    error.value ??= t(apiErrorMessage(loadError))
  } finally {
    loading.value = false
    refreshing.value = false
    if (refreshPending && currentSession()) void loadSettings(keepError)
  }
}

function changedValues(): SettingsValues {
  const values: SettingsValues = {}
  const writable = values as Record<string, unknown>
  for (const key of visibleKeys.value) {
    if (form[key] !== originalValues.value[key]) writable[key] = form[key]
  }
  if ('start_day_time' in values) values.start_day_time = `${form.start_day_time}:00`
  return values
}

async function saveSettings(): Promise<void> {
  if (!dirty.value || saving.value || refreshing.value || !currentSession()) return
  if (!validThreshold(form.streak_min_symbols)) {
    if (form.streak_mode === 'activity' && form.global_streak) {
      error.value = t('Укажите целое число символов от 1 до {max}.', { max: locale.formatNumber(maxActivitySymbols) })
      return
    }
    form.streak_min_symbols = Number(originalValues.value.streak_min_symbols)
  }
  saving.value = true
  error.value = null
  savedMessage.value = ''
  try {
    const submitted = { ...form }
    const changes = changedValues()
    const settings = await adapter.update(changes)
    if (!currentSession()) return
    await applyWithDraft(settings, submitted)
    if (!currentSession()) return
    if (isDesktop.value && ('global_streak' in changes || 'streak_mode' in changes ||
        'streak_min_symbols' in changes || 'start_day_time' in changes)) announceDataChange('game')
    notifications.setDurationSeconds(notificationDuration(settings.values))
    if (dirty.value) return
    savedMessage.value = t('Настройки сохранены.')
    notifications.success(savedMessage.value)
  } catch (saveError) {
    if (!currentSession()) return
    if (cloudSettings && saveError instanceof Error && 'code' in saveError &&
        (saveError.code === 'preferences_changed' || saveError.code === 'server_changed')) {
      error.value = t('Не удалось сохранить изменения.')
      refreshPending = true
    } else if (saveError instanceof Error && 'code' in saveError && saveError.code === 'game_readers_not_ready') {
      error.value = t('Обновите все подключённые устройства.')
    } else error.value = t(apiErrorMessage(saveError))
  } finally {
    saving.value = false
    if (refreshPending && currentSession()) void loadSettings(!!error.value)
  }
}

async function checkForUpdates(): Promise<void> {
  await updater.checkForUpdates(true)
}

function receiveDesktopSettings() {
  if (!cloudSettings) void loadSettings()
}
let stopDayChanges: (() => void) | undefined
onMounted(() => {
  window.addEventListener('worta-settings-received', receiveDesktopSettings)
  if (!cloudSettings) stopDayChanges = onDataChange(scope => {
    if (scope === 'projects' && pendingRuleDate.value) void loadSettings()
  })
  void loadSettings()
})
onBeforeUnmount(() => {
  stopDayChanges?.()
  window.removeEventListener('worta-settings-received', receiveDesktopSettings)
  controller.abort()
})
</script>

<template>
  <component :is="cloudSettings ? 'div' : IonPage" :class="{ 'web-settings': cloudSettings }">
    <component :is="cloudSettings ? 'div' : IonContent" :fullscreen="true" class="settings-content">
      <main class="settings-page">
        <header class="settings-header">
          <div>
            <p>{{ t('Приложение') }}</p>
            <h1>{{ t('Настройки') }}</h1>
            <span>{{ t('Здесь показаны только возможности, доступные на этом устройстве.') }}</span>
          </div>
          <IonIcon :icon="settingsOutline" aria-hidden="true" />
        </header>

        <div v-if="cloudSettings && (loading || !response)" class="settings-card"><slot name="account" /></div>
        <StatePanel
          v-if="loading"
          :title="t('Загружаем настройки')"
          :message="t('Получаем доступные параметры для этой платформы.')"
          loading
        />
        <StatePanel
          v-else-if="!response"
          :title="t('Не удалось открыть настройки')"
          :message="error ?? t('Не удалось подключиться к приложению.')"
          :icon="alertCircleOutline"
        >
          <button class="nf-button" type="button" @click="loadSettings()">{{ t('Повторить') }}</button>
        </StatePanel>

        <form v-else class="settings-layout" @submit.prevent="saveSettings">
          <div class="settings-groups">
            <div v-if="cloudSettings" class="settings-card"><slot name="account" /></div>
            <BrowserCloudAccountCard v-if="!cloudSettings && currentPlatform() === 'web' && response?.platform !== 'desktop'" />
            <CloudSyncSettingsCard v-if="isDesktop && desktopCloudEnabled()" />
            <DiagnosticsCard v-if="isDesktop || cloudSettings?.diagnostics" :journal="cloudSettings?.diagnostics" />

            <section class="settings-card" aria-labelledby="appearance-settings-title">
              <div class="settings-card__heading">
                <h2 id="appearance-settings-title">{{ t('Интерфейс и время') }}</h2>
                <p>{{ t('Язык, тема и границы писательского дня.') }}</p>
              </div>
              <div class="select-grid">
                <label v-if="editable.has('language')" for="settings-language">
                  <span>{{ t('Язык интерфейса') }}</span>
                  <select id="settings-language" v-model="form.language">
                    <option
                      v-for="language in SUPPORTED_LANGUAGES"
                      :key="language.code"
                      :value="language.code"
                    >
                      {{ language.displayName }}
                    </option>
                  </select>
                </label>
                <label v-if="editable.has('frontend_theme')" for="settings-theme">
                  <span>{{ t('Тема') }}</span>
                  <select id="settings-theme" v-model="form.frontend_theme">
                    <option value="system">{{ t('Как в системе') }}</option>
                    <option value="light">{{ t('Светлая') }}</option>
                    <option value="dark">{{ t('Тёмная') }}</option>
                  </select>
                </label>
                <label v-if="editable.has('frontend_motion')" for="settings-motion">
                  <span>{{ t('Анимация интерфейса') }}</span>
                  <select id="settings-motion" v-model="form.frontend_motion">
                    <option value="full">{{ t('Полная') }}</option>
                    <option value="system">{{ t('Как в системе') }}</option>
                    <option value="reduced">{{ t('Уменьшенная') }}</option>
                  </select>
                </label>
                <label v-if="editable.has('start_day_time')" for="settings-day-start">
                  <span>{{ t('Начало писательского дня') }}</span>
                  <input id="settings-day-start" v-model="form.start_day_time" type="time" step="60" />
                </label>
                <label v-if="editable.has('notification_display_time')" for="settings-notification-time">
                  <span>{{ t('Время показа уведомлений, сек.') }}</span>
                  <input
                    id="settings-notification-time"
                    v-model.number="form.notification_display_time"
                    type="number"
                    min="1"
                    max="3600"
                    step="1"
                    inputmode="numeric"
                  />
                </label>
              </div>
            </section>

            <section class="settings-card" aria-labelledby="writing-settings-title">
              <div class="settings-card__heading">
                <h2 id="writing-settings-title">{{ t('Работа и мотивация') }}</h2>
                <p>{{ t('Общие правила проектов и необязательные игровые механики.') }}</p>
              </div>
              <SettingToggle
                v-if="editable.has('game_mode')"
                id="settings-game-mode"
                v-model="form.game_mode"
                :label="t('Игровой режим')"
                :description="t('Включает награды, магазин, испытания и творческий ритм.')"
              />
              <SettingToggle
                v-if="editable.has('inf_project')"
                id="settings-infinite-project"
                v-model="form.inf_project"
                :label="t('Бесконечный проект')"
                :description="t('Сохраняет настройку. Проекты создаются и удаляются вручную.')"
              />
              <SettingToggle
                v-if="editable.has('global_streak')"
                id="settings-global-streak"
                v-model="form.global_streak"
                :label="t('Общий стрик')"
                :description="t('Учитывает продуктивные дни по всем активным проектам.')"
              />
              <div v-if="form.global_streak && editable.has('streak_mode')" class="select-grid streak-settings">
                <label for="settings-streak-mode">
                  <span>{{ t('Условие продления стрика') }}</span>
                  <select id="settings-streak-mode" v-model="form.streak_mode" aria-describedby="streak-mode-hint">
                    <option value="goal">{{ t('Выполнение дневной цели') }}</option>
                    <option value="activity">{{ t('Ежедневная активность') }}</option>
                  </select>
                </label>
                <label v-if="form.streak_mode === 'activity' && editable.has('streak_min_symbols')" for="settings-streak-min">
                  <span>{{ t('Минимум символов за день') }}</span>
                  <input id="settings-streak-min" v-model.number="form.streak_min_symbols" type="number" step="1"
                    min="1" :max="maxActivitySymbols" inputmode="numeric" required aria-describedby="streak-mode-hint" />
                </label>
                <p id="streak-mode-hint">
                  <template v-if="form.streak_mode === 'activity'">{{ t('Пишите или редактируйте текст даже без дедлайна. Выполнение дневной цели тоже продлевает стрик.') }} </template>
                  <template v-if="pendingRuleDate">{{ t('Новое условие начнёт действовать {date} в {time}.', { date: locale.formatDate(pendingRuleDate), time: form.start_day_time }) }}</template>
                  <template v-else>{{ t('Изменения вступят в силу со следующего писательского дня. Текущий стрик сохранится.') }}</template>
                </p>
              </div>
              <SettingToggle
                v-if="editable.has('show_written_today_in_all_projects')"
                id="settings-written-today"
                v-model="form.show_written_today_in_all_projects"
                :label="t('Показывать написанное сегодня')"
                :description="t('Показывает суммарное число символов за текущий писательский день в рабочем пространстве проектов.')"
              />
            </section>

            <section
              v-if="isDesktop && (editable.has('background_synch') || updaterAvailable)"
              class="settings-card"
              aria-labelledby="desktop-settings-title"
            >
              <div class="settings-card__heading">
                <h2 id="desktop-settings-title">{{ t('Только desktop') }}</h2>
                <p>{{ t('Эти параметры скрыты в Web, iOS и Android.') }}</p>
              </div>
              <SettingToggle
                v-if="editable.has('background_synch')"
                id="settings-background-sync"
                v-model="form.background_synch"
                :label="t('Фоновая синхронизация документов')"
                :description="t('Проверяет активные подключённые источники при запуске и после смены писательского дня.')"
              />
              <div v-if="updaterAvailable" class="update-setting">
                <div>
                  <strong>{{ t('Обновления приложения') }}</strong>
                  <p>{{ t('Подписанные обновления проверяются автоматически при запуске и раз в час.') }}</p>
                  <p v-if="updater.status === 'available'" class="update-setting__status" role="status">
                    {{ t('Доступна версия {version}.', { version: displayVersion(updater.availableVersion, updater.releaseNotes) }) }}
                  </p>
                  <p v-else-if="updater.status === 'error'" class="update-setting__error" role="alert">
                    {{ t('Не удалось проверить обновления.') }}
                  </p>
                </div>
                <button
                  id="settings-check-updates"
                  class="nf-button nf-button--secondary"
                  :class="{ 'update-setting__button--current': updater.status === 'current' }"
                  type="button"
                  :disabled="updater.busy"
                  @click="checkForUpdates"
                >
                  <IonSpinner v-if="updater.status === 'checking'" name="crescent" aria-hidden="true" />
                  <IonIcon
                    v-else
                    :icon="updater.status === 'current' ? checkmarkCircleOutline : refreshOutline"
                    aria-hidden="true"
                  />
                  {{
                    updater.status === 'checking'
                      ? t('Проверяем…')
                      : updater.status === 'current'
                        ? t('Установлена последняя версия')
                        : t('Проверить обновления')
                  }}
                </button>
              </div>
            </section>

            <section
              v-if="developerAvailable"
              class="settings-card"
              aria-labelledby="developer-settings-title"
            >
              <div class="settings-card__heading">
                <h2 id="developer-settings-title">{{ t('Режим разработчика') }}</h2>
                <p>{{ t('Тестовая дата, параметры персонажа, выдача предметов и управление тестовым профилем.') }}</p>
              </div>
              <button
                id="settings-open-developer-mode"
                class="nf-button"
                type="button"
                @click="developerDialogOpen = true"
              >
                {{ t('Открыть режим разработчика') }}
              </button>
            </section>

            <div v-if="error" class="settings-message settings-message--error" role="alert">
              <IonIcon :icon="alertCircleOutline" aria-hidden="true" />
              {{ error }}
            </div>
            <div v-if="savedMessage && !dirty" class="settings-message" role="status">
              <IonIcon :icon="checkmarkCircleOutline" aria-hidden="true" />
              {{ savedMessage }}
            </div>

            <footer class="settings-actions">
              <p v-if="dirty || !error">{{ dirty ? t('Есть несохранённые изменения.') : t('Все изменения сохранены.') }}</p>
              <button class="nf-button" type="submit" :disabled="!dirty || saving || refreshing">
                <IonSpinner v-if="saving" name="crescent" aria-hidden="true" />
                {{ saving ? t('Сохраняем…') : t('Сохранить настройки') }}
              </button>
            </footer>

            <div class="settings-app-meta">
              <span>{{ t('Версия nfprogress').replace(/nfprogress/gi, 'worta') }} {{ displayVersion(response?.version) }}</span>
              <span>{{ t('Автор') }}: nevskyforever / nfproject</span>
              <a
                class="nf-button nf-button--secondary settings-repository-link"
                href="https://github.com/nevskyforever/worta"
                target="_blank"
                rel="noopener noreferrer"
                :aria-label="t('Открыть репозиторий nfprogress на GitHub').replace(/nfprogress/gi, 'worta')"
              >
                <IonIcon :icon="logoGithub" aria-hidden="true" />
              </a>
            </div>
          </div>
        </form>
        <PublicLegalFooter />
      </main>
    </component>
    <DeveloperModeDialog
      :open="developerDialogOpen"
      @close="developerDialogOpen = false"
    />
  </component>
</template>

<style scoped>
.web-settings,
.web-settings > .settings-content {
  height: 100%;
}

.settings-content {
  --background: var(--nf-color-canvas);
}

.settings-page {
  display: flex;
  flex-direction: column;
  width: min(100%, 64rem);
  min-height: 100%;
  margin: 0 auto;
  padding: calc(var(--nf-space-7) + env(safe-area-inset-top)) clamp(1rem, 3vw, 3.5rem) 0;
}

.settings-page > .public-legal-footer {
  margin-top: auto;
}

.settings-header {
  display: flex;
  gap: var(--nf-space-5);
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--nf-space-7);
}

.settings-header p {
  margin: 0 0 var(--nf-space-2);
  color: var(--nf-color-accent);
  font-size: 0.75rem;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.settings-header h1 {
  margin: 0;
  font-family: var(--nf-font-serif);
  font-size: clamp(1.8rem, 3.5vw, 2.75rem);
  letter-spacing: -0.04em;
}

.settings-header span {
  display: block;
  max-width: 42rem;
  margin-top: var(--nf-space-3);
  color: var(--nf-color-text-muted);
  line-height: 1.55;
}

.settings-header > ion-icon {
  flex: 0 0 auto;
  padding: var(--nf-space-4);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-primary-soft);
  color: var(--nf-color-primary);
  font-size: 2rem;
}

.settings-groups {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--nf-space-5);
}

.settings-card {
  padding: var(--nf-space-5);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface);
  box-shadow: var(--nf-shadow-card);
}

.settings-card__heading {
  padding-bottom: var(--nf-space-4);
  border-bottom: 1px solid var(--nf-color-border);
}

.settings-card__heading h2,
.settings-card__heading p {
  margin: 0;
}

.update-setting {
  display: flex;
  gap: var(--nf-space-4);
  align-items: center;
  justify-content: space-between;
  padding-top: var(--nf-space-4);
  border-top: 1px solid var(--nf-color-border);
}

.update-setting strong,
.update-setting p {
  margin: 0;
}

.update-setting p {
  margin-top: var(--nf-space-1);
  color: var(--nf-color-text-muted);
  font-size: 0.85rem;
  line-height: 1.45;
}

.update-setting .update-setting__status {
  color: var(--nf-color-success);
  font-weight: 700;
}

.update-setting .update-setting__error {
  color: var(--nf-color-danger);
}

.update-setting .nf-button {
  flex: 0 0 auto;
}

.update-setting .update-setting__button--current {
  border-color: color-mix(in srgb, var(--nf-color-success), var(--nf-color-border) 35%);
  color: var(--nf-color-success);
}

.settings-card__heading h2 {
  font-family: var(--nf-font-serif);
  font-size: 1.4rem;
}

.settings-card__heading p {
  margin-top: var(--nf-space-1);
  color: var(--nf-color-text-muted);
  font-size: 0.87rem;
}

.select-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--nf-space-4);
  padding-top: var(--nf-space-4);
}

.select-grid label {
  display: grid;
  gap: var(--nf-space-2);
  color: var(--nf-color-text-muted);
  font-size: 0.82rem;
  font-weight: 700;
}

.streak-settings { padding-bottom: var(--nf-space-4); }
.streak-settings p { grid-column: 1 / -1; margin: 0; color: var(--nf-color-text-muted); font-size: .85rem; line-height: 1.45; }
.streak-settings label { min-width: 0; }

.select-grid select,
.select-grid input {
  width: 100%;
  min-height: 2.8rem;
  padding: 0 var(--nf-space-3);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-raised);
  color: var(--nf-color-text);
}

.settings-message {
  display: flex;
  gap: var(--nf-space-2);
  align-items: center;
  padding: var(--nf-space-3) var(--nf-space-4);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-primary-soft);
  color: var(--nf-color-success);
  font-weight: 700;
}

.settings-message--error {
  background: color-mix(in srgb, var(--nf-color-danger), transparent 88%);
  color: var(--nf-color-danger);
}

.settings-actions {
  display: flex;
  gap: var(--nf-space-4);
  align-items: center;
  justify-content: space-between;
}

.settings-actions p {
  margin: 0;
  color: var(--nf-color-text-muted);
  font-size: 0.85rem;
}

.settings-app-meta {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--nf-space-3);
  margin-top: var(--nf-space-6);
  color: var(--nf-color-text-muted);
  font-size: 0.8rem;
}

.settings-repository-link {
  min-width: 2.25rem;
  padding: var(--nf-space-2);
}

@media (max-width: 36rem) {
  .settings-header > ion-icon {
    display: none;
  }

  .select-grid {
    grid-template-columns: 1fr;
  }

  .settings-actions {
    align-items: stretch;
    flex-direction: column;
  }

  .update-setting {
    align-items: stretch;
    flex-direction: column;
  }
}
</style>
