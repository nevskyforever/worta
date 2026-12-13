import { UNIT_FACTORS } from '@/core/projects/units'
import type { AccountGameBase, StreakBase } from '@/cloud/gameCodec'
import type { ProjectMetadata } from '@/cloud/projectMetadataCodec'
import { progressMicros, type ProgressFact } from '@/cloud/progressCodec'
import { streakReward } from '@/cloud/gameProjectTransition'

export type StreakPlan = Pick<ProjectMetadata, 'deadline' | 'goal' | 'personal_goal' | 'infinite' | 'status' | 'unit' | 'streak_enabled'>
const days = (date: string) => Date.parse(date + 'T00:00:00Z') / 86400000

export function priorDayProgress(entries: ProgressFact[], day: string) {
  return entries.reduce((sum, entry) => entry.writing_day === day ? sum + progressMicros(entry.delta) : sum, 0n)
}

/** Match game_sync::growth_effect. Only the authenticated owner chain can prove a goal. */
export function streakGrowth(plan: StreakPlan, fact: ProgressFact, previous: bigint, project: StreakBase, account: AccountGameBase) {
  const day = fact.writing_day
  const before = account.global_streak
  if (!project.enabled || !before.enabled || !plan.streak_enabled || plan.infinite ||
    !['active', 'активен'].includes(plan.status) || (before.last_reward_day && before.last_reward_day >= day)) return
  const factor = UNIT_FACTORS[plan.unit as keyof typeof UNIT_FACTORS]
  if (!factor || (!plan.deadline && !plan.personal_goal)) return
  const total = Number(progressMicros(fact.new_total)) / 1e6
  const added = previous + progressMicros(fact.delta)
  const base = total - Number(added) / 1e6
  const goal = (plan.goal ?? 0) * factor
  const personal = plan.personal_goal * factor
  const remaining = plan.deadline ? days(plan.deadline) - days(day) : null
  let target = base + personal
  if (remaining !== null) {
    if (remaining <= 0) target = goal
    else if (personal > 0) target = Math.min(target, goal)
    else target = base + Math.max(goal - base, 0) / (remaining + 1)
  }
  if (!(target > 0 && total >= target)) return

  const after = structuredClone(before)
  const recent = project.history.at(-1)
  if (recent && days(day) - days(recent.day) >= 0 && days(day) - days(recent.day) <= 1 &&
    project.history.length > after.history.length) after.history = structuredClone(project.history)
  const last = after.history.at(-1)
  // A missed day needs its own loss transition. Never bridge it with a reward.
  if (last && (last.day > day || days(day) - days(last.day) > 1 || last.day === day && last.frozen)) return
  if (last?.day !== day) after.history.push({ day, frozen: false })
  after.maximum = Math.max(after.maximum, after.history.length)
  after.last_reward_day = day
  after.lost_day = null
  after.lost_length = 0
  return { before, after, reward: streakReward(account, after.history.length) }
}
