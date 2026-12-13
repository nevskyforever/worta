import type { StreakBase } from '@/cloud/gameCodec'

// game_projection::streak_fields supplies the synchronized state. Reading it
// must never settle a loss, consume a freeze or grant a reward.
export function streakView(base: StreakBase, day?: string) {
  const length = base.history.length
  const last = base.history.at(-1)
  let status = 'No'
  if (!base.enabled) status = 'Off'
  else if (last) {
    if (day === last.day) status = last.frozen ? 'Freeze' : length === 1 ? 'Start' : 'Go'
    else if (day && Date.parse(day) - Date.parse(last.day) > 86400000) status = `Lose ${length}`
    else status = 'Active'
  } else if (base.lost_day && (!day || base.lost_day === day) && base.lost_length > 0) {
    status = `Lose ${base.lost_length}`
  }
  return { length, status, max_length: base.maximum }
}

// New projects start with status No in Desktop. Only a complete Web history
// without writing entries can establish this before the first game event.
export function projectStreakView(base: StreakBase | undefined, day: string, newHistory: boolean) {
  if (base) return streakView(base, day)
  return newHistory ? { length: 0, status: 'No', max_length: 0 } : null
}
