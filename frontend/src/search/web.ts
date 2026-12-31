import type { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import type { BrowserCloudProjectRead } from '@/platform/web/cloudRead'
import { mapCards } from '@/platform/web/mapNotes'
import { documentEntry, mapEntries, noteEntry } from './materials'
import type { SearchScope, SearchSnapshot } from './types'

type SearchSession = Pick<BrowserCloudAccountSession, 'status' | 'readRecoveryProject'>
  & Partial<Pick<BrowserCloudAccountSession, 'blockedGroups'>>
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
  const profile = session.blockedGroups?.join(',')
  function checkSession() {
    signal.throwIfAborted()
    if (session.status !== 'unlocked') throw new Error('key_locked')
    if (session.blockedGroups?.join(',') !== profile) throw new Error('unavailable')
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
  // Availability covers the whole account, including an older project
  // still open in memory at the same server cursor.
  const blocked = new Set(session.blockedGroups)
  for (const id of ids) for (const group of reads[id]?.blockedGroups ?? []) blocked.add(group)
  if (blocked.has('note') || blocked.has('map') || blocked.has('document')) snapshot.partial = true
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
    if (!recovered && read.kind === 'materials' && !read.materials && !blocked.size) {
      const value = await session.readRecoveryProject(projectId, signal).catch(() => null)
      checkSession()
      if (value?.project.id === projectId && value.cursor >= read.cursor) recovered = value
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
    if (!materials) {
      if (read.kind === 'materials') snapshot.partial = true
      continue
    }
    function ownerOf(item: { project_id: string; stage_id: string | null }) {
      const owner = item.project_id === projectId && owners.get(item.stage_id)
      if (!owner) snapshot.partial = true
      return owner
    }
    if (!blocked.has('document')) for (const doc of materials.documents) {
      if (performance.now() - started > 10) await pause()
      const owner = ownerOf(doc)
      if (owner && owner.app) snapshot.entries.push(documentEntry(owner.scope, doc))
    }
    if (!blocked.has('note')) for (const note of materials.notes) {
      if (performance.now() - started > 10) await pause()
      const owner = ownerOf(note)
      if (owner && note.source_type !== 'mindmap') snapshot.entries.push(noteEntry(owner.scope, note))
    }
    if (!blocked.has('map')) for (const map of materials.maps) {
      if (performance.now() - started > 10) await pause()
      const owner = ownerOf(map)
      if (!owner) continue
      const { scope } = owner
      for (const entry of mapEntries(scope, map.data, mapCards(map), scope.stageName ?? projectName))
        if (entry.kind !== 'note' || !blocked.has('note')) snapshot.entries.push(entry)
    }
  }
  return snapshot
}
