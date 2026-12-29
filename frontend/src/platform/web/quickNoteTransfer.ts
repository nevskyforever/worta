import type { NotesScope, QuickNote, QuickNoteTarget } from '@/types/notes'
import type { BrowserCloudAccountSession } from './cloudAccountSession'
import { BrowserCloudReadError, type BrowserCloudProjectRead } from './cloudRead'
import { readCloudWorkspaceProject } from './cloudWorkspaceReader'
import type { NativeLegacyNote } from './localAuthorityRecords'
import { mapCards } from './mapNotes'
import type { MaterialEdit } from './materialAuthor'

export function quickNoteTargets(read: BrowserCloudProjectRead): QuickNoteTarget | null {
  // A native calendar preview can include materials without authorizing edits.
  if (read.metadata.status === 'завершен' || (read.materials && !read.planHead)) return null
  const stages = (read.structure?.stages ?? []).flatMap(({ header, stage }) =>
    stage && stage.status !== 'завершен' ? [{ id: header.entity_id, name: stage.name }] : [])
  return { id: read.projectId, name: read.metadata.name, stages }
}

function changed(): never { throw new BrowserCloudReadError('server_changed') }

export async function transferQuickNote(session: BrowserCloudAccountSession, note: QuickNote,
  target: NotesScope, signal: AbortSignal): Promise<BrowserCloudProjectRead | undefined> {
  const { projectId, stageId = null } = target
  const { id, content } = note
  function checkSession() {
    signal.throwIfAborted()
    if (session.status !== 'unlocked') throw new BrowserCloudReadError('key_locked')
  }
  checkSession()
  if (!content.trim()) changed()
  const opened = await readCloudWorkspaceProject(session, projectId, signal)
  checkSession()
  const web = opened.kind === 'webProject' ? opened.metadata : undefined
  const view = opened.kind === 'project' ? opened.project : opened.metadata.materials
  const cursor = opened.kind === 'project' ? opened.project.cursor : opened.metadata.cursor
  if (!view) changed()
  if (opened.kind === 'webProject') {
    const destination = quickNoteTargets(opened.metadata)
    if (!opened.metadata.planHead || destination?.id !== projectId
      || (stageId !== null && !destination.stages.some(stage => stage.id === stageId))) changed()
  } else {
    const recovery = opened.project
    if (recovery.project.id !== projectId || recovery.project.status === 'завершен') changed()
    if (stageId !== null) {
      const stage = recovery.stages.find(row => row.id === stageId)?.portable
      if (!stage || stage.status === 'завершен') changed()
    }
  }

  // The target may have committed before the inbox deletion was acknowledged.
  // Only accept the original, authenticated creation of this exact note.
  function verify(notes: NativeLegacyNote[], read?: BrowserCloudProjectRead) {
    const saved = notes.find(row => row.id === id)
    if (!saved || saved.project_id !== projectId || saved.stage_id !== stageId
      || saved.revision !== 1 || saved.content_format !== 'plain' || saved.source_type !== 'project'
      || saved.title !== '' || saved.content !== content) changed()
    if (read && (read.projectId !== projectId || !read.materials?.heads.some(head =>
      head.entity_type === 'note' && head.entity_id === id && head.event_id === id))) changed()
  }
  if (view.notes.some(row => row.id === id)) {
    verify(view.notes, web)
    return web
  }
  if (!(await session.materialCapabilities(signal)).note) throw new BrowserCloudReadError('unsupported_history')
  checkSession()
  // Match the main note editor's project-wide ordering across stages and map cards.
  let last = -1
  for (const row of view.notes) last = Math.max(last, row.sort_order)
  for (const map of view.maps) {
    for (const card of mapCards(map)) {
      if (card.id === id) changed()
      last = Math.max(last, card.sort_order)
    }
  }
  const edit: MaterialEdit = {
    kind: 'note', projectId, stageId, cursor,
    eventId: id, noteId: id, create: true, createdAt: note.createdAt, editedAt: new Date().toISOString(),
    title: '', content, checklist: [], tags: [], pinned: false, color: 'default', archived: false, sortOrder: last + 1,
  }
  if (web) {
    const result = await session.saveWebMaterial(edit, signal, [], web)
    checkSession()
    if (!result.materials) changed()
    verify(result.materials.notes, result)
    return result
  }
  const result = await session.saveMaterial(edit, signal)
  checkSession()
  if (result.project.id !== projectId) changed()
  verify(result.notes)
}
