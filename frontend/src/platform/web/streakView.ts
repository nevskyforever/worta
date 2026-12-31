import { GAME_LIMITS, streakLossAfter, type AccountGameEvent, type StreakBase } from '@/cloud/gameCodec'
import { streakReward } from '@/cloud/gameProjectTransition'
import type { GlobalStreakSummary } from '@/types/api'
import type { OnlineGame } from './onlineGame'

const DAY = 86_400_000

// Mirror Desktop's display_global_streak after verified replay. A legacy loss
// can be bridged only by an earned day immediately following the lost series.
export function recoveredGlobalStreak(game: OnlineGame, rows: {event: AccountGameEvent}[]): StreakBase | undefined {
  const streak = game.state.global_streak
  let first = streak.history[0]?.day
  if (!streak.enabled || game.resolutionPending) return
  if (!first && (!streak.lost_day || !streak.lost_length)) return
  if (first && !rows.some(row => row.event.action.kind === 'planned_day')) return
  const events = new Map(rows.map(({event}) => [event.header.event_id, event]))
  const prefix: StreakBase['history'] = []
  let proved = false
  let node = events.get(game.head.event_id)
  while (node) {
    const {action} = node
    if (action.kind === 'genesis' || action.kind === 'adopt_local') break
    if (!first && action.kind === 'global_streak') {
      // The wire date marks the first gap. The account may have recorded it
      // several writing days later. Only the selected branch can prove that.
      if (node.version === 2 && action.after.lost_day === streak.lost_day
        && action.after.lost_length === streak.lost_length && action.writing_day !== streak.lost_day)
        return { ...streak, lost_day: action.writing_day }
      return
    }
    if (first && action.kind === 'global_streak' && node.version === 2) {
      const history = action.before.history
      const last = history.at(-1)
      if (!proved || !last || Date.parse(first) - Date.parse(last.day) !== DAY) break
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
  let length = base.history.length
  const last = base.history.at(-1)
  let status = 'No'
  if (!base.enabled) status = 'Off'
  else if (last) {
    const gap = day ? Date.parse(day) - Date.parse(last.day) : 0
    if (day === last.day) status = last.frozen ? 'Freeze' : length === 1 ? 'Start' : 'Go'
    else if (gap >= 2 * DAY) {
      if (gap === 2 * DAY) status = `Lose ${length}`
      length = 0
    } else status = 'Active'
  } else if (base.lost_day && base.lost_day === day && base.lost_length > 0) {
    status = `Lose ${base.lost_length}`
  }
  return { length, status, max_length: base.maximum }
}

function rewardForecast(game: OnlineGame, day: string): GlobalStreakSummary['forecast'] {
  // Only protocol history can determine a payout. The restored display prefix
  // must never increase a reward. A gap requires its own confirmed transition.
  const streak = game.state.global_streak
  const last = streak.history.at(-1)
  if (game.resolutionPending || !streak.enabled || (last && last.day >= day)
    || (streak.last_reward_day && streak.last_reward_day >= day)
  ) return null
  const pending = !!last && Date.parse(day) - Date.parse(last.day) >= 2 * DAY
  if (pending && !streakLossAfter(streak, day)) return null
  const length = pending ? 1 : streak.history.length + 1
  if (length > GAME_LIMITS.days) return null
  try {
    const reward = streakReward(game.state, length)
    return { kind: length === 1 ? 'start' : 'extend', length, coins: Number(reward.coins),
      experience: Number(reward.experience), ...(pending ? { pending: true } : {}) }
  } catch (error) {
    // A valid coefficient can produce a reward above the protocol limit.
    if (error instanceof Error && error.message === 'game_invalid_rule') return null
    throw error
  }
}

export function globalStreakView(game: OnlineGame, day: string, enabled: boolean, gameMode: boolean): GlobalStreakSummary {
  const streak = game.displayStreak ?? game.state.global_streak
  if (!enabled) return { enabled: false, status: 'Off', length: 0, max_length: streak.maximum }
  const view = streakView(streak, day)
  return {
    enabled: streak.enabled,
    ...view,
    writing_day: day,
    history: view.length ? streak.history.map(({ day, frozen }) => ({ day, frozen })) : [],
    forecast: gameMode ? rewardForecast(game, day) : null,
  }
}

// New projects start with status No in Desktop. Only a complete Web history
// without writing entries can establish this before the first game event.
export function projectStreakView(base: StreakBase | undefined, day: string, newHistory: boolean) {
  if (base) return streakView(base, day)
  return newHistory ? { length: 0, status: 'No', max_length: 0 } : null
}
