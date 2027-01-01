import { progressMicros, type ProgressFact } from '@/cloud/progressCodec'
import { UNIT_FACTORS } from '@/core/projects/units'
import type { StreakPlan } from './streakGrowth'

export type PlanWrite = {
  settings: StreakPlan
  fact: ProgressFact
  previous: bigint
  // An absent threshold preserves v1/v23 replay. Null is v24 goal mode.
  activityThreshold?: number | null
  activity?: bigint
  rewardsEnabled?: boolean
}
const days = (day: string) => Date.parse(day + 'T00:00:00Z') / 86400000
const active = (p: StreakPlan) => !p.infinite && ['активен', 'active'].includes(p.status)
export const samePlan = (a: StreakPlan, b: StreakPlan) => active(a) && active(b)
  && a.unit === b.unit && a.goal === b.goal && a.deadline === b.deadline && a.personal_goal === b.personal_goal

// The first writing under the current plan proves its starting balance.
// Never rebase a new day's target on yesterday's surplus.
export function cumulativePlan(writes: readonly PlanWrite[], settings: StreakPlan, day: string) {
  let first: PlanWrite | undefined
  for (let i = writes.length - 1; i >= 0; i--) {
    const row = writes[i]!
    if (!samePlan(row.settings, settings)) break
    first = row
  }
  if (!first || day < first.fact.writing_day || (!settings.deadline && !settings.personal_goal)) return
  const factor = UNIT_FACTORS[settings.unit as keyof typeof UNIT_FACTORS]
  if (!factor) return
  const start = days(first.fact.writing_day)
  const base = Math.max(0, Number(progressMicros(first.fact.new_total) - first.previous - progressMicros(first.fact.delta)) / 1e6 / factor)
  const end = settings.deadline ? days(settings.deadline) : undefined
  const goal = settings.goal ?? 0
  const rate = settings.personal_goal || Math.max(0, goal - base) / Math.max(1, (end ?? start) - start + 1)
  let target = base + (days(day) - start + 1) * rate
  if (end !== undefined) target = days(day) >= end ? goal : Math.min(goal, target)
  return { target, rate }
}

// Use only volume that was already present on that writing day. In particular,
// a later large append cannot be used to repair an earlier missed day.
export function coveredByPlan(writes: readonly PlanWrite[], day: string): boolean {
  const settings = writes.at(-1)?.settings
  if (!settings?.streak_enabled || (settings.deadline && day > settings.deadline)) return false
  const plan = cumulativePlan(writes, settings, day)
  if (!plan || plan.target <= 0) return false
  const factor = UNIT_FACTORS[settings.unit as keyof typeof UNIT_FACTORS]
  let latest: ProgressFact | undefined
  for (let i = writes.length - 1; i >= 0; i--) {
    const row = writes[i]!
    if (!samePlan(row.settings, settings)) break
    if (row.fact.writing_day <= day && (!latest || latest.writing_day < row.fact.writing_day)) latest = row.fact
  }
  return !!latest && Number(progressMicros(latest.new_total)) / 1e6 / factor + 1e-9 >= plan.target
}
