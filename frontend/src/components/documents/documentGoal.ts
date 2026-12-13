import type { Project } from '@/types/api'

export function documentGoal(
  entity: Pick<Project, 'today_goal' | 'total' | 'added_today' | 'plan_daily_goal'> | null | undefined,
  documentTotal: number | null,
  cumulative = true,
) {
  if (!entity) return { completed: false, percent: 0 }
  const total = documentTotal ?? entity.total
  const current = Math.max(0, entity.added_today + (total - entity.total))
  const required = cumulative
    ? entity.today_goal === null ? null : entity.today_goal - Math.max(0, entity.total - entity.added_today)
    : entity.plan_daily_goal
  if (required === null) return { completed: false, percent: 0 }
  const completed = cumulative ? total + 1e-9 >= (entity.today_goal ?? Infinity) : current >= required
  const percent = cumulative && completed ? 100 : required <= 0 ? 0 : Math.min(100, current / required * 100)
  return { completed, percent }
}
