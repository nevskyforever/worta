import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { projectsApi } from '@/api/projects'
import { sqliteQuickNotes } from '@/infrastructure/sqlite/notesRepository'
import { openWorkspaceWindow } from '@/platform/workspaceWindows'
import { announceDataChange } from '@/services/dataChanges'
import { projectFixture } from '@/test/fixtures'

import ProjectResourceHubPage from './ProjectResourceHubPage.vue'

const pushRoute = vi.fn()
const resolveRoute = vi.fn(() => ({ href: '/maps/project-id' }))
let routeName = 'maps'

vi.mock('vue-router', () => ({
  useRoute: () => ({ name: routeName }),
  useRouter: () => ({ push: pushRoute, resolve: resolveRoute }),
}))
vi.mock('@/api/projects', () => ({
  projectsApi: { list: vi.fn() },
}))
vi.mock('@/platform/workspaceWindows', () => ({
  openWorkspaceWindow: vi.fn(),
}))

describe('ProjectResourceHubPage', () => {
  afterEach(() => vi.unstubAllGlobals())

  beforeEach(() => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    })
    routeName = 'maps'
    pushRoute.mockReset()
    resolveRoute.mockClear()
    vi.mocked(openWorkspaceWindow).mockReset()
    vi.mocked(projectsApi.list).mockResolvedValue([projectFixture({ id: 'project-id' })])
  })

  it('opens a project map inside the section or in a separate window', async () => {
    const wrapper = mount(ProjectResourceHubPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonPage: { template: '<div><slot /></div>' },
        },
      },
    })
    await flushPromises()

    const buttons = wrapper.findAll('.resource-tile button')
    await buttons[0]?.trigger('click')
    await buttons[1]?.trigger('click')

    expect(pushRoute).toHaveBeenCalledWith({
      name: 'global-project-map', params: { projectId: 'project-id' },
    })
    expect(openWorkspaceWindow).toHaveBeenCalledWith(
      '/maps/project-id', expect.stringContaining('Дом у моря'),
    )
  })

  it('keeps quick notes independent of filters and moves them only to a valid project or stage', async () => {
    routeName = 'notes'
    const stage = projectFixture({ id: 's', name: 'Этап 1' })
    const completed = projectFixture({ id: 'done', name: 'Финал', status: 'завершен' })
    vi.mocked(projectsApi.list).mockResolvedValue([
      projectFixture({ id: 'p', stages: [stage, completed], stages_enabled: true }),
      projectFixture({ id: 'q', name: 'Роман' }), completed,
    ])
    const first = { id: 'a', content: '<i>Текст</i>', createdAt: new Date().toISOString() }
    const second = { ...first, id: 'b', content: 'Поворот сюжета' }
    const list = vi.spyOn(sqliteQuickNotes, 'list').mockResolvedValue([first, second])
    const move = vi.spyOn(sqliteQuickNotes, 'move').mockRejectedValueOnce(new Error('stale')).mockResolvedValue(undefined)
    const wrapper = mount(ProjectResourceHubPage, {
      global: { plugins: [createPinia()], stubs: { IonContent: { template: '<div><slot /></div>' },
        IonPage: { template: '<div><slot /></div>' }, IonIcon: true } },
    })
    try {
      await flushPromises()
      expect(list).not.toHaveBeenCalled()
      await wrapper.get('.resource-search input').setValue('Роман')
      expect(JSON.parse(localStorage.getItem('nfprogress:notes:hub-state')!)).toEqual({ search: 'Роман' })
      await wrapper.get('.notes-sections button:last-child').trigger('click')
      await flushPromises()
      expect(wrapper.findAll('.inbox article')).toHaveLength(2)
      expect(wrapper.get('.inbox-text').text()).toBe(first.content)
      expect(wrapper.find('.inbox-text i').exists()).toBe(false)
      await wrapper.get('.inbox-search input').setValue('ПОВОРОТ')
      expect(wrapper.findAll('.inbox article')).toHaveLength(1)
      await wrapper.get('article footer button:last-child').trigger('click')
      expect(wrapper.get('form button[type="submit"]').attributes('disabled')).toBeDefined()
      const project = wrapper.get('form select')
      expect(project.text()).toContain('Дом у моря')
      expect(project.text()).not.toContain('Финал')
      await project.setValue('p')
      expect(wrapper.get('form').text()).not.toContain('Финал')
      await wrapper.findAll('form select')[1]!.setValue('s')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(move).toHaveBeenCalledWith(second, { projectId: 'p', stageId: 's' })
      expect(wrapper.get('.inbox-text').text()).toBe(second.content)
      await wrapper.get('form select').setValue('q')
      expect(wrapper.findAll('form select')).toHaveLength(1)
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(move).toHaveBeenLastCalledWith(second, { projectId: 'q', stageId: null })
      expect(wrapper.find('.inbox-text').exists()).toBe(false)
      await wrapper.get('.inbox-search input').setValue('')
      expect(wrapper.get('.inbox-text').text()).toBe(first.content)
      await wrapper.get('article footer button:last-child').trigger('click')
      await wrapper.get('form select').setValue('p')
      await wrapper.findAll('form select')[1]!.setValue('s')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(move).toHaveBeenLastCalledWith(first, { projectId: 'p', stageId: 's' })
      expect(wrapper.text()).toContain('Быстрых заметок пока нет')
    } finally { wrapper.unmount(); list.mockRestore(); move.mockRestore() }
  })

  it('loads the inbox without any projects, retries errors and confirms deletion', async () => {
    routeName = 'notes'
    vi.mocked(projectsApi.list).mockResolvedValue([])
    const note = { id: 'a', content: 'Идея', createdAt: new Date().toISOString() }
    const list = vi.spyOn(sqliteQuickNotes, 'list').mockRejectedValueOnce(new Error()).mockResolvedValueOnce([]).mockResolvedValue([note])
    const remove = vi.spyOn(sqliteQuickNotes, 'remove').mockResolvedValue(undefined)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true)
    const wrapper = mount(ProjectResourceHubPage, {
      global: { plugins: [createPinia()], stubs: { IonContent: { template: '<div><slot /></div>' },
        IonPage: { template: '<div><slot /></div>' }, IonIcon: true } },
    })
    try {
      await wrapper.get('.notes-sections button:last-child').trigger('click')
      await flushPromises()
      await wrapper.get('.inbox .state-panel button').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('Быстрых заметок пока нет')
      announceDataChange('quick-notes')
      await flushPromises()
      expect(wrapper.get('article footer button:last-child').attributes('disabled')).toBeDefined()
      const deletion = wrapper.get('button[aria-label="Удалить заметку"]')
      await deletion.trigger('click')
      expect(remove).not.toHaveBeenCalled()
      await deletion.trigger('click')
      await flushPromises()
      expect(remove).toHaveBeenCalledWith(note)
      expect(wrapper.text()).toContain('Быстрых заметок пока нет')
    } finally { wrapper.unmount(); list.mockRestore(); remove.mockRestore(); confirm.mockRestore() }
  })

  it('sorts maps and notes by the latest resource change', async () => {
    const older = projectFixture({
      id: 'project-old', name: 'Старая история',
      mindmap_updated_at: '2026-08-31T09:00:00Z',
      notes_updated_at: '2026-08-31T11:00:00Z',
    })
    const newer = projectFixture({
      id: 'project-new', name: 'Новая история',
      mindmap_updated_at: '2026-08-31T12:00:00Z',
      notes_updated_at: '2026-08-31T10:00:00Z',
    })
    vi.mocked(projectsApi.list).mockResolvedValue([older, newer])

    const mapsWrapper = mount(ProjectResourceHubPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonPage: { template: '<div><slot /></div>' },
        },
      },
    })
    await flushPromises()
    expect(mapsWrapper.findAll('h2').map((heading) => heading.text())).toEqual([
      'Новая история', 'Старая история',
    ])
    mapsWrapper.unmount()

    routeName = 'notes'
    const notesWrapper = mount(ProjectResourceHubPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonContent: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonPage: { template: '<div><slot /></div>' },
        },
      },
    })
    await flushPromises()
    expect(notesWrapper.findAll('h2').map((heading) => heading.text())).toEqual([
      'Старая история', 'Новая история',
    ])
    notesWrapper.unmount()
  })
})
