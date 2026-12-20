import type { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import type { BrowserCloudProjectRead } from '@/platform/web/cloudRead'
import { mapCards } from '@/platform/web/mapNotes'
import { documentEntry, mapEntries, noteEntry } from './materials'
import type { SearchScope, SearchSnapshot } from './types'

type SearchSession = Pick<BrowserCloudAccountSession, 'status' | 'readRecoveryProject'>
type Recovery = Awaited<ReturnType<SearchSession['readRecoveryProject']>>
export type SearchRecovery = Pick<Recovery, 'cursor' | 'project' | 'stages' | 'documents' | 'notes' | 'maps'>

// Use the current unlocked catalog only. No query or search index leaves this tab.
export async function loadWebSearch(
  ids: readonly string[],
  reads: Readonly<Record<string, BrowserCloudProjectRead | null>>,
  session: SearchSession,
  signal: AbortSignal,
  openProject?: SearchRecovery | null,
): Promise<SearchSnapshot> {
  function checkSession() {
    signal.throwIfAborted()
    if (session.status !== 'unlocked') throw new Error('key_locked')
  }
  checkSession()
  // Extracting visible text (especially from HTML notes) uses the main thread.
  // Let typing and cancellation run between batches before handing off to the worker.
  let started = performance.now()
  async function pause() {
    await new Promise(resolve => setTimeout(resolve, 0))
    checkSession()
    started = performance.now()
  }
  const snapshot: SearchSnapshot = { entries: [] }
  for (const projectId of ids) {
    const read = reads[projectId]
    if (read?.projectId !== projectId) {
      snapshot.partial = true
      continue
    }

    // The open Desktop-origin project can already contain newer confirmed
    // edits, including its first material, before its catalog tile refreshes.
    let recovered = openProject?.project.id === projectId && openProject.cursor >= read.cursor
      ? openProject : undefined
    // Some Desktop histories expose only a document list to the catalog.
    // Use the workspace's verified read-only recovery for those projects,
    // one at a time to avoid concurrent account replays.
    if (!recovered && read.kind === 'materials' && !read.materials) {
      const value = await session.readRecoveryProject(projectId, signal).catch(() => null)
      checkSession()
      if (value?.project.id === projectId && value.cursor >= read.cursor) recovered = value
      else snapshot.partial = true
    }
    const root = recovered?.project
    const projectName = root?.name ?? read.metadata.name
    const project = { projectId, projectName }
    snapshot.entries.push({ ...project, kind: 'project', title: projectName })
    const owners = new Map<string | null, { scope: SearchScope; app: boolean }>()
    // The workspace projects online settings onto the root, while a native
    // recovery keeps them in payload (same precedence as projectDetail).
    const settings = !root ? read.metadata : 'work_method' in root ? root : root.payload
    owners.set(null, { scope: project, app: settings.work_method === 'app' })
    const stages = recovered?.stages ?? (read.structure?.stages ?? []).flatMap(({ header, stage }) =>
      stage ? [{ id: header.entity_id, name: stage.name, portable: stage }] : [])
    for (const stage of stages) {
      const scope = { ...project, stageId: stage.id, stageName: stage.name }
      owners.set(stage.id, { scope, app: stage.portable?.work_method === 'app' })
      snapshot.entries.push({ ...scope, kind: 'stage', title: stage.name })
    }

    const materials = recovered ?? read.materials
    if (!materials) continue
    function ownerOf(item: { project_id: string; stage_id: string | null }) {
      const owner = item.project_id === projectId && owners.get(item.stage_id)
      if (!owner) snapshot.partial = true
      return owner
    }
    for (const doc of materials.documents) {
      if (performance.now() - started > 10) await pause()
      const owner = ownerOf(doc)
      if (owner && owner.app) snapshot.entries.push(documentEntry(owner.scope, doc))
    }
    for (const note of materials.notes) {
      if (performance.now() - started > 10) await pause()
      const owner = ownerOf(note)
      if (owner && note.source_type !== 'mindmap') snapshot.entries.push(noteEntry(owner.scope, note))
    }
    for (const map of materials.maps) {
      if (performance.now() - started > 10) await pause()
      const owner = ownerOf(map)
      if (!owner) continue
      const { scope } = owner
      for (const entry of mapEntries(scope, map.data, mapCards(map), scope.stageName ?? projectName))
        snapshot.entries.push(entry)
    }
  }
  return snapshot
}
