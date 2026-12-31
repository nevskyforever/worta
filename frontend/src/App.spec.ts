import { createPinia, setActivePinia } from 'pinia'
import { routeLocationKey } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { contentApi } from '@/api/content'
import { settingsApi } from '@/api/settings'
import router from '@/router'
import { useLocaleStore } from '@/stores/locale'
import { useMotionStore } from '@/stores/motion'
import { useNotificationsStore } from '@/stores/notifications'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { useThemeStore } from '@/stores/theme'
import * as e2eLegalGate from '@/platform/e2eLegalGate'
import * as runtime from '@/platform/runtime'
import type { SettingsResponse } from '@/types/content'

import App from './App.vue'

enableAutoUnmount(afterEach)
afterEach(() => {
  window.history.replaceState({}, '', '/')
})

vi.mock('@/api/content', () => ({
  contentApi: {
    locale: vi.fn(),
  },
}))

vi.mock('@/api/settings', () => ({
  settingsApi: {
    get: vi.fn(),
    acceptUserAgreement: vi.fn(),
  },
}))

function settingsResponse(
  values: SettingsResponse['values'],
): SettingsResponse {
  return {
    values,
    platform: 'web',
    capabilities: {
      local_file_sync: false,
      background_file_sync: false,
      native_updates: false,
      remote_api: true,
    },
    editable_keys: ['language', 'frontend_theme', 'frontend_motion'],
  }
}

function mountApp(pinia = createPinia()) {
  setActivePinia(pinia)
  return {
    pinia,
    wrapper: mount(App, {
      global: {
        plugins: [pinia],
        // The global TOTP dialog reads the current route. Bootstrap tests must not start navigation.
        provide: { [routeLocationKey]: router.resolve(window.location.pathname + window.location.search) },
        stubs: {
          IonApp: { template: '<div><slot /></div>' },
          IonRouterOutlet: { template: '<div data-testid="router-outlet"><slot /></div>' },
          AppShell: { template: '<div data-testid="app-shell">workspace</div>' },
          UserAgreementGate: { template: '<div data-testid="agreement-gate">agreement</div>' },
          NotificationCenter: true,
        },
      },
    }),
  }
}

