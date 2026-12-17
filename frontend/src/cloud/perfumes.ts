import type { AccountGameBase } from './gameCodec'
import perfumes from './perfumes.json'

export const writingPerfumes = new Map(perfumes.map(item => [item.key, item]))

export function perfumePrices(base: number, level: number) {
  const buy = Math.round(base * (1 + (level - 1) * 0.15) * 10) / 10
  const sell = Math.round(base * 0.75 * 10) / 10
  return { buy, sell }
}

// One winner per tier and reward type, shared by the shop, active effects and replay.
export function activeWritingPerfumes(owned: (key: string) => boolean) {
  const winners = new Map<string, typeof perfumes[number]>()
  for (const item of perfumes) {
    if (!owned(item.key)) continue
    const group = item.tier + ':' + item.target
    if (item.bonus > (winners.get(group)?.bonus ?? 0)) winners.set(group, item)
  }
  return [...winners.values()]
}

export function perfumeBonus(key: 'exp' | 'coins', inventory: AccountGameBase['inventory']): number {
  const owned = new Set(inventory
    .filter(row => row.category === 'Парфюм' && row.count > 0)
    .map(row => row.item_id))
  if (!owned.size) return 0
  let hundredths = 0
  for (const item of activeWritingPerfumes(id => owned.has(id))) {
    if (item.target === key) hundredths += Math.round(item.bonus * 100)
  }
  return hundredths / 100
}
