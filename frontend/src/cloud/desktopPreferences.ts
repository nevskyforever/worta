import { invoke } from '@tauri-apps/api/core'
import { ApiError } from '@/api/client'
import { streakPreferenceKeys } from '@/core/progress/streakPreferences'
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
    try { validate(entry, true) } catch { continue }
    Object.assign(values, entry)
  }
  if (!streakPreferenceKeys.every(key => key in values)) {
    for (const key of streakPreferenceKeys) delete values[key]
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
  // Never combine a choice from one device with the effective day or
  // previous threshold of a simultaneous edit on another device.
  const localRuleChanged = streakPreferenceKeys.some(key => local[key] !== undefined && local[key] !== base?.values[key])
  const remoteRuleChanged = streakPreferenceKeys.some(key => remote.values[key] !== base?.values[key])
  if (localRuleChanged && (!remoteRuleChanged || choice === 'local')) {
    for (const key of streakPreferenceKeys) {
      if (local[key] !== undefined && local[key] !== remote.values[key]) Object.assign(patch, { [key]: local[key] })
    }
  }
  for (const key of preferenceKeys) {
    if (streakPreferenceKeys.some(rule => rule === key)) continue
    const saved = base?.values[key], here = local[key], there = remote.values[key]
    if (here === undefined || here === there || here === saved) continue
    // There is no trustworthy per-key clock. Prefer a concurrent, verified
    // server edit to this key and keep independent local edits in the patch.
    if (there !== saved && choice !== 'local') continue
    Object.assign(patch, { [key]: here })
  }
  return patch
}

const marker = 'cloud_preferences_v1'
interface PreferenceMarker {
  owner: string
  snapshot: PreferenceSnapshot
  local: SettingsValues
  recovery?: Array<{ owner: string; revision: number; local: SettingsValues }>
}

export async function syncDesktopPreferences(op: PreferenceContext, choice?: PreferenceChoice) {
  const owner = op.scope.canonicalUserId
  let confirmed: { previous?: PreferenceMarker; snapshot: PreferenceSnapshot; local: SettingsValues } | undefined
  let rejectedRevision: number | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    op.check()
    const raw = await invoke<SettingsValues>('get_settings')
    op.check()
    const previous = raw[marker] as PreferenceMarker | undefined
    if (previous) {
      if (!previous.owner || !previous.snapshot) throw new Error('invalid_preferences_revision')
      validate(previous.local)
    }
    const sameAccount = previous?.owner === owner
    const switched = previous && !sameAccount
    if (confirmed && switched && previous.owner !== confirmed.previous?.owner) throw op.changed()
    const local = sharedValues(raw)
    const remote = await readPreferences(op)
    op.check()
    if (rejectedRevision !== undefined && remote.revision <= rejectedRevision) throw op.changed()

    // SQLite may have changed after a verified PUT. Compare the next local
    // save against that confirmed exchange, unless another window committed
    // its own marker meanwhile. A previous account's values never enter a PUT.
    const resume = confirmed && canonical(previous ?? null) === canonical(confirmed.previous ?? null)
      ? confirmed : undefined
    const prior = resume ?? (sameAccount ? previous : undefined)
    const changes = switched ? {} : Object.fromEntries(Object.entries(local)
      .filter(([key, value]) => value !== prior?.local[key]))
    if (streakPreferenceKeys.some(key => key in changes)) {
      for (const key of streakPreferenceKeys) if (local[key] !== undefined) changes[key] = local[key]
    }
    // Only an explicit change from a previously synced category is a reset.
    // Other unrecognised or absent SQLite settings must stay local.
    if (raw.inventory_filter === 'Все' && prior?.local.inventory_filter !== undefined)
      changes.inventory_filter = 'Все'
    const patch = mergePreferences(prior?.snapshot, changes, remote, choice)
    let snapshot = remote
    if (Object.keys(patch).length) {
      try {
        snapshot = await writePreferences(op, remote, patch)
      } catch (error) {
        op.check()
        // Only a rejected CAS is retryable. Never reinterpret an unverified
        // response, a corrupt envelope or a failed decryption as success.
        if (!(error instanceof ApiError && error.status === 409 && error.code === 'preferences_changed')) throw error
        rejectedRevision = remote.revision
        continue
      }
    }
    op.check()
    if (Object.entries(snapshot.values).every(([key, value]) => raw[key] === value)
      && sameAccount && previous.snapshot.revision === snapshot.revision && !Object.keys(changes).length) return false

    // Store the displaced local variant in the same SQLite transaction as
    // the new baseline. Only preferenceKeys are eligible for encryption.
    const recovery = previous?.recovery?.slice() ?? []
    const displaced = Object.entries(snapshot.values).some(([key, value]) =>
      local[key] !== undefined && local[key] !== value && (switched || previous?.local[key] !== local[key]))
    if (displaced) {
      const backup = { owner: previous?.owner ?? owner, revision: previous?.snapshot.revision ?? 0, local }
      if (!recovery.some(saved => canonical(saved) === canonical(backup))) recovery.push(backup)
    }
    const next: PreferenceMarker = { owner, snapshot, local: { ...local, ...snapshot.values } }
    const values = { ...snapshot.values }
    if (sameAccount && previous.snapshot.values.inventory_filter !== undefined && snapshot.values.inventory_filter === undefined) {
      values.inventory_filter = 'Все'
      delete next.local.inventory_filter
    }
    if (recovery.length) next.recovery = recovery
    const expected = Object.fromEntries([...preferenceKeys, marker].map(key => [key, raw[key] ?? null]))
    try {
      await invoke('set_settings', { values: { ...values, [marker]: next }, expected })
    } catch (error) {
      op.check()
      if (error !== 'settings_changed') throw error
      confirmed = { previous, snapshot, local }
      continue
    }
    op.check()
    return true
  }
  throw op.changed()
}
