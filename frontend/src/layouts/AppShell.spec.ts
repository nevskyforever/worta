import { ref } from 'vue'
import { documentTextOutline, journalOutline } from 'ionicons/icons'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { contentApi } from '@/api/content'
import { projectsApi } from '@/api/projects'
import { settingsApi } from '@/api/settings'
import { sqliteQuickNotes } from '@/infrastructure/sqlite/notesRepository'
import { announceDataChange } from '@/services/dataChanges'
import { useLocaleStore } from '@/stores/locale'
import { useThemeStore } from '@/stores/theme'
import type { SettingsResponse } from '@/types/content'

import AppShell from './AppShell.vue'

const routerMock = vi.hoisted(() => ({
  route: { query: {}, meta: { title: 'Проекты' }, path: '/projects', fullPath: '/projects', name: 'projects' },
  push: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('vue-router', () => ({
  useRoute: () => routerMock.route,
  useRouter: () => ({ push: routerMock.push }),
}))

vi.mock('@/platform/runtime', async importOriginal => ({
  ...await importOriginal<typeof import('@/platform/runtime')>(),
  currentPlatform: () => 'tauri',
}))

vi.mock('@/search/desktop', () => ({ loadDesktopSearch: async () => ({ entries: [] }) }))

vi.mock('@/composables/useNetworkStatus', () => ({
  useNetworkStatus: () => ({ online: ref(true) }),
}))

vi.mock('@/api/content', () => ({
  contentApi: {
    locale: vi.fn(),
  },
}))

vi.mock('@/api/settings', () => ({
  settingsApi: {
    get: vi.fn(),
    update: vi.fn(),
  },
}))

vi.mock('@/api/projects', () => ({
  projectsApi: {
    globalStreak: vi.fn(),
    today: vi.fn(),
  },
}))

function response(
  values: SettingsResponse['values'],
  developerModeAvailable = false,
): SettingsResponse {
  return {
    values,
    platform: 'web',
    capabilities: {
      local_file_sync: false,
      background_file_sync: false,
      native_updates: false,
      remote_api: true,
      developer_mode_available: developerModeAvailable,
    },
    editable_keys: ['language', 'frontend_theme'],
  }
}

function mountShell(cloudWorkspace = false) {
  const pinia = createPinia()
  setActivePinia(pinia)
  return {
    pinia,
    wrapper: mount(AppShell, {
      props: { cloudWorkspace },
      global: {
        plugins: [pinia],
        stubs: {
          IonIcon: true,
          IonRouterOutlet: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    }),
  }
}

describe('AppShell preferences', () => {
  beforeEach(() => {
    Object.assign(routerMock.route, { meta: { title: 'Проекты' }, path: '/projects', fullPath: '/projects', name: 'projects' })
    routerMock.push.mockClear()
    try {
      window.localStorage?.removeItem('nfprogress.theme')
      window.localStorage?.removeItem('nfprogress.language')
      window.localStorage?.removeItem('nfprogress.sidebar-collapsed')
    } catch {
      // jsdom can run without an origin-backed local storage implementation.
    }
    vi.mocked(settingsApi.update).mockReset()
    vi.mocked(settingsApi.get).mockReset()
    vi.mocked(settingsApi.get).mockResolvedValue(response({
      developer_mode: false,
      global_streak: true,
    }))
    vi.mocked(projectsApi.globalStreak).mockReset()
    vi.mocked(projectsApi.globalStreak).mockResolvedValue({
      enabled: true,
      status: 'Active',
      length: 4,
      max_length: 9,
    })
    vi.mocked(projectsApi.today).mockReset()
    vi.mocked(projectsApi.today).mockResolvedValue({
      date: '2026-08-25',
      symbols: 0,
      projects: [],
    })
    vi.mocked(contentApi.locale).mockReset()
    vi.mocked(contentApi.locale).mockResolvedValue({})
  })

  it.each([false, true])('opens the same search from the sidebar, bottom bar and keyboard (cloud %s)', async cloud => {
    const { wrapper } = mountShell(cloud)
    const field = document.createElement('input')
    document.body.append(field)
    try {
      const load = vi.fn().mockResolvedValue({ entries: [] })
      if (cloud) await wrapper.setProps({ cloudSearch: load })
      const press = (key: string, target: EventTarget = window) => target.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true, shiftKey: true, code: 'KeyF', key }))
      expect(press('А', field)).toBe(true)
      expect(press('А')).toBe(false)
      await vi.waitFor(() => expect(wrapper.find('dialog.global-search').exists()).toBe(true))
      expect(press('Escape')).toBe(false)
      await flushPromises()
      expect(wrapper.find('dialog.global-search').exists()).toBe(false)
      for (const selector of ['.sidebar-search', '.mobile-search']) {
        await wrapper.get(selector).trigger('click')
        await flushPromises()
        expect(wrapper.get('dialog.global-search').attributes('aria-label')).toBe('Глобальный поиск')
        await wrapper.get('dialog.global-search .close').trigger('click')
      }
      expect(load).toHaveBeenCalledTimes(cloud ? 3 : 0)
      await wrapper.setProps({ locked: true })
      expect(press('F')).toBe(true)
      expect(wrapper.find('.sidebar-search, .mobile-search, dialog.global-search').exists()).toBe(false)
    } finally { field.remove(); wrapper.unmount() }
  })

  it.each([false, true])('captures a quick note from the bottom button or shortcut without navigating (cloud %s)', async cloud => {
    const { wrapper } = mountShell(cloud)
    const save = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined)
    const repository = { save, list: vi.fn(), move: vi.fn(), remove: vi.fn() }
    const native = vi.spyOn(sqliteQuickNotes, 'save').mockImplementation(cloud ? vi.fn() : save)
    const field = document.createElement('input')
    document.body.append(field)
    const press = (key = 'т', target: EventTarget = window, options: KeyboardEventInit = {}) =>
      target.dispatchEvent(new KeyboardEvent('keydown', {
        bubbles: true, cancelable: true, ctrlKey: true, altKey: true, code: 'KeyN', key, ...options,
      }))
    try {
      if (cloud) await wrapper.setProps({ cloudQuickNotes: repository })
      expect(press('n', field)).toBe(true)
      expect(press('n', window, { repeat: true })).toBe(true)
      expect(press('n', window, { isComposing: true })).toBe(true)
      const button = wrapper.get('.quick-note-button')
      expect(button.attributes('aria-keyshortcuts')).toContain('Meta+Alt+N')
      await button.trigger('click')
      const input = wrapper.get('.quick-note-modal textarea')
      const tooLong = '📖'.repeat(8001)
      await input.setValue(tooLong)
      expect(input.attributes('maxlength')).toBeUndefined()
      expect(wrapper.get('.quick-note-modal [role="alert"]').text()).toBe('16002 / 16000')
      await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
      expect(save).not.toHaveBeenCalled()
      await input.setValue('  ')
      expect(wrapper.get('.quick-note-modal button[type="submit"]').attributes('disabled')).toBeDefined()
      const text = '  Идея\n<b>глава</b>  '
      await input.setValue(text)
      await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
      await flushPromises()
      expect(wrapper.get('.quick-note-modal [role="alert"]').text()).toContain('Не удалось')
      expect((input.element as HTMLTextAreaElement).value).toBe(text)
      await input.trigger('keydown', { key: 'Enter', metaKey: true })
      await flushPromises()
      expect(save).toHaveBeenCalledTimes(2)
      expect(save.mock.calls[0]?.[0]).toEqual(save.mock.calls[1]?.[0])
      expect(save.mock.calls[0]?.[0]).toMatchObject({ content: text, id: expect.any(String), createdAt: expect.any(String) })
      expect(wrapper.find('.quick-note-modal').exists()).toBe(false)
      if (cloud) expect(native).not.toHaveBeenCalled()
      expect(press()).toBe(false)
      await flushPromises()
      expect(wrapper.get('.quick-note-modal textarea').element).toHaveProperty('value', '')
      await wrapper.get('.quick-note-modal').trigger('cancel')
      expect(press('Dead', window, { ctrlKey: false, metaKey: true })).toBe(false)
      await flushPromises()
      expect(wrapper.find('.quick-note-modal').exists()).toBe(true)
      await wrapper.setProps({ locked: true })
      expect(wrapper.find('.quick-note-button, .quick-note-modal').exists()).toBe(false)
      expect(press()).toBe(true)
      expect(routerMock.push).not.toHaveBeenCalled()
    } finally { native.mockRestore(); field.remove(); wrapper.unmount() }
  })

  it('keeps new project and quick note shortcuts distinct, including outside the catalog', async () => {
    routerMock.route.name = 'project-detail'
    const { wrapper } = mountShell()
    try {
      expect(wrapper.find('.quick-note-button').exists()).toBe(false)
      const press = (altKey: boolean) => window.dispatchEvent(new KeyboardEvent('keydown', {
        bubbles: true, cancelable: true, ctrlKey: true, altKey, code: 'KeyN', key: 'n',
      }))
      expect(press(false)).toBe(false)
      expect(routerMock.push).toHaveBeenCalledWith({ name: 'projects' })
      const modal = document.createElement('dialog')
      modal.open = true
      document.body.append(modal)
      try { expect(press(true)).toBe(true) } finally { modal.remove() }
      expect(press(true)).toBe(false)
      await flushPromises()
      expect(wrapper.find('.quick-note-modal').exists()).toBe(true)
      const leaveWorkspace = vi.fn()
      window.addEventListener('keydown', leaveWorkspace, true)
      try {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        expect(leaveWorkspace).not.toHaveBeenCalled()
      } finally { window.removeEventListener('keydown', leaveWorkspace, true) }
      expect(routerMock.push).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it('handles Russian project accelerators without overriding Latin layouts or editing', () => {
    routerMock.route.name = 'project-detail'
    const { wrapper } = mountShell()
    const actions: string[] = []
    const capture = (event: Event) => actions.push((event as CustomEvent<string>).detail)
    window.addEventListener('nfprogress:project-shortcut', capture)
    const field = document.createElement('input')
    document.body.append(field)
    try {
      const press = (key: string, code: string, options: KeyboardEventInit = {}, target: EventTarget = window) =>
        target.dispatchEvent(new KeyboardEvent('keydown', { bubbles:true, cancelable:true, metaKey:true, key, code, ...options }))
      expect(press('у', 'KeyE')).toBe(false)
      expect(press('С', 'KeyC', {shiftKey:true})).toBe(false)
      expect(press('Р', 'KeyH', {shiftKey:true})).toBe(false)
      expect(press('Ы', 'KeyS', {shiftKey:true})).toBe(false)
      expect(press('a', 'KeyE')).toBe(true)
      expect(press('у', 'KeyE', {isComposing:true})).toBe(true)
      expect(press('у', 'KeyE', {}, field)).toBe(true)
      expect(actions).toEqual(['edit', 'complete', 'archive', 'statistics'])
    } finally {
      window.removeEventListener('nfprogress:project-shortcut', capture)
      field.remove()
      wrapper.unmount()
    }
  })

  it('uses runtime capability instead of a persisted developer_mode value', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue(response({ developer_mode: true }, false))
    const persistedOnly = mountShell().wrapper
    await flushPromises()
    expect(persistedOnly.text()).not.toContain('Режим разработчика')
    persistedOnly.unmount()

    vi.mocked(settingsApi.get).mockResolvedValue(response({}, true))
    const capable = mountShell().wrapper
    await flushPromises()
    expect(capable.text()).toContain('Режим разработчика')
    capable.unmount()
  })

  it('switches the cloud navigation on tablet rotation without changing the saved sidebar preference', async () => {
    const media = Object.assign(new EventTarget(), { matches: true })
    const match = vi.fn((query: string) => query.includes('orientation: portrait') ? media : undefined)
    vi.stubGlobal('matchMedia', match)
    try {
      const { wrapper } = mountShell(true)
      try {
        expect(wrapper.get('.app-shell').classes()).toContain('app-shell--bottom')
        media.matches = false
        media.dispatchEvent(new Event('change'))
        await flushPromises()
        expect(wrapper.get('.app-shell').classes()).not.toContain('app-shell--bottom')
        expect(wrapper.get('.app-shell').classes()).toContain('app-shell--sidebar-collapsed')
      } finally {
        wrapper.unmount()
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([false, true])('distinguishes notes from texts in both menus (cloud %s)', async cloud => {
    const { wrapper } = mountShell(cloud)
    const check = () => {
      for (const menu of ['.primary-navigation', '.mobile-navigation']) {
        for (const [label, icon] of [['Заметки', journalOutline], ['Тексты', documentTextOutline]]) {
          expect(wrapper.get(menu + ' [aria-label="' + label + '"] ion-icon-stub').attributes('icon')).toBe(icon)
        }
      }
    }
    check()
    await wrapper.get('.sidebar-toggle').trigger('click')
    check()
    wrapper.unmount()
  })

  it('shows global project map and note workspaces in navigation', () => {
    const { wrapper } = mountShell()
    const navigation = wrapper.get('.primary-navigation').text()
    expect(navigation).toContain('Карты')
    expect(navigation).toContain('Заметки')
    expect(navigation).toContain('Игра')
    expect(navigation).not.toContain('Игровой режим')
  })

  it('keys the Ionic outlet by path so a cached page cannot retain a stale overlay', () => {
    routerMock.route.path = '/notes/project-42'
    routerMock.route.fullPath = '/notes/project-42?view=notes'
    routerMock.route.name = 'global-project-notes'
    const { wrapper } = mountShell()

    const outlet = wrapper.findComponent({ name: 'IonRouterOutlet' })
    expect(outlet.vm.$.vnode.key).toBe('/notes/project-42')
    wrapper.unmount()
  })

  it('starts collapsed and remembers sidebar preference changes', async () => {
    const values = new Map<string, string>()
    const previousLocalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value) },
        removeItem: (key: string) => { values.delete(key) },
      } as Storage,
    })

    try {
      const { wrapper } = mountShell()
      const toggle = wrapper.get('.sidebar-toggle')

      expect(wrapper.get('.app-shell').classes()).toContain('app-shell--sidebar-collapsed')
      expect(toggle.attributes('aria-expanded')).toBe('false')
      expect(toggle.attributes('aria-label')).toBe('Развернуть меню')

      await toggle.trigger('click')

      expect(wrapper.get('.app-shell').classes()).not.toContain('app-shell--sidebar-collapsed')
      expect(toggle.attributes('aria-expanded')).toBe('true')
      expect(toggle.attributes('aria-label')).toBe('Свернуть меню')
      expect(values.get('nfprogress.sidebar-collapsed')).toBe('false')

      await toggle.trigger('click')
      expect(wrapper.get('.app-shell').classes()).toContain('app-shell--sidebar-collapsed')
      expect(values.get('nfprogress.sidebar-collapsed')).toBe('true')
      wrapper.unmount()
    } finally {
      if (previousLocalStorage) Object.defineProperty(window, 'localStorage', previousLocalStorage)
      else delete (window as unknown as { localStorage?: Storage }).localStorage
    }
  })

  it('hides the duplicate home-page streak and keeps the sidebar badge compact elsewhere', async () => {
    const { wrapper } = mountShell()
    await flushPromises()

    expect(wrapper.find('.sidebar-global-streak').exists()).toBe(false)
    wrapper.unmount()

    routerMock.route.name = 'settings'
    const otherPage = mountShell().wrapper
    await flushPromises()

    const streak = otherPage.get('.sidebar-global-streak')
    expect(streak.classes()).toContain('streak-badge--compact')
    expect(streak.text()).toContain('4 дн.')
    expect(streak.find('.streak-badge__maximum').isVisible()).toBe(false)
    vi.mocked(projectsApi.globalStreak).mockResolvedValueOnce({
      enabled: true, length: 4, max_length: 9, status: 'Active',
      forecast: { kind: 'extend', length: 5, coins: 100, experience: 7500 },
    })
    await streak.trigger('click')
    await flushPromises()
    expect(otherPage.get('dialog[open]').text()).toContain('Текущий стрик')
    expect(otherPage.get('dialog .rewards').text()).toContain('+100')
    await otherPage.get('dialog').trigger('cancel')
    expect(otherPage.find('dialog[open]').exists()).toBe(false)

    await otherPage.get('.sidebar-toggle').trigger('click')
    await flushPromises()

    const expandedStreak = otherPage.get('.sidebar-global-streak')
    expect(expandedStreak.classes()).not.toContain('streak-badge--compact')
    expect(expandedStreak.text()).toContain('Глобальный стрик')
    expect(expandedStreak.find('.streak-badge__maximum').exists()).toBe(true)
    otherPage.unmount()
  })

  it('shows the pending forecast and dismisses streak details when the Web workspace locks', async () => {
    const { wrapper } = mountShell(true)
    const cloudStreak = { enabled: true, length: 0, max_length: 149, status: 'No' }
    const loadCloudStreak = vi.fn().mockResolvedValue({
      ...cloudStreak, forecast: { kind: 'start', length: 1, coins: 50, experience: 0, pending: true },
    })
    await wrapper.setProps({
      projectOpen: true, cloudStreak, loadCloudStreak,
    })
    await wrapper.get('.sidebar-global-streak').trigger('click')
    await flushPromises()
    expect(loadCloudStreak).toHaveBeenCalledOnce()
    expect(projectsApi.globalStreak).not.toHaveBeenCalled()
    expect(wrapper.get('dialog.streak-dialog').text()).toContain('Предварительный расчёт')
    await wrapper.setProps({ locked: true })
    expect(wrapper.find('dialog.streak-dialog').exists()).toBe(false)
    await wrapper.setProps({ locked: false })
    expect(wrapper.find('dialog.streak-dialog').exists()).toBe(false)
    wrapper.unmount()
  })

  it('does not render the sidebar badge when global streaks are disabled', async () => {
    routerMock.route.name = 'settings'
    vi.mocked(settingsApi.get).mockResolvedValue(response({
      developer_mode: false,
      global_streak: false,
    }))
    const { wrapper } = mountShell()
    await flushPromises()

    expect(wrapper.find('.sidebar-global-streak').exists()).toBe(false)
    expect(projectsApi.globalStreak).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('returns to the section home when its active navigation item is pressed again', async () => {
    routerMock.route.fullPath = '/projects/project-42'
    const { wrapper } = mountShell()

    await wrapper.findAll('.navigation-link')[0]?.trigger('click')

    expect(routerMock.push).toHaveBeenCalledWith('/projects')
  })

  it('refreshes the global streak after a project freeze is applied in game mode', async () => {
    routerMock.route.name = 'game'
    const { wrapper } = mountShell()
    await flushPromises()
    vi.mocked(projectsApi.globalStreak).mockResolvedValue({
      enabled: true,
      status: 'Freeze',
      length: 4,
      max_length: 9,
    })
    const callsBeforeRefresh = vi.mocked(projectsApi.globalStreak).mock.calls.length

    announceDataChange('game')
    await flushPromises()

    expect(vi.mocked(projectsApi.globalStreak).mock.calls.length)
      .toBeGreaterThan(callsBeforeRefresh)
    expect(wrapper.get('.sidebar-global-streak').text()).toContain('заморожен')
    wrapper.unmount()
  })

  it('refreshes open workspaces after the backend reports a new writing day', async () => {
    vi.useFakeTimers()
    vi.mocked(projectsApi.today)
      .mockResolvedValueOnce({ date: '2026-08-25', symbols: 0, projects: [] })
      .mockResolvedValueOnce({ date: '2026-08-26', symbols: 0, projects: [] })
    const { wrapper } = mountShell()
    await flushPromises()
    const callsBeforeRefresh = vi.mocked(projectsApi.globalStreak).mock.calls.length

    const refreshed = vi.fn()
    let finish!: () => void
    vi.mocked(projectsApi.globalStreak).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ enabled: true, length: 5, max_length: 9, status: 'Go' })
    }))
    window.addEventListener('nfprogress:data-changed', refreshed)
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    await flushPromises()
    expect(refreshed).not.toHaveBeenCalled()
    finish()
    await flushPromises()
    window.removeEventListener('nfprogress:data-changed', refreshed)
    expect(refreshed).toHaveBeenCalledWith(expect.objectContaining({ detail: 'projects' }))

    expect(projectsApi.today).toHaveBeenCalledTimes(2)
    expect(vi.mocked(projectsApi.globalStreak).mock.calls.length)
      .toBeGreaterThan(callsBeforeRefresh)
    wrapper.unmount()
    vi.useRealTimers()
  })

  it('waits for backend confirmation before changing the theme', async () => {
    let confirmUpdate: ((settings: SettingsResponse) => void) | undefined
    vi.mocked(settingsApi.update).mockReturnValue(
      new Promise((resolve) => {
        confirmUpdate = resolve
      }),
    )
    const { pinia, wrapper } = mountShell()
    const theme = useThemeStore(pinia)
    const themeSelect = wrapper.findAll('.compact-select select')[1]

    await themeSelect?.setValue('dark')
    expect(settingsApi.update).toHaveBeenCalledWith({ frontend_theme: 'dark' })
    expect(theme.preference).toBe('system')

    confirmUpdate?.(response({ language: 'ru', frontend_theme: 'dark' }))
    await flushPromises()
    expect(theme.preference).toBe('dark')
  })

  it('persists language changes and reports rejected preferences without an unhandled promise', async () => {
    vi.mocked(settingsApi.update)
      .mockResolvedValueOnce(response({ language: 'en', frontend_theme: 'system' }))
      .mockRejectedValueOnce(new Error('rejected'))
    const { pinia, wrapper } = mountShell()
    const locale = useLocaleStore(pinia)
    const theme = useThemeStore(pinia)
    const selects = wrapper.findAll('.compact-select select')
    await locale.setLanguage('ru')

    await selects[0]?.setValue('en')
    await flushPromises()
    expect(settingsApi.update).toHaveBeenCalledWith({ language: 'en' })
    expect(locale.language).toBe('en')

    await selects[1]?.setValue('dark')
    await flushPromises()
    expect(theme.preference).toBe('system')
    expect(wrapper.get('[role="alert"]').text()).toContain('Произошла непредвиденная ошибка')
  })
})
