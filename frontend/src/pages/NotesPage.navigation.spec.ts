import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { expect, it, vi } from 'vitest'

import { notesApi } from '@/api/notes'
import { mindMapFixture, noteFixture } from '@/test/noteFixtures'
import NotesPage from './NotesPage.vue'

vi.mock('@/api/notes', () => ({ notesApi: { list: vi.fn(), mindMap: vi.fn() } }))

async function desktopWorkspace(path: string) {
  const page = { template: '<div />' }
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/projects/:projectId', name: 'project-detail', component: page },
    { path: '/projects/:projectId/stages/:stageId', name: 'stage-detail', component: page },
    { path: '/projects/:projectId/notes', name: 'project-notes', component: NotesPage, meta: { resourceView: 'notes' } },
    { path: '/projects/:projectId/map', name: 'project-map', component: NotesPage, meta: { resourceView: 'mindmap' } },
    { path: '/notes', component: page },
  ] })
  await router.push(path)
  const saveBeforeSwitch = vi.fn(async () => true)
  vi.mocked(notesApi.list).mockResolvedValue({
    notes: [], read_only: false, context: { hasStages: true, stages: [{ id: 'a', name: 'Этап А' }] },
  })
  const wrapper = mount(RouterView, {
    global: {
      plugins: [createPinia(), router],
      stubs: {
        IonIcon: true, IonSpinner: true, NoteEditorDialog: true,
        MindMapEditor: { template: '<div class="map-editor" />', methods: { saveBeforeSwitch, focusNode: vi.fn() } },
      },
    },
  })
  await flushPromises()
  return { wrapper, router, saveBeforeSwitch }
}

it('keeps the Desktop map open on a failed save before Back, a menu click or a stage change', async () => {
  const path = '/projects/project-id/map?stageId=a'
  vi.mocked(notesApi.mindMap).mockResolvedValue(mindMapFixture({ stage_id: 'a' }))
  const { wrapper, router, saveBeforeSwitch } = await desktopWorkspace(path)
  try {
    saveBeforeSwitch.mockResolvedValue(false)
    await wrapper.get('.notes-back-link').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe(path)
    await router.push('/notes')
    await router.replace({ query: { stageId: 'b' } })
    expect(saveBeforeSwitch).toHaveBeenCalledTimes(3)
    expect(router.currentRoute.value.fullPath).toBe(path)
    expect(wrapper.find('.map-editor').exists()).toBe(true)
    saveBeforeSwitch.mockResolvedValue(true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/projects/project-id/stages/a')
  } finally { wrapper.unmount() }
})

it('never shows the parent map if opening a linked note on its stage map fails', async () => {
  const linked = noteFixture({
    owner_type: 'stage', owner_id: 'a', stage_id: 'a', source_type: 'mindmap', source_node_id: 'node',
  })
  vi.mocked(notesApi.mindMap).mockResolvedValueOnce(mindMapFixture({ notes: [linked] }))
  const { wrapper, router, saveBeforeSwitch } = await desktopWorkspace('/projects/project-id/notes')
  try {
    let fail!: (reason: Error) => void
    vi.mocked(notesApi.mindMap).mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    await wrapper.get('[aria-label="Показать заметку на карте"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query.stageId).toBe('a')
    expect(saveBeforeSwitch).not.toHaveBeenCalled()
    expect(wrapper.get('.state-panel h2').text()).toBe('Загрузка карты…')
    fail(new Error('stage unavailable'))
    await flushPromises()
    expect(wrapper.find('.map-editor').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Дом у моря')
    expect(wrapper.get('.state-panel h2').text()).toBe('Не удалось загрузить редактор карты.')
    vi.mocked(notesApi.mindMap).mockResolvedValueOnce(mindMapFixture({ stage_id: 'a', name: 'Этап А' }))
    await wrapper.get('.state-panel button').trigger('click')
    await flushPromises()
    expect(wrapper.get('h1').text()).toBe('Этап А')
    expect(wrapper.find('.map-editor').exists()).toBe(true)
  } finally { wrapper.unmount() }
})
