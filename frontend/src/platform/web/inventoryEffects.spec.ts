import { expect, it } from 'vitest'
import { inventoryEffects } from './inventoryEffects'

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
