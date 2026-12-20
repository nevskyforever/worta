import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { defineComponent, h, inject, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { describe, expect, it, vi } from 'vitest'
import WebAccountPage from '@/pages/WebAccountPage.vue'
import BrowserDocumentEditor from '@/components/settings/BrowserDocumentEditor.vue'
import NFDocumentEditor from '@/components/documents/editor/NFDocumentEditor.vue'
import { documentViewsKey } from '@/components/settings/documentViewState'
import { projectFixture } from '@/test/fixtures'
import { searchResourceKey, useSearchNavigation } from './navigation'

vi.mock('@/platform/web/webAccountSession', () => ({ webAccountSession: () => ({ status: 'unlocked' }) }))
vi.mock('@/platform/web/webSettingsAdapter', () => ({ webSettingsKey: Symbol(), webSettingsAdapter: () => ({}) }))

const page = { template: '<div />' }
const project = { projectId: 'private-project', title: 'Private' }
const stage = { ...project, stageId: 'draft' }

describe('global search navigation', () => {
  it('uses the Desktop routes and selects another map node without adding it to the URL', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { name: 'project-detail', path: '/projects/:projectId', component: page },
      { name: 'stage-detail', path: '/projects/:projectId/stages/:stageId', component: page },
      { name: 'document', path: '/projects/:projectId/document', component: page },
      { name: 'stage-document', path: '/projects/:projectId/stages/:stageId/document', component: page },
      { name: 'global-project-notes', path: '/notes/:projectId', component: page },
      { name: 'global-project-map', path: '/maps/:projectId', component: page },
    ] })
    await router.push('/projects/other')
    let open!: ReturnType<typeof useSearchNavigation>
    const beforeOpen = vi.fn(async () => true)
    const targets: string[] = []
    const child = defineComponent(() => {
      const resource = inject(searchResourceKey)!
      resource.beforeOpen = beforeOpen
      return () => {
        const target = resource.focus.value
        if (target) targets.push(target.nodeId ?? target.noteId ?? String(target.matchedText) + '@' + target.matchedOffset)
        return null
      }
    })
    const wrapper = mount(defineComponent(() => {
      open = useSearchNavigation()
      return () => h(child)
    }), { global: { plugins: [router] } })
    try {
      for (const [result, path] of [
        [{ ...project, kind: 'project' }, '/projects/private-project'],
        [{ ...stage, kind: 'stage' }, '/projects/private-project/stages/draft'],
        [{ ...project, kind: 'document' }, '/projects/private-project/document?title=Private'],
        [{ ...stage, kind: 'document', matchedText: 'secret', matchedOffset: 6 }, '/projects/private-project/stages/draft/document?title=Private'],
        [{ ...stage, kind: 'document', matchedText: 'secret', matchedOffset: 0 }, '/projects/private-project/stages/draft/document?title=Private'],
        [{ ...project, kind: 'note', noteId: 'card' }, '/notes/private-project'],
        [{ ...stage, kind: 'map', nodeId: 'first' }, '/maps/private-project?stageId=draft'],
        [{ ...stage, kind: 'map', nodeId: 'second' }, '/maps/private-project?stageId=draft'],
      ] as const) {
        expect(await open(result)).toBe(true)
        expect(router.currentRoute.value.fullPath).toBe(path)
      }
      expect(targets).toEqual(['secret@6', 'secret@0', 'card', 'first', 'second'])
      beforeOpen.mockResolvedValueOnce(false)
      expect(await open({ ...project, kind: 'project' })).toBe(false)
      expect(router.currentRoute.value.name).toBe('global-project-map')
    } finally { wrapper.unmount() }
  })

  it('selects the Web match without saving a change or retaining the phrase in the editor preferences', async () => {
    const views = new Map([[JSON.stringify([null, stage.projectId, stage.stageId]),
      { selection: 2, zoom: 140, scrollTop: 0, typewriterMode: false }]])
    const focus = shallowRef({ ...stage, kind: 'document', matchedText: 'маяк', matchedOffset: 11 })
    const persist = vi.fn()
    const wrapper = mount(BrowserDocumentEditor, {
      props: {
        initial: { ...stage, cursor: 1, eventId: 'event', kind: 'document', content: {
          type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Старый маякмаяк' }] }],
        } },
        title: stage.title, entity: projectFixture(), persist, exists: true, recordable: true, busy: false, failed: false,
      },
      global: { plugins: [createPinia()], provide: { [searchResourceKey]: { focus }, [documentViewsKey]: views } },
    })
    try {
      await flushPromises()
      const editor = wrapper.getComponent(NFDocumentEditor)
      expect(editor.vm.getSelection()).toBe(12)
      expect(editor.props('zoom')).toBe(140)
      expect(focus.value).toBeNull()
      expect(wrapper.emitted('dirty')).toBeUndefined()
      expect(persist).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
    expect([...views.values()]).toEqual([{ selection: 12, zoom: 140, scrollTop: 0, typewriterMode: false }])
  })

  it('keeps Web identifiers out of routes and runs the guard even within one section', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { name: 'web-workspace', path: '/cloud', meta: { webAccount: true }, component: page },
    ] })
    await router.push('/cloud')
    let open!: ReturnType<typeof useSearchNavigation>
    const canLeave = vi.fn(async () => true)
    const restoreSection = vi.fn(async (location: { id: string }) => { current = location })
    let current: { id: string } | null = null
    const wrapper = mount(WebAccountPage, { global: {
      plugins: [createPinia(), router],
      stubs: {
        AppShell: defineComponent((_, { slots }) => {
          open = useSearchNavigation()
          return () => h('main', slots.default?.())
        }),
        BrowserCloudAccountCard: defineComponent((_, { expose }) => {
          expose({ canLeave, restoreSection, locationInSection: () => current })
          return () => h('section')
        }),
        NotificationStack: true, NotificationCenter: true,
      },
    } })
    try {
      for (const [result, path] of [
        [{ ...project, kind: 'project' }, '/cloud'],
        [{ ...stage, kind: 'stage' }, '/cloud'],
        [{ ...stage, kind: 'document', documentId: 'manuscript', matchedText: 'secret', matchedOffset: 7 }, '/cloud?section=texts'],
        [{ ...stage, kind: 'note', noteId: 'card' }, '/cloud?section=notes'],
        [{ ...stage, kind: 'map', nodeId: 'node' }, '/cloud?section=maps'],
      ] as const) {
        expect(await open(result)).toBe(true)
        expect(router.currentRoute.value.fullPath).toBe(path)
        expect(restoreSection).toHaveBeenLastCalledWith({
          id: project.projectId, stage: 'stageId' in result ? 'draft' : undefined,
          document: 'documentId' in result ? 'manuscript' : undefined,
        }, path === '/cloud')
      }
      canLeave.mockResolvedValueOnce(false)
      expect(await open({ ...project, kind: 'map' })).toBe(false)
      expect(restoreSection).toHaveBeenCalledTimes(5)
      expect(canLeave).toHaveBeenCalledTimes(6)
    } finally { wrapper.unmount() }
  })
})
