import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { documentsApi } from '@/api/documents'
import { diagnostics } from '@/diagnostics/service'
import { currentPlatform } from '@/platform/runtime'
import { blobToBase64, exportDocx, importDocx } from '@/services/documentDocx'
import type { ProjectDocument, TiptapDocument } from '@/types/documents'

import { useDocumentSync } from './useDocumentSync'

vi.mock('@/api/documents', () => ({
  documentsApi: {
    resolveExternal: vi.fn(),
    pollBinding: vi.fn(),
    acceptWord: vi.fn(),
    external: vi.fn(),
    get: vi.fn(),
    link: vi.fn(),
    recordProgress: vi.fn(),
    save: vi.fn(),
    writeDocx: vi.fn(),
    writeDocxContent: vi.fn(),
    parseWord: vi.fn(),
  },
}))

vi.mock('@/services/dataChanges', () => ({ announceDataChange: vi.fn() }))
vi.mock('@/diagnostics/service', () => ({ diagnostics: { record: vi.fn().mockReturnValue('attempt'), failure: vi.fn().mockReturnValue('incident') } }))
vi.mock('@/platform/runtime', () => ({ currentPlatform: vi.fn(() => 'web') }))
vi.mock('@/services/documentDocx', () => ({
  blobToBase64: vi.fn(),
  exportDocx: vi.fn(),
  importDocx: vi.fn(),
}))

const emptyDocument: TiptapDocument = { type: 'doc', content: [{ type: 'paragraph' }] }
const editedDocument: TiptapDocument = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Новая глава' }] }],
}

function documentResponse(content = emptyDocument): ProjectDocument {
  return {
    project_id: 'project-id',
    stage_id: null,
    content,
    exists: content !== emptyDocument,
    updated_at: null,
    docx_path: null,
    sync_state: 'unlinked',
    last_synced_hash: null,
    last_synced_at: null,
    local_dirty: false,
    word_dirty: false,
    symbols: 0,
    has_content: content !== emptyDocument,
  }
}

const stageScope = { projectId: 'project-id', stageId: 'stage-id' }
function connectedDocument(tips: string[], content = editedDocument): ProjectDocument {
  const document = { id: 'doc', project_id: stageScope.projectId, stage_id: stageScope.stageId, content_json: content }
  return {
    ...documentResponse(content), document_id: document.id, stage_id: stageScope.stageId, revision: 1,
    expected_heads: { document_id: document.id, document, tips },
  }
}

async function openStage(loaded: ProjectDocument) {
  vi.mocked(currentPlatform).mockReturnValue('tauri')
  vi.mocked(documentsApi.get).mockResolvedValueOnce(loaded)
  const wrapper = mount(defineComponent({
    setup() { return { sync: useDocumentSync(stageScope) } },
    template: '<div />',
  }))
  await flushPromises()
  return wrapper
}

