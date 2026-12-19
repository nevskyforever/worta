import type { SearchEntry, SearchKind, SearchTarget } from './types'

export interface SearchQuery {
  text: string
  kind: SearchKind | null
  limit: number
}

export type Excerpt = [before: string, match: string, after: string]
export interface SearchHit {
  target: SearchTarget
  context: string
  heading: Excerpt
  snippet?: Excerpt
}
export interface SearchResults {
  hits: SearchHit[]
  total: number
}

function clean(text: string) {
  return text.replace(/\s+/gu, ' ').trim()
}

function fold(text: string) {
  // Keep the offsets into the original for highlighting, including dotted I.
  return text.replaceAll('İ', 'I').toLowerCase().replaceAll('ё', 'е')
}

function excerpt(value: string, offset: number, length: number): Excerpt {
  const start = Math.max(0, offset - 54)
  const end = Math.min(value.length, Math.max(start + 118, offset + length + 32))
  return [
    (start ? '…' : '') + value.slice(start, offset),
    value.slice(offset, offset + length),
    value.slice(offset + length, end) + (end < value.length ? '…' : ''),
  ]
}

function prepare({ projectName, stageName, body = '', tags = [], ...target }: SearchEntry) {
  const title = clean(target.title)
  const text = clean(body)
  const labels = tags.map(tag => '#' + tag.replace(/^#/, '')).join(' ')
  const context = target.kind === 'project' || target.kind === 'document' ? ''
    : !stageName || target.kind === 'stage' ? projectName : projectName + ' › ' + stageName
  return { target, context, title, text, labels, name: fold(title), content: fold(text), tags: fold(labels) }
}

// Each row yields at most one hit. Rank in a single pass and only format visible rows.
export function createSearchIndex(entries: SearchEntry[]) {
  const rows = entries.map(prepare)
  return ({ text, kind, limit }: SearchQuery): SearchResults => {
    const needle = fold(clean(text))
    if (!needle) return { hits: [], total: 0 }
    const buckets: Array<Array<{ row: ReturnType<typeof prepare>; offset: number }>> = [[], [], [], [], []]
    let total = 0
    for (const row of rows) {
      if (kind && row.target.kind !== kind) continue
      let offset = row.name.indexOf(needle)
      let rank = offset > 0 ? 2 : row.name.length === needle.length ? 0 : 1
      if (offset < 0) {
        rank = 3
        offset = row.tags.indexOf(needle)
      }
      if (offset < 0) {
        rank = 4
        offset = row.content.indexOf(needle)
      }
      if (offset < 0) continue
      total++
      const bucket = buckets[rank]!
      if (bucket.length < limit) bucket.push({ row, offset })
    }

    const hits: SearchHit[] = []
    for (const [rank, bucket] of buckets.entries()) {
      for (const { row, offset } of bucket) {
        if (hits.length >= limit) break
        const heading = rank < 3 ? excerpt(row.title, offset, needle.length) : excerpt(row.title, 0, 0)
        const snippet = rank >= 3 ? excerpt(rank === 3 ? row.labels : row.text, offset, needle.length) : undefined
        const target = row.target.kind === 'document' && snippet ? { ...row.target, matchedText: snippet[1] } : row.target
        hits.push({ target, context: row.context, heading, snippet })
      }
    }
    return { hits, total }
  }
}
