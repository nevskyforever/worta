import { invoke } from '@tauri-apps/api/core'
import { diagnostics } from '@/diagnostics/service'

import type { SettingsValues } from '@/types/content'

export interface SettingsRepository {
  getAll(): Promise<SettingsValues>
  set<K extends keyof SettingsValues>(key: K, value: SettingsValues[K]): Promise<void>
  setAll(values: SettingsValues): Promise<void>
}

export class SQLiteSettingsRepository implements SettingsRepository {
  getAll(): Promise<SettingsValues> {
    return diagnostics.observe('desktop_settings', 'settings', 'load', invoke<SettingsValues>('get_settings'))
  }

  set<K extends keyof SettingsValues>(key: K, value: SettingsValues[K]): Promise<void> {
    return this.setAll({ [key]: value })
  }

  setAll(values: SettingsValues): Promise<void> {
    return diagnostics.observe('desktop_settings', 'settings', 'save', invoke<void>('set_settings', { values }))
  }
}
