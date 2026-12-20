import { invoke } from '@tauri-apps/api/core'
import { documentTitle, mapEntries, noteEntry } from './materials'
import type { SearchEntry, SearchNote, SearchScope, SearchSnapshot } from './types'

interface DesktopOwner {
  scope: SearchScope
  map: unknown
  document: { id: string; title: string; body: string } | null
  notes: (SearchNote & { source_type: string })[]
}

export async function loadDesktopSearch(signal: AbortSignal): Promise<SearchSnapshot> {
  signal.throwIfAborted()
  const { owners, partial } = await invoke<{ owners: DesktopOwner[]; partial: boolean }>('load_search_snapshot')
  signal.throwIfAborted()

  const entries: SearchEntry[] = []
  let started = performance.now()
  for (const { scope, document, notes, map } of owners) {
    entries.push({
      ...scope, kind: scope.stageId ? 'stage' : 'project', title: scope.stageName ?? scope.projectName,
    })
    if (document) {
      entries.push({
        ...scope, kind: 'document', documentId: document.id,
        title: documentTitle(scope, document.title), body: document.body.trim(),
      })
    }

    const annotations: SearchNote[] = []
    for (const note of notes) {
      // Project lists use aggregate IDs. A stage is opened in its own list.
      const id = scope.stageId ? note.id : `project:${scope.projectId}:${note.id}`
      if (note.source_type === 'mindmap') {
        const firstLine = note.content.split('\n').find(line => line.trim())
        annotations.push({
          ...note, id, system_tags: ['карта'],
          display_title: note.title || Array.from(firstLine || 'Заметка карты').slice(0, 100).join(''),
        })
      } else {
        entries.push(noteEntry(scope, { ...note, id }))
      }
      // HTML note extraction uses inert DOM templates on the window thread.
      if (performance.now() - started > 10) {
        await new Promise(resolve => setTimeout(resolve, 0))
        signal.throwIfAborted()
        started = performance.now()
      }
    }
    for (const entry of mapEntries(scope, map, annotations)) entries.push(entry)
  }
  return { entries, partial }
}
