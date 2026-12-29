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

export interface QuickNotesRepository {
  list(): Promise<QuickNote[]>
  save(note: QuickNote): Promise<void>
  remove(note: QuickNote): Promise<void>
  move(note: QuickNote, target: NotesScope): Promise<void>
}

export class QuickNotesFullError extends Error {}
export class QuickNoteCleanupError extends Error {}

export interface NotesRepository {
  list(scope: NotesScope): Promise<NotesResponse>
  get(scope: NotesScope, noteId: string): Promise<ProjectNote>
  create(scope: NotesScope,contentFormat?:'html'|'plain'): Promise<ProjectNote>
  update(scope: NotesScope, noteId: string, patch: ProjectNotePatch): Promise<ProjectNote>
  delete(scope: NotesScope, noteId: string): Promise<void>
  reorder(scope: NotesScope, noteIds: string[]): Promise<NoteOrderResponse>
  mindMap(scope: NotesScope): Promise<MindMapResponse>
  saveMindMap(scope: NotesScope, data: JsonObject, expectedHeads?: JsonObject): Promise<MindMapResponse>
  importXMind(scope: NotesScope, file: File): Promise<XMindImportResponse>
}
