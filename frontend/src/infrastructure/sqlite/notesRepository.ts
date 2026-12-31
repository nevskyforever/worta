import { invoke } from '@tauri-apps/api/core'
import { diagnostics } from '@/diagnostics/service'
import { canonical } from '@/cloud/projectMetadataCodec'

import type { NotesRepository, QuickNotesRepository } from '@/core/repositories/notes'
import type {
  JsonObject,
  MindMapResponse,
  NoteOrderResponse,
  NotesResponse,
  NotesScope,
  ProjectNote,
  ProjectNotePatch,
  QuickNote,
  XMindImportResponse,
} from '@/types/notes'
import { normalizeMindMapData } from '@/core/mindmap/normalization'
import { announceLocalNoteWrite } from '@/services/localNoteWrites'

function nativeScope(scope: NotesScope): { projectId: string; stageId: string | null } {
  return { projectId: scope.projectId, stageId: scope.stageId ?? null }
}

// A cloud echo can advance revisions while the iframe still displays exactly
// the same map. Ignore only the revision vectors, never owner data or notes.
function sameRenderedMaps(before: JsonObject, after: JsonObject): boolean {
  const owners = Object.keys(before)
  if (!owners.length || owners.length !== Object.keys(after).length) return false
  const snapshot = (row: JsonObject) => {
    const { heads, stage_heads, metadata_heads, ...data } = row
    if (![heads, stage_heads, metadata_heads].every(v => Array.isArray(v) && v.every(id => typeof id === 'string'))
      || !['data', 'annotations', 'stage_id', 'status', 'combine_stage_mindmaps'].every(k => Object.hasOwn(row, k))) return null
    return canonical(data)
  }
  return owners.every(key => {
    const a = before[key], b = after[key]
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return false
    const rendered = snapshot(a)
    return rendered !== null && rendered === snapshot(b)
  })
}

export const sqliteQuickNotes: QuickNotesRepository = {
  list: () => diagnostics.observe('desktop_quick_notes', 'notes', 'load', invoke<QuickNote[]>('list_quick_notes')),
  save: note => diagnostics.observe('desktop_quick_notes', 'notes', 'save', invoke<void>('save_quick_note', { note })),
  remove: note => diagnostics.observe('desktop_quick_notes', 'notes', 'remove', invoke<void>('delete_quick_note', { noteId: note.id })),
  async move(note, target) {
    await diagnostics.observe('desktop_quick_notes', 'notes', 'update', invoke('move_quick_note', { noteId: note.id, ...nativeScope(target) }))
    announceLocalNoteWrite(target.projectId)
  },
}

export class SQLiteNotesRepository implements NotesRepository {
  async list(scope: NotesScope): Promise<NotesResponse> {
    return diagnostics.observe('desktop_notes', 'notes', 'load', invoke<NotesResponse>('list_notes', nativeScope(scope)))
  }

  async get(scope: NotesScope, noteId: string): Promise<ProjectNote> {
    const note = await diagnostics.observe('desktop_notes', 'notes', 'load', invoke<ProjectNote | null>('get_note', { ...nativeScope(scope), noteId }))
    if (!note) throw new Error('Заметка не найдена.')
    return note
  }

  async create(scope: NotesScope,contentFormat?:'html'|'plain'): Promise<ProjectNote> {
    const note = await diagnostics.observe('desktop_notes', 'notes', 'create',
      invoke<ProjectNote>('create_note', {...nativeScope(scope),...(contentFormat?{contentFormat}:{})}))
    announceLocalNoteWrite(scope.projectId)
    return note
  }

  async update(scope: NotesScope, noteId: string, patch: ProjectNotePatch): Promise<ProjectNote> {
    const note = await diagnostics.observe('desktop_notes', 'notes', 'update', invoke<ProjectNote>('update_note', { ...nativeScope(scope), noteId, patch }))
    announceLocalNoteWrite(scope.projectId)
    return note
  }

  async delete(scope: NotesScope, noteId: string): Promise<void> {
    await diagnostics.observe('desktop_notes', 'notes', 'remove', invoke('delete_note', { ...nativeScope(scope), noteId }))
    announceLocalNoteWrite(scope.projectId)
  }

  async reorder(scope: NotesScope, noteIds: string[]): Promise<NoteOrderResponse> {
    const result = await diagnostics.observe('desktop_notes', 'notes', 'reorder', invoke<NoteOrderResponse>('reorder_notes', { ...nativeScope(scope), noteIds }))
    announceLocalNoteWrite(scope.projectId)
    return result
  }

  mindMap(scope: NotesScope): Promise<MindMapResponse> {
    return diagnostics.observe('desktop_maps', 'maps', 'load', invoke<MindMapResponse>('load_map', nativeScope(scope)))
  }

  async saveMindMap(scope: NotesScope, data: JsonObject, expectedHeads?: JsonObject): Promise<MindMapResponse> {
    const normalized = normalizeMindMapData(data)
    if (!normalized) throw new Error('Редактор вернул повреждённые данные карты.')
    const stale = (reason: unknown) => (reason instanceof Error ? reason.message : reason) === 'map_combined_stale_heads'
    const save = (heads?: JsonObject) => diagnostics.observe('desktop_maps', 'maps', 'save', invoke<MindMapResponse>('save_map', {
      command: {
        ...nativeScope(scope),
        data: normalized,
        ...(heads ? { expectedHeads: heads } : {}),
      },
    }), error => !stale(error))
    const saved = await save(expectedHeads).catch(async error => {
      if (!stale(error)) throw error
      const id = diagnostics.record('maps', 'save', 'blocker', undefined, { conflicts: 1 }, 'warning')
      try {
        if (!expectedHeads) throw error
        const live = await this.mindMap(scope)
        if (live.read_only !== false || live.project_id !== scope.projectId || live.stage_id !== (scope.stageId ?? null)
          || !live.expected_heads || !sameRenderedMaps(expectedHeads, live.expected_heads)) throw error
        // Exactly one new compare-and-swap. A further concurrent change refuses the save.
        diagnostics.record('maps', 'save', 'retrying', id, { step: 1 })
        const result = await save(live.expected_heads)
        diagnostics.record('maps', 'save', 'recovered', id)
        return result
      } catch (reason) {
        if (stale(reason)) diagnostics.failure('maps', 'save', 'map_conflict_requires_resolution', id,
          { conflicts: 1 }, 'desktop_maps', reason)
        throw reason
      }
    })
    announceLocalNoteWrite(scope.projectId)
    return saved
  }

  async importXMind(scope: NotesScope, file: File): Promise<XMindImportResponse> {
    const bytes = Array.from(new Uint8Array(await file.arrayBuffer()))
    return invoke<XMindImportResponse>('import_xmind', {
      command: { ...nativeScope(scope), bytes },
    })
  }
}
