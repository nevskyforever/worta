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
    expect(hits[4]?.target).toEqual({
      kind: 'document', projectId: 'p', title: 'Глава', matchedText: 'Ёжик', matchedOffset: 246,
    })
    expect(search({ ...query, limit: 1 })).toEqual({ hits: [hits[0]], total: 5 })
    expect(search({ ...query, kind: 'note' }).hits).toEqual([hits[3]])
    expect(search({ ...query, text: '#ЕЖИК' }).total).toBe(1)
    expect(search({ ...query, text: '   ' }).total).toBe(0)
  })

  it('numbers body matches per document independently of the title and keeps notes and maps unique', () => {
    const search = createSearchIndex([
      { ...scope, kind: 'document', title: 'Ёжик', body: '  Ёжик\t 📝   ежик\nЕЖИК  ' },
      { ...scope, kind: 'document', stageId: 's', title: 'Глава', body: 'Видишь? ёжик' },
      { ...scope, kind: 'note', title: 'План', body: 'ёжик, ежик', tags: ['Ёжик'] },
      { ...scope, kind: 'map', title: 'Карта', body: 'ёжик, ежик' },
    ])
    const { hits, total } = search({ ...query, kind: 'document' })
    expect(total).toBe(5)
    expect(hits[0]?.heading).toEqual(['', 'Ёжик', ''])
    expect(hits[0]?.snippet).toBeUndefined()
    expect(hits[0]?.target.matchedOffset).toBeUndefined()
    expect(hits.slice(1).map(hit => [hit.target.matchedOffset, hit.target.matchedText, hit.occurrence])).toEqual([
      [0, 'Ёжик', { number: 1, total: 3 }],
      [8, 'ежик', { number: 2, total: 3 }],
      [13, 'ЕЖИК', { number: 3, total: 3 }],
      [8, 'ёжик', { number: 1, total: 1 }],
    ])
    expect(hits[2]?.snippet).toEqual(['Ёжик 📝 ', 'ежик', ' ЕЖИК'])
    expect(search(query).total).toBe(7)
  })

  it('includes overlapping matches and keeps offsets in order as the limit increases', () => {
    const search = createSearchIndex([{ ...scope, kind: 'document', title: 'Глава', body: 'банана '.repeat(60) }])
    const first = search({ ...query, text: 'ана' })
    expect(first.total).toBe(120)
    expect(first.hits).toHaveLength(40)
    const all = search({ ...query, text: 'АНА', limit: 120 })
    expect(all.hits.slice(0, 40)).toEqual(first.hits)
    expect(all.hits.map(hit => hit.target.matchedOffset)).toEqual(
      Array.from({ length: 60 }, (_, i) => [7 * i + 1, 7 * i + 3]).flat(),
    )
    expect(search({ ...query, text: 'банан' }).total).toBe(60)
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
    expect(search({ ...query, text: 'поезд & ночь мост' }).hits[0]?.target.matchedText).toBe('Поезд & ночь Мост')
    expect(search({ ...query, text: 'имена' }).hits[0]?.target.matchedText).toBe('имена')
    expect(search({ ...query, text: 'персонаж' }).hits[0]?.target.matchedText).toBeUndefined()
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
