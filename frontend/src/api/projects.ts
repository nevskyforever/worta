import { afterAccountWrite, afterProgressWrite, afterProjectWrite } from '@/services/localNoteWrites'
import { requireDesktopRuntime } from '@/platform/runtime'
import { diagnostics } from '@/diagnostics/service'
import { apiRequest } from './client'
import { invoke } from '@tauri-apps/api/core'
import { getProjectReadRepository } from '@/infrastructure/projects/projectReadRepository'
import { TauriProgressRepository } from '@/infrastructure/tauri/progressRepository'
import { settingsApi } from './settings'
import { symbolMicros, writingActivity } from '@/core/statistics/writingActivity'
import type { ProjectMetadataPatch } from '@/core/repositories/projectMetadata'
import type {
  ProgressCreate,
  ProgressResult,
  Project,
  ProjectCreate,
  ProjectListQuery,
  ProjectFolder,
  ProjectUpdate,
  EntityUpdate,
  GlobalStreakSummary,
  StageCreate,
  Statistics,
  TodaySummary,
} from '@/types/api'

function projectPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}`
}

function stagePath(projectId: string, stageId: string): string {
  return `${projectPath(projectId)}/stages/${encodeURIComponent(stageId)}`
}

function queryString(query: ProjectListQuery): string {
  const params = new URLSearchParams()
  if (query.status) params.set('status', query.status)
  if (query.search?.trim()) params.set('search', query.search.trim())
  if (query.sort) params.set('sort', query.sort)
  const encoded = params.toString()
  return encoded ? `?${encoded}` : ''
}

function desktopRuntime(): boolean {
  return typeof window !== 'undefined' && window.__TAURI_INTERNALS__ !== undefined
}

function desktopProjectCreate(payload: ProjectCreate): Record<string, unknown> {
  return {
    name: payload.name, goal: payload.goal, infinite: payload.infinite ?? false,
    total: payload.total ?? 0, deadline: payload.deadline ?? null,
    personalGoal: payload.personal_goal ?? 0, streakEnabled: payload.streak_enabled ?? true,
    autoFreeze: payload.auto_freeze ?? true, workMethod: payload.work_method ?? 'manual',
    unit: payload.unit ?? 'symbols', stagesEnabled: payload.stages_enabled ?? false,
    combineStageMindmaps: payload.combine_stage_mindmaps ?? false,
    coverImage: payload.cover_image ?? null, folderId: payload.folder_id ?? null,
    stages: (payload.stages ?? []).map((stage) => ({
      name: stage.name, goal: stage.goal, infinite: stage.infinite ?? false,
      total: stage.total ?? 0, deadline: stage.deadline ?? null,
      personalGoal: stage.personal_goal ?? 0, streakEnabled: stage.streak_enabled ?? true,
      autoFreeze: stage.auto_freeze ?? true, workMethod: stage.work_method ?? 'manual',
    })),
  }
}

function desktopStageCreate(payload: StageCreate): Record<string, unknown> {
  return {
    name: payload.name, goal: payload.goal, infinite: payload.infinite ?? false,
    total: payload.total ?? 0, deadline: payload.deadline ?? null,
    personalGoal: payload.personal_goal ?? 0, streakEnabled: payload.streak_enabled ?? true,
    autoFreeze: payload.auto_freeze ?? true, workMethod: payload.work_method ?? 'manual',
  }
}

function desktopEntityPatch(payload: EntityUpdate): Record<string, unknown> {
  return {
    ...((payload as ProjectUpdate).folder_id !== undefined ? { folderId: (payload as ProjectUpdate).folder_id } : {}),
    ...((payload as ProjectUpdate).cover_image !== undefined ? { coverImage: (payload as ProjectUpdate).cover_image } : {}),
    ...(payload.name !== undefined ? { name: payload.name } : {}),
    ...(payload.goal !== undefined ? { goal: payload.goal } : {}),
    ...(payload.infinite !== undefined ? { infinite: payload.infinite } : {}),
    ...(payload.total !== undefined ? { total: payload.total } : {}),
    ...(payload.deadline !== undefined ? { deadline: payload.deadline } : {}),
    ...(payload.personal_goal !== undefined ? { personalGoal: payload.personal_goal } : {}),
    ...(payload.streak_enabled !== undefined ? { streakEnabled: payload.streak_enabled } : {}),
    ...(payload.auto_freeze !== undefined ? { autoFreeze: payload.auto_freeze } : {}),
    ...(payload.work_method !== undefined ? { workMethod: payload.work_method } : {}),
    ...(payload.recalculate_plan !== undefined ? { recalculatePlan: payload.recalculate_plan } : {}),
    ...(payload.confirm_daily_goal_increase !== undefined ? { confirmDailyGoalIncrease: payload.confirm_daily_goal_increase } : {}),
  }
}

function symbolsToUnit(symbols: number, unit: Project['unit']): number {
  const factors: Record<Project['unit'], number> = {
    symbols: 1, A4: 1800, author_list: 40000, ficbook_pages: 4500,
  }
  const value = symbols / factors[unit]
  return unit === 'symbols' ? value : unit === 'author_list' ? Math.round(value * 10) / 10 : Math.ceil(value)
}

async function nativeTodaySummary(projects: Project[], startTime?: string): Promise<TodaySummary> {
  const date = await projectsApi.currentWritingDay()
  const activity = writingActivity(projects, date, entry => symbolMicros(entry.added_symbols), startTime)
  const today = activity.at(-1)!
  const units = new Map(projects.map(project => [project.id, project.unit]))
  const summaries = today.projects.filter(row => row.symbols > 0).map(({id, name, symbols}) => {
    const unit = units.get(id)!
    return {id, name, symbols, unit, value: symbolsToUnit(symbols, unit)}
  })
  return { date, symbols: today.symbols, projects: summaries, activity }
}

export const projectsApi = {
  list(query: ProjectListQuery = {}, signal?: AbortSignal): Promise<Project[]> {
    if (desktopRuntime()) return getProjectReadRepository().listProjects(query, signal)
    return apiRequest<Project[]>(`/api/projects${queryString(query)}`, { signal })
  },

  folders(signal?: AbortSignal): Promise<ProjectFolder[]> {
    if (desktopRuntime()) return invoke<ProjectFolder[]>('list_project_folders')
    return apiRequest<ProjectFolder[]>('/api/projects/folders', { signal })
  },

  createFolder(name: string): Promise<ProjectFolder> {
    if (desktopRuntime()) return invoke<ProjectFolder>('create_project_folder', { name }).then(afterAccountWrite)
    return apiRequest<ProjectFolder>('/api/projects/folders', { method: 'POST', body: { name } })
  },

  updateFolder(folderId: string, name: string): Promise<ProjectFolder> {
    if (desktopRuntime()) return invoke<ProjectFolder>('update_project_folder', { folderId, name }).then(afterAccountWrite)
    return apiRequest<ProjectFolder>(`/api/projects/folders/${encodeURIComponent(folderId)}`, {
      method: 'PATCH', body: { name },
    })
  },

  removeFolder(folderId: string): Promise<void> {
    if (desktopRuntime()) return invoke<void>('delete_project_folder', { folderId }).then(afterAccountWrite)
    return apiRequest<void>(`/api/projects/folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' })
  },

  async reorderFolders(folderIds: string[]): Promise<void> {
    requireDesktopRuntime()
    return invoke<void>('reorder_project_folders', { folderIds }).then(afterAccountWrite)
  },

  reorder(projectIds: string[]): Promise<Project[]> {
    if (desktopRuntime()) return diagnostics.observe('desktop_projects', 'projects', 'reorder',
      invoke<Project[]>('reorder_projects', { projectIds })).then(afterAccountWrite)
    return apiRequest<Project[]>('/api/projects/order', {
      method: 'PUT', body: { project_ids: projectIds },
    })
  },

  get(projectId: string, signal?: AbortSignal): Promise<Project> {
    if (desktopRuntime()) {
      return getProjectReadRepository().getProject(projectId, signal).then((project) => {
        if (!project) throw new Error('Проект не найден.')
        return project
      })
    }
    return apiRequest<Project>(projectPath(projectId), { signal })
  },

  currentWritingDay(): Promise<string> {
    if (desktopRuntime()) return invoke<string>('get_current_writing_day')
    return projectsApi.today().then(summary => summary.date)
  },

  today(signal?: AbortSignal, startTime?: string): Promise<TodaySummary> {
    if (desktopRuntime()) {
      return getProjectReadRepository().listProjects({}, signal).then(rows => nativeTodaySummary(rows, startTime))
    }
    return apiRequest<TodaySummary>('/api/projects/today', { signal })
  },

  async globalStreak(signal?: AbortSignal): Promise<GlobalStreakSummary> {
    if (desktopRuntime()) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const settings = await settingsApi.get(signal)
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (settings.values.global_streak !== true) {
        return { enabled: false, status: 'Off', length: 0, max_length: 0 }
      }
      const { global_streak: streak } = await invoke<{ global_streak?: Partial<GlobalStreakSummary> }>('game_state')
      return {
        enabled: true,
        status: typeof streak?.status === 'string' ? streak.status : 'No',
        length: typeof streak?.length === 'number' ? streak.length : 0,
        max_length: typeof streak?.max_length === 'number' ? streak.max_length : 0,
        writing_day: streak?.writing_day,
        history: streak?.history,
        forecast: streak?.forecast,
      }
    }
    return apiRequest<GlobalStreakSummary>('/api/projects/streaks/global', { signal })
  },

  create(payload: ProjectCreate): Promise<Project> {
    if (desktopRuntime()) return diagnostics.run('projects', 'create', () => invoke<Project>('create_project', { command: desktopProjectCreate(payload) }))
    return apiRequest<Project>('/api/projects', { method: 'POST', body: payload })
  },

  update(projectId: string, payload: ProjectUpdate): Promise<Project> {
    if (desktopRuntime()) return diagnostics.run('projects', 'update', () => invoke<Project>('update_project', { projectId, patch: desktopEntityPatch(payload) })).then(afterProjectWrite(projectId))
    return apiRequest<Project>(projectPath(projectId), { method: 'PATCH', body: payload })
  },

  updateMetadata(projectId: string, patch: ProjectMetadataPatch): Promise<Project> {
    return apiRequest<Project>(`${projectPath(projectId)}/metadata`, { method: 'PATCH', body: patch })
  },

  remove(projectId: string): Promise<void> {
    if (desktopRuntime()) return diagnostics.observe('desktop_projects', 'projects', 'remove',
      invoke<void>('delete_project', { command: { projectId } })).then(afterProjectWrite(projectId))
    return apiRequest<void>(projectPath(projectId), { method: 'DELETE' })
  },

  setArchived(projectId: string, archived: boolean): Promise<Project> {
    if (desktopRuntime()) return diagnostics.observe('desktop_projects', 'projects', 'update',
      invoke<Project>('set_project_archived', { command: { projectId, archived } })).then(afterProjectWrite(projectId))
    return apiRequest<Project>(`${projectPath(projectId)}/archive`, {
      method: 'POST',
      body: { archived },
    })
  },

  complete(projectId: string): Promise<Project> {
    if (desktopRuntime()) return diagnostics.observe('desktop_projects', 'projects', 'update',
      invoke<Project>('complete_project', { command: { projectId } })).then(afterProgressWrite)
    return apiRequest<Project>(`${projectPath(projectId)}/complete`, { method: 'POST' })
  },

  createStage(projectId: string, payload: StageCreate): Promise<Project> {
    if (desktopRuntime()) return diagnostics.run('stages', 'create', () => invoke<Project>('create_stage', { projectId, command: desktopStageCreate(payload) })).then(afterProjectWrite(projectId))
    return apiRequest<Project>(`${projectPath(projectId)}/stages`, {
      method: 'POST',
      body: payload,
    })
  },

  updateStage(projectId: string, stageId: string, payload: EntityUpdate): Promise<Project> {
    if (desktopRuntime()) return diagnostics.run('stages', 'update', () => invoke<Project>('update_stage', { projectId, stageId, patch: desktopEntityPatch(payload) })).then(afterProjectWrite(projectId))
    return apiRequest<Project>(stagePath(projectId, stageId), {
      method: 'PATCH',
      body: payload,
    })
  },

  removeStage(projectId: string, stageId: string): Promise<void> {
    if (desktopRuntime()) return diagnostics.observe('desktop_stages', 'stages', 'remove',
      invoke<void>('delete_stage', { command: { projectId, stageId } })).then(afterProjectWrite(projectId))
    return apiRequest<void>(stagePath(projectId, stageId), { method: 'DELETE' })
  },

  reorderStages(projectId: string, stageIds: string[]): Promise<Project> {
    if (desktopRuntime()) return diagnostics.run('stages', 'reorder', () => invoke<Project>('reorder_stages', { command: { projectId, stageIds } })).then(afterProjectWrite(projectId))
    return apiRequest<Project>(`${projectPath(projectId)}/stages/order`, {
      method: 'PUT',
      body: { stage_ids: stageIds },
    })
  },

  completeStage(projectId: string, stageId: string): Promise<Project> {
    if (desktopRuntime()) return diagnostics.observe('desktop_stages', 'stages', 'update',
      invoke<Project>('complete_stage', { command: { projectId, stageId } })).then(afterProgressWrite)
    return apiRequest<Project>(`${stagePath(projectId, stageId)}/complete`, { method: 'POST' })
  },

  recordProgress(projectId: string, payload: ProgressCreate): Promise<ProgressResult> {
    if (desktopRuntime()) {
      return new TauriProgressRepository().add({ kind: 'manual', projectId, stageId: payload.stage_id,
        newTotal: payload.new_total, ...(payload.edited_symbols !== undefined ? { editedSymbols: payload.edited_symbols } : {}), expectedHeads: payload.expected_heads })
    }
    return apiRequest<ProgressResult>(`${projectPath(projectId)}/progress`, {
      method: 'POST',
      body: payload,
    })
  },

  deleteProgress(projectId: string, entryId: string, stageId?: string): Promise<Project> {
    if (desktopRuntime()) {
      return new TauriProgressRepository().remove({ projectId, entryId, stageId })
    }
    const params = new URLSearchParams()
    if (stageId) params.set('stage_id', stageId)
    const encoded = params.toString()
    const suffix = encoded ? `?${encoded}` : ''
    return apiRequest<Project>(
      `${projectPath(projectId)}/progress/${encodeURIComponent(entryId)}${suffix}`,
      { method: 'DELETE' },
    )
  },

  statistics(projectId: string, stageId?: string): Promise<Statistics> {
    const params = new URLSearchParams()
    if (stageId) params.set('stage_id', stageId)
    const encoded = params.toString()
    const suffix = encoded ? `?${encoded}` : ''
    return apiRequest<Statistics>(`${projectPath(projectId)}/statistics${suffix}`)
  },
}
