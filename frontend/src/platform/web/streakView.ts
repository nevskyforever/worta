import type { StreakBase } from '@/cloud/gameCodec'

// game_projection::streak_fields supplies the synchronized state. Reading it
// must never settle a loss, consume a freeze or grant a reward.
export function streakView(base: StreakBase) {
  const length = base.history.length
  const status = !base.enabled ? 'Off' : length ? 'Active'
    : base.lost_day && base.lost_length > 0 ? `Lose ${base.lost_length}` : 'No'
  return { length, status, max_length: base.maximum }
}
