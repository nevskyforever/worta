import { automaticDailyGoal, progressPercentage, remainingToGoal, todayIsoDate } from '@/core/projects/calculations'
import { calculatePureStatistics } from '@/core/statistics/calculations'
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
    const chain = snapshot.progress?.find(value => value.stage_id === (parent ? id : null))
    const unit = (data.unit ?? chain?.unit ?? root.unit ?? 'symbols') as Project['unit']
    const goal = Number(data.goal ?? chain?.goal) || null
    const infinite = Boolean(data.infinite ?? goal === null)
    const total = stages.length ? stages.reduce((sum, stage) => sum + stage.total, 0) : chain?.total ?? 0
    if (stages.length ? stages.some(stage => unknown.includes(stage.id) || stage.unit !== unit) : !chain && !webCreated) unknown.push(id)
    const progress_entries = chain?.entries.map(f => ({
      id: f.entry_id, new_total: f.total, new_total_symbols: Number(progressMicros(f.new_total)) / 1e6,
      added: f.added, added_symbols: f.added_symbols, added_progress: progressPercentage({total: f.added, goal, infinite}),
      created_at: f.occurred_at ?? f.writing_time!, writing_day: f.writing_day,
    })) ?? []
    const added = stages.length ? stages.reduce((sum, stage) => sum + stage.added_today, 0)
      : progress_entries.reduce((sum, f) => sum + (f.writing_day === day ? f.added : 0), 0)
    const deadline = typeof data.deadline === 'string' ? data.deadline : null
    const daily = Number(data.personal_goal) || 0
    const plan = daily || (deadline && goal ? automaticDailyGoal(goal, total, deadline, unit, now, added) : null)
    const target = Math.max(0, total - added) + (plan ?? 0)
    return {
      id, name, goal, infinite, unit, total, deadline, progress_entries, stages, stages_enabled: data.stages_enabled === true || !!stages.length,
      parent_project_id: parent, status: (data.status ?? root.status ?? 'активен') as Project['status'],
      created_at: typeof data.created_at === 'string' ? data.created_at : null,
      updated_at: typeof data.updated_at === 'string' ? data.updated_at : null,
      progress: progressPercentage({goal, infinite, total}), remaining: remainingToGoal({goal, infinite, total}),
      personal_goal: daily, added_today: added, plan_daily_goal: plan, planning_date: day,
      today_goal: plan && !unknown.includes(id) ? Math.min(goal ?? target, target) : null,
      work_method: data.work_method === 'sync' || data.work_method === 'app' ? data.work_method : 'manual',
      streak_enabled: data.streak_enabled === true, streak_length: 0, max_streak: 0, streak_status: null, auto_freeze: data.auto_freeze === true,
      notes_updated_at: null, mindmap_updated_at: null, completed_at: null, project_notes: [], mindmap: null,
      combine_stage_mindmaps: data.combine_stage_mindmaps === true, cover_image: null, folder_id: null, sync_available: false,
    }
  }
  const stages = snapshot.stages.map(stage => entity(stage.id, stage.name, {...stage.portable, ...stage.settings}))
  const project = entity(root.id, root.name, {...root.payload, ...root}, stages)
  function statistics(id: string) {
    const scope = stages.find(stage => stage.id === id) ?? project
    if (unknown.includes(scope.id)) return null
    return calculatePureStatistics({
      entityId: scope.id, createdAt: scope.created_at, planningDate: day, unit: scope.unit, total: scope.total,
      progressEntries: (scope.stages.length ? scope.stages : [scope]).flatMap(item => item.progress_entries.map(f => ({
        createdAt: f.created_at, writingDay: f.writing_day, addedSymbols: f.added_symbols,
      }))),
    })
  }
  return {project, unknown, statistics}
}
