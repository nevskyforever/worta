import { createPinia } from 'pinia'
import { reactive, shallowRef } from 'vue'
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { notesApi } from '@/api/notes'
import { searchResourceKey } from '@/search/navigation'
import type { SearchTarget } from '@/search/types'
import { mindMapFixture, noteFixture } from '@/test/noteFixtures'

import NotesPage from './NotesPage.vue'

const replaceRoute = vi.fn()
const pushRoute = vi.fn()
const route = reactive({
  params: { projectId: 'project-id' },
  query: {} as { stageId?: string },
  name: 'project-notes',
  meta: {} as { resourceView?: string; resourceHub?: string },
})

vi.mock('vue-router', () => ({
  useRoute: () => route,
  useRouter: () => ({ replace: replaceRoute, push: pushRoute }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}))

vi.mock('@/api/notes', () => ({
  notesApi: {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    reorder: vi.fn(),
    mindMap: vi.fn(),
    saveMindMap: vi.fn(),
  },
}))

describe('NotesPage', () => {
  beforeEach(() => {
    route.meta = {}
    route.name = 'project-notes'
    route.query = {}
    vi.clearAllMocks()
    replaceRoute.mockReset()
    pushRoute.mockReset()
    vi.mocked(notesApi.list).mockResolvedValue({
      notes: [noteFixture()],
      read_only: false,
      context: { hasStages: false, stages: [] },
    })
    vi.mocked(notesApi.mindMap).mockResolvedValue(mindMapFixture())
  })

  it('reveals an archived search result after loading and focuses a node in the same workspace', async () => {
    const archived = noteFixture({ archived: true })
    const checklist = Array.from({ length: 6 }, (_, index) => ({ id: String(index), text: 'Строка ' + index, checked: false }))
    const locked = noteFixture({ id: 'locked', read_only: true, checklist })
    vi.mocked(notesApi.mindMap).mockResolvedValue(mindMapFixture({ notes: [archived, locked] }))
    const focus = shallowRef<SearchTarget | null>({
      kind: 'note', projectId: archived.project_id, noteId: archived.id, title: archived.title, matchedText: 'маяка',
    })
    const wrapper = mount(NotesPage, {
      attachTo: document.body,
      global: {
        plugins: [createPinia()],
        provide: { [searchResourceKey]: { focus } },
        stubs: { IonIcon: true, IonSpinner: true, RouterLink: true, MindMapEditor: true, NoteEditorDialog: true },
      },
    })
    try {
      await flushPromises()
      const dialog = wrapper.getComponent({ name: 'NoteEditorDialog' })
      expect(dialog.props('note')).toEqual(archived)
      expect(dialog.props('matchedText')).toBe('маяка')
      expect(focus.value).toBeNull()
      dialog.vm.$emit('close')
      dialog.vm.$emit('dismissed')
      focus.value = { kind: 'note', projectId: locked.project_id, noteId: locked.id, title: locked.title, matchedText: 'Строка 5' }
      await flushPromises()
      expect(dialog.props('open')).toBe(false)
      expect(dialog.props('matchedText')).toBeUndefined()
      expect(wrapper.get('.search-focus').text()).toContain(locked.title)
      await new Promise(resolve => window.requestAnimationFrame(resolve))
      expect(document.getSelection()?.toString()).toBe('Строка 5')
      focus.value = { kind: 'map', projectId: locked.project_id, nodeId: 'root-id', title: 'Дом у моря' }
      await flushPromises()
      expect(wrapper.getComponent({ name: 'MindMapEditor' }).props('focusNodeId')).toBe('root-id')
      expect(focus.value).toBeNull()
    } finally { wrapper.unmount() }
  })

  it.each(['route', 'search'])('forgets a previous map target after opening notes via %s', async via => {
    route.meta = { resourceView: 'mindmap' }
    const note = noteFixture({ read_only: true })
    vi.mocked(notesApi.mindMap).mockResolvedValue(mindMapFixture({ notes: [note] }))
    const focus = shallowRef<SearchTarget | null>({
      kind: 'map', projectId: note.project_id, nodeId: 'root-id', title: 'Дом у моря',
    })
    const wrapper = mount(NotesPage, {
      global: {
        plugins: [createPinia()],
        provide: { [searchResourceKey]: { focus } },
        stubs: { IonIcon: true, IonSpinner: true, RouterLink: true, MindMapEditor: true, NoteEditorDialog: true },
      },
    })
    try {
      await flushPromises()
      expect(wrapper.getComponent({ name: 'MindMapEditor' }).props('focusNodeId')).toBe('root-id')
      if (via === 'route') route.meta.resourceView = 'notes'
      else focus.value = { kind: 'note', projectId: note.project_id, noteId: note.id, title: note.title }
      await flushPromises()
      expect(wrapper.findComponent({ name: 'MindMapEditor' }).exists()).toBe(false)
      if (via === 'route') route.meta.resourceView = 'mindmap'
      else focus.value = { kind: 'map', projectId: note.project_id, title: 'Дом у моря' }
      await flushPromises()
      expect(wrapper.getComponent({ name: 'MindMapEditor' }).props('focusNodeId')).toBeNull()
    } finally { wrapper.unmount() }
  })

  it('loads real note and mind-map endpoints as one responsive workspace', async () => {
    const wrapper = mount(NotesPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonIcon: true,
          IonSpinner: true,
          RouterLink: { template: '<a><slot /></a>' },
          MindMapEditor: true,
          NoteEditorDialog: true,
        },
      },
    })
    await flushPromises()

    expect(notesApi.list).toHaveBeenCalledWith({ projectId: 'project-id', stageId: null })
    expect(notesApi.mindMap).toHaveBeenCalledWith({ projectId: 'project-id', stageId: null })
    expect(wrapper.get('h1').text()).toBe('Дом у моря')
    expect(wrapper.text()).toContain('Первая встреча')
    expect(wrapper.find('[role="tablist"], [role="tabpanel"], .stage-picker').exists()).toBe(false)
    expect(wrapper.get('input[type="search"]').attributes('placeholder')).toBe('Поиск по заметкам')
    expect(wrapper.get('.new-note-button').text()).toBe('Новая заметка')
    wrapper.unmount()
  })

  it('reveals checklist text present on the card only for a linked map note', async () => {
    const linked = noteFixture({
      source_type: 'mindmap', content_format: 'plain', content: 'Море', source_node_id: 'node',
      checklist: [{ id: 'todo', text: 'Найти бухту', checked: false }],
    })
    vi.mocked(notesApi.mindMap).mockResolvedValue(mindMapFixture({ notes: [linked] }))
    const focus = shallowRef<SearchTarget | null>({
      kind: 'note', projectId: linked.project_id, noteId: linked.id, title: linked.title, matchedText: 'бухту',
    })
    const wrapper = mount(NotesPage, {
      attachTo: document.body,
      global: {
        plugins: [createPinia()],
        provide: { [searchResourceKey]: { focus } },
        stubs: { IonIcon: true, IonSpinner: true, RouterLink: true, MindMapEditor: true, NoteEditorDialog: true },
      },
    })
    try {
      await flushPromises()
      await new Promise(resolve => window.requestAnimationFrame(resolve))
      expect(document.getSelection()?.toString()).toBe('бухту')
      expect(wrapper.getComponent({ name: 'NoteEditorDialog' }).props('open')).toBe(false)
    } finally { wrapper.unmount() }
  })

  it('returns to the project when Escape is pressed', async () => {
    const wrapper = mount(NotesPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonIcon: true,
          IonSpinner: true,
          RouterLink: { template: '<a><slot /></a>' },
          MindMapEditor: true,
          NoteEditorDialog: true,
        },
      },
    })
    await flushPromises()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

    expect(pushRoute).toHaveBeenCalledWith({ name: 'project-detail', params: { projectId: 'project-id' } })
    wrapper.unmount()
  })

  it.each(['notes', 'mindmap'])('opens %s for the selected stage and goes back to it without a picker', async view => {
    route.query.stageId = 'chapter'
    route.meta = { resourceView: view }
    vi.mocked(notesApi.list).mockResolvedValue({
      notes: [], read_only: false, context: { hasStages: true, stages: [{ id: 'chapter', name: 'Глава' }] },
    })
    const wrapper = mount(NotesPage, {
      global: {
        plugins: [createPinia()],
        stubs: { IonIcon: true, IonSpinner: true, RouterLink: RouterLinkStub, MindMapEditor: true, NoteEditorDialog: true },
      },
    })
    try {
      await flushPromises()
      const scope = { projectId: 'project-id', stageId: 'chapter' }
      expect(notesApi.list).toHaveBeenCalledExactlyOnceWith(scope)
      expect(notesApi.mindMap).toHaveBeenCalledExactlyOnceWith(scope)
      expect(wrapper.find('.workspace-tabs, .stage-picker, [role=tab], [role=tabpanel]').exists()).toBe(false)
      expect(wrapper.find('.notes-panel').exists()).toBe(view === 'notes')
      expect(wrapper.find('.mindmap-panel').exists()).toBe(view === 'mindmap')
      expect(wrapper.text()).not.toContain('Область заметок')
      expect(wrapper.getComponent(RouterLinkStub).props('to')).toEqual({ name: 'stage-detail', params: scope })
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(pushRoute).toHaveBeenCalledWith({ name: 'stage-detail', params: scope })
    } finally { wrapper.unmount() }
  })

  it('keeps the active map mounted behind navigation and information and goes back from the hub', async () => {
    route.meta = { resourceHub: 'maps', resourceView: 'mindmap' }
    vi.mocked(notesApi.mindMap).mockResolvedValue(mindMapFixture({ combined: true }))
    const wrapper = mount(NotesPage, {
      attachTo: document.body,
      global: {
        plugins: [createPinia()],
        stubs: {
          IonIcon: true,
          IonSpinner: true,
          RouterLink: { template: '<a><slot /></a>' },
          NoteEditorDialog: true,
        },
      },
    })
    await flushPromises()

    expect(wrapper.get('.notes-workspace').classes()).toContain('notes-workspace--map')
    const frame = wrapper.get('.mindmap-panel iframe').element
    expect(wrapper.get('.notes-back-link').attributes('aria-label')).toBe('Вернуться к списку проектов')
    expect(wrapper.find('.stage-picker, .workspace-tabs').exists()).toBe(false)
    expect(wrapper.get('.mindmap-editor__notices').isVisible()).toBe(false)
    await wrapper.get('.mindmap-editor__info').trigger('click')
    expect(wrapper.get('.mindmap-editor__notices').isVisible()).toBe(true)
    await wrapper.get('.map-menu-toggle').trigger('click')
    expect(wrapper.get('.map-menu-toggle').attributes('aria-expanded')).toBe('true')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.get('.map-menu-toggle').attributes('aria-expanded')).toBe('false')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.get('.mindmap-editor__notices').isVisible()).toBe(false)
    expect(pushRoute).not.toHaveBeenCalled()
    expect(wrapper.get('.mindmap-panel iframe').element).toBe(frame)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(pushRoute).toHaveBeenCalledWith({ name: 'maps' })
    wrapper.unmount()
  })

  it('does not reopen the editor until the previous Ionic overlay has dismissed', async () => {
    const wrapper = mount(NotesPage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonIcon: true,
          IonSpinner: true,
          RouterLink: { template: '<a><slot /></a>' },
          MindMapEditor: true,
          NoteEditorDialog: true,
        },
      },
    })
    await flushPromises()

    const edit = wrapper.get('button[aria-label="Редактировать заметку"]')
    await edit.trigger('click')
    const dialog = wrapper.findComponent({ name: 'NoteEditorDialog' })
    expect(dialog.props('open')).toBe(true)

    dialog.vm.$emit('close')
    await flushPromises()
    expect(dialog.props('open')).toBe(false)
    expect(edit.attributes('disabled')).toBeDefined()

    await edit.trigger('click')
    expect(dialog.props('open')).toBe(false)

    dialog.vm.$emit('dismissed')
    await flushPromises()
    expect(edit.attributes('disabled')).toBeUndefined()
    await edit.trigger('click')
    expect(dialog.props('open')).toBe(true)

    const lifecycle = wrapper.vm as unknown as { onIonViewWillLeave?: Array<() => void> }
    expect(lifecycle.onIonViewWillLeave).toHaveLength(1)
    lifecycle.onIonViewWillLeave?.forEach(hook => hook())
    await flushPromises()
    expect(dialog.props('open')).toBe(false)
    expect(edit.attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })
})
