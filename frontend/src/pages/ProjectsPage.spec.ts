import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { projectsApi } from '@/api/projects'
import { integrationsApi } from '@/api/integrations'
import { settingsApi } from '@/api/settings'
import { diagnostics } from '@/diagnostics/service'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { useNotificationsStore } from '@/stores/notifications'
import { symbolMicros, writingActivity } from '@/core/statistics/writingActivity'
import { projectFixture } from '@/test/fixtures'

import ProjectsPage from './ProjectsPage.vue'
import ProjectsHeader from '@/components/projects/ProjectsHeader.vue'
import NotificationStack from '@/components/ui/NotificationStack.vue'

const replaceRoute = vi.fn()
const pushRoute = vi.fn()

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ replace: replaceRoute, push: pushRoute }),
}))

vi.mock('@/api/projects', () => ({
  projectsApi: {
    list: vi.fn(),
    today: vi.fn(),
    globalStreak: vi.fn(),
    folders: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    reorder: vi.fn(),
  },
}))

vi.mock('@/api/settings', () => ({
  settingsApi: { get: vi.fn(), update: vi.fn() },
}))

vi.mock('@/api/integrations', () => ({
  integrationsApi: { runAllSync: vi.fn(), runProjectSyncs: vi.fn() },
}))

describe('ProjectsPage streak summaries', () => {
  beforeEach(() => {
    replaceRoute.mockReset()
    pushRoute.mockReset()
    vi.mocked(projectsApi.list).mockResolvedValue([
      projectFixture({ streak_length: 2, streak_status: 'Active' }),
    ])
    vi.mocked(projectsApi.folders).mockResolvedValue([])
    vi.mocked(projectsApi.globalStreak).mockResolvedValue({
      enabled: true,
      status: 'Go',
      length: 4,
      max_length: 9,
    })
    vi.mocked(projectsApi.today).mockResolvedValue({
      date: '2026-08-23',
      symbols: 1530,
      projects: [],
      activity: writingActivity([{
        id: 'one', name: 'Рукопись', stages: [],
        progress_entries: [{ writing_day: '2026-08-23', added_symbols: 1530 }],
      }], '2026-08-23', entry => symbolMicros(entry.added_symbols)),
    })
    vi.mocked(settingsApi.get).mockResolvedValue({
      values: {
        global_streak: true,
        show_written_today_in_all_projects: true,
      },
      platform: 'web',
      capabilities: {
        local_file_sync: false,
        background_file_sync: false,
        native_updates: false,
        remote_api: true,
      },
      editable_keys: ['global_streak'],
    })
  })

  it('shows the project heading and actions without a workspace label or introduction', async () => {
    const wrapper = mount(ProjectsHeader, { global: { plugins: [createPinia()], stubs: { IonIcon: true } } })
    expect(wrapper.get('h1').text()).toBe('Проекты')
    expect(wrapper.find('p').exists()).toBe(false)
    expect(wrapper.get('[data-testid="new-project"]').text()).toBe('Новый проект')
    expect(wrapper.get('[data-testid="new-folder"]').text()).toBe('Новая папка')
    wrapper.unmount()
  })

  it('shows global and project streaks from authoritative API data', async () => {
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonPage: { template: '<div><slot /></div>' },
          ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    expect(projectsApi.globalStreak).toHaveBeenCalledOnce()
    expect(wrapper.get('#project-search').attributes('placeholder')).toBe('Поиск по проектам и этапам')
    expect(wrapper.find('.workspace-summaries').exists()).toBe(true)
    expect(wrapper.findAll('.workspace-summary')).toHaveLength(2)
    expect(wrapper.get('.workspace-summary--today').text()).toContain('1,530 символов')
    await wrapper.get('.workspace-summary--today').trigger('click')
    expect(wrapper.get('dialog .projects').text()).toContain('Рукопись')
    expect(wrapper.get('dialog .day-detail').text()).toContain('1,530')
    await wrapper.get('dialog').trigger('cancel')
    expect(wrapper.get('.workspace-summary--streak').text()).toContain('4 дн.')
    expect(wrapper.get('.workspace-summary--streak').text()).toContain('Максимум: 9')
    expect(wrapper.get('.project-card__streak').attributes('aria-label')).toContain('2 дн.')
    vi.mocked(projectsApi.globalStreak).mockResolvedValueOnce({
      enabled: true, status: 'Active', length: 4, max_length: 9,
      forecast: { kind: 'extend', length: 5, coins: 125, experience: 7500 },
    })
    await wrapper.get('.workspace-summary--streak').trigger('click')
    await flushPromises()
    expect(projectsApi.globalStreak).toHaveBeenCalledTimes(2)
    expect(wrapper.get('dialog .rewards').text()).toContain('+125')
    wrapper.unmount()
  })

  it('reorders projects through pointer events in the web interface', async () => {
    const first = projectFixture({ id: 'project-a', name: 'Первая история' })
    const second = projectFixture({ id: 'project-b', name: 'Вторая история' })
    vi.mocked(projectsApi.list).mockResolvedValue([first, second])
    vi.mocked(projectsApi.reorder).mockResolvedValue([second, first])
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' }, IonIcon: true,
          IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    const cards = wrapper.findAll('.project-card')
    expect(cards[0]?.find('.project-card__drag-handle').exists()).toBe(true)
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => cards[1]?.element ?? null),
    })
    const pointerEvent = (type: string, x: number, y: number) => Object.defineProperties(
      new Event(type, { bubbles: true, cancelable: true }),
      { pointerId: { value: 1 }, button: { value: 0 }, clientX: { value: x }, clientY: { value: y } },
    )
    cards[0]?.get('.project-card__drag-handle').element.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    window.dispatchEvent(pointerEvent('pointermove', 30, 30))
    window.dispatchEvent(pointerEvent('pointerup', 30, 30))
    window.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await flushPromises()

    expect(projectsApi.reorder).toHaveBeenCalledWith(['project-b', 'project-a'])
    expect(cards[0]?.find('.project-card__open').exists()).toBe(false)
    wrapper.unmount()
  })

  it('opens only available project actions from the right-click menu', async () => {
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' }, IonIcon: true,
          IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()
    await wrapper.get('.project-card').trigger('contextmenu', { clientX: 20, clientY: 20 })
    await wrapper.vm.$nextTick()

    const menuButtons = [...document.body.querySelectorAll<HTMLButtonElement>('.context-action-menu button')]
    expect(menuButtons.some((button) => button.textContent === 'Изменить')).toBe(true)
    expect(menuButtons.some((button) => button.textContent === 'Завершить')).toBe(false)
    menuButtons.find((button) => button.textContent === 'Изменить')?.click()
    await flushPromises()
    expect(pushRoute).toHaveBeenCalledWith(expect.objectContaining({ name: 'project-detail' }))
    wrapper.unmount()
    document.body.innerHTML = ''
  })

  it('opens a folder submenu in the project context menu when several folders are available', async () => {
    vi.mocked(projectsApi.folders).mockResolvedValue([
      { id: 'folder-a', name: 'Черновики' },
      { id: 'folder-b', name: 'Идеи' },
    ])
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' }, IonIcon: true,
          IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()
    await wrapper.get('.project-card').trigger('contextmenu', { clientX: 20, clientY: 20 })
    await wrapper.vm.$nextTick()

    const folderButton = [...document.body.querySelectorAll<HTMLButtonElement>('.context-action-menu > button')]
      .find((button) => button.textContent === 'В папку')
    expect(folderButton).toBeDefined()
    folderButton?.click()
    await wrapper.vm.$nextTick()

    const submenuButtons = [...document.body.querySelectorAll<HTMLButtonElement>('.context-action-menu__submenu button')]
    expect(submenuButtons.map((button) => button.textContent)).toEqual(['Черновики', 'Идеи'])
    submenuButtons[1]?.click()
    await flushPromises()
    expect(projectsApi.update).toHaveBeenCalledWith(expect.any(String), { folder_id: 'folder-b' })
    wrapper.unmount()
    document.body.innerHTML = ''
  })

  it('keeps covered and uncovered projects in one freely reorderable grid', async () => {
    vi.mocked(projectsApi.list).mockResolvedValue([
      projectFixture({ id: 'covered', cover_image: 'data:image/jpeg;base64,/9j/2Q==' }),
      projectFixture({ id: 'plain', cover_image: null }),
    ])
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonPage: { template: '<div><slot /></div>' },
          ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    expect(wrapper.find('.project-mixed-grid').exists()).toBe(false)
    expect(wrapper.get('.project-grid').findAll('.project-card')).toHaveLength(2)
    expect(wrapper.find('.project-card__drag-handle').exists()).toBe(true)
    expect(wrapper.get('.project-card').classes()).toContain('project-card--sortable')
    expect(wrapper.get('.project-card').attributes('draggable')).toBe('true')
    await wrapper.get('#project-status-filter').setValue('активен')
    await flushPromises()
    expect(wrapper.get('.project-card').classes()).toContain('project-card--sortable')
    wrapper.unmount()
  })

  it('moves a project into an empty folder immediately', async () => {
    const project = projectFixture({ id: 'project-a', folder_id: null })
    vi.mocked(projectsApi.list).mockResolvedValue([project])
    vi.mocked(projectsApi.folders).mockResolvedValue([{ id: 'folder-a', name: 'Черновики' }])
    vi.mocked(projectsApi.update).mockResolvedValue({ ...project, folder_id: 'folder-a' })
    vi.mocked(projectsApi.reorder).mockResolvedValue([{ ...project, folder_id: 'folder-a' }])
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' }, IonIcon: true,
          IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()
    await wrapper.get('[data-folder-id="folder-a"]').trigger('drop', {
      dataTransfer: { getData: (type: string) => type === 'text/plain' ? 'project-a' : '' },
    })
    await flushPromises()

    expect(projectsApi.update).toHaveBeenCalledWith('project-a', { folder_id: 'folder-a' })
    wrapper.unmount()
  })

  it('moves a project into a folder without a separate editing mode', async () => {
    const project = projectFixture({ id: 'project-a', folder_id: null })
    vi.mocked(projectsApi.list).mockResolvedValue([project])
    vi.mocked(projectsApi.folders).mockResolvedValue([{ id: 'folder-a', name: 'Черновики' }])
    vi.mocked(projectsApi.update).mockResolvedValue({ ...project, folder_id: 'folder-a' })
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' }, IonIcon: true,
          IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()
    vi.mocked(projectsApi.reorder).mockClear()
    await wrapper.get('[data-folder-id="folder-a"]').trigger('drop', {
      dataTransfer: { getData: (type: string) => type === 'text/plain' ? 'project-a' : '' },
    })
    await flushPromises()

    expect(projectsApi.update).toHaveBeenCalledWith('project-a', { folder_id: 'folder-a' })
    expect(projectsApi.reorder).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('moves a project into a folder with its drag handle', async () => {
    const project = projectFixture({ id: 'project-a', folder_id: null })
    vi.mocked(projectsApi.list).mockResolvedValue([project])
    vi.mocked(projectsApi.folders).mockResolvedValue([{ id: 'folder-a', name: 'Черновики' }])
    vi.mocked(projectsApi.update).mockResolvedValue({ ...project, folder_id: 'folder-a' })
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' }, IonIcon: true,
          IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()
    const folder = wrapper.get('[data-folder-id="folder-a"]')
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => folder.element),
    })
    const pointerEvent = (type: string, x: number, y: number) => Object.defineProperties(
      new Event(type, { bubbles: true, cancelable: true }),
      { pointerId: { value: 1 }, button: { value: 0 }, clientX: { value: x }, clientY: { value: y } },
    )
    const handle = wrapper.get('.project-card__drag-handle')
    handle.element.dispatchEvent(pointerEvent('pointerdown', 10, 10))
    window.dispatchEvent(pointerEvent('pointermove', 30, 30))
    window.dispatchEvent(pointerEvent('pointerup', 30, 30))
    await flushPromises()

    expect(projectsApi.update).toHaveBeenCalledWith('project-a', { folder_id: 'folder-a' })
    wrapper.unmount()
  })

  it('collapses and expands a project folder from its header', async () => {
    const project = projectFixture({ id: 'project-a', folder_id: 'folder-a' })
    vi.mocked(projectsApi.list).mockResolvedValue([project])
    vi.mocked(projectsApi.folders).mockResolvedValue([{ id: 'folder-a', name: 'Черновики' }])
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' }, IonIcon: true,
          IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()
    const folder = wrapper.get('[data-folder-id="folder-a"]')

    expect(folder.get('.project-folder__title').text()).toContain('Черновики')
    expect(folder.find('.project-grid').exists()).toBe(true)
    await folder.get('[aria-label="Свернуть папку"]').trigger('click')
    expect(folder.find('.project-grid').exists()).toBe(false)
    await folder.get('[aria-label="Развернуть папку"]').trigger('click')
    expect(folder.find('.project-grid').exists()).toBe(true)
    wrapper.unmount()
  })

  it('offers all-source synchronization on desktop and refreshes the workspace', async () => {
    const journal = vi.spyOn(diagnostics, 'record')
    vi.mocked(settingsApi.get).mockResolvedValue({
      values: { global_streak: true, show_written_today_in_all_projects: true },
      platform: 'desktop',
      capabilities: {
        local_file_sync: true,
        background_file_sync: true,
        native_updates: true,
        remote_api: false,
      },
      editable_keys: ['global_streak'],
    })
    vi.mocked(integrationsApi.runAllSync).mockResolvedValue({
      checked: 1,
      changed: 1,
      failed: 0,
      items: [{
        project_id: 'f184de493a344752898ea43f2988dddb',
        stage_id: null,
        ok: true,
        changed: true,
        symbols: 100,
        progress: {
          project: projectFixture({ total: 100 }),
          entry: {
            id: 'entry-id',
            new_total: 100,
            new_total_symbols: 100,
            added: 100,
            added_symbols: 100,
            added_progress: 1,
            created_at: '2026-08-23T18:00:00',
          },
          added_symbols: 100,
          game: null,
          warning: null,
        },
        error: null,
      }],
    })
    const pinia = createPinia()
    const wrapper = mount(ProjectsPage, {
      global: {
        plugins: [pinia],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonPage: { template: '<div><slot /></div>' },
          IonSpinner: true,
          ProjectCreateDialog: true,
          RouterLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    const button = wrapper.get('.sync-all-button')
    vi.mocked(projectsApi.list).mockClear()
    await button.trigger('click')
    await flushPromises()
    expect(integrationsApi.runAllSync).toHaveBeenCalledOnce()
    expect(journal).toHaveBeenCalledWith('documents', 'documents_sync', 'sync_result', expect.any(String),
      expect.objectContaining({ count: 1, applied: 1, pending: 0 }), 'info')
    expect(projectsApi.list).toHaveBeenCalledOnce()
    expect(useNotificationsStore().notifications).toContainEqual(expect.objectContaining({
      kind: 'success',
      message: 'Синхронизировано проектов — 1, этапов — 0. Добавлено: 100 символов.',
    }))
    const cloud = useCloudSessionStore()
    // A background upload must not hide a foreground request behind a disabled button.
    cloud.$patch({ supported: true, username: 'test', hasProvisionedKey: true, status: 'syncing' })
    const stack = mount(NotificationStack, {global: {plugins:[pinia], stubs:{IonIcon:true}}})
    const notices = useNotificationsStore()
    let complete!: () => void
    const sync = vi.spyOn(cloud, 'syncAll').mockImplementationOnce(async () => {
      cloud.syncingAll = true
      cloud.syncProgress = {projectName:'Роман', project:2, count:4, phase:'Заметки', step:6, total:24}
      await new Promise<void>(resolve => { complete = resolve })
      cloud.syncingAll = false
      cloud.status = 'completed'
    })
    await flushPromises()
    expect(button.attributes('disabled')).toBeUndefined()
    await button.trigger('click')
    await flushPromises()
    expect(sync).toHaveBeenCalledOnce()
    expect(integrationsApi.runAllSync).toHaveBeenCalledTimes(2)
    expect(button.attributes('disabled')).toBeDefined()
    expect(stack.findAll('article')).toHaveLength(1)
    const active = stack.get('article').element
    expect(stack.text()).toContain('Синхронизация выполняется')
    expect(stack.text()).toMatch(/25\s*%/)
    expect(stack.text()).not.toMatch(/Роман|Заметки/)
    expect(stack.get('progress').attributes('value')).toBe('6')
    expect(stack.find('button').exists()).toBe(false)
    cloud.syncProgress.phase = 'Карты'
    cloud.syncProgress.step = 12
    notices.clear()
    await button.trigger('click')
    await flushPromises()
    expect(stack.text()).not.toContain('Карты')
    expect(stack.text()).toMatch(/50\s*%/)
    expect(stack.get('article').element).toBe(active)
    expect(sync).toHaveBeenCalledOnce()
    complete()
    await flushPromises()
    expect(stack.get('article').element).toBe(active)
    expect(stack.text()).toContain('Обмен изменениями завершён')
    expect(stack.text()).not.toMatch(/Добавлено|источников/)
    expect(stack.find('progress').exists()).toBe(false)
    await stack.get('button').trigger('click')
    expect(notices.notifications).toHaveLength(0)
    sync.mockImplementationOnce(async () => {
      cloud.notificationSyncError = true
    })
    await button.trigger('click')
    await flushPromises()
    expect(stack.get('.notification--warning').text()).toContain('Обмен изменениями завершён. Не удалось обновить уведомления.')
    expect(stack.text()).not.toContain('Часть изменений ещё не синхронизирована.')
    await stack.get('button').trigger('click')
    sync.mockImplementationOnce(async () => {
      cloud.status = 'retryable_error'
      cloud.failedPhase = 'Тексты'
      cloud.errorMessage = 'technical-code'
      cloud.incompleteSync = true
    })
    await button.trigger('click')
    await flushPromises()
    expect(stack.get('[role=alert]').text()).toContain('Часть изменений ещё не синхронизирована.')
    expect(stack.text()).not.toMatch(/Обмен изменениями завершён|technical-code|Уведомления/)
    await stack.get('button').trigger('click')
    expect(notices.notifications).toHaveLength(0)
    vi.mocked(integrationsApi.runAllSync).mockResolvedValueOnce({ checked: 1, changed: 0, failed: 1, items: [] })
    sync.mockImplementationOnce(async () => {
      cloud.status = 'completed'
      cloud.incompleteSync = false
    })
    await button.trigger('click')
    await flushPromises()
    expect(stack.findAll('article')).toHaveLength(1)
    expect(stack.get('.notification--warning').text()).toContain('Не удалось синхронизировать источников: 1')
    expect(stack.text()).not.toContain('Обмен изменениями завершён')
    await stack.get('button').trigger('click')
    vi.mocked(integrationsApi.runAllSync).mockResolvedValueOnce({ checked: 3, changed: 0, failed: 1, items: [] })
    sync.mockImplementationOnce(async () => {
      cloud.status = 'blocked'
      cloud.incompleteSync = true
      cloud.projects = [{ projectId: 'private-id', name: 'PRIVATE_NAME', origin: 'local', status: 'blocked',
        connectionAvailable: false, mode: null, reasonCode: 'missing_local_binding', reason: 'technical-code' }]
    })
    await button.trigger('click')
    await flushPromises()
    expect(stack.findAll('article')).toHaveLength(1)
    expect(stack.get('.notification--warning').text()).toContain('Не удалось синхронизировать источников: 1.')
    expect(stack.text()).toContain('связь с облачной версией не подтверждена')
    expect(stack.text()).not.toMatch(/private-id|PRIVATE_NAME|technical-code|Обмен изменениями завершён/)
    sync.mockClear()
    cloud.status = 'key_locked'
    await button.trigger('click')
    await flushPromises()
    expect(pushRoute).toHaveBeenCalledWith({ name: 'settings' })
    expect(sync).not.toHaveBeenCalled()
    expect(stack.text()).toContain('Введите пароль шифрования')
    journal.mockRestore()
    stack.unmount()
    wrapper.unmount()
  })

  it('shows live history only during the cloud phase of a sync notification', async () => {
    const pinia = createPinia()
    const cloud = useCloudSessionStore(pinia)
    cloud.$patch({ supported: true, username: 'test', hasProvisionedKey: true, status: 'syncing', syncingAll: true })
    cloud.bindingProgress = { state: 'checking', confirmed: 2, total: 5 }
    const notice = useNotificationsStore(pinia).beginSync()!
    const stack = mount(NotificationStack, { global: { plugins: [pinia], stubs: { IonIcon: true } } })
    const live = stack.get('article').element
    expect(stack.text()).not.toContain('История изменений')
    expect(stack.get('progress').attributes('value')).toBeUndefined()
    notice.syncPhase = 'cloud'
    await flushPromises()
    expect(stack.text()).toContain('История изменений')
    expect(stack.text()).toContain('Подтверждено 2 из 5')
    expect(stack.text()).toMatch(/40\s*%/)
    cloud.bindingProgress = { state: 'applying', confirmed: 4, total: 5 }
    await flushPromises()
    expect(stack.get('article').element).toBe(live)
    expect(stack.text()).toMatch(/80\s*%/)
    expect(stack.get('progress').attributes('value')).toBe('4')
    notice.syncPhase = 'refresh'
    await flushPromises()
    expect(stack.text()).not.toMatch(/История изменений|Подтверждено|%/)
    expect(stack.get('progress').attributes('value')).toBeUndefined()
    stack.unmount()
  })

  it('joins a cloud-only exchange and keeps progress until confirmation after leaving the page', async () => {
    const pinia = createPinia()
    const cloud = useCloudSessionStore(pinia)
    cloud.$patch({ supported: true, username: 'test', hasProvisionedKey: true, status: 'syncing', syncingAll: true })
    let complete!: () => void
    const sync = vi.spyOn(cloud, 'syncAll').mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { complete = resolve })
      cloud.syncingAll = false
      cloud.status = 'completed'
    })
    const wrapper = mount(ProjectsPage, {
      global: { plugins: [pinia], stubs: {
        IonContent: { template: '<div><slot /></div>' }, IonIcon: true, IonSpinner: true,
        IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
        RouterLink: { template: '<a><slot /></a>' },
      } },
    })
    const stack = mount(NotificationStack, { global: { plugins: [pinia], stubs: { IonIcon: true } } })
    await flushPromises()
    await wrapper.get('.sync-all-button').trigger('click')
    expect(sync).toHaveBeenCalledOnce()
    expect(stack.get('progress').attributes('value')).toBeUndefined()
    const live = stack.get('article').element
    wrapper.unmount()
    useNotificationsStore(pinia).clear()
    cloud.syncProgress = { projectName:'', project:0, count:1, phase:'Уведомления', step:10, total:11 }
    await flushPromises()
    expect(stack.get('article').element).toBe(live)
    expect(stack.get('progress').attributes('value')).toBe('10')
    expect(stack.text()).not.toMatch(/Уведомления|завершён/)
    complete()
    await flushPromises()
    expect(stack.get('article').element).toBe(live)
    expect(stack.text()).toContain('Обмен изменениями завершён')
    expect(stack.find('progress').exists()).toBe(false)
    stack.unmount()
  })

  it('pins a sync from the project menu across page changes and keeps native error details private', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({
      values: {}, platform: 'desktop',
      capabilities: { local_file_sync: true, background_file_sync: true, native_updates: true, remote_api: false },
      editable_keys: [],
    })
    vi.mocked(projectsApi.list).mockResolvedValue([projectFixture({ id: 'my-project', sync_available: true, work_method: 'sync' })])
    let reject!: (reason: unknown) => void
    vi.mocked(integrationsApi.runProjectSyncs).mockImplementationOnce(() => new Promise((_, no) => { reject = no }))
    const pinia = createPinia()
    const wrapper = mount(ProjectsPage, {
      global: { plugins: [pinia], stubs: {
        IonContent: { template: '<div><slot /></div>' }, IonIcon: true, IonSpinner: true,
        IonPage: { template: '<div><slot /></div>' }, ProjectCreateDialog: true,
        RouterLink: { template: '<a><slot /></a>' },
      } },
    })
    const stack = mount(NotificationStack, { global: { plugins: [pinia], stubs: { IonIcon: true } } })
    await flushPromises()
    await wrapper.get('.project-card').trigger('contextmenu', { clientX: 20, clientY: 20 })
    const sync = [...document.body.querySelectorAll<HTMLButtonElement>('.context-action-menu button')]
      .find(button => button.textContent === 'Синхронизировать')
    expect(sync).toBeDefined()
    sync!.click()
    await flushPromises()
    expect(integrationsApi.runProjectSyncs).toHaveBeenCalledWith('my-project')
    expect(wrapper.get('.sync-all-button').attributes('disabled')).toBeDefined()
    const live = stack.get('article').element
    expect(stack.get('progress').attributes('value')).toBeUndefined()
    wrapper.unmount()
    const notices = useNotificationsStore()
    notices.clear()
    for (let n = 0; n < 7; n++) notices.show('notice ' + n)
    await flushPromises()
    expect(stack.get('.notification--sync').element).toBe(live)
    expect(stack.get('.notification--sync').find('progress').exists()).toBe(true)
    const journal = vi.spyOn(diagnostics, 'record')
    reject('secret-file-path')
    await flushPromises()
    expect(stack.get('[role=alert]').element).toBe(live)
    expect(stack.text()).toContain('Не удалось прочитать источник синхронизации.')
    expect(stack.text()).not.toContain('secret-file-path')
    expect(journal).toHaveBeenCalledWith('documents', 'documents_sync', 'failed', expect.any(String), expect.any(Object), 'error')
    expect(JSON.stringify(journal.mock.calls)).not.toContain('secret-file-path')
    journal.mockRestore()
    stack.unmount()
    notices.clear()
  })
})
