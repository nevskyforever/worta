import { createSearchIndex, type SearchQuery, type SearchResults } from './engine'
import type { SearchEntry } from './types'

// Keep the index scoped to the open dialog, even if a Web session ends mid-query.
export function searchSession(entries: SearchEntry[], signal: AbortSignal, receive: (results: SearchResults) => void) {
  let worker: Worker | undefined
  let local: ReturnType<typeof createSearchIndex> | undefined
  let pending: SearchQuery | undefined
  let sequence = 0

  function fallback() {
    worker?.terminate()
    worker = undefined
    if (signal.aborted) return
    local = createSearchIndex(entries)
    if (pending) receive(local(pending))
  }

  try {
    worker = new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module' })
    signal.addEventListener('abort', () => worker?.terminate(), { once: true })
    worker.onmessage = ({ data }: MessageEvent<{ id: number; results: SearchResults }>) => {
      if (!signal.aborted && data.id === sequence) receive(data.results)
    }
    worker.onerror = fallback
    worker.postMessage({ entries })
  } catch {
    // Embedded webviews without module worker support can use the same matcher in place.
    fallback()
  }

  return (query: SearchQuery) => {
    if (signal.aborted) return
    pending = query
    if (local) receive(local(query))
    else worker?.postMessage({ id: ++sequence, query })
  }
}
