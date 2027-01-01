import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, provide, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { settingsApi } from '@/api/settings'
import { ApiError } from '@/api/client'
import { currentPlatform, openExternalUrl, supportsNativeUpdates, supportsUpdateChecks } from '@/platform/runtime'
import { webSettingsAdapter, webSettingsKey } from '@/platform/web/webSettingsAdapter'
import type { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import { useLocaleStore } from '@/stores/locale'
import { useThemeStore } from '@/stores/theme'
import { useUpdaterStore } from '@/stores/updater'
import type { SettingsResponse } from '@/types/content'

import SettingsPage from './SettingsPage.vue'

vi.mock('@/api/settings', () => ({
  settingsApi: {
    get: vi.fn(),
    update: vi.fn(),
  },
}))

vi.mock('@/platform/runtime', () => ({
  currentPlatform: vi.fn(() => 'web'),
  openExternalUrl: vi.fn(),
  supportsNativeUpdates: vi.fn(() => false),
  supportsUpdateChecks: vi.fn(() => false),
  syncNativeSystemBars: vi.fn(),
}))

const webSettings: SettingsResponse = {
  version: '5.3.9',
  values: {
    language: 'ru',
    frontend_theme: 'system',
    frontend_motion: 'full',
    start_day_time: '00:00:00',
    notification_display_time: 10,
    game_mode: false,
    inf_project: false,
    global_streak: false,
    show_written_today_in_all_projects: false,
  },
  platform: 'web',
  capabilities: {
    local_file_sync: false,
    background_file_sync: false,
    native_updates: false,
    remote_api: true,
  },
  editable_keys: [
    'language',
    'frontend_theme',
    'frontend_motion',
    'start_day_time',
    'notification_display_time',
    'game_mode',
    'inf_project',
    'global_streak',
    'show_written_today_in_all_projects',
  ],
}

const desktopSettings: SettingsResponse = {
  ...webSettings,
  values: { ...webSettings.values, background_synch: true },
  platform: 'desktop',
  capabilities: {
    local_file_sync: true,
    background_file_sync: true,
    native_updates: true,
    remote_api: false,
  },
  editable_keys: [...webSettings.editable_keys, 'background_synch'],
}

function mountDesktopSettings() {
  return mount(SettingsPage, {
    global: {
      plugins: [createPinia()],
      stubs: {
        IonContent: { template: '<div><slot /></div>' },
        IonPage: { template: '<div><slot /></div>' },
        IonIcon: true, IonSpinner: true, CloudSyncSettingsCard: true,
      },
    },
  })
}

function mountCloudSettings() {
  const session = {
    currentIdentity: { local_account_id: 'account-a' },
    preferences: vi.fn().mockResolvedValue({ revision: 1, values: webSettings.values }),
    savePreferences: vi.fn(),
  }
  const wrapper = mount(defineComponent({
    setup() {
      provide(webSettingsKey, webSettingsAdapter(session as unknown as BrowserCloudAccountSession, ref(true)))
      return () => h(SettingsPage)
    },
  }), { global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } } })
  return { wrapper, session }
}

