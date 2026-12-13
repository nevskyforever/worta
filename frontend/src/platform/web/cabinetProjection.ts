import catalog from '@/cloud/cabinetCatalog.json'
import type { AccountGameBase } from '@/cloud/gameCodec'
import type { ManuscriptsState } from '@/types/game'

// The original account format admits only empty journeys and relics.
// Mirror game.rs::manuscripts_projection without inferring claims from totals.
export function cabinetProjection(cabinet: AccountGameBase['cabinet']): ManuscriptsState {
  const journeys = (cabinet?.journeys ?? []).map(row => ({
    owner_key: row.owner, owner_name: null, received_milestones: row.milestones,
  }))
  const earned = new Set(cabinet?.relics)
  const relics = catalog.relics.map(item => {
    const unlocked = earned.has(item.key)
    const count = journeys.filter(row => row.received_milestones.some(mark => mark >= item.required_progress)).length
    return {
      key: item.key, unlocked, name: unlocked ? item.name : null,
      description: unlocked ? item.description : null, condition: item.condition,
      required: item.required_projects, progress: Math.min(count, item.required_projects),
      effect_type: unlocked ? item.effect_type : null, bonus: unlocked ? item.bonus : null,
      effect_description: unlocked ? item.effect_description : null,
    }
  })
  const sets = catalog.sets.map(item => ({ ...item, unlocked: item.relics.every(key => earned.has(key)) }))
  return { journeys, milestones: catalog.milestones, cabinet: { relics, sets } }
}
