import { invoke } from '@tauri-apps/api/core'
import type { SettingsValues } from '@/types/content'
import { preferenceKeys, validate, type PreferenceSnapshot } from '@/platform/web/webPreferences'
import { readPreferences, writePreferences, type PreferenceContext } from './sharedPreferences'
import { canonical } from './projectMetadataCodec'

export type PreferenceChoice = 'local' | 'server'
export class PreferenceConflict extends Error {
  readonly code = 'preferences_changed'
}

// SQLite also contains machine-specific and legacy settings. Only the shared
// schema can enter an account envelope, even on first connection.
export function sharedValues(raw: SettingsValues) {
  const values: SettingsValues = {}
  for (const key of preferenceKeys) {
    let value = raw[key]
    if (key === 'start_day_time' && typeof value === 'string' && value.length === 5) value += ':00'
    if (value === undefined) continue
    const entry = { [key]: value }
    try { validate(entry) } catch { continue }
    Object.assign(values, entry)
  }
  return values
}

export function mergePreferences(base: PreferenceSnapshot | undefined, local: SettingsValues,
  remote: PreferenceSnapshot, choice?: PreferenceChoice) {
  if (base) {
    validate(base.values)
    if (!Number.isSafeInteger(base.revision) || base.revision < 0 || base.revision > remote.revision
      || (base.revision === remote.revision && canonical(base.values) !== canonical(remote.values)))
      throw new Error('invalid_preferences_revision')
  }
  const patch: SettingsValues = {}
  for (const key of preferenceKeys) {
    const saved = base?.values[key], here = local[key], there = remote.values[key]
    if (here === undefined || here === there || here === saved) continue
    if (there !== undefined && there !== saved) {
      if (!choice) throw new PreferenceConflict()
      if (choice === 'server') continue
    }
    Object.assign(patch, { [key]: here })
  }
  return patch
}

export async function syncDesktopPreferences(op: PreferenceContext, choice?: PreferenceChoice) {
  const marker = 'cloud_preferences_v1'
  const raw = await invoke<SettingsValues>('get_settings')
  op.check()
  const owner = op.scope.canonicalUserId
  const previous = raw[marker] as { owner: string; snapshot: PreferenceSnapshot; local: SettingsValues } | undefined
  const sameAccount = previous?.owner === owner
  const remote = await readPreferences(op)
  // Never publish the previous account's local settings to a new owner.
  if (previous && !sameAccount && !choice) throw new PreferenceConflict()
  const local = sharedValues(raw)
  // Unset remote fields may still hold values from another account in SQLite.
  // Send them only after a local change under the current account.
  const changes = sameAccount ? Object.fromEntries(Object.entries(local)
    .filter(([key, value]) => value !== previous.local[key])) : local
  const patch = previous && !sameAccount && choice === 'server' ? {}
    : mergePreferences(sameAccount ? previous.snapshot : undefined, changes, remote, choice)
  const snapshot = Object.keys(patch).length ? await writePreferences(op, remote, patch) : remote
  op.check()
  const expected = Object.fromEntries([...preferenceKeys, marker].map(key => [key, raw[key] ?? null]))
  const values = { ...snapshot.values, [marker]: { owner, snapshot, local: { ...local, ...snapshot.values } } }
  if (Object.entries(snapshot.values).every(([key, value]) => raw[key] === value)
    && sameAccount && previous.snapshot.revision === snapshot.revision && !Object.keys(changes).length) return false
  await invoke('set_settings', { values, expected })
  op.check()
  return true
}
