import { mapNoteTexts, validateMap } from '@/cloud/mapCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import type { ProjectNote, ProjectNotePatch } from '@/types/notes'
import type { BrowserProjectMap } from './mapApply'

type Annotation = Pick<ProjectNote, 'title'|'color'|'tags'|'checklist'|'pinned'|'archived'|'sort_order'|'created_at'|'metadata'> & { note_id: string }

// Same stable identity as Desktop mindmap::linked_note_id. Keep imported identities intact.
export async function mapAnnotationsForSave(data: unknown, prior: Record<string, unknown> = {}, createdAt = new Date().toISOString()) {
  const created_at = canonicalizeSyncTimestamp(createdAt)
  const entries = []
  for (const id of mapNoteTexts(data).keys()) {
    if (Object.hasOwn(prior, id)) {
      entries.push([id, prior[id]])
      continue
    }
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))
    const hex = Array.from(new Uint8Array(hash, 0, 14), b => b.toString(16).padStart(2, '0')).join('')
    entries.push([id, { note_id: 'mindmap-' + hex, title: '', tags: [], checklist: [], color: 'default',
      pinned: false, archived: false, sort_order: 0, metadata: {}, created_at }])
  }
  return JSON.parse(JSON.stringify(Object.fromEntries(entries))) as Record<string, unknown>
}

export function mapCards(map: BrowserProjectMap): ProjectNote[] {
  if (!Object.keys(map.annotations).length) return []
  const texts = validateMap(map.data, map.annotations)
  const { project_id, stage_id } = map
  return Array.from(texts, ([node, content]) => {
    const { note_id, ...fields } = map.annotations[node] as Annotation
    return { ...fields, id: note_id, project_id, stage_id, content, content_format: 'plain',
      display_title: fields.title || Array.from(content.split('\n').find(line => line.trim()) || 'Заметка карты').slice(0, 100).join(''),
      system_tags: ['карта'], source_type: 'mindmap', source_map_id: (map.data.nodeData as {id:string}).id,
      source_node_id: node, updated_at: map.updated_at ?? fields.created_at, revision: map.revision ?? 1,
      owner_type: stage_id ? 'stage' : 'project', owner_id: stage_id ?? project_id, owner_order: fields.sort_order,
      stage_name: null, read_only: true }
  })
}

type Node = { id: string; topic: string; children: Node[] }
export function patchMapNote(map: BrowserProjectMap, node: string, patch: ProjectNotePatch, options: {remove?: boolean; order?: number}) {
  const { data, annotations } = JSON.parse(JSON.stringify({data: map.data, annotations: map.annotations})) as BrowserProjectMap
  if (!Object.hasOwn(annotations, node)) throw new Error('map_note_link_invalid')
  const annotation = annotations[node] as Annotation
  const removed = new Set<string>()
  const removedChild = new Map<string, number>()
  function visit(nodes: Node[], deleting = false): Node[] {
    return nodes.filter(item => {
      const drop = deleting || !!options.remove && item.id === node
      if (drop) removed.add(item.id)
      else if (item.id === node && patch.content != null) item.topic = patch.content
      if (options.remove && !drop) {
        const index = item.children.findIndex(child => child.id === node)
        if (index >= 0) removedChild.set(item.id, index)
      }
      item.children = visit(item.children, drop)
      return !drop
    })
  }
  if (data.freeNodes) data.freeNodes = visit(data.freeNodes as Node[])
  if (options.remove) removed.add(node)
  if (data.nfprogressFloatingItems) {
    data.nfprogressFloatingItems = (data.nfprogressFloatingItems as {id:string; text:string; parentId?:string}[]).filter(item => {
      if (item.id === node && patch.content != null) item.text = patch.content
      if (item.parentId && removed.has(item.parentId)) delete item.parentId
      return !removed.has(item.id)
    })
  }
  if (options.remove) {
    for (const id of removed) delete annotations[id]
    if (data.summaries) {
      data.summaries = (data.summaries as {parent:string; start:number; end:number; nfprogressFreeSelf?:boolean}[]).filter(summary => {
        if (removed.has(summary.parent)) return false
        const index = removedChild.get(summary.parent)
        if (index === undefined || summary.nfprogressFreeSelf) return true
        if (index < summary.start) summary.start--
        if (index <= summary.end) summary.end--
        return summary.start <= summary.end
      })
    }
    for (const key of ['arrows','nfprogressFloatingLinks']) {
      if (data[key]) data[key] = (data[key] as Record<string,string>[]).filter(link =>
        ![link.from,link.to,link.parent].some(id => id && removed.has(id)))
    }
  } else {
    for (const key of ['title','color','tags','checklist','pinned','archived'] as const) {
      if (patch[key] != null) Object.assign(annotation, { [key]: JSON.parse(JSON.stringify(patch[key])) })
    }
    annotation.sort_order = options.order ?? annotation.sort_order
  }
  return { data, annotations }
}
