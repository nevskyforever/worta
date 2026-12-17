import { describe, expect, it } from 'vitest'

import { booksPerShelf, cabinetBooks, manuscriptNames, nightAtOpening, shelfSize } from './library'

describe('cabinet books', () => {
  it('resolves project and stage names from the current catalog and uses only earned milestones', () => {
    const names = manuscriptNames([{ id: 'p', name: 'Мост', stages: [{ id: 's', name: 'Первая арка' }] }])
    const books = cabinetBooks({
      milestones: [100, 25, 50, 75].map(progress => ({ progress, name: '', coins: 0, exp: 0, inspiration: 0 })),
      journeys: [
        { owner_key: 'project:p', owner_name: null, received_milestones: [50, 25] },
        { owner_key: 'stage:p:s', owner_name: null, received_milestones: [100, 50, 100] },
        { owner_key: 'project:other', owner_name: null, received_milestones: [] },
        { owner_key: 'stage:p:new', owner_name: '<Пролог>', received_milestones: [100] },
      ],
      cabinet: { relics: [], sets: [] },
    }, names, i => 'Книга ' + i)
    expect(books.map(b => b.title)).toEqual(['Мост', 'Мост — Первая арка', 'Книга 3', '<Пролог>'])
    expect(books.map(b => b.next)).toEqual([75, undefined, 25, undefined])
    expect(books.filter(b => b.reached === 100).map(b => b.cover)).toEqual([0, 1])
  })

  it('associates the project cover with its own stages even when a journey already has a title', () => {
    const cover = 'data:image/jpeg;base64,/9j/2Q=='
    const stage = { id: 's', name: 'Этап' }
    const names = manuscriptNames([
      { id: 'p', name: 'Проект', stages: [stage], cover_image: cover },
      { id: 'other', name: 'Проект', stages: [stage], cover_image: null },
    ])
    const books = cabinetBooks({
      milestones: [],
      journeys: ['project:p', 'stage:p:s', 'stage:other:s', 'project:deleted'].map(owner_key => ({
        owner_key, owner_name: 'Текст', received_milestones: [100],
      })),
      cabinet: { relics: [], sets: [] },
    }, names, String)
    expect(books.map(b => b.coverUrl)).toEqual([cover, cover, undefined, undefined])
    expect(books.every(b => b.title === 'Текст')).toBe(true)
  })

  it.each(['https://outside.test/a.jpg', 'file:///tmp/x.png', 'data:image/svg+xml;base64,YQ==', 'data:image/png;base64,'])(
    'does not forward non-cover sources such as %s', cover_image => {
      const names = manuscriptNames([{ id: 'p', name: 'Книга', stages: [], cover_image }])
      expect(names.get('project:p')).toEqual({ title: 'Книга' })
    },
  )

  it('keeps the original four fallback colors across two shelves and further pages', () => {
    expect(booksPerShelf).toBe(8)
    expect(shelfSize).toBe(16)
    const books = cabinetBooks({
      milestones: [],
      journeys: Array.from({ length: 17 }, (_, i) => ({
        owner_key: 'project:' + i, owner_name: null, received_milestones: [100],
      })),
      cabinet: { relics: [], sets: [] },
    }, undefined, String)
    expect(books.map(book => book.cover)).toEqual([0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3, 0])
  })

  it.each([[19, 59, false], [20, 0, true], [0, 0, true], [6, 59, true], [7, 0, false]] as const)(
    'selects the initial light at %i:%i local time', (hour, minute, night) => {
      expect(nightAtOpening(new Date(2026, 11, 17, hour, minute))).toBe(night)
    },
  )
})