describe('App bootstrap', () => {
  beforeEach(() => {
    vi.mocked(settingsApi.get).mockReset()
    vi.mocked(settingsApi.acceptUserAgreement).mockReset()
    vi.mocked(contentApi.locale).mockReset()
    vi.mocked(contentApi.locale).mockResolvedValue({ Проекты: 'Projects' })
  })

  it('applies authoritative preferences and skips the gate for an accepted legacy flag', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue(
      settingsResponse({
        language: 'en',
        frontend_theme: 'dark',
        frontend_motion: 'reduced',
        notification_display_time: 20,
        user_agreement: true,
      }),
    )
    const { pinia, wrapper } = mountApp()
    await flushPromises()

    expect(wrapper.find('[data-testid="app-shell"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="agreement-gate"]').exists()).toBe(false)
    expect(useLocaleStore(pinia).language).toBe('en')
    expect(useThemeStore(pinia).preference).toBe('dark')
    expect(useMotionStore(pinia).preference).toBe('reduced')
    expect(useNotificationsStore(pinia).durationSeconds).toBe(20)
  })

  it('keeps progress motion visible for existing settings without a motion key', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue(
      settingsResponse({ language: 'ru', frontend_theme: 'system', user_agreement: true }),
    )
    const { pinia } = mountApp()
    await flushPromises()

    expect(useMotionStore(pinia).preference).toBe('full')
    expect(document.documentElement.dataset.motion).toBe('full')
  })

  it('does not mount router content before an unaccepted agreement', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue(
      settingsResponse({ language: 'ru', frontend_theme: 'system', user_agreement: false }),
    )
    const { wrapper } = mountApp()
    await flushPromises()

    expect(wrapper.find('[data-testid="agreement-gate"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="app-shell"]').exists()).toBe(false)
  })

  it('opens the test workspace without changing the agreement state', async () => {
    const settings = settingsResponse({ language: 'ru', user_agreement: false })
    vi.mocked(settingsApi.get).mockResolvedValue(settings)
    vi.spyOn(e2eLegalGate, 'skipE2eLegalGate').mockReturnValue(true)
    const { wrapper } = mountApp()
    await flushPromises()
    expect(wrapper.find('[data-testid="app-shell"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="agreement-gate"]').exists()).toBe(false)
    expect(settings.values.user_agreement).toBe(false)
    expect(settingsApi.acceptUserAgreement).not.toHaveBeenCalled()
  })

  it('opens a desktop test profile without recording agreement acceptance', async () => {
    const settings = settingsResponse({ language: 'ru', user_agreement: false })
    vi.mocked(settingsApi.get).mockResolvedValue(settings)
    vi.spyOn(runtime, 'isDesktopTestProfile').mockReturnValue(true)
    const { wrapper } = mountApp()
    await flushPromises()

    expect(wrapper.find('[data-testid="app-shell"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="agreement-gate"]').exists()).toBe(false)
    expect(settings.values.user_agreement).toBe(false)
    expect(settingsApi.acceptUserAgreement).not.toHaveBeenCalled()
  })

  it('keeps the app blocked after a bootstrap error and retries safely', async () => {
    vi.mocked(settingsApi.get)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        settingsResponse({ language: 'ru', frontend_theme: 'system', user_agreement: true }),
      )
    const { wrapper } = mountApp()
    await flushPromises()

    expect(wrapper.find('[data-testid="app-shell"]').exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('Не удалось открыть worta')
    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(settingsApi.get).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="app-shell"]').exists()).toBe(true)
  })

  it('initializes the desktop cloud session in the main window', async () => {
    const platform = vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
    const pinia = createPinia()
    const initialize = vi.spyOn(useCloudSessionStore(pinia), 'initialize').mockImplementation(() => {})
    vi.mocked(settingsApi.get).mockResolvedValue(settingsResponse({ language: 'ru', user_agreement: true }))
    const { wrapper } = mountApp(pinia)
    await flushPromises()
    expect(initialize).toHaveBeenCalledOnce()
    wrapper.unmount()
    platform.mockRestore()
  })

  it('opens one legal review on desktop restore even before Settings has ever mounted', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    const platform = vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
    const pinia = createPinia()
    const cloud = useCloudSessionStore(pinia)
    vi.spyOn(cloud, 'initialize').mockImplementation(() => {
      cloud.legalDocuments = [{
        document_id: 'wotra.user_agreement', document_type: 'user_agreement', title: 'Соглашение',
        revision: '1', language: 'ru', content_checksum: '1'.repeat(64), content: 'Обновлённый текст.',
        mandatory: true, requires_explicit_acceptance: true, accepted: false,
      }]
      cloud.status = 'legal_required'
    })
    vi.mocked(settingsApi.get).mockResolvedValue(settingsResponse({ language: 'ru', user_agreement: true }))
    const { wrapper } = mountApp(pinia)
    await flushPromises()
    expect(wrapper.find('[data-testid="app-shell"]').exists()).toBe(true)
    expect(wrapper.find('.cloud-sync-card').exists()).toBe(false)
    const reviews = () => document.querySelectorAll('dialog.legal-review[open]')
    expect(reviews()).toHaveLength(1)
    expect(reviews()[0]?.textContent).toContain('Обновлённый текст.')
    cloud.legalDocuments = [...cloud.legalDocuments]
    await flushPromises()
    expect(reviews()).toHaveLength(1)
    cloud.status = 'logged_out'
    await flushPromises()
    expect(reviews()).toHaveLength(0)
    wrapper.unmount()
    platform.mockRestore()
  })

  it('renders a resource workspace without the shell or a second cloud session', async () => {
    vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
    const pinia = createPinia()
    const initialize = vi.spyOn(useCloudSessionStore(pinia), 'initialize').mockImplementation(() => {})
    window.history.replaceState({}, '', '/maps/project-id?workspace_window=1')
    vi.mocked(settingsApi.get).mockResolvedValue(
      settingsResponse({ language: 'ru', frontend_theme: 'system', user_agreement: true }),
    )

    const { wrapper } = mountApp(pinia)
    await flushPromises()

    expect(initialize).not.toHaveBeenCalled()
    expect(wrapper.find('.workspace-window').exists()).toBe(true)
    expect(wrapper.find('[data-testid="router-outlet"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="app-shell"]').exists()).toBe(false)
  })
})
