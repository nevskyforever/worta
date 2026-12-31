import { UNIT_FACTORS } from '@/core/projects/units'
import type { AccountGameBase, StreakBase } from '@/cloud/gameCodec'
import type { ProjectMetadata } from '@/cloud/projectMetadataCodec'
import { progressMicros, type ProgressFact } from '@/cloud/progressCodec'
import { streakReward } from '@/cloud/gameProjectTransition'
import { globalReward } from './streakEffects'
import { coveredByPlan, type PlanWrite } from './cumulativePlan'

export type StreakPlan = Pick<ProjectMetadata, 'deadline' | 'goal' | 'personal_goal' | 'infinite' | 'status' | 'unit' | 'streak_enabled'>
const days = (date: string) => Date.parse(date + 'T00:00:00Z') / 86400000

export function priorDayProgress(entries: ProgressFact[], day: string) {
  return entries.reduce((sum, entry) => entry.writing_day === day ? sum + progressMicros(entry.delta) : sum, 0n)
}

function meetsGoal(plan: StreakPlan, fact: ProgressFact, previous: bigint) {
  const day = fact.writing_day
  if (!plan.streak_enabled || plan.infinite || !['active', 'активен'].includes(plan.status)) return false
  const factor = UNIT_FACTORS[plan.unit as keyof typeof UNIT_FACTORS]
  if (!factor || (!plan.deadline && !plan.personal_goal)) return false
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
  return target > 0 && total >= target
}

// Keep derived local days outside the immutable v1 project proof.
export function localStreakView(base: StreakBase, plan: StreakPlan, fact: ProgressFact, previous: bigint) {
  const day = fact.writing_day
  const last = base.history.at(-1)
  if (!base.enabled || (last && last.day >= day) || !meetsGoal(plan, fact, previous)) return base
  const history = last && days(day) - days(last.day) === 1 ? [...base.history] : []
  history.push({ day, frozen: false })
  return { ...base, history, maximum: Math.max(base.maximum, history.length),
    freezes: history.filter(entry => entry.frozen).length, lost_day: null, lost_length: 0 }
}

export function completionLength(settings: StreakPlan, streak: StreakBase) {
  return settings.deadline && settings.streak_enabled && streak.enabled ? streak.history.length : 0
}

// Author and replay from the same owner branch and plan, including calendar
// credits. A global award may still be due when the owner day was already paid.
export function writingGrowth(writes: PlanWrite[], project: StreakBase, current: PlanWrite,
  account: AccountGameBase, at: string, offset: number) {
  const { settings, fact, previous } = current
  if (!coveredByPlan([...writes, current], fact.writing_day)) return { length: 0 }
  const local = localStreakView(project, settings, fact, previous)
  const length = local === project ? 0 : local.history.length
  const growth = streakGrowth(settings, fact, previous, project, account, { at, offset })
  return { length, growth }
}

/** Match game_sync::growth_effect. Only the authenticated owner chain can prove a goal. */
export function streakGrowth(plan: StreakPlan, fact: ProgressFact, previous: bigint, project: StreakBase,
  account: AccountGameBase, payment?: { at: string; offset: number }) {
  const day = fact.writing_day
  const before = account.global_streak
  if (!project.enabled || !before.enabled || (before.last_reward_day && before.last_reward_day >= day)
    || !meetsGoal(plan, fact, previous)) return

  const after = structuredClone(before)
  const recent = project.history.at(-1)
  // Only historical v1 awards imported a longer local series.
  if (!payment && recent && days(day) - days(recent.day) >= 0 && days(day) - days(recent.day) <= 1 &&
    project.history.length > after.history.length) after.history = structuredClone(project.history)
  const last = after.history.at(-1)
  // A missed day needs its own loss transition. Never bridge it with a reward.
  if (last && (last.day > day || days(day) - days(last.day) > 1 || last.day === day && last.frozen)) return
  if (last?.day !== day) after.history.push({ day, frozen: false })
  after.maximum = Math.max(after.maximum, after.history.length)
  after.last_reward_day = day
  after.lost_day = null
  after.lost_length = 0
  const reward = payment ? globalReward(account, after.history.length, new Date(payment.at), payment.offset)
    : streakReward(account, after.history.length)
  return { before, after, reward }
}
