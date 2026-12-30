import { onBeforeUnmount, onMounted, ref } from 'vue'
import { documentsApi } from '@/api/documents'
import { safeError } from '@/diagnostics/events'
import { reportFailure } from '@/diagnostics/reports'
import { diagnostics } from '@/diagnostics/service'
import { currentPlatform } from '@/platform/runtime'
import { rememberDesktopPosition } from '@/cloud/desktopWorkPositions'
import { announceDataChange } from '@/services/dataChanges'
import { blobToBase64, exportDocx, importDocx } from '@/services/documentDocx'
import type { DocumentProgressResult, DocumentScope, ProjectDocument, TiptapDocument } from '@/types/documents'

export type ConflictChoice = 'nfprogress' | 'word' | 'both'
export type ExternalDocumentChange = {
  state: string
  html?: string
  content?: TiptapDocument
  hash: string
}

function errorCode(error: unknown) {
  return error instanceof Error ? error.message : error
}

export function documentSaveFailure(error: unknown): string {
  switch (errorCode(error)) {
    case 'document_stale_heads':
    case 'document_conflict':
      return 'Текст изменился в другом сеансе. Текущие изменения остались в редакторе.'
    case 'document_resource_limit':
    case 'document_unsupported_structure':
      return 'Формат или размер текста не поддерживается. Изменения остались в редакторе.'
    default:
      return 'Не удалось сохранить текст. Изменения остались в редакторе.'
  }
}

// An acknowledged local write changes the authenticated tips without changing
// the editor's base document. Never rebase an edit over a different snapshot.
function onlyTipsAdvanced(previous: ProjectDocument, next: ProjectDocument): boolean {
  if (!previous.document_id || previous.document_id !== next.document_id
    || previous.revision !== next.revision
    || previous.project_id !== next.project_id || previous.stage_id !== next.stage_id) return false
  const before = previous.expected_heads as Record<string, unknown> | undefined
  const after = next.expected_heads as Record<string, unknown> | undefined
  if (!before?.document || !after?.document || before.document_id !== previous.document_id
    || !Array.isArray(before.tips) || before.tips.length > 1
    || !Array.isArray(after.tips) || after.tips.length !== 1
    || typeof after.tips[0] !== 'string' || !after.tips[0] || before.tips[0] === after.tips[0]) return false
  return JSON.stringify({ ...before, tips: after.tips }) === JSON.stringify(after)
}

