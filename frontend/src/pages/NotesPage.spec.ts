import { createPinia } from 'pinia'
import { shallowRef } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { notesApi } from '@/api/notes'
import { searchResourceKey } from '@/search/navigation'
import type { SearchTarget } from '@/search/types'
import { mindMapFixture, noteFixture } from '@/test/noteFixtures'

import NotesPage from './NotesPage.vue'

const replaceRoute = vi.fn()
const pushRoute = vi.fn()

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { projectId: 'project-id' },
    query: {},
    name: 'project-notes',
  }),
  useRouter: () => ({ replace: replaceRoute, push: pushRoute }),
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

  it.each(['tab', 'search'])('forgets a previous map target after opening notes via %s', async via => {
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
      if (via === 'tab') await wrapper.get('#notes-tab').trigger('click')
      else {
        focus.value = { kind: 'note', projectId: note.project_id, noteId: note.id, title: note.title }
        await flushPromises()
      }
      expect(wrapper.findComponent({ name: 'MindMapEditor' }).exists()).toBe(false)
      await wrapper.get('#mindmap-tab').trigger('click')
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
    expect(wrapper.get('[role="tablist"]').attributes('aria-label')).toBe('Заметки и карта')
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

  it('keeps the active map mounted behind navigation and information, then restores notes', async () => {
    vi.mocked(notesApi.mindMap).mockResolvedValue(mindMapFixture({ combined: true, has_empty_completed_stage_map: true }))
    const wrapper = mount(NotesPage, {
      attachTo: document.body,
      global: {
        plugins: [createPinia()],
        stubs: { IonIcon: true, IonSpinner: true, RouterLink: { template: '<a><slot /></a>' }, NoteEditorDialog: true },
      },
    })
    try {
      await flushPromises()
      await wrapper.get('#mindmap-tab').trigger('click')
      const frame = wrapper.get('.mindmap-panel iframe').element
      expect(wrapper.get('.notes-workspace').classes()).toContain('notes-workspace--map')
      expect(wrapper.get('.notes-back-link').attributes('aria-label')).toBe('Вернуться к проекту')
      expect(wrapper.get('[aria-label="Сохранить карту"]').attributes('disabled')).toBeDefined()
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
      await wrapper.get('#notes-tab').trigger('click')
      expect(wrapper.find('.notes-workspace--map').exists()).toBe(false)
      expect(wrapper.find('.map-menu-toggle').exists()).toBe(false)
      expect(wrapper.get('#notes-panel').text()).toContain('Первая встреча')
    } finally { wrapper.unmount() }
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
