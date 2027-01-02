import type { GameCommandResponse } from './game'
import type { ProgressUnit } from '@/core/projects/types'
import type { WritingActivityDay } from '@/core/statistics/writingActivity'

export type { ProgressUnit } from '@/core/projects/types'
export type { Statistics, StatisticsMetrics } from '@/core/statistics/types'
export type UnitCode = ProgressUnit

export const PROJECT_STATUSES = ['активен', 'в архиве', 'завершен'] as const
export const PROJECT_SORTS = ['manual', 'name', 'deadline', 'progress', 'updated'] as const
export const UNIT_CODES: readonly ProgressUnit[] = ['symbols', 'A4', 'author_list', 'ficbook_pages']

export type ProjectStatus = (typeof PROJECT_STATUSES)[number]
export type ProjectSort = (typeof PROJECT_SORTS)[number]
export type WorkMethod = 'manual' | 'sync' | 'app'

export interface ProgressEntry {
  edited_symbols?: number
  writing_day?: string
  id: string
  new_total: number
  new_total_symbols: number
  added: number
  added_symbols: number
  added_progress: number
  created_at: string
}

export interface Project {
  progress_heads?: string[]
  id: string
  name: string
  goal: number | null
  infinite: boolean
  total: number
  progress: number
  deadline: string | null
  status: ProjectStatus
  unit: UnitCode
  created_at: string | null
  updated_at: string | null
  notes_updated_at: string | null
  mindmap_updated_at: string | null
  completed_at: string | null
  personal_goal: number
  today_goal: number | null
  planning_date: string
  plan_daily_goal: number | null
  added_today: number
  activity_today?: number
  shared_activity_streak?: boolean
  remaining: number | null
  streak_enabled: boolean
  streak_status: string | null
  streak_length: number
  max_streak: number
  auto_freeze: boolean
  progress_entries: ProgressEntry[]
  project_notes: Array<Record<string, unknown>>
  mindmap: Record<string, unknown> | null
  stages: Project[]
  stages_enabled: boolean
  combine_stage_mindmaps: boolean
  parent_project_id: string | null
  cover_image: string | null
  folder_id: string | null
  sync_available: boolean
  work_method: WorkMethod
}

export interface ProjectFolder {
  id: string
  name: string
}

export interface StageCreate {
  name: string
  goal?: number | null
  infinite?: boolean
  total?: number
  deadline?: string | null
  personal_goal?: number
  streak_enabled?: boolean
  auto_freeze?: boolean
  work_method?: WorkMethod
}

export interface ProjectCreate extends StageCreate {
  unit?: UnitCode
  stages_enabled?: boolean
  stages?: StageCreate[]
  combine_stage_mindmaps?: boolean
  cover_image?: string | null
  folder_id?: string | null
}

export interface EntityUpdate {
  name?: string
  goal?: number
  infinite?: boolean
  total?: number
  unit?: UnitCode
  deadline?: string | null
  personal_goal?: number
  streak_enabled?: boolean
  auto_freeze?: boolean
  work_method?: WorkMethod
  recalculate_plan?: boolean
  confirm_daily_goal_increase?: boolean
}

export interface ProjectUpdate extends EntityUpdate {
  stages_enabled?: boolean
  combine_stage_mindmaps?: boolean
  cover_image?: string | null
  folder_id?: string | null
}

export interface ProjectListQuery {
  status?: ProjectStatus
  search?: string
  sort?: ProjectSort
}

export interface ProgressCreate {
  edited_symbols?: number
  expected_heads?: string[]
  new_total: number
  stage_id?: string | null
}

export interface ProgressResult {
  project: Project
  entry: ProgressEntry
  added_symbols: number
  game: GameCommandResponse | null
  warning: string | null
}

export interface TodayProjectSummary {
  id: string
  name: string
  symbols: number
  unit: UnitCode
  value: number
}

export interface TodaySummary {
  date: string
  symbols: number
  projects: TodayProjectSummary[]
  activity?: WritingActivityDay[]
}

export interface GlobalStreakSummary {
  enabled: boolean
  status: string
  length: number
  max_length: number
  writing_day?: string
  history?: Array<{ day: string; frozen: boolean }>
  forecast?: {
    kind: 'start' | 'extend'
    length: number
    coins: number
    experience: number
    pending?: boolean
    effects?: Array<{ name: string; coins: number; experience: number }>
  } | null
}

export type GlobalStreakLoader = (signal: AbortSignal) => Promise<GlobalStreakSummary | null>

export interface LanguageOption {
  code: SupportedLanguage
  display_name: string
}

export type SupportedLanguage = 'ru' | 'en' | 'es' | 'de' | 'fr' | 'pt_BR'

export interface HealthResponse {
  status: 'ok'
  version: string
}
