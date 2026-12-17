import { expect, it } from 'vitest'
import { perfumeBonus, writingPerfumes } from '@/cloud/perfumes'
import { inventoryEffects } from './inventoryEffects'

it('matches the actual writing bonus for each perfume and caps the complete set', () => {
  const inventory = [...writingPerfumes.keys()].map(item_id => ({ category: 'Парфюм', item_id, count: 2 }))
  const { positive } = inventoryEffects(inventory)
  expect(positive).toHaveLength(6)
  for (const item of writingPerfumes.values()) {
    const single = inventoryEffects([{ category: 'Парфюм', item_id: item.key, count: 2 }])
    expect(single.positive[0]).toMatchObject({
      source: item.key, name: item.key, description: item.effect, stacks: 1,
      target: item.target, value: item.bonus, stackable: false, expires_at: null,
    })
  }
  for (const key of ['exp', 'coins'] as const) {
    expect(positive.filter(row => row.target === key).map(row => row.value)).toEqual([0.20, 0.50, 1])
    expect(perfumeBonus(key, inventory)).toBe(1.70)
  }
})

it('keeps the strongest per tier regardless of acquisition order and restores the runner-up after a sale', () => {
  const items = ['Bumblebee Post', 'Paper Dove', 'Lavender Margins', 'Velvet Backstage']
    .map(item_id => ({ category: 'Парфюм', item_id, count: 1 }))
  for (const inventory of [items, [...items].reverse()]) {
    const sources = inventoryEffects(inventory).positive.map(b => b.source)
    expect(sources.sort()).toEqual(['Bumblebee Post', 'Paper Dove', 'Velvet Backstage'])
    expect(perfumeBonus('exp', inventory)).toBe(0.43)
    expect(perfumeBonus('coins', inventory)).toBe(0.10)
  }
  const after = items.slice(1)
  expect(inventoryEffects(after).positive.map(b => b.source)).toContain('Lavender Margins')
  expect(perfumeBonus('exp', after)).toBe(0.40)
})

it('projects both item effects independently and ignores wrong categories and zero quantities', () => {
  const view = inventoryEffects([
    {category:'Предметы', item_id:'Литературный раб', count:2},
    {category:'Парфюм', item_id:'First Cherry', count:0},
    {category:'Зелья', item_id:'My Dance', count:1},
  ])
  expect(view.positive).toMatchObject([
    {target:'exp', stacks:2, value:0.25, expires_at:null},
    {target:'coins', stacks:2, value:0.25, expires_at:null},
  ])
  expect(view.negative).toEqual([])
})

it('merges quest awards by weighted stacks after non-stackable items like Desktop', () => {
  const view = inventoryEffects([
    {category:'Награды', item_id:'Знак недельной практики', count:2},
    {category:'Награды', item_id:'⭐️ Знак четверти миллиона', count:1},
    {category:'Парфюм', item_id:'My Dance', count:1},
  ])
  expect(view.positive).toMatchObject([
    {target:'health_recovery', stacks:1, stackable:false},
    {target:'exp', stacks:3, stackable:true},
  ])
  expect(view.positive[1]!.value * 3).toBeCloseTo(0.125)
})
