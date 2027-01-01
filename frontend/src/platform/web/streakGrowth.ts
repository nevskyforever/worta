import { UNIT_FACTORS } from '@/core/projects/units'
import type { AccountGameBase, StreakBase } from '@/cloud/gameCodec'
import type { ProjectMetadata } from '@/cloud/projectMetadataCodec'
import { progressMicros, type ProgressFact } from '@/cloud/progressCodec'
import { decimal, formatGameMicros } from '@/cloud/gameBalance'
import type { ProgressChain } from '@/cloud/progressTransition'
import { streakReward } from '@/cloud/gameProjectTransition'
import { globalReward } from './streakEffects'
import { coveredByPlan, cumulativePlan, type PlanWrite } from './cumulativePlan'

export type StreakPlan = Pick<ProjectMetadata, 'deadline' | 'goal' | 'personal_goal' | 'infinite' | 'status' | 'unit' | 'streak_enabled'>
export function hasStreakPlan(owner: StreakPlan) {
  return owner.streak_enabled && !owner.infinite && (!!owner.deadline || owner.personal_goal > 0)
}
export function projectOwnsStageStreak(project: ProjectMetadata) {
  return project.stages_enabled && hasStreakPlan(project)
}
const days = (date: string) => Date.parse(date + 'T00:00:00Z') / 86400000

export function priorDayProgress(entries: ProgressFact[], day: string) {
  return entries.reduce((sum, entry) => entry.writing_day === day ? sum + progressMicros(entry.delta) : sum, 0n)
}

// Edited symbols already include the net change. The two counts must not
// be added together when a replacement also changes the manuscript length.
export function priorDayActivity(entries: ProgressFact[], day: string) {
  let total = 0n
  for (const entry of entries) {
    if (entry.writing_day !== day) continue
    const delta = progressMicros(entry.delta)
    total += entry.edited_symbols === undefined
      ? (delta < 0n ? -delta : delta) : BigInt(entry.edited_symbols) * 1_000_000n
  }
  return total
}

// Price the single recorded delta as writing, but use every selected stage
// balance for a parent's target. The original signed stage fact stays intact.
export function stageBalance(chain: ProgressChain, day: string) {
  if (chain.migration) throw new Error('unsupported_progress_history')
  return {
    total: progressMicros(chain.entries.at(-1)?.new_total ?? chain.base_total),
    added: priorDayProgress(chain.entries, day),
    activity: priorDayActivity(chain.entries, day),
  }
}

export function withStageBalances(fact: ProgressFact, previous: bigint, activity: bigint,
  siblings: ReturnType<typeof stageBalance>[]) {
  let total = progressMicros(fact.new_total)
  for (const row of siblings) {
    total += row.total
    previous += row.added
    activity += row.activity
  }
  return { fact: siblings.length ? { ...fact, new_total: formatGameMicros(total) } : fact, previous, activity }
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
  return meetsGoal(plan, fact, previous) ? extendLocal(base, fact.writing_day) : base
}

function extendLocal(base: StreakBase, day: string) {
  const last = base.history.at(-1)
  if (!base.enabled || (last && last.day >= day)) return base
  const history = last && days(day) - days(last.day) === 1 ? [...base.history] : []
  history.push({ day, frozen: false })
  return { ...base, history, maximum: Math.max(base.maximum, history.length),
    freezes: history.filter(entry => entry.frozen).length, lost_day: null, lost_length: 0 }
}

function goalDecimal(symbols: number) {
  // Rust's six-place formatter rounds exact halves to even. For a binary
  // float a half-micro tie is exactly an odd multiple of 1/128, since
  // 1_000_000 = 64 * 15_625. Avoid rounding neighbouring values as ties.
  const scaled = symbols * 128
  if (Number.isSafeInteger(scaled) && scaled % 2 === 1) {
    const lower = BigInt(scaled) * 15_625n / 2n
    return formatGameMicros(lower + lower % 2n)
  }
  return decimal(symbols)
}

