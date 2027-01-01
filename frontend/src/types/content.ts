import type { SupportedLanguage } from './api'

export type BackendPlatform = 'desktop' | 'web' | 'ios' | 'android'
export type FrontendTheme = 'system' | 'light' | 'dark'
export type FrontendMotion = 'system' | 'full' | 'reduced'

export type SettingKey =
  | 'game_mode'
  | 'inf_project'
  | 'global_streak'
  | 'streak_mode'
  | 'streak_min_symbols'
  | 'show_written_today_in_all_projects'
  | 'notification_display_time'
  | 'start_day_time'
  | 'language'
  | 'frontend_theme'
  | 'frontend_motion'
  | 'frontend_project_filter'
  | 'frontend_project_sort'
  | 'frontend_stage_sort'
  | 'background_synch'
  | 'check_updates'
  | 'inventory_filter'
  | 'project_filter'
  | 'project_sort'

export interface SettingsValues {
  game_mode?: boolean
  inf_project?: boolean
  global_streak?: boolean
  streak_mode?: 'goal' | 'activity'
  streak_min_symbols?: number
  streak_change_day?: string
  streak_writing_day?: string
  streak_previous_threshold?: number
  show_written_today_in_all_projects?: boolean
  notification_display_time?: number
  start_day_time?: string
  language?: SupportedLanguage
  frontend_theme?: FrontendTheme
  frontend_motion?: FrontendMotion
  frontend_project_filter?: 'all' | 'активен' | 'в архиве' | 'завершен'
  frontend_project_sort?: 'manual' | 'name' | 'deadline' | 'progress' | 'updated'
  frontend_stage_sort?: 'manual' | 'name' | 'deadline' | 'progress' | 'updated'
  background_synch?: boolean
  check_updates?: boolean
  inventory_filter?: string
  project_filter?: string
  project_sort?: string
  user_agreement?: boolean
  developer_mode?: boolean
  [key: string]: unknown
}

export interface PlatformCapabilities {
  local_file_sync: boolean
  background_file_sync: boolean
  native_updates: boolean
  remote_api: boolean
  developer_mode_available?: boolean
}

export interface SettingsResponse {
  values: SettingsValues
  version?: string
  platform: BackendPlatform
  capabilities: PlatformCapabilities
  editable_keys: SettingKey[]
}

export interface HelpSection {
  key: string
  title: string
  content: string
  children: HelpSection[]
}

export interface AgreementContent {
  id: string
  language: SupportedLanguage
  html: string
}
