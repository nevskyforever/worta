export type SearchKind = 'project' | 'stage' | 'document' | 'note' | 'map'

export interface SearchScope {
  projectId: string
  projectName: string
  stageId?: string | null
  stageName?: string | null
}

export interface SearchTarget {
  kind: SearchKind
  projectId: string
  stageId?: string | null
  documentId?: string | null
  noteId?: string | null
  nodeId?: string | null
  title: string
  matchedText?: string
  /** UTF-16 offset in the document after trimming and collapsing whitespace. */
  matchedOffset?: number
}

export interface SearchEntry extends SearchScope, SearchTarget {
  body?: string
  tags?: string[]
}

export interface SearchSnapshot {
  entries: SearchEntry[]
  partial?: boolean
}

export type SearchLoader = (signal: AbortSignal, retry?: boolean) => Promise<SearchSnapshot>

export interface SearchNote {
  id: string
  title: string
  display_title?: string
  tags: string[]
  system_tags?: string[]
  content: string
  content_format: string
  checklist: { text: string }[]
  source_node_id?: string | null
}
