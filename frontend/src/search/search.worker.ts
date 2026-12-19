import { createSearchIndex, type SearchQuery } from './engine'
import type { SearchEntry } from './types'

let search: ReturnType<typeof createSearchIndex>
self.onmessage = ({ data }: MessageEvent<{ entries: SearchEntry[] } | { id: number; query: SearchQuery }>) => {
  if ('entries' in data) search = createSearchIndex(data.entries)
  else self.postMessage({ id: data.id, results: search(data.query) })
}
