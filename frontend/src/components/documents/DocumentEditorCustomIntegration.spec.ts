import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { shallowRef } from 'vue'
import { searchResourceKey } from '@/search/navigation'
import { workPositionsKey, type WorkPositions } from '@/cloud/workPositions'
import { localPosition, rememberDesktopPosition } from '@/cloud/desktopWorkPositions'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { settingsApi } from '@/api/settings'
import { documentsApi } from '@/api/documents'
import { projectsApi } from '@/api/projects'
import { pickDesktopWordFile, pickDesktopWordSavePath } from '@/platform/files'
import { useNotificationsStore } from '@/stores/notifications'
import { projectFixture } from '@/test/fixtures'
import { gameStateFixture } from '@/test/gameFixtures'
import type { ProjectDocument, TiptapDocument } from '@/types/documents'
import NFDocumentEditor from './editor/NFDocumentEditor.vue'
import DocumentEditorView from './DocumentEditorView.vue'

const { onBeforeRouteLeave } = vi.hoisted(() => ({ onBeforeRouteLeave: vi.fn() }))
const desktopWindow = vi.hoisted(() => ({ onCloseRequested: vi.fn(), destroy: vi.fn() }))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => desktopWindow }))
const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
const positionStorage = new Map<string, string>()

vi.mock('vue-router', () => ({
  onBeforeRouteLeave,
  onBeforeRouteUpdate: vi.fn(),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/api/settings', () => ({ settingsApi: { get: vi.fn().mockResolvedValue({ values: {} }) } }))
vi.mock('@/api/projects', () => ({ projectsApi: { get: vi.fn() } }))
vi.mock('@/platform/files', () => ({ pickDesktopWordFile: vi.fn(), pickDesktopWordSavePath: vi.fn() }))
vi.mock('@/platform/runtime', () => ({
  currentPlatform: vi.fn(() => 'tauri'),
  isDeveloperModeAvailable: vi.fn(() => false),
}))
vi.mock('@/services/documentDocx', () => ({
  blobToBase64: vi.fn(),
  exportDocx: vi.fn(async () => new Blob(['copy'])),
  importDocx: vi.fn(),
}))
vi.mock('@/api/documents', () => ({
  documentsApi: {
    acceptWord: vi.fn(),
    external: vi.fn(),
    get: vi.fn(),
    link: vi.fn(),
    recordProgress: vi.fn(),
    resolveExternal: vi.fn(),
    pollBinding: vi.fn(),
    save: vi.fn(),
    writeDocx: vi.fn(),
    writeDocxContent: vi.fn(),
    parseWord: vi.fn(),
  },
}))

const initialContent: TiptapDocument = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Исходный текст' }] }],
}
const documentFixture: ProjectDocument = {
  project_id: 'project-id',
  stage_id: null,
  content: initialContent,
  exists: true,
  updated_at: null,
  docx_path: null,
  sync_state: 'unlinked',
  last_synced_hash: null,
  last_synced_at: null,
  local_dirty: false,
  word_dirty: false,
  symbols: 14,
  has_content: true,
}

type CustomEditorExpose = {
  getJSON: () => TiptapDocument
  getSelection: () => number | null
  getScrollContainer: () => HTMLElement | null
  setContent: (content: TiptapDocument | string, emitUpdate?: boolean) => void
}

function mountEditor(project = projectFixture(), document = documentFixture, stageId?: string,
  match?: { matchedText: string; matchedOffset: number }, positions?: WorkPositions) {
  vi.mocked(projectsApi.get).mockResolvedValue(project)
  vi.mocked(documentsApi.get).mockResolvedValue(document)
  vi.mocked(documentsApi.save).mockResolvedValue(document)
  vi.mocked(documentsApi.writeDocxContent).mockResolvedValue(document)
  return mount(DocumentEditorView, {
    props: { scope: { projectId: 'project-id', ...(stageId ? { stageId } : {}) }, title: 'Текст' },
    global: { plugins: [createPinia()], provide: {
      ...(positions && { [workPositionsKey]: positions }),
      ...(match && { [searchResourceKey]: { focus: shallowRef({ projectId: 'project-id', stageId, kind: 'document', ...match }) } }),
    } },
  })
}

describe('DocumentEditorView custom editor integration', () => {
  it('creates a linked Word file only after saving the current document without writing the old binding', async () => {
    const wrapper = mountEditor(projectFixture(), { ...documentFixture, docx_path: '/old.docx' })
    await flushPromises()
    vi.mocked(pickDesktopWordSavePath).mockResolvedValueOnce('/new.docx')
    invoke.mockResolvedValueOnce({ ...documentFixture, docx_path: '/new.docx', sync_state: 'synced' })
    expect(wrapper.find('[data-action="create-word"]').exists()).toBe(false)
    await wrapper.get('button[aria-label="Связать с файлом Word"]').trigger('click')
    await wrapper.get('[data-action="create-word"]').trigger('click')
    await flushPromises()
    expect(documentsApi.save).toHaveBeenCalled()
    expect(documentsApi.writeDocxContent).not.toHaveBeenCalled()
    expect(invoke).toHaveBeenCalledWith('create_and_bind_word', { command: { projectId: 'project-id', stageId: null, path: '/new.docx' } })
    wrapper.unmount()
  })

  it('replaces visible editor text after importing the Word conflict version', async () => {
    const wordContent: TiptapDocument = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Импорт из Word' }] }] }
    const wrapper = mountEditor(projectFixture(), { ...documentFixture, docx_path: '/word.docx', sync_state: 'external_proposal' })
    await flushPromises()
    const beforeImport = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    beforeImport.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Старая локальная правка' }] }] }, true)
    vi.mocked(documentsApi.resolveExternal).mockResolvedValueOnce({ ...documentFixture, content: wordContent, docx_path: '/word.docx', sync_state: 'synced' })
    await wrapper.get('[data-action="import"]').trigger('click')
    await flushPromises()
    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    expect(api.getJSON()).toMatchObject(wordContent)
    await vi.advanceTimersByTimeAsync(1000)
    expect(documentsApi.save).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps same-length text edits recordable through autosave until Desktop confirms the entry', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({ values: { global_streak: true, streak_mode: 'activity' } } as Awaited<ReturnType<typeof settingsApi.get>>)
    const project = projectFixture({ total: 14, work_method: 'app' })
    const wrapper = mountEditor(project)
    try {
      await flushPromises()
      const record = () => wrapper.findAll('button').find(button => button.text().includes('Добавить запись'))!
      expect(record().attributes('disabled')).toBeDefined()
      const editor = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
      const content = { type: 'doc' as const, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Исходный Текст' }] }] }
      vi.mocked(documentsApi.save).mockResolvedValue({ ...documentFixture, content, pending_edited_symbols: 1 })
      editor.setContent(content, true)
      await vi.advanceTimersByTimeAsync(700)
      expect(record().attributes('disabled')).toBeUndefined()
      vi.mocked(documentsApi.recordProgress).mockResolvedValue({
        changed: true, symbols: 14, document: { ...documentFixture, content, pending_edited_symbols: 0 },
        progress: { project, entry: { id: 'edit', new_total: 14, new_total_symbols: 14, added: 0,
          added_symbols: 0, edited_symbols: 1, added_progress: 0, created_at: '2027-01-01' },
          added_symbols: 0, game: null, warning: null },
      })
      await record().trigger('click')
      await flushPromises()
      expect(documentsApi.recordProgress).toHaveBeenCalledOnce()
      expect(record().attributes('disabled')).toBeDefined()
      expect(useNotificationsStore().notifications.at(-1)?.message).toContain('Редактура учтена')
    } finally {
      wrapper.unmount()
      vi.mocked(settingsApi.get).mockResolvedValue({ values: {} } as Awaited<ReturnType<typeof settingsApi.get>>)
    }
  })

  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:copy') })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    positionStorage.clear()
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => positionStorage.get(key) ?? null,
        removeItem: (key: string) => { positionStorage.delete(key) },
        setItem: (key: string, value: string) => { positionStorage.set(key, value) },
      },
    })
    vi.mocked(documentsApi.get).mockReset()
    vi.mocked(documentsApi.save).mockReset()
    vi.mocked(documentsApi.recordProgress).mockReset()
    vi.mocked(documentsApi.resolveExternal).mockReset()
    vi.mocked(documentsApi.pollBinding).mockReset()
    vi.mocked(documentsApi.external).mockReset()
    vi.mocked(documentsApi.acceptWord).mockReset()
    vi.mocked(documentsApi.parseWord).mockReset()
    vi.mocked(documentsApi.writeDocxContent).mockReset()
    vi.mocked(projectsApi.get).mockReset()
  })

  it('keeps the native Word conflict panel closed after an in-flight poll and resolution', async () => {
    const synced = {
      ...documentFixture,
      docx_path: '/word.docx',
      expected_heads: {},
      sync_state: 'synced',
    }
    const proposal = { ...synced, sync_state: 'external_proposal' }
    let finishPoll!: (document: typeof proposal) => void
    vi.mocked(documentsApi.pollBinding)
      .mockImplementationOnce(() => new Promise(resolve => { finishPoll = resolve }))
      .mockResolvedValue(synced)
    vi.mocked(documentsApi.resolveExternal).mockResolvedValue(synced)
    const wrapper = mountEditor(projectFixture(), proposal)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(5000)
    await wrapper.get('[data-action="cloud"]').trigger('click')
    expect(documentsApi.resolveExternal).not.toHaveBeenCalled()
    finishPoll(proposal)
    await flushPromises()
    expect(documentsApi.resolveExternal).toHaveBeenCalledWith({ projectId: 'project-id' }, 'cloud')
    expect(wrapper.find('.local-word-binding').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(wrapper.find('.local-word-binding').exists()).toBe(false)

    vi.mocked(documentsApi.save).mockResolvedValue({ ...synced, sync_state: 'local_changed' })
    const editor = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    editor.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Следующая правка' }] }] }, true)
    vi.mocked(documentsApi.pollBinding).mockClear()
    await vi.advanceTimersByTimeAsync(700)
    expect(documentsApi.pollBinding).toHaveBeenCalledOnce()
    expect(wrapper.find('.local-word-binding').exists()).toBe(false)
    wrapper.unmount()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps the editor and draft on a failed leave, then saves edits made during the retry', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    const leave = onBeforeRouteLeave.mock.lastCall![0]
    api.setContent('<p>Первая правка</p>', true)
    vi.mocked(documentsApi.save).mockRejectedValueOnce('document_stale_heads')
    expect(await leave()).toBe(false)
    expect(wrapper.text()).toContain('Текст изменился в другом сеансе. Текущие изменения остались в редакторе.')
    expect(JSON.stringify(api.getJSON())).toContain('Первая правка')

    let finish!: (document: ProjectDocument) => void
    vi.mocked(documentsApi.save).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const leaving = leave()
    await flushPromises()
    api.setContent('<p>Новая правка</p>', true)
    finish(documentFixture)
    expect(await leaving).toBe(true)
    expect(JSON.stringify(vi.mocked(documentsApi.save).mock.lastCall?.[1])).toContain('Новая правка')
    wrapper.unmount()
    await flushPromises()
    expect(documentsApi.save).toHaveBeenCalledTimes(3)
  })

  it('blocks native window destruction until the visible draft is saved', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    const unlisten = vi.fn()
    desktopWindow.onCloseRequested.mockResolvedValueOnce(unlisten)
    const wrapper = mountEditor()
    await flushPromises()
    const close = desktopWindow.onCloseRequested.mock.lastCall![0]
    const event = { preventDefault: vi.fn() }
    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    api.setContent('<p>Новый текст</p>', true)
    vi.mocked(documentsApi.save).mockRejectedValueOnce('document_stale_heads')
    await close(event)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(unlisten).not.toHaveBeenCalled()
    expect(desktopWindow.destroy).not.toHaveBeenCalled()
    await close(event)
    expect(unlisten).toHaveBeenCalledOnce()
    expect(desktopWindow.destroy).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('offers Word linking in the header and shows the panel only when the file needs attention', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    expect(wrapper.find('.local-word-binding').exists()).toBe(false)

    const path = '/tmp/draft.docx'
    vi.mocked(pickDesktopWordFile).mockResolvedValueOnce(path)
    vi.mocked(documentsApi.link).mockResolvedValueOnce({
      ...documentFixture, docx_path: path, sync_state: 'external_proposal',
    })
    await wrapper.get('button[aria-label="Связать с файлом Word"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-action="existing-word"]').trigger('click')
    await flushPromises()
    expect(documentsApi.link).toHaveBeenCalledWith({ projectId: 'project-id' }, path)
    expect(wrapper.get('.local-word-binding').text()).toContain('Word и worta содержат разные версии.')
    wrapper.unmount()
  })

  it('loads the document and autosaves emitted JSON through useDocumentSync', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    const customEditor = wrapper.getComponent(NFDocumentEditor)
    const api = customEditor.vm as unknown as CustomEditorExpose
    expect(api.getJSON()).toMatchObject(initialContent)

    const next: TiptapDocument = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Черновик' }] }],
    }
    api.setContent(next, true)
    await vi.advanceTimersByTimeAsync(700)

    expect(documentsApi.save).toHaveBeenCalledTimes(1)
    expect(vi.mocked(documentsApi.save).mock.calls[0]?.[0]).toEqual({ projectId: 'project-id' })
    expect(vi.mocked(documentsApi.save).mock.calls[0]?.[1]).toMatchObject(next)
    wrapper.unmount()
  })

  it('restores the custom editor selection and viewport scroll position', async () => {
    window.localStorage.setItem(
      'nfprogress:document-position:project-id:project',
      JSON.stringify({ selection: 4, scrollTop: 37 }),
    )
    const wrapper = mountEditor()
    await flushPromises()
    await vi.advanceTimersByTimeAsync(50)
    await flushPromises()

    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    expect(api.getSelection()).toBe(4)
    expect(api.getScrollContainer()?.scrollTop).toBe(37)
    expect(wrapper.getComponent(NFDocumentEditor).props('zoom')).toBe(100)
    expect(wrapper.getComponent(NFDocumentEditor).props('typewriterMode')).toBe(false)
    wrapper.unmount()
  })

  it('resumes a newly synchronized draft once and remembers a later local navigation on that version', async () => {
    const key = 'nfprogress:document-position:project-id:project'
    localStorage.setItem(key, JSON.stringify({ selection: 2, scrollTop: 86, zoom: 150, versionId: 'old' }))
    const load = vi.fn().mockResolvedValue({ kind: 'document', selection: 9 })
    const open = () => mountEditor(projectFixture(), { ...documentFixture, expected_heads: { tips: ['new'] } },
      undefined, undefined, { load })
    const first = open()
    await flushPromises()
    await vi.advanceTimersByTimeAsync(100)
    const instance = first.getComponent(NFDocumentEditor).vm
    expect(instance.getSelection()).toBe(9)
    expect(instance.getScrollContainer()?.scrollTop).toBe(0)
    expect(first.getComponent(NFDocumentEditor).props('zoom')).toBe(150)
    await instance.setSelection(6)
    first.unmount()
    const reopened = open()
    await flushPromises()
    await vi.advanceTimersByTimeAsync(100)
    expect(reopened.getComponent(NFDocumentEditor).vm.getSelection()).toBe(6)
    expect(load).toHaveBeenCalledExactlyOnceWith('new', expect.any(AbortSignal))
    reopened.unmount()
  })

  it('reopens the local caret and scroll offline, including after an ACK for this very draft', async () => {
    const load = vi.fn().mockResolvedValue(null)
    const open = (eventId?: string) => mountEditor(projectFixture(),
      { ...documentFixture, expected_heads: { tips: eventId ? [eventId] : [] } },
      'stage', undefined, { load })
    const first = open()
    await flushPromises()
    const editor = first.getComponent(NFDocumentEditor).vm
    const slot = { kind: 'document' as const, project_id: 'project-id', stage_id: 'stage' }
    await rememberDesktopPosition(slot, initialContent, { kind: 'document', selection: 2 })
    editor.getEditor()!.commands.setTextSelection({ from: 4, to: 9 })
    editor.getScrollContainer()!.scrollTop = 320
    expect(documentsApi.save).not.toHaveBeenCalled()
    first.unmount()
    for (const id of [undefined, 'own-ack']) {
      const reopened = open(id)
      await flushPromises()
      await vi.advanceTimersByTimeAsync(80)
      const current = reopened.getComponent(NFDocumentEditor).vm
      expect(current.getSelection()).toBe(9)
      expect(current.getScrollContainer()?.scrollTop).toBe(320)
      reopened.unmount()
    }
    expect(load).not.toHaveBeenCalled()
    expect(await localPosition(slot, initialContent)).toEqual({ kind: 'document', selection: 2 })
  })

  it('pairs an autosave with the cursor of that snapshot before the receipt arrives', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    const api = wrapper.getComponent(NFDocumentEditor).vm
    let finish!: (value: ProjectDocument) => void
    vi.mocked(documentsApi.save).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    api.setContent('<p>Глава первая</p>', true)
    await api.setSelection(7)
    await vi.advanceTimersByTimeAsync(700)
    const snapshot = vi.mocked(documentsApi.save).mock.calls[0]![1]
    await api.setSelection(3)
    finish({ ...documentFixture, revision: 1, content: snapshot })
    await flushPromises()
    const slot = { project_id: 'project-id', stage_id: null, kind: 'document' as const }
    // WebCrypto may finish after flushPromises has drained the current task.
    await vi.waitFor(async () => {
      expect(await localPosition(slot, snapshot)).toEqual({ kind: 'document', selection: 7 })
    })
    wrapper.unmount()
  })

  it('prioritizes a global search selection over the remembered position while preserving zoom', async () => {
    window.localStorage.setItem('nfprogress:document-position:project-id:project',
      JSON.stringify({ selection: 2, scrollTop: 83, zoom: 170 }))
    const wrapper = mountEditor(projectFixture(), { ...documentFixture, content: {
      type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Елка   Ёлка Ёлка' }] }],
    } }, undefined, { matchedText: 'Ёлка', matchedOffset: 10 })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(100)
    const editor = wrapper.getComponent(NFDocumentEditor)
    const api = editor.vm as unknown as CustomEditorExpose
    expect(api.getSelection()).toBe(13)
    expect(editor.props('zoom')).toBe(170)
    expect(api.getScrollContainer()?.scrollTop).toBe(0)
    expect(documentsApi.save).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('restores zoom and Typewriter before the saved selection and scroll position', async () => {
    window.localStorage.setItem(
      'nfprogress:document-position:project-id:project',
      JSON.stringify({ selection: 6, scrollTop: 83, zoom: 170, typewriterMode: true }),
    )
    const wrapper = mountEditor()
    await flushPromises()

    const customEditor = wrapper.getComponent(NFDocumentEditor)
    expect(customEditor.props('zoom')).toBe(170)
    expect(customEditor.props('typewriterMode')).toBe(true)
    expect(wrapper.get('.document-editor-view__typewriter-toggle').attributes('aria-pressed')).toBe('true')
    expect(wrapper.get('.document-editor-view__zoom').text()).toContain('170%')

    await vi.advanceTimersByTimeAsync(50)
    await flushPromises()
    const api = customEditor.vm as unknown as CustomEditorExpose
    expect(api.getSelection()).toBe(6)
    expect(api.getScrollContainer()?.scrollTop).toBe(83)
    wrapper.unmount()
  })

  it('repairs invalid optional view state fields with backward-compatible defaults', async () => {
    window.localStorage.setItem(
      'nfprogress:document-position:project-id:project',
      JSON.stringify({ selection: 3, scrollTop: 21, zoom: 900, typewriterMode: 'yes' }),
    )
    const wrapper = mountEditor()
    await flushPromises()
    await vi.advanceTimersByTimeAsync(50)
    await flushPromises()

    const customEditor = wrapper.getComponent(NFDocumentEditor)
    const api = customEditor.vm as unknown as CustomEditorExpose
    expect(customEditor.props('zoom')).toBe(100)
    expect(customEditor.props('typewriterMode')).toBe(false)
    expect(api.getSelection()).toBe(3)
    expect(api.getScrollContainer()?.scrollTop).toBe(21)
    wrapper.unmount()
  })

  it('saves zoom and Typewriter through the existing per-document view state', async () => {
    const wrapper = mountEditor()
    await flushPromises()

    await wrapper.get('.document-editor-view__zoom button:last-child').trigger('click')
    await wrapper.get('.document-editor-view__typewriter-toggle').trigger('click')
    await vi.advanceTimersByTimeAsync(250)

    expect(JSON.parse(positionStorage.get('nfprogress:document-position:project-id:project') ?? '{}')).toMatchObject({
      version: 1,
      zoom: 110,
      typewriterMode: true,
    })
    wrapper.unmount()
  })

  it('keeps non-empty nfprogress content pending when background polling detects changed Word content', async () => {
    const linkedDocument = { ...documentFixture, docx_path: '/tmp/document.docx', last_synced_hash: 'accepted-hash' }
    const wordDocument: TiptapDocument = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Текст Word' }] }],
    }
    vi.mocked(documentsApi.external)
      .mockResolvedValueOnce({ state: 'external_changed', content_base64: 'AQI=', hash: 'word-hash' })
      .mockResolvedValue({ state: 'synced' })
    vi.mocked(documentsApi.parseWord).mockResolvedValue({ content: wordDocument, symbols: 10, hash: 'word-hash' })
    const wrapper = mountEditor(projectFixture(), linkedDocument)
    await flushPromises()

    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()

    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    expect(api.getJSON()).toMatchObject(initialContent)
    expect(wrapper.find('.word-versions').exists()).toBe(true)
    expect(documentsApi.acceptWord).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('never clears non-empty nfprogress content when changed Word content is empty', async () => {
    const linkedDocument = { ...documentFixture, docx_path: '/tmp/document.docx', last_synced_hash: 'accepted-hash' }
    const emptyWord: TiptapDocument = { type: 'doc', content: [{ type: 'paragraph' }] }
    vi.mocked(documentsApi.external).mockResolvedValue({ state: 'external_changed', content_base64: 'AQI=', hash: 'empty-word-hash' })
    vi.mocked(documentsApi.parseWord).mockResolvedValue({ content: emptyWord, symbols: 0, hash: 'empty-word-hash' })
    const wrapper = mountEditor(projectFixture(), linkedDocument)
    await flushPromises()

    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()

    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    expect(api.getJSON()).toMatchObject(initialContent)
    expect(wrapper.find('.word-versions').exists()).toBe(true)
    expect(documentsApi.acceptWord).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('applies changed Word content only after explicit acceptance', async () => {
    const linkedDocument = { ...documentFixture, docx_path: '/tmp/document.docx', last_synced_hash: 'accepted-hash' }
    const wordDocument: TiptapDocument = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Принятый Word' }] }],
    }
    const acceptedDocument = { ...linkedDocument, content: wordDocument, sync_state: 'synced', last_synced_hash: 'word-hash' }
    vi.mocked(documentsApi.external).mockResolvedValue({ state: 'external_changed', content_base64: 'AQI=', hash: 'word-hash' })
    vi.mocked(documentsApi.parseWord).mockResolvedValue({ content: wordDocument, symbols: 13, hash: 'word-hash' })
    vi.mocked(documentsApi.acceptWord).mockResolvedValue(acceptedDocument)
    const wrapper = mountEditor(projectFixture(), linkedDocument)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()

    const acceptButton = wrapper.findAll('.word-versions button').find((button) => button.text() === 'Принять Word')
    expect(acceptButton).toBeDefined()
    await acceptButton!.trigger('click')
    await flushPromises()

    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    expect(api.getJSON()).toMatchObject(wordDocument)
    expect(documentsApi.acceptWord).toHaveBeenCalledWith({ projectId: 'project-id' }, expect.objectContaining(wordDocument), 'word-hash')
    wrapper.unmount()
  })

  it('keeps nfprogress content and writes it to Word after explicit nfprogress choice', async () => {
    const linkedDocument = { ...documentFixture, docx_path: '/tmp/document.docx', last_synced_hash: 'accepted-hash' }
    const syncedDocument = { ...linkedDocument, sync_state: 'synced', last_synced_hash: 'nfprogress-hash' }
    const wordDocument: TiptapDocument = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Не принимать' }] }],
    }
    vi.mocked(documentsApi.external)
      .mockResolvedValueOnce({ state: 'external_changed', content_base64: 'AQI=', hash: 'word-hash' })
      .mockResolvedValue({ state: 'synced' })
    vi.mocked(documentsApi.parseWord).mockResolvedValue({ content: wordDocument, symbols: 11, hash: 'word-hash' })
    vi.mocked(documentsApi.acceptWord).mockResolvedValue({
      ...linkedDocument,
      sync_state: 'synced',
      last_synced_hash: 'word-hash',
    })
    vi.mocked(documentsApi.resolveExternal).mockResolvedValue(syncedDocument)
    const wrapper = mountEditor(projectFixture(), linkedDocument)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()

    const keepButton = wrapper.findAll('.word-versions button').find((button) => button.text() === 'Оставить worta')
    expect(keepButton).toBeDefined()
    await keepButton!.trigger('click')
    await flushPromises()

    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    expect(api.getJSON()).toMatchObject(initialContent)
    expect(documentsApi.resolveExternal).toHaveBeenCalledOnce()
    expect(documentsApi.resolveExternal).toHaveBeenCalledWith({ projectId: 'project-id' }, 'cloud')
    expect(documentsApi.acceptWord).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(documentsApi.parseWord).toHaveBeenCalledOnce()
    expect(wrapper.find('.word-versions').exists()).toBe(false)
    wrapper.unmount()
  })

  it('saves an nfprogress copy before applying Word after the explicit both choice', async () => {
    const linkedDocument = { ...documentFixture, docx_path: '/tmp/document.docx', last_synced_hash: 'accepted-hash' }
    const wordDocument: TiptapDocument = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Word canonical' }] }],
    }
    vi.mocked(documentsApi.external).mockResolvedValue({ state: 'conflict', content_base64: 'AQI=', hash: 'word-hash' })
    vi.mocked(documentsApi.parseWord).mockResolvedValue({ content: wordDocument, symbols: 14, hash: 'word-hash' })
    vi.mocked(documentsApi.acceptWord).mockResolvedValue({
      ...linkedDocument,
      content: wordDocument,
      sync_state: 'synced',
      last_synced_hash: 'word-hash',
    })
    const wrapper = mountEditor(projectFixture(), linkedDocument)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()

    const bothButton = wrapper.findAll('.word-versions button').find((button) => button.text() === 'Сохранить обе')
    expect(bothButton).toBeDefined()
    await bothButton!.trigger('click')
    await flushPromises()

    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    expect(api.getJSON()).toMatchObject(wordDocument)
    expect(documentsApi.acceptWord).toHaveBeenCalledWith({ projectId: 'project-id' }, expect.objectContaining(wordDocument), 'word-hash')
    wrapper.unmount()
  })

  it('shows the stage plan and updates its progress across editing, recording and reopening', async () => {
    const stage = projectFixture({
      id: 'stage-id',
      parent_project_id: 'project-id',
      total: 14,
      goal: 100,
      today_goal: 18,
      plan_daily_goal: 6,
      added_today: 2,
    })
    const project = projectFixture({ today_goal: null, stages: [stage] })
    const document = { ...documentFixture, stage_id: stage.id }
    const wrapper = mountEditor(project, document, stage.id)
    await flushPromises()

    const progress = () => wrapper.get('[role="progressbar"]').attributes('aria-valuenow')
    expect(wrapper.get('.document-editor-view__unit-count').text()).toContain('14 / 100')
    expect(progress()).toBe('33')
    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    const draft = (text: string): TiptapDocument => ({
      type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    })

    api.setContent(draft('коротко'), true)
    await wrapper.vm.$nextTick()
    expect(progress()).toBe('0')

    const content = draft('Новый текст этапа!')
    const savedDocument = { ...document, content, symbols: 18 }
    const recordedProject = {
      ...project,
      stages: [{ ...stage, total: 18, added_today: 6, streak_status: 'Start' }],
    }
    vi.mocked(documentsApi.save).mockResolvedValue(savedDocument)
    vi.mocked(documentsApi.recordProgress).mockResolvedValue({
      changed: true,
      symbols: 18,
      document: savedDocument,
      progress: {
        project: recordedProject,
        entry: { id: 'entry', added: 4, added_symbols: 4, added_progress: 4, new_total: 18, new_total_symbols: 18, created_at: '2026-11-12T09:00:00Z' },
        added_symbols: 4,
        game: {
          ok: true,
          message: null,
          messages: [],
          result: {
            progress_rewards: [
              { kind: 'writing', coins: 1, experience: 20 },
              { kind: 'local_streak_started', coins: 50, experience: 0 },
            ],
          },
          state: gameStateFixture(),
        },
        warning: null,
      },
    })
    api.setContent(content, true)
    await vi.advanceTimersByTimeAsync(700)
    expect(progress()).toBe('100')
    expect(vi.mocked(documentsApi.save).mock.lastCall?.[0]).toEqual({ projectId: 'project-id', stageId: stage.id })
    expect(vi.mocked(documentsApi.save).mock.lastCall?.[1]).toMatchObject(content)
    expect(documentsApi.recordProgress).not.toHaveBeenCalled()

    vi.mocked(projectsApi.get).mockResolvedValue(recordedProject)
    const record = wrapper.findAll('button').find((button) => button.text().includes('Добавить запись'))!
    await record.trigger('click')
    await flushPromises()
    expect(vi.mocked(documentsApi.recordProgress).mock.lastCall?.[0]).toEqual({ projectId: 'project-id', stageId: stage.id })
    expect(vi.mocked(documentsApi.recordProgress).mock.lastCall?.[1]).toMatchObject(content)
    expect(wrapper.get('.document-editor-view__today-goal').text()).toContain('Цель на день выполнена!')
    expect(progress()).toBe('100')
    expect(record.attributes('disabled')).toBeDefined()
    expect(useNotificationsStore().notifications.map(notification => notification.message)).toEqual(
      expect.arrayContaining([
        'Вы получили награду 1 монет и 20 оп.',
        'Получен бонус 50 монет за старт стрика в проекте.',
      ]),
    )

    wrapper.unmount()
    const reopened = mountEditor(recordedProject, savedDocument, stage.id)
    await flushPromises()
    expect(reopened.get('[role="progressbar"]').attributes('aria-valuenow')).toBe('100')
    reopened.unmount()
  })

  it('uses the cumulative target when previous writing fell short', async () => {
    const wrapper = mountEditor(projectFixture({ total: 14, added_today: 10, today_goal: 24, plan_daily_goal: 10 }))
    await flushPromises()
    expect(wrapper.get('[role="progressbar"]').attributes('aria-valuenow')).toBe('50')
    expect(wrapper.get('.document-editor-view__today-goal').text()).not.toContain('Цель на день выполнена!')
    wrapper.unmount()
  })

  it('records the exact current editor snapshot through the existing progress flow', async () => {
    vi.mocked(documentsApi.recordProgress).mockResolvedValue({
      changed: true,
      symbols: 8,
      progress: null,
      document: documentFixture,
    })
    const wrapper = mountEditor(projectFixture({ total: 0 }))
    await flushPromises()
    const api = wrapper.getComponent(NFDocumentEditor).vm as unknown as CustomEditorExpose
    const next: TiptapDocument = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Черновик' }] }],
    }
    api.setContent(next, true)
    await wrapper.vm.$nextTick()

    const recordButton = wrapper.findAll('button').find((button) => button.text().includes('Добавить запись'))
    expect(recordButton).toBeDefined()
    await recordButton!.trigger('click')
    await flushPromises()

    expect(documentsApi.recordProgress).toHaveBeenCalledTimes(1)
    expect(vi.mocked(documentsApi.recordProgress).mock.calls[0]?.[0]).toEqual({ projectId: 'project-id' })
    expect(vi.mocked(documentsApi.recordProgress).mock.calls[0]?.[1]).toMatchObject(next)
    wrapper.unmount()
  })
})
