import { describe, expect, it } from 'vitest'

import { cabinetBooks, manuscriptNames, nightAtOpening } from './library'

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

  it.each([[19, 59, false], [20, 0, true], [0, 0, true], [6, 59, true], [7, 0, false]] as const)(
    'selects the initial light at %i:%i local time', (hour, minute, night) => {
      expect(nightAtOpening(new Date(2026, 11, 17, hour, minute))).toBe(night)
    },
  )
})