export function useDocumentSync(scope: DocumentScope, cursor?: () => number | undefined) {
  const documentState = ref<ProjectDocument | null>(null)
  const content = ref<TiptapDocument>({ type: 'doc', content: [{ type: 'paragraph' }] })
  const status = ref('')
  const bindingWarning = ref(false)
  let saveTimer: number | undefined
  let watchTimer: number | undefined
  let localRevision = 0
  let savedRevision: number | undefined
  let initialLoadComplete = false
  let persistenceQueue: Promise<void> = Promise.resolve()

  async function acceptSavedDocument(saved: ProjectDocument, selection?: number) {
    const previous = documentState.value
    documentState.value = saved
    if (currentPlatform() !== 'tauri' || !selection || !saved.exists
      || (previous?.exists && previous.revision === saved.revision && previous.updated_at === saved.updated_at)) return
    await rememberDesktopPosition({ kind: 'document', project_id: saved.project_id, stage_id: saved.stage_id },
      saved.content, { kind: 'document', selection })
  }

  function copyContent(value: TiptapDocument): TiptapDocument {
    return JSON.parse(JSON.stringify(value)) as TiptapDocument
  }
  function hasText(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false
    const node = value as { text?: unknown; content?: unknown }
    return (typeof node.text === 'string' && node.text.length > 0)
      || (Array.isArray(node.content) && node.content.some(hasText))
  }
  function enqueuePersistence<T>(operation: () => Promise<T>): Promise<T> {
    const queued = persistenceQueue.catch(() => undefined).then(operation)
    persistenceQueue = queued.then(() => undefined, () => undefined)
    return queued
  }
  async function persist<T>(operation: 'save' | 'progress_writer', write: (heads: unknown) => Promise<T>): Promise<T> {
    const previous = documentState.value
    try {
      try {
        return await write(previous?.expected_heads)
      } catch (error) {
        if (errorCode(error) !== 'document_stale_heads' || !previous?.expected_heads
          || currentPlatform() !== 'tauri') throw error
        const fresh = await documentsApi.get(scope)
        if (!onlyTipsAdvanced(previous, fresh)) throw error
        // Retry once with a fresh CAS. A concurrent change can still reject it.
        return await write(fresh.expected_heads)
      }
    } catch (error) {
      reportFailure('desktop_editor', 'documents', operation, error)
      diagnostics.record('documents', operation, 'failed', undefined, safeError(error), 'error')
      throw error
    }
  }
  async function pollLinkedWord(): Promise<void> {
    const previous = documentState.value
    if (!previous?.docx_path) return
    try {
      const next = await documentsApi.pollBinding(scope)
      // The poll reports binding metadata, not an instruction to replace the
      // editor's base with a concurrent edit from another device.
      if (JSON.stringify(previous.expected_heads) !== JSON.stringify(next.expected_heads)
        && !onlyTipsAdvanced(previous, next)) throw new Error('document_stale_heads')
      documentState.value = next
      bindingWarning.value = false
    } catch (error) {
      // The local write already committed. Word may only follow it after ACK.
      bindingWarning.value = errorCode(error) !== 'external_authority_pending'
    }
  }
  async function writeLinkedWord(next = content.value) {
    const linked = documentState.value
    if (!linked?.docx_path || ['external_proposal','external_import_pending','external_write_pending'].includes(linked.sync_state)) return
    if (linked.expected_heads !== undefined) {
      if (currentPlatform() === 'tauri' && linked.sync_state === 'local_changed') {
        await pollLinkedWord()
      }
      return
    }
    documentState.value = currentPlatform() === 'tauri'
      ? await documentsApi.writeDocxContent(scope, next)
      : await documentsApi.writeDocx(scope, await blobToBase64(await exportDocx(next)))
  }
  function save(announce = true, requestedContent?: TiptapDocument, writeWord = true): Promise<void> {
    window.clearTimeout(saveTimer)
    saveTimer = undefined
    const requestedSnapshot = requestedContent ? copyContent(requestedContent) : undefined
    const requestedCursor = cursor?.()
    const requestedRevision = localRevision
    const pendingSnapshot = requestedSnapshot ?? content.value
    if (!initialLoadComplete && localRevision === 0 && !hasText(pendingSnapshot)) {
      return Promise.resolve()
    }
    return enqueuePersistence(async () => {
      // A queued autosave snapshots the newest draft when it starts. An
      // explicit save passes its own snapshot, captured from the editor when
      // the user initiated the action.
      const snapshot = requestedSnapshot ?? copyContent(content.value)
      const revision = requestedSnapshot ? requestedRevision : localRevision
      const position = requestedSnapshot ? requestedCursor : cursor?.() ?? requestedCursor
      const saved = await persist('save', heads => heads === undefined
        ? documentsApi.save(scope, snapshot) : documentsApi.save(scope, snapshot, heads))
      await acceptSavedDocument(saved, position)
      if (writeWord) await writeLinkedWord(snapshot)
      savedRevision = revision
      if (announce) announceDataChange('projects')
      status.value = documentState.value?.sync_state === 'external_proposal'
        ? 'Word отличается от WORTA. Выберите действие.' : 'Сохранено'
    })
  }
  function saveAndRecord(requestedContent = content.value): Promise<DocumentProgressResult> {
    window.clearTimeout(saveTimer)
    saveTimer = undefined
    // Unlike a regular autosave, an explicit record must use the exact draft
    // visible when the user pressed the button.
    const snapshot = copyContent(requestedContent)
    const position = cursor?.()
    const revision = localRevision
    return enqueuePersistence(async () => {
      const result = await persist('progress_writer', heads => heads === undefined
        ? documentsApi.recordProgress(scope, snapshot) : documentsApi.recordProgress(scope, snapshot, heads))
      if (result.document) await acceptSavedDocument(result.document, position)
      await writeLinkedWord(snapshot)
      savedRevision = revision
      status.value = documentState.value?.sync_state === 'external_proposal'
        ? 'Word отличается от WORTA. Выберите действие.' : 'Сохранено'
      return result
    })
  }
  function setContent(next: TiptapDocument) {
    localRevision += 1
    content.value = next
  }
  function hasUnsavedChanges(): boolean {
    return localRevision > (savedRevision ?? 0)
  }
  function scheduleSave(next: TiptapDocument) {
    setContent(next)
    window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => void save().catch(error => { status.value = documentSaveFailure(error) }), 700)
  }
  async function checkExternal(): Promise<ExternalDocumentChange | undefined> {
    if (!documentState.value?.docx_path) return
    if (currentPlatform() === 'tauri' && documentState.value.expected_heads !== undefined) {
      await enqueuePersistence(async () => {
        if (!documentState.value?.docx_path) return
        const previous = documentState.value.sync_state
        await pollLinkedWord()
        const next = documentState.value.sync_state
        if (next === 'external_proposal' && next !== previous) status.value = 'Word отличается от WORTA. Выберите действие.'
        if (next === 'synced' && next !== previous && !hasUnsavedChanges()) status.value = 'Сохранено'
      })
      return // Native durable proposal is resolved only by an explicit button.
    }
    const external = await documentsApi.external(scope)
    if (!external.content_base64 || !external.hash) return
    // Native writes persist their resulting file hash. Even if a delayed or
    // stale polling response still includes the bytes, never parse and apply
    // the exact version nfprogress has just written or already accepted.
    if (external.hash === documentState.value.last_synced_hash) return
    if (!['external_changed', 'word_changed', 'conflict'].includes(external.state)) return
    const bytes = Uint8Array.from(atob(external.content_base64), (letter) => letter.charCodeAt(0))
    if (currentPlatform() === 'tauri') {
      const parsed = await documentsApi.parseWord(bytes, 'document.docx')
      return { state: external.state, content: parsed.content, hash: external.hash }
    }
    return { state: external.state, html: await importDocx(bytes.buffer), hash: external.hash }
  }
  async function acknowledgeExternal(next: TiptapDocument, hash: string) {
    setContent(next)
    documentState.value = await (documentState.value?.expected_heads===undefined?documentsApi.acceptWord(scope,next,hash):documentsApi.acceptWord(scope,next,hash,documentState.value.expected_heads))
    announceDataChange('projects')
    status.value = 'Изменения Word импортированы'
  }
  async function link(path: string) {
    documentState.value = await documentsApi.link(scope, path)
    status.value = documentState.value.sync_state === 'synced' ? 'Файл Word связан' : 'Word отличается от WORTA. Выберите действие.'
  }
  async function createLinkedWord(path: string, snapshot: TiptapDocument) {
    await save(true, snapshot, false)
    const { invoke } = await import('@tauri-apps/api/core')
    documentState.value = await invoke<ProjectDocument>('create_and_bind_word', { command: { projectId: scope.projectId, stageId: scope.stageId ?? null, path } })
    status.value = documentState.value.sync_state === 'synced' ? 'Файл Word связан' : 'Word отличается от WORTA. Выберите действие.'
  }
  async function resolveExternal(choice: 'compare' | 'cloud' | 'import' | 'unlink') {
    if (choice === 'cloud' && saveTimer !== undefined) await save(false, undefined, false)
    if (choice === 'import') {
      window.clearTimeout(saveTimer)
      saveTimer = undefined
    }
    return enqueuePersistence(async () => {
      documentState.value = await documentsApi.resolveExternal(scope, choice)
      bindingWarning.value = false
      if (choice === 'import') { setContent(copyContent(documentState.value.content)); announceDataChange('projects') }
      status.value = choice === 'unlink' ? 'Файл Word не подключён на этом устройстве'
        : documentState.value.sync_state === 'external_proposal' ? 'Word отличается от WORTA. Выберите действие.'
        : documentState.value.sync_state === 'external_import_pending' ? 'Импорт Word ожидает подтверждения синхронизации'
        : 'Сохранено'
    })
  }
  async function downloadWordCopy() {
    const blob = await exportDocx(content.value); const url = URL.createObjectURL(blob); const anchor = document.createElement('a')
    anchor.href = url; anchor.download = 'nfprogress-conflict-copy.docx'; anchor.click(); URL.revokeObjectURL(url)
  }
  onMounted(async () => {
    const revisionAtStart = localRevision
    const loaded = await documentsApi.get(scope)
    // A slow initial read (including a migration-backed read) must not replace
    // text entered while it was in flight.  The local edit is already the
    // current source of truth and its autosave will persist it.
    if (revisionAtStart === localRevision) content.value = loaded.content
    documentState.value = loaded
    initialLoadComplete = true
  })
  onBeforeUnmount(() => {
    window.clearTimeout(saveTimer)
    window.clearInterval(watchTimer)
    if (savedRevision !== localRevision) void save().catch(() => { status.value = 'Не удалось сохранить' })
  })
  return { content, documentState, status, bindingWarning, hasUnsavedChanges, save, saveAndRecord, setContent, scheduleSave, link, createLinkedWord, resolveExternal, writeLinkedWord, checkExternal, acknowledgeExternal, downloadWordCopy }
}
