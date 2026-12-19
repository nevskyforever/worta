import { safeNoteTemplate } from '@/components/notes/noteHtml'
import type { SearchEntry, SearchNote, SearchScope } from './types'

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}

export function documentText(content: unknown): string {
  const parts: string[] = []
  function visit(node: unknown) {
    if (!record(node)) return
    if (node.type === 'text' && typeof node.text === 'string') parts.push(node.text)
    if (Array.isArray(node.content)) node.content.forEach(visit)
    // Keep words split across marks intact, but separate paragraphs and hard breaks.
    if (node.type !== 'text') parts.push('\n')
  }
  visit(content)
  return parts.join('').trim()
}

export function documentTitle(scope: SearchScope, title?: string | null): string {
  const name = scope.stageName ? `${scope.projectName}: ${scope.stageName}` : scope.projectName
  return title && ![name, scope.projectName, scope.stageName, 'Текст', 'Текст проекта', 'Текст этапа'].includes(title)
    ? `${name} · ${title}` : name
}

export function documentEntry(scope: SearchScope, doc: {id: string; title: string; content_json: unknown}): SearchEntry {
  return { ...scope, kind: 'document', documentId: doc.id, title: documentTitle(scope, doc.title),
    body: documentText(doc.content_json) }
}

function noteText(note: SearchNote): string {
  if (note.content_format !== 'html') return note.content
  const fragment = safeNoteTemplate(note.content).content
  for (const block of fragment.querySelectorAll('p,br,hr,li,div,blockquote,pre,h1,h2,h3,h4,h5,h6')) {
    block.after('\n')
  }
  return fragment.textContent ?? ''
}

export function noteEntry(scope: SearchScope, note: SearchNote): SearchEntry {
  return {
    ...scope, kind: 'note', noteId: note.id,
    title: note.title.trim() || note.display_title || '',
    body: [noteText(note), ...note.checklist.map(item => item.text)].join('\n').trim(),
    tags: [...note.tags, ...note.system_tags ?? []],
  }
}

export function mapEntries(scope: SearchScope, data: unknown, annotations: SearchNote[], name?: string): SearchEntry[] {
  const cards = annotations.map(note => noteEntry(scope, note))
  if (!record(data)) return cards
  const linked = new Map(annotations.map((note, i) => [note.source_node_id, cards[i]]))
  const seen = new Set<string>()
  const title = name || scope.stageName || scope.projectName
  const entries: SearchEntry[] = [...cards]
  if (!record(data.nodeData) || data.nodeData.topic !== title) {
    entries.push({ ...scope, kind: 'map', title })
  }

  function visit(node: unknown) {
    if (!record(node) || typeof node.id !== 'string' || seen.has(node.id)) return
    // A linked note may occur in both freeNodes and nfprogressFloatingItems.
    seen.add(node.id)
    const card = linked.get(node.id)
    const label = node.topic ?? node.text
    if (card || typeof label === 'string') {
      entries.push({
        ...scope, kind: 'map', nodeId: node.id,
        title: card?.title || (typeof label === 'string' ? label : ''),
        body: card?.body, tags: card?.tags,
      })
    }
    if (Array.isArray(node.children)) node.children.forEach(visit)
  }
  visit(data.nodeData)
  if (Array.isArray(data.freeNodes)) data.freeNodes.forEach(visit)
  if (Array.isArray(data.nfprogressFloatingItems)) data.nfprogressFloatingItems.forEach(visit)
  return entries
}
