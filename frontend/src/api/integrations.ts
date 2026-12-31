import { apiRequest } from './client'
import { diagnostics } from '@/diagnostics/service'
import { currentPlatform } from '@/platform/runtime'
import { announceProgressWrite } from '@/services/localNoteWrites'
import type {
  ScrivenerItem,
  ProjectSyncs,
  SyncBatchResult,
  SyncConfigure,
  SyncRunResult,
  SyncSummary,
  WordCountResult,
  WordImportResult,
} from '@/types/integrations'

function projectPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}`
}

function projectSyncPath(projectId: string): string {
  return `${projectPath(projectId)}/sync`
}

function stageQuery(stageId?: string | null): string {
  if (!stageId) return ''
  return `?${new URLSearchParams({ stage_id: stageId }).toString()}`
}

async function nativeInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(command, args)
}

// These file commands reject with strings for invalid, unavailable or changed inputs.
// Only known technical codes and unexpected JS exceptions are useful for diagnosis.
function observeFileOperation<T>(location: 'desktop_sync' | 'desktop_word', operation: 'progress_writer' | 'documents_sync' | 'load' | 'project_import', work: Promise<T>): Promise<T> {
  return diagnostics.observe(location, 'documents', operation, work, error =>
    error === 'sync_failed' || error === 'Database' || error === 'InvalidState' || error === 'storage_failed'
    || (error instanceof Error && !(error instanceof DOMException)))
}

async function afterProgressWrite<T extends SyncRunResult | WordImportResult>(result: T): Promise<T> {
  if (result.changed) await announceProgressWrite(!result.progress?.game)
  return result
}

async function afterProgressBatch(result: SyncBatchResult): Promise<SyncBatchResult> {
  const changed = result.items.filter(item => item.ok && item.changed)
  if (changed.length) await announceProgressWrite(changed.some(item => !item.progress?.game))
  return result
}

export const integrationsApi = {
  getSync(projectId: string, stageId?: string | null): Promise<SyncSummary> {
    if (currentPlatform() === 'tauri') {
      return observeFileOperation('desktop_sync', 'load',
        nativeInvoke<SyncSummary>('get_document_sync', { command: { projectId, stageId: stageId ?? null } }))
    }
    return apiRequest<SyncSummary>(`${projectSyncPath(projectId)}${stageQuery(stageId)}`)
  },

  getProjectSyncs(projectId: string): Promise<ProjectSyncs> {
    if (currentPlatform() === 'tauri') {
      return observeFileOperation('desktop_sync', 'load', nativeInvoke<ProjectSyncs>('get_project_document_syncs', { projectId }))
    }
    return apiRequest<ProjectSyncs>(`${projectSyncPath(projectId)}/all`)
  },

  configureSync(projectId: string, payload: SyncConfigure): Promise<SyncSummary> {
    if (currentPlatform() === 'tauri') {
      return observeFileOperation('desktop_sync', 'documents_sync', nativeInvoke<SyncSummary>('configure_document_sync', { command: {
        projectId,
        stageId: payload.stage_id ?? null,
        type: payload.type,
        path: payload.path,
        itemId: payload.item_id ?? null,
      } }))
    }
    return apiRequest<SyncSummary>(projectSyncPath(projectId), {
      method: 'PUT',
      body: payload,
    })
  },

  removeSync(projectId: string, stageId?: string | null): Promise<SyncSummary> {
    if (currentPlatform() === 'tauri') {
      return observeFileOperation('desktop_sync', 'documents_sync',
        nativeInvoke<SyncSummary>('remove_document_sync', { command: { projectId, stageId: stageId ?? null } }))
    }
    return apiRequest<SyncSummary>(`${projectSyncPath(projectId)}${stageQuery(stageId)}`, {
      method: 'DELETE',
    })
  },

  confirmSync(projectId: string, stageId?: string | null): Promise<SyncRunResult> {
    if (currentPlatform() !== 'tauri') return Promise.reject(new Error('Доступно только в desktop-приложении.'))
    return observeFileOperation('desktop_sync', 'progress_writer',
      nativeInvoke<SyncRunResult>('confirm_external_progress', { projectId, stageId: stageId ?? null }).then(afterProgressWrite))
  },
  runSync(projectId: string, stageId?: string | null): Promise<SyncRunResult> {
    if (currentPlatform() === 'tauri') {
      return observeFileOperation('desktop_sync', 'documents_sync',
        nativeInvoke<SyncRunResult>('refresh_external_progress', { projectId, stageId: stageId ?? null }).then(afterProgressWrite))
    }
    return apiRequest<SyncRunResult>(
      `${projectSyncPath(projectId)}/run${stageQuery(stageId)}`,
      { method: 'POST' },
    )
  },

  runProjectSyncs(projectId: string): Promise<SyncBatchResult> {
    if (currentPlatform() === 'tauri') {
      // The batch rejects on database/worker failure only. Individual file errors are resolved items.
      return diagnostics.observe('desktop_word', 'documents', 'documents_sync',
        nativeInvoke<SyncBatchResult>('run_project_document_syncs', { projectId }).then(afterProgressBatch))
    }
    return apiRequest<SyncBatchResult>(`${projectSyncPath(projectId)}/run-all`, {
      method: 'POST',
    })
  },

  runAllSync(): Promise<SyncBatchResult> {
    if (currentPlatform() === 'tauri') {
      return nativeInvoke<SyncBatchResult>('run_all_document_sync').then(afterProgressBatch)
    }
    return apiRequest<SyncBatchResult>('/api/integrations/sync/run-all', {
      method: 'POST',
    })
  },

  inspectScrivener(path: string): Promise<ScrivenerItem[]> {
    if (currentPlatform() === 'tauri') {
      return observeFileOperation('desktop_sync', 'load', nativeInvoke<ScrivenerItem[]>('inspect_scrivener', { command: { path } }))
    }
    const params = new URLSearchParams({ path })
    return apiRequest<ScrivenerItem[]>(`/api/integrations/scrivener/items?${params.toString()}`)
  },

  countWord(file: File): Promise<WordCountResult> {
    if (currentPlatform() === 'tauri') {
      const count = file.arrayBuffer().then((buffer) => nativeInvoke<number>('count_word_document', { command: {
        bytes: Array.from(new Uint8Array(buffer)),
        filename: file.name,
      } }).then((symbols) => ({ symbols })))
      return observeFileOperation('desktop_word', 'load', count)
    }
    const body = new FormData()
    body.set('file', file, file.name)
    return apiRequest<WordCountResult>('/api/integrations/word/count', {
      method: 'POST',
      rawBody: body,
    })
  },

  importWord(
    projectId: string,
    file: File,
    stageId?: string | null,
  ): Promise<WordImportResult> {
    if (currentPlatform() === 'tauri') {
      const imported = file.arrayBuffer().then((buffer) => nativeInvoke<WordImportResult>('import_word_document', { command: {
        projectId,
        stageId: stageId ?? null,
        bytes: Array.from(new Uint8Array(buffer)),
        filename: file.name,
      } })).then(afterProgressWrite)
      return observeFileOperation('desktop_word', 'project_import', imported)
    }
    const body = new FormData()
    body.set('file', file, file.name)
    return apiRequest<WordImportResult>(
      `${projectPath(projectId)}/imports/word${stageQuery(stageId)}`,
      { method: 'POST', rawBody: body },
    )
  },
}
