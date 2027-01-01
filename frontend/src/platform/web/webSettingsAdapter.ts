import { scheduleStreakChange } from '@/core/progress/streakPreferences'
import { writingDate } from './writingDay'
import { computed, ref, watch, type InjectionKey, type Ref } from 'vue'
import { useLocaleStore } from '@/stores/locale'
import { useMotionStore } from '@/stores/motion'
import { useNotificationsStore } from '@/stores/notifications'
import { useThemeStore } from '@/stores/theme'
import type { SettingsResponse, SettingsValues } from '@/types/content'
import type { BrowserCloudAccountSession } from './cloudAccountSession'
import { preferenceKeys, type PreferenceSnapshot } from './webPreferences'

export const webSettingsKey: InjectionKey<ReturnType<typeof webSettingsAdapter>> = Symbol('webSettings')

export function webSettingsAdapter(session:BrowserCloudAccountSession, unlocked:Ref<boolean>) {
  const theme = useThemeStore(), locale = useLocaleStore(), motion = useMotionStore()
  const notifications = useNotificationsStore()
  const snapshot = ref<PreferenceSnapshot>()
  const clock = ref(new Date())
  const planningDay = computed(() => writingDate(clock.value, snapshot.value?.values.start_day_time))
  const failed = ref(false)
  let controller: AbortController | undefined
  let pending: Promise<void> | undefined
  const report = ():SettingsResponse => {
    if (!snapshot.value) throw new Error('preferences_unavailable')
    return {
      platform:'web', editable_keys:preferenceKeys.filter(key => key !== 'streak_change_day' && key !== 'streak_previous_threshold'), version:window.__NFPROGRESS_RUNTIME__?.version,
      capabilities:{local_file_sync:false, background_file_sync:false, native_updates:false, remote_api:true},
      values:{language:locale.language, frontend_theme:theme.preference, frontend_motion:motion.preference,
        game_mode:true, global_streak:true, notification_display_time:10, show_written_today_in_all_projects:true, ...snapshot.value.values},
    }
  }
  async function apply(data:PreferenceSnapshot, signal:AbortSignal) {
    signal.throwIfAborted()
    const {values} = data
    if (values.language && values.language !== locale.language) await locale.setLanguage(values.language)
    signal.throwIfAborted()
    if (values.frontend_theme) theme.setPreference(values.frontend_theme)
    if (values.frontend_motion) motion.setPreference(values.frontend_motion)
    notifications.setDurationSeconds(values.notification_display_time ?? 10)
    snapshot.value = data
    failed.value = false
  }
  async function load(signal:AbortSignal) {
    try { await apply(await session.preferences(signal),signal) }
    catch (error) {
      if (!signal.aborted) failed.value = true
      throw error
    }
  }
  watch(unlocked, (active, _, cleanup) => {
    snapshot.value = undefined
    failed.value = false
    pending = undefined
    controller = undefined
    if (!active) return
    const scope = new AbortController()
    controller = scope
    clock.value = new Date()
    const timer = window.setInterval(() => { clock.value = new Date() }, 15000)
    cleanup(() => {
      window.clearInterval(timer)
      scope.abort()
    })
    pending = load(scope.signal).catch(() => undefined)
  }, {immediate:true, flush:'sync'})
  async function get(signal:AbortSignal) {
    if (!controller) throw new Error('key_locked')
    const active = AbortSignal.any([controller.signal,signal])
    await pending
    active.throwIfAborted()
    await load(active)
    return report()
  }
  async function update(patch:SettingsValues) {
    const signal = controller?.signal
    if (!signal) throw new Error('key_locked')
    const save = async () => {
      signal.throwIfAborted()
      if (!snapshot.value) await load(signal)
      const prior = snapshot.value!
      const day = writingDate(new Date(), patch.start_day_time ?? prior.values.start_day_time)
      await apply(await session.savePreferences(prior, scheduleStreakChange(prior.values, patch, day), signal), signal)
    }
    const task = Promise.resolve(pending).then(save)
    pending = task.catch(() => { if (!signal.aborted) failed.value = true })
    await task
    signal.throwIfAborted()
    return report()
  }
  return {get,update,snapshot,failed,planningDay, get appearanceScope() { return session.currentIdentity?.local_account_id }, get diagnostics() { return session.diagnostics }}
}