describe('useDocumentSync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(currentPlatform).mockReturnValue('web')
  })

  it('retries the same autosave and explicit progress snapshot after a tips-only self echo', async () => {
    const base = connectedDocument(['a'])
    const acknowledged = connectedDocument(['b'])
    const saved = connectedDocument(['b'], emptyDocument)
    const fresh = connectedDocument(['c'], emptyDocument)
    const wrapper = await openStage(base)
    const { sync } = wrapper.vm
    vi.mocked(documentsApi.get).mockResolvedValueOnce(acknowledged).mockResolvedValueOnce(fresh)
    vi.mocked(documentsApi.save).mockRejectedValueOnce('document_stale_heads').mockResolvedValueOnce(saved)
    sync.setContent(emptyDocument)
    await sync.save()
    expect(documentsApi.save).toHaveBeenNthCalledWith(1, stageScope, emptyDocument, base.expected_heads)
    expect(documentsApi.save).toHaveBeenNthCalledWith(2, stageScope, emptyDocument, acknowledged.expected_heads)
    vi.mocked(documentsApi.recordProgress)
      .mockRejectedValueOnce(new Error('document_stale_heads'))
      .mockResolvedValueOnce({ changed: true, symbols: 11, document: connectedDocument(['c']), progress: null })
    sync.setContent(editedDocument)
    await sync.saveAndRecord()
    expect(documentsApi.recordProgress).toHaveBeenNthCalledWith(1, stageScope, editedDocument, saved.expected_heads)
    expect(documentsApi.recordProgress).toHaveBeenNthCalledWith(2, stageScope, editedDocument, fresh.expected_heads)
    expect(sync.hasUnsavedChanges()).toBe(false)
    expect(diagnostics.record).toHaveBeenCalledWith('documents', 'progress_writer', 'recovered', 'attempt')
    wrapper.unmount()
  })

  it.each([
    connectedDocument(['b'], emptyDocument),
    connectedDocument(['b', 'c']),
    { ...connectedDocument(['b']), revision: 2 },
    { ...connectedDocument(['b']), stage_id: 'another-stage' },
  ])('does not retarget a pending edit onto a different document, stage or conflict', async fresh => {
    const base = connectedDocument(['a'])
    const wrapper = await openStage(base)
    const { sync } = wrapper.vm
    vi.mocked(documentsApi.get).mockResolvedValueOnce(fresh)
    vi.mocked(documentsApi.recordProgress).mockRejectedValueOnce('document_stale_heads')
    sync.setContent(emptyDocument)
    await expect(sync.saveAndRecord()).rejects.toBe('document_stale_heads')
    expect(documentsApi.recordProgress).toHaveBeenCalledOnce()
    expect(sync.documentState.value?.expected_heads).toEqual(base.expected_heads)
    expect(sync.hasUnsavedChanges()).toBe(true)
    expect(diagnostics.failure).toHaveBeenCalledWith('documents', 'progress_writer', 'document_conflict', undefined, {}, 'desktop_editor')
    vi.mocked(documentsApi.save).mockResolvedValueOnce(base)
    wrapper.unmount()
    await flushPromises()
  })

  it('keeps a successful save and progress entry while Word waits for cloud authority', async () => {
    const linked = { ...connectedDocument(['a']), docx_path: '/word.docx', sync_state: 'local_changed' }
    const wrapper = await openStage(linked)
    const { sync } = wrapper.vm
    vi.mocked(documentsApi.pollBinding).mockRejectedValueOnce('external_authority_pending')
      .mockRejectedValueOnce(new Error('external_authority_pending'))
    vi.mocked(documentsApi.save).mockResolvedValueOnce(linked)
    vi.mocked(documentsApi.recordProgress).mockResolvedValueOnce({ changed: true, symbols: 11, document: linked, progress: null })
    await sync.save()
    expect(sync.status.value).toBe('Сохранено')
    expect((await sync.saveAndRecord()).changed).toBe(true)
    expect(sync.status.value).toBe('Сохранено')
    expect(sync.bindingWarning.value).toBe(false)
    expect(documentsApi.pollBinding).toHaveBeenCalledTimes(2)
    expect(documentsApi.recordProgress).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('tracks a durable Word conflict once until verified convergence', async () => {
    const linked = { ...connectedDocument(['a']), docx_path: '/word.docx', sync_state: 'external_proposal' }
    vi.mocked(diagnostics.failure).mockClear()
    const wrapper = await openStage(linked)
    vi.mocked(documentsApi.pollBinding).mockResolvedValueOnce(linked)
      .mockResolvedValueOnce({ ...linked, sync_state: 'synced' })
    await wrapper.vm.sync.checkExternal()
    expect(diagnostics.failure).toHaveBeenCalledExactlyOnceWith('documents', 'documents_sync', 'external_proposal',
      undefined, { conflicts: 1 }, 'desktop_word')
    await wrapper.vm.sync.checkExternal()
    expect(diagnostics.record).toHaveBeenCalledWith('documents', 'documents_sync', 'recovered', 'incident')
    vi.mocked(documentsApi.save).mockResolvedValueOnce(linked)
    wrapper.unmount()
    await flushPromises()
  })

  it('preserves both versions after a refused Word import and during a later editor save', async () => {
    const linked = { ...documentResponse(editedDocument), docx_path: '/word.docx' }
    const wrapper = await openStage(linked)
    const { sync } = wrapper.vm
    vi.mocked(documentsApi.external).mockResolvedValueOnce({ state: 'external_changed', hash: 'changed', content_base64: 'AQI=' })
    vi.mocked(documentsApi.parseWord).mockResolvedValueOnce({ content: emptyDocument, hash: 'changed', symbols: 0 })
    await sync.checkExternal()
    vi.mocked(documentsApi.acceptWord).mockRejectedValueOnce('external_hash_stale')
    await expect(sync.acknowledgeExternal(emptyDocument, 'changed')).rejects.toBe('external_hash_stale')
    expect(sync.content.value).toEqual(editedDocument)
    vi.mocked(documentsApi.save).mockResolvedValueOnce(linked)
    await sync.save()
    expect(documentsApi.save).toHaveBeenCalledOnce()
    expect(documentsApi.writeDocxContent).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('retains a newer draft when the previous Word import returns late', async () => {
    const linked = { ...connectedDocument(['a']), docx_path: '/word.docx', sync_state: 'external_proposal' }
    const wrapper = await openStage(linked)
    const { sync } = wrapper.vm
    let finish!: (value: ProjectDocument) => void
    vi.mocked(documentsApi.resolveExternal).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const loading = sync.resolveExternal('import')
    await flushPromises()
    sync.scheduleSave(emptyDocument)
    finish({ ...linked, sync_state: 'synced' })
    await loading
    expect(sync.content.value).toEqual(emptyDocument)
    expect(sync.hasUnsavedChanges()).toBe(true)
    vi.mocked(documentsApi.save).mockResolvedValueOnce(connectedDocument(['b'], emptyDocument))
    await sync.save()
    expect(documentsApi.save).toHaveBeenCalledWith(stageScope, emptyDocument, linked.expected_heads)
    wrapper.unmount()
  })

  it('never adopts a concurrent remote edit through a Word poll', async () => {
    const linked = { ...connectedDocument(['a']), docx_path: '/word.docx' }
    const wrapper = await openStage(linked)
    const { sync } = wrapper.vm
    vi.mocked(documentsApi.pollBinding).mockResolvedValueOnce(connectedDocument(['b'], emptyDocument))
    await sync.checkExternal()
    expect(sync.bindingWarning.value).toBe(true)
    expect(sync.documentState.value?.expected_heads).toEqual(linked.expected_heads)
    expect(sync.content.value).toEqual(editedDocument)
    vi.mocked(documentsApi.save).mockResolvedValueOnce(linked)
    wrapper.unmount()
    await flushPromises()
  })

  it('reattaches an existing file without writing or importing', async () => {
    vi.mocked(currentPlatform).mockReturnValue('tauri')
    vi.mocked(documentsApi.get).mockResolvedValue(documentResponse(editedDocument))
    vi.mocked(documentsApi.link).mockResolvedValue({...documentResponse(editedDocument),docx_path:'/Users/C18_SECRET_PATH/private.docx',sync_state:'external_proposal'})
    const w=mount(defineComponent({setup(){return{sync:useDocumentSync({projectId:'project-id'})}},template:'<div />'}))
    await flushPromises(); await w.vm.sync.link('/Users/C18_SECRET_PATH/private.docx')
    expect(documentsApi.writeDocxContent).not.toHaveBeenCalled();expect(documentsApi.writeDocx).not.toHaveBeenCalled();expect(documentsApi.acceptWord).not.toHaveBeenCalled();expect(documentsApi.save).not.toHaveBeenCalled()
    w.unmount()
  })
  it('does not let a slow initial read erase text entered in the editor', async () => {
    let finishLoad: ((value: ProjectDocument) => void) | undefined
    vi.mocked(documentsApi.get).mockReturnValue(new Promise((resolve) => { finishLoad = resolve }))
    const wrapper = mount(defineComponent({
      setup() {
        const sync = useDocumentSync({ projectId: 'project-id' })
        return { sync }
      },
      template: '<button @click="sync.scheduleSave(edited)">edit</button>',
      data: () => ({ edited: editedDocument }),
    }))

    await wrapper.get('button').trigger('click')
    finishLoad?.(documentResponse())
    await flushPromises()

    expect(wrapper.vm.sync.content.value).toEqual(editedDocument)
    wrapper.unmount()
  })

  it('does not save transient empty content when unmounted before the initial load completes', () => {
    vi.mocked(documentsApi.get).mockReturnValue(new Promise(() => undefined))
    const wrapper = mount(defineComponent({
      setup() { return { sync: useDocumentSync({ projectId: 'project-id' }) } },
      template: '<div />',
    }))

    wrapper.unmount()

    expect(documentsApi.save).not.toHaveBeenCalled()
  })

  it('retains editor lifetime CAS and draft on a stale connected save',async()=>{const heads={document_id:'doc',document:null,tips:['original']};const loaded={...documentResponse(),expected_heads:heads};vi.mocked(documentsApi.get).mockResolvedValue(loaded);vi.mocked(documentsApi.save).mockRejectedValue(new Error('document_stale_heads'));const wrapper=mount(defineComponent({setup(){return {sync:useDocumentSync({projectId:'project-id'})}},template:'<div />'}));await flushPromises();wrapper.vm.sync.setContent(editedDocument);await expect(wrapper.vm.sync.save()).rejects.toThrow('document_stale_heads');expect(documentsApi.save).toHaveBeenCalledWith({projectId:'project-id'},editedDocument,heads);expect(wrapper.vm.sync.content.value).toEqual(editedDocument);expect(wrapper.vm.sync.documentState.value?.expected_heads).toEqual(heads);wrapper.unmount()})
  it('keeps loaded non-empty content authoritative through unmount saving', async () => {
    const loadedDocument = documentResponse(editedDocument)
    vi.mocked(documentsApi.get).mockResolvedValue(loadedDocument)
    vi.mocked(documentsApi.save).mockResolvedValue(loadedDocument)
    const wrapper = mount(defineComponent({
      setup() { return { sync: useDocumentSync({ projectId: 'project-id' }) } },
      template: '<div />',
    }))
    await flushPromises()

    expect(wrapper.vm.sync.content.value).toEqual(editedDocument)
    wrapper.unmount()
    await flushPromises()

    expect(documentsApi.save).toHaveBeenCalledWith({ projectId: 'project-id' }, editedDocument)
  })

  it('keeps local content when the save response contains only stale metadata', async () => {
    vi.mocked(documentsApi.get).mockResolvedValue(documentResponse())
    vi.mocked(documentsApi.save).mockResolvedValue(documentResponse())
    const wrapper = mount(defineComponent({
      setup() {
        const sync = useDocumentSync({ projectId: 'project-id' })
        return { sync }
      },
      template: '<button @click="sync.scheduleSave(edited)">edit</button>',
      data: () => ({ edited: editedDocument }),
    }))

    await flushPromises()
    await wrapper.get('button').trigger('click')
    await wrapper.vm.sync.save(false)

    expect(documentsApi.save).toHaveBeenCalledWith({ projectId: 'project-id' }, editedDocument)
    expect(wrapper.vm.sync.content.value).toEqual(editedDocument)
    wrapper.unmount()
  })

  it('records the explicit snapshot after an older autosave finishes', async () => {
    const staleDocument: TiptapDocument = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Старый текст' }] }],
    }
    let finishAutosave: ((value: ProjectDocument) => void) | undefined
    vi.mocked(documentsApi.get).mockResolvedValue(documentResponse())
    vi.mocked(documentsApi.save).mockReturnValue(new Promise((resolve) => { finishAutosave = resolve }))
    vi.mocked(documentsApi.recordProgress).mockResolvedValue({
      changed: true,
      symbols: 11,
      progress: null,
      document: documentResponse(editedDocument),
    })
    const wrapper = mount(defineComponent({
      setup() {
        const sync = useDocumentSync({ projectId: 'project-id' })
        return { sync }
      },
      template: '<div />',
    }))
    await flushPromises()

    wrapper.vm.sync.setContent(staleDocument)
    const autosave = wrapper.vm.sync.save(false)
    wrapper.vm.sync.setContent(editedDocument)
    const record = wrapper.vm.sync.saveAndRecord()

    expect(documentsApi.recordProgress).not.toHaveBeenCalled()
    finishAutosave?.(documentResponse(staleDocument))
    await autosave
    await record

    expect(documentsApi.recordProgress).toHaveBeenCalledWith({ projectId: 'project-id' }, editedDocument)
    expect(wrapper.vm.sync.content.value).toEqual(editedDocument)
    wrapper.unmount()
  })

  it('writes the current JSON to a linked Word document in web and desktop runtimes', async () => {
    const linkedDocument = { ...documentResponse(editedDocument), docx_path: '/tmp/document.docx' }
    vi.mocked(documentsApi.get).mockResolvedValue(linkedDocument)
    vi.mocked(documentsApi.save).mockResolvedValue(linkedDocument)
    vi.mocked(documentsApi.writeDocx).mockResolvedValue(linkedDocument)
    vi.mocked(documentsApi.writeDocxContent).mockResolvedValue(linkedDocument)
    vi.mocked(exportDocx).mockResolvedValue(new Blob(['docx']))
    vi.mocked(blobToBase64).mockResolvedValue('encoded-docx')
    const wrapper = mount(defineComponent({
      setup() { return { sync: useDocumentSync({ projectId: 'project-id' }) } },
      template: '<div />',
    }))
    await flushPromises()

    await wrapper.vm.sync.save(false, editedDocument)
    expect(exportDocx).toHaveBeenCalledWith(editedDocument)
    expect(documentsApi.writeDocx).toHaveBeenCalledWith({ projectId: 'project-id' }, 'encoded-docx')

    vi.mocked(currentPlatform).mockReturnValue('tauri')
    await wrapper.vm.sync.save(false, editedDocument)
    expect(documentsApi.writeDocxContent).toHaveBeenCalledWith({ projectId: 'project-id' }, editedDocument)
    wrapper.unmount()
  })

  it('does not reimport the hash produced by its own linked Word write', async () => {
    const linkedDocument = {
      ...documentResponse(editedDocument),
      docx_path: '/tmp/document.docx',
      last_synced_hash: 'self-write-hash',
    }
    vi.mocked(documentsApi.get).mockResolvedValue(linkedDocument)
    vi.mocked(documentsApi.external).mockResolvedValue({
      state: 'external_changed',
      content_base64: 'AQI=',
      hash: 'self-write-hash',
    })
    const wrapper = mount(defineComponent({
      setup() { return { sync: useDocumentSync({ projectId: 'project-id' }) } },
      template: '<div />',
    }))
    await flushPromises()

    expect(await wrapper.vm.sync.checkExternal()).toBeUndefined()
    expect(importDocx).not.toHaveBeenCalled()
    expect(documentsApi.parseWord).not.toHaveBeenCalled()
    expect(wrapper.vm.sync.content.value).toEqual(editedDocument)
    wrapper.unmount()
  })

  it('ignores a synced polling response even if it contains stale bytes', async () => {
    const linkedDocument = {
      ...documentResponse(editedDocument),
      docx_path: '/tmp/document.docx',
      last_synced_hash: 'accepted-hash',
    }
    vi.mocked(documentsApi.get).mockResolvedValue(linkedDocument)
    vi.mocked(documentsApi.external).mockResolvedValue({
      state: 'synced',
      content_base64: 'AQI=',
      hash: 'stale-response-hash',
    })
    const wrapper = mount(defineComponent({
      setup() { return { sync: useDocumentSync({ projectId: 'project-id' }) } },
      template: '<div />',
    }))
    await flushPromises()

    expect(await wrapper.vm.sync.checkExternal()).toBeUndefined()
    expect(importDocx).not.toHaveBeenCalled()
    expect(documentsApi.parseWord).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('continues importing a real external Word hash change', async () => {
    const linkedDocument = {
      ...documentResponse(emptyDocument),
      docx_path: '/tmp/document.docx',
      last_synced_hash: 'self-write-hash',
    }
    vi.mocked(documentsApi.get).mockResolvedValue(linkedDocument)
    vi.mocked(documentsApi.external).mockResolvedValue({
      state: 'external_changed',
      content_base64: 'AQI=',
      hash: 'user-edit-hash',
    })
    vi.mocked(currentPlatform).mockReturnValue('tauri')
    vi.mocked(documentsApi.parseWord).mockResolvedValue({ content: editedDocument, symbols: 11, hash: 'user-edit-hash' })
    const wrapper = mount(defineComponent({
      setup() { return { sync: useDocumentSync({ projectId: 'project-id' }) } },
      template: '<div />',
    }))
    await flushPromises()

    expect(await wrapper.vm.sync.checkExternal()).toEqual({ state: 'external_changed', content: editedDocument, hash: 'user-edit-hash' })
    expect(documentsApi.parseWord).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('keeps native JSON and web HTML external Word import paths', async () => {
    const linkedDocument = { ...documentResponse(editedDocument), docx_path: '/tmp/document.docx' }
    vi.mocked(documentsApi.get).mockResolvedValue(linkedDocument)
    vi.mocked(documentsApi.external).mockResolvedValue({ state: 'external_changed', content_base64: 'AQI=', hash: 'word-hash' })
    vi.mocked(documentsApi.parseWord).mockResolvedValue({ content: editedDocument, symbols: 11, hash: 'parsed-hash' })
    vi.mocked(importDocx).mockResolvedValue('<p>Новая глава</p>')
    const wrapper = mount(defineComponent({
      setup() { return { sync: useDocumentSync({ projectId: 'project-id' }) } },
      template: '<div />',
    }))
    await flushPromises()

    expect(await wrapper.vm.sync.checkExternal()).toEqual({ state: 'external_changed', html: '<p>Новая глава</p>', hash: 'word-hash' })
    vi.mocked(currentPlatform).mockReturnValue('tauri')
    expect(await wrapper.vm.sync.checkExternal()).toEqual({ state: 'external_changed', content: editedDocument, hash: 'word-hash' })
    expect(documentsApi.parseWord).toHaveBeenCalledWith(new Uint8Array([1, 2]), 'document.docx')
    wrapper.unmount()
  })
})