describe('SettingsPage', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  beforeEach(() => {
    vi.mocked(currentPlatform).mockReturnValue('web')
    vi.mocked(openExternalUrl).mockClear()
    vi.mocked(settingsApi.get).mockReset()
    vi.mocked(settingsApi.update).mockReset()
    vi.mocked(supportsNativeUpdates).mockReset()
    vi.mocked(supportsUpdateChecks).mockReset()
    vi.mocked(supportsNativeUpdates).mockReturnValue(false)
    vi.mocked(supportsUpdateChecks).mockReturnValue(false)
    vi.mocked(settingsApi.get).mockResolvedValue(webSettings)
    vi.mocked(settingsApi.update).mockResolvedValue({
      ...webSettings,
      values: { ...webSettings.values, game_mode: true },
    })
  })

  it('keeps one public link below Web settings during loading, failure and retry', async () => {
    const { wrapper, session } = mountCloudSettings()
    const link = '.settings-page > .public-legal-footer:last-child a[href="/legal/index.html"]'
    expect(wrapper.get(link).attributes('rel')).toBe('noopener noreferrer')
    session.preferences.mockRejectedValueOnce(new Error('unavailable'))
    await flushPromises()
    expect(wrapper.text()).toContain('Не удалось открыть настройки')
    expect(wrapper.find(link).exists()).toBe(true)
    await wrapper.get('.settings-page button').trigger('click')
    await flushPromises()
    expect(wrapper.find('.settings-layout').exists()).toBe(true)
    expect(wrapper.find('.platform-card, #platform-title').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/Локальные файлы доступны только|Адрес удалённого API/)
    expect(wrapper.findAll('a[href="/legal/index.html"]')).toHaveLength(1)
    expect(wrapper.get(link).attributes('target')).toBe('_blank')
    wrapper.unmount()
  })

  it('applies the Desktop language and theme together only after save confirmation', async () => {
    vi.mocked(currentPlatform).mockReturnValue('tauri')
    vi.mocked(settingsApi.get).mockResolvedValue(desktopSettings)
    let confirm!: (settings: SettingsResponse) => void
    vi.mocked(settingsApi.update).mockReturnValueOnce(new Promise(resolve => { confirm = resolve }))
    const wrapper = mountDesktopSettings()
    await flushPromises()
    const appearance = wrapper.get('[aria-labelledby="appearance-settings-title"]')
    expect(appearance.findAll('#settings-language option')).toHaveLength(6)
    expect(appearance.findAll('#settings-theme option')).toHaveLength(3)
    await appearance.get('#settings-language').setValue('en')
    await appearance.get('#settings-theme').setValue('dark')
    expect(settingsApi.update).not.toHaveBeenCalled()
    await wrapper.get('form').trigger('submit')
    const patch = { language: 'en', frontend_theme: 'dark' } as const
    expect(settingsApi.update).toHaveBeenCalledWith(patch)
    expect(useLocaleStore().language).toBe('ru')
    expect(useThemeStore().preference).toBe('system')
    confirm({ ...desktopSettings, values: { ...desktopSettings.values, ...patch } })
    await vi.waitFor(() => expect(wrapper.get('.settings-actions button').text()).toBe('Save settings'))
    expect(useLocaleStore().language).toBe('en')
    expect(useThemeStore().preference).toBe('dark')
    wrapper.unmount()
  })

  it('keeps Web appearance edits on a rejected save and applies them on retry', async () => {
    const { wrapper, session } = mountCloudSettings()
    await flushPromises()
    const appearance = wrapper.get('[aria-labelledby="appearance-settings-title"]')
    await appearance.get('#settings-language').setValue('en')
    await appearance.get('#settings-theme').setValue('dark')
    expect(session.savePreferences).not.toHaveBeenCalled()
    session.savePreferences.mockRejectedValueOnce(new Error('rejected'))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('Произошла непредвиденная ошибка')
    expect(useLocaleStore().language).toBe('ru')
    expect(useThemeStore().preference).toBe('system')
    const patch = { language: 'en', frontend_theme: 'dark' }
    session.savePreferences.mockResolvedValueOnce({ revision: 2, values: { ...webSettings.values, ...patch } })
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(wrapper.get('.settings-actions button').text()).toBe('Save settings'))
    expect(session.savePreferences).toHaveBeenLastCalledWith({ revision: 1, values: webSettings.values }, patch, expect.any(AbortSignal))
    expect(useLocaleStore().language).toBe('en')
    expect(useThemeStore().preference).toBe('dark')
    wrapper.unmount()
  })

  it('opens the public documents from the Desktop footer without a cloud account', async () => {
    vi.mocked(currentPlatform).mockReturnValue('tauri')
    vi.stubEnv('VITE_DESKTOP_CLOUD', '0')
    vi.mocked(settingsApi.get).mockResolvedValue(desktopSettings)
    const wrapper = mount(SettingsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonPage: { template: '<div><slot /></div>' },
          IonIcon: true, IonSpinner: true,
        },
      },
    })
    await flushPromises()
    const link = wrapper.get('.settings-page > .public-legal-footer:last-child a')
    expect(link.attributes('href')).toBe('https://app.worta.ru/legal/index.html')
    await link.trigger('click')
    expect(openExternalUrl).toHaveBeenCalledWith(link.attributes('href'))
    wrapper.unmount()
  })

  it('schedules a threshold in standalone Desktop without requiring an account', async () => {
    vi.mocked(currentPlatform).mockReturnValue('tauri')
    vi.stubEnv('VITE_DESKTOP_CLOUD', '0')
    const local: SettingsResponse = {
      ...desktopSettings, values:{...desktopSettings.values,global_streak:true,start_day_time:'04:00:00'},
      editable_keys:[...desktopSettings.editable_keys,'streak_mode','streak_min_symbols'],
    }
    vi.mocked(settingsApi.get).mockResolvedValue(local)
    vi.mocked(settingsApi.update).mockResolvedValue({
      ...local, values: {...local.values,streak_mode:'activity',streak_min_symbols:25,
        streak_writing_day:'2026-12-31',streak_change_day:'2026-12-31',streak_previous_threshold:0},
    })
    const wrapper = mount(SettingsPage, { global: {
      plugins:[createPinia()], stubs:{
        IonContent:{template:'<div><slot /></div>'}, IonPage:{template:'<div><slot /></div>'},
        IonIcon:true,IonSpinner:true,
      },
    } })
    await flushPromises()
    expect(wrapper.get<HTMLSelectElement>('#settings-streak-mode').element.value).toBe('goal')
    expect(wrapper.find('#settings-streak-min').exists()).toBe(false)
    await wrapper.get('#settings-streak-mode').setValue('activity')
    expect(wrapper.get<HTMLInputElement>('#settings-streak-min').element.value).toBe('1')
    await wrapper.get('#settings-streak-min').setValue('25')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(settingsApi.update).toHaveBeenCalledWith({streak_mode:'activity',streak_min_symbols:25})
    expect(wrapper.get('#streak-mode-hint').text()).toMatch(/2027.*04:00/)
    wrapper.unmount()
  })

  it('rejects invalid counts and schedules the Web change for the next writing day', async () => {
    const {wrapper,session} = mountCloudSettings()
    await flushPromises()
    await wrapper.get('#settings-global-streak').setValue(true)
    expect(wrapper.get<HTMLSelectElement>('#settings-streak-mode').element.value).toBe('goal')
    await wrapper.get('#settings-streak-mode').setValue('activity')
    await wrapper.get('#settings-streak-min').setValue('0')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Укажите целое число символов')
    expect(session.savePreferences).not.toHaveBeenCalled()
    session.savePreferences.mockImplementationOnce(async (prior,patch) => ({revision:2,values:{...prior.values,...patch}}))
    await wrapper.get('#settings-streak-min').setValue('55')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(session.savePreferences.mock.calls[0]?.[1]).toEqual({
      global_streak:true, streak_mode:'activity', streak_min_symbols:55,
      streak_change_day:expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), streak_previous_threshold:0,
    })
    expect(wrapper.get('#streak-mode-hint').text()).toContain('Новое условие начнёт действовать')
    expect(settingsApi.update).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps unsaved desktop changes separate from incoming account settings', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue(desktopSettings)
    const wrapper = mountDesktopSettings()
    await flushPromises()
    await wrapper.get('#settings-notification-time').setValue(20)
    let finishRead!: (value: SettingsResponse) => void
    vi.mocked(settingsApi.get).mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
    window.dispatchEvent(new Event('worta-settings-received'))
    await wrapper.get('#settings-notification-time').setValue(21)
    finishRead({
      ...desktopSettings, values: { ...desktopSettings.values, notification_display_time: 30, game_mode: true },
    })
    await flushPromises()
    expect(settingsApi.update).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toMatch(/Загрузить настройки сервера|Перенести мои правки/)
    expect(wrapper.get<HTMLInputElement>('#settings-notification-time').element.value).toBe('21')
    expect(wrapper.get<HTMLInputElement>('#settings-game-mode').element.checked).toBe(true)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(settingsApi.update).toHaveBeenCalledWith({ notification_display_time: 21 })
    wrapper.unmount()
  })

  it('refreshes after a desktop save without dropping later edits or resubmitting them', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue(desktopSettings)
    const wrapper = mountDesktopSettings()
    await flushPromises()
    let finishSave!: (value: SettingsResponse) => void
    vi.mocked(settingsApi.update).mockReturnValueOnce(new Promise(resolve => { finishSave = resolve }))
    await wrapper.get('#settings-notification-time').setValue(20)
    await wrapper.get('form').trigger('submit')
    window.dispatchEvent(new Event('worta-settings-received'))
    window.dispatchEvent(new Event('worta-settings-received'))
    await wrapper.get('#settings-notification-time').setValue(22)
    expect(settingsApi.get).toHaveBeenCalledOnce()
    const saved = { ...desktopSettings, values: { ...desktopSettings.values, notification_display_time: 20 } }
    vi.mocked(settingsApi.get).mockResolvedValueOnce({ ...saved, values: { ...saved.values, game_mode: true } })
    finishSave(saved)
    await flushPromises()
    expect(settingsApi.get).toHaveBeenCalledTimes(2)
    expect(settingsApi.update).toHaveBeenCalledOnce()
    expect(wrapper.get<HTMLInputElement>('#settings-notification-time').element.value).toBe('22')
    expect(wrapper.get<HTMLInputElement>('#settings-game-mode').element.checked).toBe(true)
    expect(wrapper.text()).toContain('Есть несохранённые изменения.')
    expect(wrapper.text()).not.toContain('Настройки сохранены.')
    wrapper.unmount()
  })

  it.each(['preferences_changed', 'server_changed'])('keeps Web edits after %s and waits for another explicit submit', async code => {
    const { wrapper, session } = mountCloudSettings()
    await flushPromises()
    await wrapper.get('#settings-notification-time').setValue(22)
    await wrapper.get('#settings-day-start').setValue('03:00')
    const remote = { revision: 2, values: { ...webSettings.values, notification_display_time: 30, game_mode: true } }
    session.preferences.mockResolvedValue(remote)
    session.savePreferences.mockRejectedValueOnce(new ApiError(409, code, ''))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(session.savePreferences).toHaveBeenCalledOnce()
    expect(wrapper.get('[role="alert"]').text()).toContain('Не удалось сохранить изменения.')
    expect(wrapper.text()).not.toMatch(/Загрузить настройки сервера|Перенести мои правки|Настройки сохранены|Все изменения сохранены/)
    expect(wrapper.get<HTMLInputElement>('#settings-notification-time').element.value).toBe('22')
    expect(wrapper.get<HTMLInputElement>('#settings-game-mode').element.checked).toBe(true)
    const patch = { notification_display_time: 22, start_day_time: '03:00:00' }
    session.savePreferences.mockResolvedValueOnce({ revision: 3, values: { ...remote.values, ...patch } })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(session.savePreferences).toHaveBeenCalledTimes(2)
    expect(session.savePreferences).toHaveBeenLastCalledWith(remote, patch, expect.any(AbortSignal))
    expect(wrapper.get('[role="status"]').text()).toContain('Настройки сохранены.')
    expect(settingsApi.update).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('never applies an old Web draft to a new account during a failed save', async () => {
    const { wrapper, session } = mountCloudSettings()
    await flushPromises()
    await wrapper.get('#settings-notification-time').setValue(22)
    session.preferences.mockClear()
    session.savePreferences.mockImplementationOnce(async () => {
      session.currentIdentity.local_account_id = 'account-b'
      throw new ApiError(409, 'preferences_changed', '')
    })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(session.savePreferences).toHaveBeenCalledOnce()
    expect(session.preferences).not.toHaveBeenCalled()
    expect(wrapper.find('#settings-notification-time').exists()).toBe(false)
    expect(wrapper.text()).toContain('Сеанс аккаунта изменился. Войдите снова.')
    wrapper.unmount()
  })

  it('does not claim Web save success when a later read matches the rejected edit', async () => {
    const { wrapper, session } = mountCloudSettings()
    await flushPromises()
    await wrapper.get('#settings-notification-time').setValue(22)
    session.preferences.mockResolvedValue({ revision: 2, values: { ...webSettings.values, notification_display_time: 22 } })
    session.savePreferences.mockRejectedValueOnce(new ApiError(409, 'server_changed', ''))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(session.savePreferences).toHaveBeenCalledOnce()
    expect(wrapper.get('[role="alert"]').text()).toContain('Не удалось сохранить изменения.')
    expect(wrapper.text()).not.toMatch(/Настройки сохранены|Все изменения сохранены/)
    wrapper.unmount()
  })

  it('keeps unsaved Web inputs in the form if refreshing after a rejected save fails', async () => {
    const { wrapper, session } = mountCloudSettings()
    await flushPromises()
    await wrapper.get('#settings-notification-time').setValue(22)
    session.preferences.mockRejectedValueOnce(new ApiError(0, 'network_error', ''))
    session.savePreferences.mockRejectedValueOnce(new ApiError(409, 'preferences_changed', ''))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('Не удалось сохранить изменения.')
    expect(wrapper.get<HTMLInputElement>('#settings-notification-time').element.value).toBe('22')
    expect(wrapper.get<HTMLButtonElement>('.settings-actions button').element.disabled).toBe(false)
    expect(session.savePreferences).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('shows platform-editable controls only and persists a backend-authoritative patch', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({
      ...webSettings,
      capabilities: { ...webSettings.capabilities, developer_mode_available: true },
    })
    const wrapper = mount(SettingsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonPage: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonSpinner: true,
        },
      },
    })
    await flushPromises()

    expect(wrapper.find('#settings-background-sync').exists()).toBe(false)
    expect(wrapper.find('#settings-infinite-project').exists()).toBe(true)
    expect(wrapper.find('#settings-written-today').exists()).toBe(true)
    expect(wrapper.find('#settings-notification-time').exists()).toBe(true)
    expect(wrapper.find('#settings-motion').exists()).toBe(true)
    expect(wrapper.find('[data-testid="browser-cloud-account"]').exists()).toBe(true)
    const cloudAccount = wrapper.get('[data-testid="browser-cloud-account"]')
    expect(wrapper.findAll('a[href="/legal/index.html"]')).toHaveLength(1)
    expect(wrapper.find('.settings-page > .public-legal-footer:last-child a[href="/legal/index.html"]').exists()).toBe(true)
    expect(cloudAccount.text()).toContain('Облачные проекты worta')
    expect(cloudAccount.get('[data-status="logged_out"]').text()).toContain('Войдите в аккаунт')
    expect(cloudAccount.find('input[autocomplete="username"]').exists()).toBe(true)
    expect(cloudAccount.find('input[autocomplete="current-password"]').exists()).toBe(true)
    expect(cloudAccount.get('button[type="submit"]').text()).toContain('Войти в облачный аккаунт')
    expect(wrapper.find('.platform-card').exists()).toBe(false)
    expect(wrapper.get('.settings-app-meta').text()).toContain('Автор: nevskyforever / nfproject')
    await wrapper.get('#settings-game-mode').setValue(true)
    await wrapper.get('#settings-notification-time').setValue(20)
    await wrapper.get('#settings-motion').setValue('reduced')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(settingsApi.update).toHaveBeenCalledWith({
      game_mode: true,
      frontend_motion: 'reduced',
      notification_display_time: 20,
    })
    expect(wrapper.get('[role="status"]').text()).toContain('Настройки сохранены')
  })

  it('shows background sync and the signed updater only in a release-enabled desktop', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue(desktopSettings)
    vi.mocked(supportsNativeUpdates).mockReturnValue(true)
    vi.mocked(supportsUpdateChecks).mockReturnValue(true)
    const wrapper = mount(SettingsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonPage: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonSpinner: true,
        },
      },
    })
    await flushPromises()

    expect(wrapper.find('.platform-card, #platform-title').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/Настольное приложение|Доступна прямая синхронизация/)
    expect(wrapper.text().match(/nevskyforever \/ nfproject/g)).toHaveLength(1)
    expect(wrapper.find('#settings-background-sync').exists()).toBe(true)
    expect(wrapper.find('[data-testid="browser-cloud-account"]').exists()).toBe(false)
    expect(wrapper.find('#settings-check-updates').exists()).toBe(true)
    expect(wrapper.text()).toContain('Подписанные обновления проверяются автоматически')
  })

  it('shows the current-version confirmation in the update button', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue(desktopSettings)
    vi.mocked(supportsUpdateChecks).mockReturnValue(true)
    const pinia = createPinia()
    setActivePinia(pinia)
    useUpdaterStore(pinia).status = 'current'
    const wrapper = mount(SettingsPage, {
      global: {
        plugins: [pinia],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonPage: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonSpinner: true,
        },
      },
    })
    await flushPromises()

    expect(wrapper.get('#settings-check-updates').text()).toContain('Установлена последняя версия')
  })

  it.each([
    ['5.3.9', '5.3.9'], ['6.0.0', '6.0'], ['6.0.1', '6.0.1'],
    ['6.0.2', '6.0 beta 2'], ['6.0.3', '6.0 beta 3'], ['6.0.4', '6.0 beta 4'],
    ['6.0.5', '6.0 beta 5'], ['6.0.6', '6.0 beta 6'], ['6.0.7', '6.0 beta 7'],
    ['6.0.8', '6.0 beta 8'], ['6.0.9', '6.0 beta 9'], ['6.0.10', '6.0'], ['6.0.11', '6.0'],
    ['6.0.12', '6.0'], ['6.0.13', '6.0.13'],
  ])('displays runtime version %s as %s', async (version, label) => {
    vi.stubEnv('VITE_DESKTOP_BETA', label.includes('beta') ? '1' : '0')
    vi.mocked(settingsApi.get).mockResolvedValue({ ...webSettings, version })
    const wrapper = mount(SettingsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonPage: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonSpinner: true,
        },
      },
    })
    await flushPromises()

    expect(wrapper.findAll('span').some(el => el.text() === `Версия worta ${label}`)).toBe(true)
    expect(wrapper.text()).not.toContain('Версия worta 5.0')
    expect(wrapper.find('[data-testid="browser-cloud-account"]').exists()).toBe(true)
  })

  it('shows an unknown marker when runtime version is unavailable', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({ ...webSettings, version: undefined })
    const wrapper = mount(SettingsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonPage: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonSpinner: true,
        },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('Версия worta —')
  })

  it('opens the existing developer dialog only when runtime capability allows it', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({
      ...desktopSettings,
      capabilities: {
        ...desktopSettings.capabilities,
        developer_mode_available: true,
      },
    })
    const wrapper = mount(SettingsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonPage: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonSpinner: true,
          DeveloperModeDialog: {
            name: 'DeveloperModeDialog',
            props: ['open'],
            template: '<div class="developer-dialog-stub" :data-open="open" />',
          },
        },
      },
    })
    await flushPromises()

    expect(wrapper.get('#settings-open-developer-mode').text()).toContain('Открыть режим разработчика')
    expect(wrapper.get('.developer-dialog-stub').attributes('data-open')).toBe('false')
    await wrapper.get('#settings-open-developer-mode').trigger('click')
    expect(wrapper.get('.developer-dialog-stub').attributes('data-open')).toBe('true')
  })
})