// Replay the same rule that was selected when the progress was recorded.
// The signed volume pays for the plan, while editing only pays for activity.
export function localWritingDay(project: StreakBase, writes: PlanWrite[], current: PlanWrite) {
  const { settings, fact, previous, activityThreshold } = current
  const day = fact.writing_day
  const tracked = project.enabled && settings.streak_enabled && ['active', 'активен'].includes(settings.status)
  const active = tracked && activityThreshold != null && (current.activity ?? 0n) >= BigInt(activityThreshold) * 1_000_000n
  const covered = tracked && coveredByPlan(writes, day) &&
    (activityThreshold !== undefined || meetsGoal(settings, fact, previous))
  const eligible = covered || active
  const local = eligible ? extendLocal(project, day) : project
  let goalSymbols = '0.000000'
  if (covered && settings.deadline && progressMicros(fact.delta) > 0n) {
    const plan = cumulativePlan(writes, settings, day)
    const factor = UNIT_FACTORS[settings.unit as keyof typeof UNIT_FACTORS]
    if (plan && factor) {
      const before = progressMicros(fact.new_total) - progressMicros(fact.delta)
      const baseline = Number(before - previous) / 1e6 / factor
      // Prior surplus and the final short day can reduce today's obligation.
      // Falling below a target already paid today never creates a second one.
      if (Number(before) / 1e6 / factor + 1e-9 < plan.target) {
        goalSymbols = goalDecimal(Math.min(plan.rate, Math.max(0, plan.target - baseline)) * factor)
      }
    }
  }
  return { local, eligible, goalSymbols }
}

export function completionLength(settings: StreakPlan, streak: StreakBase) {
  return settings.deadline && settings.streak_enabled && streak.enabled ? streak.history.length : 0
}

// Author and replay from the same owner branch and plan, including calendar
// credits. A global award may still be due when the owner day was already paid.
export function writingGrowth(writes: PlanWrite[], project: StreakBase, current: PlanWrite,
  account: AccountGameBase, at: string, offset: number, lastGoalDay?: string) {
  const { fact, activityThreshold, rewardsEnabled } = current
  const { local, eligible, goalSymbols } = localWritingDay(project, [...writes, current], current)
  const length = local === project || rewardsEnabled === false ? 0 : local.history.length
  const growth = eligible ? globalGrowth(fact.writing_day, project, account, activityThreshold !== undefined,
    { at, offset, rewardsEnabled }, local) : undefined
  const due = rewardsEnabled !== false && activityThreshold !== undefined && (!lastGoalDay || lastGoalDay < fact.writing_day)
  return { length, growth, goalSymbols: due ? goalSymbols : '0.000000' }
}

/** Match game_sync::growth_effect. Only the authenticated owner chain can prove a goal. */
export function streakGrowth(plan: StreakPlan, fact: ProgressFact, previous: bigint, project: StreakBase,
  account: AccountGameBase, payment?: { at: string; offset: number }) {
  if (!meetsGoal(plan, fact, previous)) return
  return globalGrowth(fact.writing_day, project, account, !payment, payment)
}

function globalGrowth(day: string, project: StreakBase, account: AccountGameBase, inherit: boolean,
  payment?: { at: string; offset: number; rewardsEnabled?: boolean }, local?: StreakBase) {
  const before = account.global_streak
  if (!project.enabled || !before.enabled || (before.last_reward_day && before.last_reward_day > day)) return
  const counted = before.history.at(-1)
  // If a different project or a prior surplus already covered today, only
  // a newly extended, longer local series can change the global history.
  if (inherit && local && counted?.day === day) {
    if (counted.frozen || local === project || local.history.length <= before.history.length) return
    const history = structuredClone(local.history)
    const after = { ...before, history, maximum: Math.max(before.maximum, history.length),
      freezes: history.filter(row => row.frozen).length, lost_day: null, lost_length: 0 }
    return { before, after, reward: { coins: '0.000000', experience: '0.000000' } }
  }
  if (before.last_reward_day === day) return

  const after = structuredClone(before)
  const recent = project.history.at(-1)
  // v23 did not import the longer live local series. Preserve its exact replay.
  if (inherit && recent && days(day) - days(recent.day) >= 0 && days(day) - days(recent.day) <= 1 &&
    project.history.length > after.history.length) {
    after.history = structuredClone(project.history)
    if (payment) after.freezes = after.history.filter(row => row.frozen).length
  }
  const last = after.history.at(-1)
  // A missed day needs its own loss transition. Never bridge it with a reward.
  if (last && (last.day > day || last.day === day && last.frozen)) return
  if (last && days(day) - days(last.day) > 1) {
    if (payment?.rewardsEnabled !== false) return
    after.history = []
    after.freezes = 0
  }
  if (last?.day !== day) after.history.push({ day, frozen: false })
  after.maximum = Math.max(after.maximum, after.history.length)
  after.last_reward_day = day
  after.lost_day = null
  after.lost_length = 0
  const reward = payment?.rewardsEnabled === false ? { coins: '0.000000', experience: '0.000000' }
    : payment ? globalReward(account, after.history.length, new Date(payment.at), payment.offset)
    : streakReward(account, after.history.length)
  return { before, after, reward }
}
