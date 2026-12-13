import type { Project, ProjectSort } from '@/types/api'

type SortFields = Pick<Project, 'name' | 'deadline' | 'updated_at' | 'progress'>

// Both adapters start in manual order. Equal keys must keep that order.
export function compareProjects(sort: ProjectSort | undefined, left: SortFields, right: SortFields): number {
  switch (sort) {
    case 'name': return left.name.localeCompare(right.name)
    case 'progress': return right.progress - left.progress
    case 'updated': return (right.updated_at ?? '').localeCompare(left.updated_at ?? '')
    case 'deadline':
      if (!left.deadline || !right.deadline) return Number(!left.deadline) - Number(!right.deadline)
      return left.deadline.localeCompare(right.deadline)
    default: return 0
  }
}

export function cardPercentage(progress: number): number {
  return Math.min(100, Math.max(0, progress))
}
