import defaults from './__fixtures__/gameLegacyDefaultsV1.json'
import type { GameQuest, GameQuests } from '@/types/game'

export type QuestAction = {kind:'quest'; id:string; start:boolean}
export const questCatalog = new Map(defaults.quests.map(({fields}) => [fields.quest_id, fields]))

export function questView(active: Record<string, string> = {}, completed: Record<string,[string,string]> = {}): GameQuests {
  const items: GameQuest[] = Array.from(questCatalog.values(), q => ({
    id:q.quest_id, name:q.name, description:q.description, required_level:q.level,
    status:completed[q.quest_id] ? 'completed' : active[q.quest_id] ? 'active' : 'available',
    started_at:active[q.quest_id] ?? completed[q.quest_id]?.[0] ?? null, finished_at:completed[q.quest_id]?.[1] ?? null,
    reward:{
      coins:q.reward_coins, experience:q.reward_exp, items:q.reward_items,
      buffs:q.reward_buffs.map(({fields:b}) => ({
        name:b.name, description:b.description, type:b.buff_type, target:b.target_cf, value:b.value,
        stacks:1, duration_minutes:b.duration_minutes, started_at:b.start_time, expires_at:b.end_time,
        remaining_seconds:null, source:b.source, stackable:b.stackable,
      })),
    },
  }))
  return {items, by_status:{
    available:items.filter(row => row.status === 'available'),
    active:items.filter(row => row.status === 'active'), completed:items.filter(row => row.status === 'completed'),
  }}
}
