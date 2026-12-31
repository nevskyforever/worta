import { computed, ref, type Ref } from 'vue'

import { getNotesRepository } from '@/infrastructure/notes/notesRepository'
import { apiErrorMessage } from '@/api/client'
import type {
  JsonObject,
  MindMapResponse,
  NotesScope,
  ProjectNote,
  ProjectNotePatch,
  XMindImportResponse,
} from '@/types/notes'

function sortedNotes(notes: ProjectNote[]): ProjectNote[] {
  return [...notes].sort((left, right) => {
    if (left.archived !== right.archived) return Number(left.archived) - Number(right.archived)
    if (left.pinned !== right.pinned) return Number(right.pinned) - Number(left.pinned)
    if (left.sort_order !== right.sort_order) return left.sort_order - right.sort_order
    return left.created_at.localeCompare(right.created_at)
  })
}

export function useProjectNotes(projectId: Ref<string>, stageId: Ref<string | null>) {
  const notes = ref<ProjectNote[]>([])
  const mindMap = ref<MindMapResponse | null>(null)
  const readOnly = ref(false)
  const loading = ref(false)
  const mutating = ref(false)
  const error = ref<string | null>(null)
  let loadSequence = 0
  const repository = getNotesRepository()

  const scope = computed<NotesScope>(() => ({
    projectId: projectId.value,
    stageId: stageId.value,
  }))

  function replaceNote(note: ProjectNote): void {
    const next = notes.value.filter(({ id }) => id !== note.id)
    next.push(note)
    notes.value = sortedNotes(next)
  }

  async function load(): Promise<void> {
    const sequence = ++loadSequence
    // The same page can be reused for a different stage. A failed read must
    // never expose the previous owner's cards or mount its map for this stage.
    notes.value = []
    mindMap.value = null
    readOnly.value = true
    mutating.value = false
    error.value = null
    loading.value = !!projectId.value
    if (!projectId.value) return
    try {
      const [notePayload, mapPayload] = await Promise.all([
        repository.list(scope.value),
        repository.mindMap(scope.value),
      ])
      if (sequence !== loadSequence) return
      // Native map loading reconciles map-linked Notes in the same SQLite
      // boundary. Prefer that post-reconciliation projection when available;
      // the Web adapter may omit it and continues to use the Notes response.
      notes.value = mapPayload.notes ?? notePayload.notes
      readOnly.value = notePayload.read_only
      mindMap.value = mapPayload
    } catch (reason) {
      if (sequence === loadSequence) error.value = apiErrorMessage(reason)
    } finally {
      if (sequence === loadSequence) loading.value = false
    }
  }

  async function mutate<T>(write: (owner: NotesScope) => Promise<T>, apply: (result: T) => void): Promise<T | null> {
    const sequence = loadSequence
    mutating.value = true
    error.value = null
    try {
      const result = await write(scope.value)
      if (sequence !== loadSequence) return null
      apply(result)
      return result
    } catch (reason) {
      if (sequence === loadSequence) error.value = apiErrorMessage(reason)
      return null
    } finally {
      if (sequence === loadSequence) mutating.value = false
    }
  }

  function createNote(): Promise<ProjectNote | null> {
    return mutate(owner => repository.create(owner), replaceNote)
  }

  function updateNote(noteId: string, patch: ProjectNotePatch): Promise<ProjectNote | null> {
    return mutate(owner => repository.update(owner, noteId, patch), replaceNote)
  }

  async function deleteNote(noteId: string): Promise<boolean> {
    const result = await mutate(owner => repository.delete(owner, noteId), () => {
      notes.value = notes.value.filter(({ id }) => id !== noteId)
    })
    return result !== null
  }

  async function reorderNotes(noteIds: string[]): Promise<boolean> {
    const result = await mutate(owner => repository.reorder(owner, noteIds), response => {
      notes.value = response.notes
    })
    return result !== null
  }

  async function saveMindMap(
    data: JsonObject,
    requestedScope: NotesScope = scope.value,
    expectedHeads?: JsonObject,
  ): Promise<MindMapResponse> {
    const sequence = loadSequence
    const expected=expectedHeads
    const result = expected?await repository.saveMindMap(requestedScope, data, expected):await repository.saveMindMap(requestedScope, data)
    const stillCurrent =
      projectId.value === requestedScope.projectId &&
      stageId.value === (requestedScope.stageId ?? null)
    if (sequence === loadSequence && stillCurrent) {
      mindMap.value = result
      if (result.notes) notes.value = result.notes
    }
    return result
  }

  async function refreshMindMap(): Promise<MindMapResponse | null> {
    const sequence = loadSequence
    error.value = null
    try {
      const result = await repository.mindMap(scope.value)
      if (sequence !== loadSequence) return null
      mindMap.value = result
      return result
    } catch (reason) {
      if (sequence === loadSequence) error.value = apiErrorMessage(reason)
      return null
    }
  }

  async function importXMind(
    file: File,
    requestedScope: NotesScope = scope.value,
  ): Promise<XMindImportResponse> {
    return repository.importXMind(requestedScope, file)
  }

  function invalidate(): void {
    loadSequence += 1
  }

  return {
    notes,
    mindMap,
    readOnly,
    loading,
    mutating,
    error,
    scope,
    load,
    createNote,
    updateNote,
    deleteNote,
    reorderNotes,
    saveMindMap,
    refreshMindMap,
    importXMind,
    invalidate,
  }
}
