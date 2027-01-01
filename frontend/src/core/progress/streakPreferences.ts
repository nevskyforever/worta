import type { SettingsValues } from '@/types/content'
import type { Project } from '@/types/api'

export const streakPreferenceKeys = ['streak_mode', 'streak_min_symbols', 'streak_change_day', 'streak_previous_threshold'] as const

export const maxActivitySymbols = 1_000_000_000

export function validThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= maxActivitySymbols
}

// The saved choice takes effect after the writing day of the edit. Zero is
// reserved for the previous goal-only rule and is never an activity threshold.
export function activityThreshold(settings: SettingsValues | undefined, day: string): number | undefined {
  if (settings?.streak_change_day && day <= settings.streak_change_day) {
    return validThreshold(settings.streak_previous_threshold) ? settings.streak_previous_threshold : undefined
  }
  if (settings?.streak_mode !== 'activity') return undefined
  return validThreshold(settings.streak_min_symbols) ? settings.streak_min_symbols : 1
}

export function scheduleStreakChange(previous: SettingsValues, patch: SettingsValues, day: string): SettingsValues {
  if (patch.streak_mode === undefined && patch.streak_min_symbols === undefined) return patch
  return {
    ...patch,
    streak_mode: patch.streak_mode ?? previous.streak_mode ?? 'goal',
    streak_min_symbols: patch.streak_min_symbols ?? previous.streak_min_symbols ?? 1,
    streak_change_day: day,
    streak_previous_threshold: activityThreshold(previous, day) ?? 0,
  }
}

type StreakOwner = Pick<Project, 'streak_enabled' | 'infinite' | 'deadline' | 'personal_goal'>

// A project with its own tracked plan takes precedence over its stages.
// Otherwise a stage owns its own streak, even without a deadline in activity mode.
export function showProjectStreak(owner: StreakOwner, stageCount: number, threshold?: number): boolean {
  const ownPlan = !owner.infinite && (!!owner.deadline || owner.personal_goal > 0)
  return owner.streak_enabled && (ownPlan || threshold !== undefined && !stageCount)
}

export function displayedStreak(project: Project, stage?: Project | null, threshold?: number): Project | null {
  if (showProjectStreak(project, project.stages.length, threshold)) return project
  return stage && showProjectStreak(stage, 0, threshold) ? stage : null
}
