import { statisticsInputFor } from '@/services/statisticsAdapter'
import { cumulativePlan } from './cumulativePlan'
import { priorDayActivity, type StreakPlan } from './streakGrowth'
import { projectStreakView } from './streakView'
import { progressPercentage, remainingToGoal, todayIsoDate } from '@/core/projects/calculations'
import { calculatePureStatistics } from '@/core/statistics/calculations'
import { UNIT_FACTORS } from '@/core/projects/units'
import { progressDisplay } from '@/cloud/progressTransition'
import { progressMicros } from '@/cloud/progressCodec'
import type { Project } from '@/types/api'
import type { BrowserCloudAccountSession } from './cloudAccountSession'

type Snapshot = Awaited<ReturnType<BrowserCloudAccountSession['readRecoveryProject']>>

export function projectDetail(snapshot: Snapshot, webCreated: boolean, now = new Date()) {
  const day = todayIsoDate(now)
  const unknown: string[] = []
  const root = snapshot.project
  function entity(id: string, name: string, data: Record<string, unknown>, stages: Project[] = []): Project {
    const parent = id === root.id ? null : root.id
    const game = snapshot.games?.find(value => value.event.header.stage_id === (parent ? id : null))
    const chain = snapshot.progress?.find(value => value.stage_id === (parent ? id : null))
    const streak = projectStreakView(game?.displayStreak ?? game?.state.streak, day, webCreated && !chain?.entries.length
      && stages.every(stage => !stage.progress_entries.length))
    const unit = (data.unit ?? chain?.unit ?? root.unit ?? 'symbols') as Project['unit']
    const goal = Number(data.goal ?? chain?.goal) || null
    const infinite = Boolean(data.infinite ?? goal === null)
    const total = stages.length ? stages.reduce((sum, stage) => sum + stage.total, 0) : chain?.total ?? 0
    if (stages.length ? stages.some(stage => unknown.includes(stage.id) || stage.unit !== unit) : !chain && !webCreated) unknown.push(id)
    const progress_entries = chain?.entries.map(f => ({
      id: f.entry_id, edited_symbols: f.edited_symbols, new_total: f.total, new_total_symbols: Number(progressMicros(f.new_total)) / 1e6,
      added: f.added, added_symbols: f.added_symbols, added_progress: progressPercentage({total: f.added_symbols / UNIT_FACTORS[unit], goal, infinite}),
      created_at: f.occurred_at ?? f.writing_time!, writing_day: f.writing_day,
    })) ?? []
    // The synced Desktop projection rounds the net symbol change once per
    // owner, then sums the displayed stage values (progress_sync.rs).
    const added = stages.length ? stages.reduce((sum, stage) => sum + stage.added_today, 0)
      : progressDisplay(chain?.entries.reduce((sum, fact) =>
        fact.writing_day === day ? sum + progressMicros(fact.delta) : sum, 0n) ?? 0n, unit)
    const deadline = typeof data.deadline === 'string' ? data.deadline : null
    const daily = Number(data.personal_goal) || 0
    // Match Desktop daily_goals.rs. Calendar dates are independent of DST.
    const storedStatus = data.status ?? root.status ?? 'активен'
    const status = (storedStatus === 'active' ? 'активен' : storedStatus) as Project['status']
    let plan: number | null = null
    let target: number | null = null
    if (status === 'активен' && !unknown.includes(id)) {
      if (daily > 0 || deadline) {
        const baseline = Math.max(0, total - added)
        const days = deadline ? (Date.parse(deadline.slice(0, 10)) - Date.parse(day)) / 86400000 : 0
        const elapsed = typeof data.planning_date === 'string'
          ? (Date.parse(day) - Date.parse(data.planning_date)) / 86400000 : -1
        const anchored = elapsed >= 0 && typeof data.today_goal === 'number' && Number(data.plan_daily_goal) > 0
        plan = anchored ? Number(data.plan_daily_goal)
          : daily || Math.max(0, (goal ?? total) - baseline) / Math.max(1, days + 1)
        target = anchored ? Number(data.today_goal) + elapsed * plan : baseline + plan
        if (deadline && goal !== null) target = days <= 0 ? goal : Math.min(goal, target)
        const proven = cumulativePlan(game?.writes ?? [], {
          status, deadline, goal, unit, infinite, personal_goal: daily, streak_enabled: data.streak_enabled === true,
        } as StreakPlan, day)
        if (proven) { plan = proven.rate; target = proven.target }
      } else {
        const included = stages.filter(stage => stage.status !== 'в архиве')
        const rate = included.reduce((sum, stage) => sum + (stage.plan_daily_goal ?? 0), 0)
        if (rate > 0) {
          plan = rate
          target = included.reduce((sum, stage) => sum + (stage.today_goal ?? stage.total), 0)
        }
      }
    }
    return {
      id, name, goal, infinite, unit, total, deadline, progress_entries,
      progress_heads: chain ? [chain.event_id] : undefined, stages, stages_enabled: data.stages_enabled === true || !!stages.length,
      parent_project_id: parent, status,
      created_at: typeof data.created_at === 'string' ? data.created_at : null,
      updated_at: typeof data.updated_at === 'string' ? data.updated_at : null,
      completed_at: status === 'завершен' && typeof data.completed_at === 'string' ? data.completed_at : null,
      progress: progressPercentage({goal, infinite, total}), remaining: remainingToGoal({goal, infinite, total}),
      personal_goal: daily, added_today: added, plan_daily_goal: plan, planning_date: day,
      activity_today: unknown.includes(id) ? undefined : stages.length
        ? stages.reduce((sum, stage) => sum + (stage.activity_today ?? 0), 0)
        : Number(priorDayActivity(chain?.entries ?? [], day)) / 1e6,
      today_goal: target,
      work_method: data.work_method === 'sync' || data.work_method === 'app' ? data.work_method : 'manual',
      streak_enabled: data.streak_enabled === true, streak_length: streak?.length ?? 0, max_streak: streak?.max_length ?? 0, streak_status: streak?.status ?? null, auto_freeze: data.auto_freeze === true,
      notes_updated_at: null, mindmap_updated_at: null, project_notes: [], mindmap: null,
      combine_stage_mindmaps: data.combine_stage_mindmaps === true, cover_image: null, folder_id: null, sync_available: false,
    }
  }
  const stages = snapshot.stages.map(stage => {
    const row = entity(stage.id, stage.name, {...stage.portable, ...stage.settings})
    // Desktop publishes the initial batch with one shared transport timestamp.
    // Only later edits and actual activity tell us when each stage changed.
    let latest = -Infinity
    for (const date of [stage.editedAt, row.created_at, stage.portable?.completed_at,
      ...row.progress_entries.map(entry => entry.created_at)]) {
      if (!date) continue
      const time = Date.parse(date)
      if (time > latest) latest = time
    }
    row.updated_at = Number.isFinite(latest) ? new Date(latest).toISOString() : null
    return row
  })
  const project = entity(root.id, root.name, {...root.payload, ...root}, stages)
  function statistics(id: string) {
    const scope = stages.find(stage => stage.id === id) ?? project
    if (unknown.includes(scope.id)) return null
    const stageId = scope === project ? undefined : scope.id
    const pure = calculatePureStatistics(statisticsInputFor(project, stageId))
    const game = snapshot.games?.find(value => value.event.header.stage_id === (stageId ?? null))
    if (!game) return pure
    return {
      ...pure,
      metrics: {
        ...pure.metrics,
        current_streak: scope.streak_length,
        max_streak: scope.max_streak,
        freezes_used: (game.displayStreak ?? game.state.streak).freezes,
      },
    }
  }
  return {project, unknown, statistics}
}
