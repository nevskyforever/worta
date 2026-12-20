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
  occurrence?: { number: number; total: number }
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

type Row = ReturnType<typeof prepare>
type MatchGroup = { row: Row; field: 'title' | 'tags' | 'body'; offset: number; count: number }

// Keep one position and a count per document, even for very common queries.
// Subsequent pages can reuse the counts without rescanning the whole library.
function findMatches(rows: Row[], needle: string, kind: SearchKind | null) {
  const exact: MatchGroup[] = [], prefixes: MatchGroup[] = [], titles: MatchGroup[] = []
  const tags: MatchGroup[] = [], bodies: MatchGroup[] = []
  let total = 0
  for (const row of rows) {
    if (kind && row.target.kind !== kind) continue
    const document = row.target.kind === 'document'
    const title = row.name.indexOf(needle)
    if (title >= 0) {
      const bucket = title > 0 ? titles : row.name.length === needle.length ? exact : prefixes
      bucket.push({ row, field: 'title', offset: title, count: 1 })
      total++
      if (!document) continue
    }
    const tag = row.tags.indexOf(needle)
    if (tag >= 0) {
      tags.push({ row, field: 'tags', offset: tag, count: 1 })
      total++
      if (!document) continue
    }

    const offset = row.content.indexOf(needle)
    if (offset < 0) continue
    let count = 1
    if (document) {
      // Advance by one so that overlapping occurrences are selectable too.
      let next = row.content.indexOf(needle, offset + 1)
      while (next >= 0) {
        count++
        next = row.content.indexOf(needle, next + 1)
      }
    }
    bodies.push({ row, field: 'body', offset, count })
    total += count
  }
  return { needle, kind, total, groups: [...exact, ...prefixes, ...titles, ...tags, ...bodies] }
}

export function createSearchIndex(entries: SearchEntry[]) {
  const rows = entries.map(prepare)
  let matches: ReturnType<typeof findMatches> | undefined
  return ({ text, kind, limit }: SearchQuery): SearchResults => {
    const needle = fold(clean(text))
    if (!needle) return { hits: [], total: 0 }
    if (matches?.needle !== needle || matches.kind !== kind) matches = findMatches(rows, needle, kind)

    const hits: SearchHit[] = []
    for (const group of matches.groups) {
      if (hits.length >= limit) break
      const { row, field, count } = group
      let offset = group.offset
      const heading = field === 'title' ? excerpt(row.title, offset, needle.length) : excerpt(row.title, 0, 0)
      for (let number = 1; number <= count && hits.length < limit; number++) {
        if (number > 1) offset = row.content.indexOf(needle, offset + 1)
        const hit: SearchHit = { target: row.target, context: row.context, heading }
        if (field !== 'title') {
          hit.snippet = excerpt(field === 'tags' ? row.labels : row.text, offset, needle.length)
          if (field === 'body' && row.target.kind === 'document') {
            hit.target = { ...row.target, matchedText: hit.snippet[1], matchedOffset: offset }
            hit.occurrence = { number, total: count }
          } else if (field === 'body' && row.target.kind === 'note') {
            hit.target = { ...row.target, matchedText: hit.snippet[1] }
          }
        }
        hits.push(hit)
      }
    }
    return { hits, total: matches.total }
  }
}
