import definitions from '@/cloud/inventoryEffects.json'
import { activeWritingPerfumes } from '@/cloud/perfumes'
import type { AccountGameBase } from '@/cloud/gameCodec'
import type { GameBuff, GameBuffs } from '@/types/game'
import { itemPresentation, normalized } from './itemPresentation'

const effects = new Map(Object.entries(definitions).flatMap(([category, items]) =>
  Object.entries(items).map(([key, rows]) => [category + ':' + normalized(key), rows] as const),
))

// Same grouping and weighted value as game.rs::append_inventory_buff.
// These are derived from confirmed inventory, never written back as timed effects.
export function inventoryEffects(inventory: AccountGameBase['inventory']): GameBuffs {
  const positive: GameBuff[] = []
  const merged = new Map<string, GameBuff>()
  const owned = new Set(inventory.filter(i => i.category === 'Парфюм' && i.count > 0).map(i => i.item_id))
  const active = new Map(activeWritingPerfumes(key => owned.has(key)).map(item => [item.key, item]))
  for (const { category, item_id, count } of inventory) {
    if (count <= 0) continue
    const perfume = category === 'Парфюм' && active.get(item_id)
    if (perfume) {
      active.delete(item_id)
      positive.push({
        name: item_id, source: item_id, description: perfume.effect, type: 'positive',
        target: perfume.target, value: perfume.bonus, stacks: 1, stackable: false,
        duration_minutes: null, started_at: null, expires_at: null, remaining_seconds: null,
      })
    }
    for (const effect of effects.get(category + ':' + normalized(item_id)) ?? []) {
      const key = effect.target + ':' + effect.name
      const previous = effect.stackable && merged.get(key)
      if (previous) {
        const stacks = previous.stacks + count
        previous.value = (previous.value * previous.stacks + effect.value * count) / stacks
        previous.stacks = stacks
        continue
      }
      const buff: GameBuff = {
        ...effect, stacks: count, type: 'positive', source: itemPresentation(item_id).name,
        duration_minutes: null, started_at: null, expires_at: null, remaining_seconds: null,
      }
      if (effect.stackable) merged.set(key, buff)
      else positive.push(buff)
    }
  }
  return { positive: [...positive, ...merged.values()], negative: [], server_time: new Date().toISOString() }
}
