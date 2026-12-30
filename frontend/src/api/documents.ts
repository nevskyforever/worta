import { afterProjectWrite, announceLocalNoteWrite, announceProgressWrite } from '@/services/localNoteWrites'
import { diagnostics } from '@/diagnostics/service'
import { observeFailure } from '@/diagnostics/reports'
import { apiRequest } from './client'
import { currentPlatform } from '@/platform/runtime'
import type { DocumentProgressResult, DocumentRepository, DocumentScope, ProjectDocument, TiptapDocument } from '@/types/documents'

function path(scope: DocumentScope, suffix = ''): string {
  const query = scope.stageId ? `?${new URLSearchParams({ stage_id: scope.stageId })}` : ''
  return `/api/documents/${encodeURIComponent(scope.projectId)}${suffix}${query}`
}

async function nativeInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  if (['parse_word_document', 'bind_document_file'].includes(command)) return diagnostics.run('documents', 'load', () => invoke<T>(command, args))
  if (command === 'get_document' || command === 'list_documents') {
    return observeFailure('desktop_editor', 'documents', 'load', invoke<T>(command, args))
  }
  // The editor reports save/progress failures only after its CAS retry is exhausted.
  if (command !== 'save_document' && command !== 'record_document_progress') {
    return observeFailure('desktop_word', 'documents', 'documents_sync', invoke<T>(command, args))
  }
  return invoke<T>(command, args)
}

function nativeScope(scope: DocumentScope): Record<string, unknown> {
  return { projectId: scope.projectId, stageId: scope.stageId ?? null }
}

export const documentsApi: DocumentRepository = {
  list: () => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument[]>('list_documents')
    : apiRequest<ProjectDocument[]>('/api/documents/list'),
  get: (scope: DocumentScope) => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument>('get_document', { scope: nativeScope(scope) })
    : apiRequest<ProjectDocument>(path(scope)),
  save: (scope: DocumentScope, content: TiptapDocument, expectedHeads?: unknown) => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument>('save_document', { command: { ...nativeScope(scope), content, ...(expectedHeads===undefined?{}:{expectedHeads}) } }).then(afterProjectWrite(scope.projectId))
    : apiRequest<ProjectDocument>(path(scope), { method: 'PUT', body: { content } }),
  resolveExternal: (scope, choice) => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument>('resolve_external_binding', { command: { ...nativeScope(scope), choice } }).then(document => {
      if (choice === 'import') announceLocalNoteWrite(scope.projectId)
      return document
    })
    : Promise.reject(new Error('Связь с локальным Word-файлом доступна только в desktop-приложении.')),
  pollBinding: (scope) => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument>('poll_external_binding', { scope: nativeScope(scope) })
    : Promise.reject(new Error('Связь с локальным Word-файлом доступна только в desktop-приложении.')),
  link: (scope: DocumentScope, filePath: string) => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument>('bind_document_file', { command: { ...nativeScope(scope), path: filePath } })
    : apiRequest<ProjectDocument>(path(scope, '/link'), { method: 'PUT', body: { path: filePath } }),
  writeDocx: (scope: DocumentScope, contentBase64: string) => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument>('write_document_word', { command: { ...nativeScope(scope), contentBase64 } })
    : apiRequest<ProjectDocument>(path(scope, '/docx'), { method: 'PUT', body: { content_base64: contentBase64 } }),
  writeDocxContent: (scope: DocumentScope, content: TiptapDocument) => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument>('write_document_word_content', { ...nativeScope(scope), content })
    : Promise.reject(new Error('Нативная запись DOCX доступна только в desktop-приложении.')),
  parseWord: (bytes: Uint8Array, filename: string) => currentPlatform() === 'tauri'
    ? nativeInvoke<{ content: TiptapDocument; symbols: number; hash: string }>('parse_word_document', { command: { bytes: Array.from(bytes), filename } })
    : Promise.reject(new Error('Нативный разбор DOCX доступен только в desktop-приложении.')),
  external: (scope: DocumentScope) => currentPlatform() === 'tauri'
    ? nativeInvoke<{ state: string; content_base64?: string; hash?: string }>('read_document_external', { scope: nativeScope(scope) })
    : apiRequest<{ state: string; content_base64?: string; hash?: string }>(path(scope, '/external')),
  acceptWord: (scope: DocumentScope, content: TiptapDocument, sourceHash: string, expectedHeads?: unknown) => currentPlatform() === 'tauri'
    ? nativeInvoke<ProjectDocument>('accept_document_external', { command: { ...nativeScope(scope), content, sourceHash, ...(expectedHeads===undefined?{}:{expectedHeads}) } }).then(afterProjectWrite(scope.projectId))
    : apiRequest<ProjectDocument>(path(scope, '/accept-word'), { method: 'PUT', body: { content, source_hash: sourceHash } }),
  recordProgress: (scope: DocumentScope, content?: TiptapDocument, expectedHeads?: unknown) => currentPlatform() === 'tauri'
    ? nativeInvoke<DocumentProgressResult>('record_document_progress', { command: { ...nativeScope(scope), ...(content ? { content } : {}), ...(expectedHeads===undefined?{}:{expectedHeads}) } }).then(async result => {
      // Saving a new document can leave the symbol count unchanged.
      if (result.changed) await announceProgressWrite(!result.progress?.game)
      else if (content) announceLocalNoteWrite(scope.projectId)
      return result
    })
    : apiRequest<DocumentProgressResult>(path(scope, '/progress'), {
      method: 'POST',
      ...(content ? { body: { content } } : {}),
    }),
}
