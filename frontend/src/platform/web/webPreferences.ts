import { decryptAccountObject, encryptAccountObject, type AccountObjectEnvelope } from '@/crypto/accountObjectCrypto'
import type { AccountMasterKey } from '@/crypto'
import { canonical } from '@/cloud/projectMetadataCodec'
import { isSupportedLanguage } from '@/stores/locale'
import { isThemePreference } from '@/stores/theme'
import { isMotionPreference } from '@/stores/motion'
import { PROJECT_SORTS, PROJECT_STATUSES } from '@/types/api'
import { streakPreferenceKeys, validThreshold } from '@/core/progress/streakPreferences'
import type { SettingsValues } from '@/types/content'

export const preferenceKeys = ['start_day_time','language','frontend_theme','frontend_motion','notification_display_time',
  'show_written_today_in_all_projects','game_mode','inf_project','global_streak',...streakPreferenceKeys,'inventory_filter','frontend_stage_sort','frontend_project_sort','frontend_project_filter'] as const
export type PreferenceSnapshot = { revision: number; values: SettingsValues }
const encoder = new TextEncoder()
const context = (userId:string, revision:number) => ({ userId, scope:'account' as const,
  entityType:'web_preferences', entityId:'v1/' + revision })

export function validate(values: SettingsValues, partial = false) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('invalid_preferences')
  if (!partial && streakPreferenceKeys.some(key => key in values) &&
      !streakPreferenceKeys.every(key => key in values)) throw new Error('invalid_preference')
  for (const [key,value] of Object.entries(values)) {
    if (key === 'start_day_time' && typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d:00$/.test(value)) continue
    if (key === 'streak_mode' && (value === 'goal' || value === 'activity')) continue
    if (key === 'streak_min_symbols' && validThreshold(value)) continue
    if (key === 'streak_previous_threshold' && (value === 0 || validThreshold(value))) continue
    if (key === 'streak_change_day' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value) continue
    if (key === 'inventory_filter' && typeof value === 'string' &&
        ['Зелья', 'Предметы', 'Парфюм', 'Награды'].includes(value)) continue
    if (key === 'language' && isSupportedLanguage(value)) continue
    if (key === 'frontend_theme' && isThemePreference(value)) continue
    if (key === 'frontend_motion' && isMotionPreference(value)) continue
    if (key === 'notification_display_time' && typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3600) continue
    if (['show_written_today_in_all_projects','game_mode','inf_project','global_streak'].includes(key) && typeof value === 'boolean') continue
    if ((key === 'frontend_stage_sort' || key === 'frontend_project_sort') && PROJECT_SORTS.some(item => item === value)) continue
    if (key === 'frontend_project_filter' && (value === 'all' || PROJECT_STATUSES.some(item => item === value))) continue
    throw new Error('invalid_preference')
  }
}

export async function sealPreferences(amk: AccountMasterKey, user:string, {revision,values}:PreferenceSnapshot) {
  validate(values)
  const frame = encoder.encode(canonical(values))
  const padded = new Uint8Array(1024)
  try {
    padded.set(frame)
    return await encryptAccountObject(amk,context(user,revision),padded)
  } finally { padded.fill(0); frame.fill(0) }
}

export async function openPreferences(amk: AccountMasterKey, user:string, revision:number, object:AccountObjectEnvelope) {
  const frame = await decryptAccountObject(amk,context(user,revision),object)
  try {
    const end = frame.indexOf(0)
    if (frame.length !== 1024 || end < 0 || frame.subarray(end).some(Boolean)) throw new Error('invalid_padding')
    const raw = new TextDecoder('utf-8',{fatal:true}).decode(frame.subarray(0,end))
    const values: SettingsValues = JSON.parse(raw)
    validate(values)
    if (canonical(values) !== raw) throw new Error('invalid_preferences')
    return {revision,values}
  } finally { frame.fill(0) }
}
