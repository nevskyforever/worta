import type { AccountGameBase } from './gameCodec'
import perfumes from './perfumes.json'

export const writingPerfumes = new Map(perfumes.map(item => [item.key, item]))

export function perfumePrices(base: number, level: number) {
  const buy = Math.round(base * (1 + (level - 1) * 0.15) * 10) / 10
  const sell = Math.round(base * 0.75 * 10) / 10
  return { buy, sell }
}

// Each distinct bottle counts once, even in an imported inventory with extra copies.
export function perfumeBonus(key: 'exp' | 'coins', inventory: AccountGameBase['inventory']): number {
  const owned = new Set(inventory
    .filter(row => row.category === 'Парфюм' && row.count > 0)
    .map(row => row.item_id))
  let hundredths = 0
  for (const id of owned) {
    const item = writingPerfumes.get(id)
    if (item?.target === key) hundredths += Math.round(item.bonus * 100)
  }
  return hundredths / 100
}
