import { describe, expect, it, vi } from 'vitest'
import { createSearchIndex } from './engine'
import { documentEntry, mapEntries, noteEntry } from './materials'
import { searchSession } from './session'
import type { SearchEntry, SearchNote } from './types'

const scope = { projectId: 'p', projectName: 'Книга' }
const note: SearchNote = {
  id: 'note', title: 'План', tags: ['персонаж', 'ёжик'], content_format: 'html',
  content: '<p>По<b>езд</b> &amp; ночь</p><p>Мост</p><script>hidden</script><img src="secret">',
  checklist: [{ text: 'Уточнить имена' }],
}
const query = { text: 'ежик', kind: null, limit: 40 }

describe('global search index', () => {
  it('ranks names before tags and content, preserves the spelling and limits rendering only', () => {
    const search = createSearchIndex([
      { ...scope, kind: 'document', title: 'Глава', body: 'Слева ' + 'лес '.repeat(60) + 'Ёжик в тумане' },
      noteEntry(scope, note),
      { ...scope, kind: 'map', title: 'Тот самый ёжик' },
      { ...scope, kind: 'project', title: 'Ежик у реки' },
      { ...scope, kind: 'stage', stageId: 's', title: 'ЁЖИК' },
    ])
    const { hits, total } = search(query)
    expect(total).toBe(5)
    expect(hits.map(hit => hit.target.kind)).toEqual(['stage', 'project', 'map', 'note', 'document'])
    expect(hits[0]?.heading).toEqual(['', 'ЁЖИК', ''])
    expect(hits[3]?.snippet?.[1]).toBe('ёжик')
    expect(hits[4]?.snippet).toEqual([expect.stringMatching(/^…/), 'Ёжик', ' в тумане'])
    expect(hits[4]?.target).toEqual({ kind: 'document', projectId: 'p', title: 'Глава', matchedText: 'Ёжик' })
    expect(search({ ...query, limit: 1 })).toEqual({ hits: [hits[0]], total: 5 })
    expect(search({ ...query, kind: 'note' }).hits).toEqual([hits[3]])
    expect(search({ ...query, text: '#ЕЖИК' }).total).toBe(1)
    expect(search({ ...query, text: '   ' }).total).toBe(0)
  })

  it('searches visible words and checklist items, never serialized fields, marks, URLs or HTML', () => {
    const doc = documentEntry(scope, {
      id: 'doc', title: 'Письмо', content_json: { type: 'doc', content: [
        { type: 'paragraph', content: [
          { type: 'text', text: 'Ут', marks: [{ type: 'bold' }] },
          { type: 'text', text: 'ро' }, { type: 'hardBreak' }, { type: 'text', text: 'в' },
        ] },
        { type: 'paragraph', content: [{ type: 'text', text: 'горах' }] },
        { type: 'image', attrs: { src: 'secret' } },
      ] },
    })
    const search = createSearchIndex([doc, noteEntry(scope, note)])
    for (const text of ['Письмо', 'Книга', ' УТРО   в горах ', 'поезд & ночь мост', 'имена', 'план', 'персонаж']) {
      expect(search({ ...query, text }).total, text).toBe(1)
    }
    for (const text of ['hidden', 'secret', 'paragraph', 'bold', '<p>', '.*', 'ночьмост']) {
      expect(search({ ...query, text }).total, text).toBe(0)
    }
  })

  it('includes map names, nested branches, floating items and both views of a linked note once', () => {
    const card = { ...note, source_node_id: 'a', content_format: 'plain', content: 'Маяк' }
    const search = createSearchIndex(mapEntries(scope, {
      nodeData: { id: 'root', topic: 'Завязка', children: [{ id: 'x', topic: 'Берег', children: [{ id: 'y', topic: 'Лодка' }] }] },
      freeNodes: [{ id: 'a', topic: 'Маяк' }],
      nfprogressFloatingItems: [{ id: 'a', text: 'Маяк' }, { id: 'b', text: 'Остров' }],
    }, [card], 'Сюжет'))
    for (const text of ['Сюжет', 'Завязка', 'Берег', 'Лодка', 'Остров', 'План', 'Маяк']) {
      expect(search({ ...query, text, kind: 'map' }).total, text).toBe(1)
    }
    const { hits } = search({ ...query, text: 'маяк' })
    expect(hits.map(hit => hit.target)).toMatchObject([{ kind: 'note', noteId: 'note' }, { kind: 'map', nodeId: 'a' }])
  })

  it('rejects late worker results, reuses the loaded snapshot and stops work on close', () => {
    const controller = new AbortController()
    const receive = vi.fn()
    const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: vi.fn(), onerror: vi.fn() }
    vi.stubGlobal('Worker', class { constructor() { return worker } })
    try {
      const entries: SearchEntry[] = [{ ...scope, kind: 'project', title: 'Ёжик' }]
      const search = searchSession(entries, controller.signal, receive)
      search(query)
      search({ ...query, text: 'Книга' })
      expect(worker.postMessage).toHaveBeenNthCalledWith(1, { entries })
      expect(worker.postMessage).toHaveBeenCalledTimes(3)
      worker.onmessage({ data: { id: 1, results: 'old' } })
      worker.onmessage({ data: { id: 2, results: 'new' } })
      expect(receive).toHaveBeenCalledExactlyOnceWith('new')
      controller.abort()
      worker.onmessage({ data: { id: 2, results: 'late' } })
      expect(worker.terminate).toHaveBeenCalledOnce()
      expect(receive).toHaveBeenCalledOnce()
    } finally { vi.unstubAllGlobals() }
  })
})
