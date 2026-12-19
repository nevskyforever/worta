import type { AccountGameEvent, StreakBase } from '@/cloud/gameCodec'
import type { OnlineGame } from './onlineGame'

// Mirror Desktop's display_global_streak after verified replay. A legacy loss
// can be bridged only by an earned day immediately following the lost series.
export function recoveredGlobalStreak(game: OnlineGame, rows: {event: AccountGameEvent}[]): StreakBase | undefined {
  const streak = game.state.global_streak
  let first = streak.history[0]?.day
  if (!streak.enabled || !first || game.resolutionPending || !rows.some(row => row.event.action.kind === 'planned_day')) return
  const events = new Map(rows.map(({event}) => [event.header.event_id, event]))
  const prefix: StreakBase['history'] = []
  let proved = false
  let node = events.get(game.head.event_id)
  while (node) {
    const {action} = node
    if (action.kind === 'genesis' || action.kind === 'adopt_local') break
    if (action.kind === 'global_streak' && node.version === 2) {
      const history = action.before.history
      const last = history.at(-1)
      if (!proved || !last || Date.parse(first) - Date.parse(last.day) !== 86_400_000) break
      prefix.push(...[...history].reverse())
      first = history[0]!.day
      proved = false
    } else if ((action.kind === 'planned_day' || action.kind === 'global_streak') && action.writing_day === first) {
      proved = action.kind === 'planned_day'
    }
    node = events.get(action.kind === 'resolution' || action.kind === 'merge' ? action.selected_event_id : node.header.parents[0]!)
  }
  if (!prefix.length) return
  const history = [...prefix.reverse(), ...streak.history]
  return { ...streak, history, maximum: Math.max(streak.maximum, history.length), freezes: history.filter(day => day.frozen).length }
}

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
