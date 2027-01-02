import { version as webVersion } from '../../src-tauri/tauri.conf.json'
import { ApiError, apiRequest } from './client'

// Frozen 6.2 reader/writer contract. An application release is not a codec.
export const SYNC_PROFILE = 1
export const SYNC_GROUPS = ['activity', 'document', 'map', 'note'] as const
export type SyncGroup = typeof SYNC_GROUPS[number]
export interface SyncSelection {
  profile: typeof SYNC_PROFILE
  blocked: SyncGroup[]
  deferred: number[]
  producers: (string | null)[]
}

const version = /^(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}$/
const invalid = (): never => { throw new TypeError('invalid_sync_profile') }
const desktop = () => typeof window !== 'undefined' && window.__TAURI_INTERNALS__ !== undefined
function currentVersion(): string {
  const value = desktop() ? window.__NFPROGRESS_RUNTIME__?.version : webVersion
  return value && version.test(value) ? value : invalid()
}

export function syncGroup(type: string): SyncGroup | undefined {
  switch (type) {
    case 'map': case 'document': case 'note': return type
    case 'activity': case 'account_game': case 'project_game': case 'game': case 'progress': return 'activity'
  }
}

export function canWriteGroup(blocked: readonly SyncGroup[], type: string): boolean {
  if (!blocked.length) return true
  const group = syncGroup(type)
  if (!group || blocked.includes(group)) return false
  if (group === 'note' || group === 'map') return !blocked.includes('note') && !blocked.includes('map')
  return group !== 'activity' || !blocked.includes('document')
}

function checkGroups(value: unknown): SyncGroup[] {
  if (!Array.isArray(value) || value.length > SYNC_GROUPS.length ||
    value.some((entry, i) => !SYNC_GROUPS.includes(entry) || (i > 0 && value[i - 1] >= entry))) invalid()
  return value as SyncGroup[]
}

function checkProducers(value: unknown, length: number): asserts value is (string | null)[] {
  if (!Array.isArray(value) || value.length !== length ||
    value.some(v => v !== null && (typeof v !== 'string' || !version.test(v)))) invalid()
}

// A withheld slot carries no content or apply evidence. Together with the
// visible rows it must cover the exact original, bounded account page.
export function checkSelection(value: SyncSelection, since: number, limit: number, next: number,
  more: boolean, items: readonly { event: { entity_type: string; server_sequence: number } }[]) {
  if (!value || value.profile !== SYNC_PROFILE || !Array.isArray(value.deferred)
    || Object.keys(value).some(k => !['profile', 'blocked', 'deferred', 'producers'].includes(k))) invalid()
  const blocked = checkGroups(value.blocked)
  checkProducers(value.producers, items.length)
  if (next - since !== items.length + value.deferred.length || next - since > limit ||
    more && next === since || !blocked.length && value.deferred.length) invalid()
  let item = 0, held = 0
  for (let seq = since + 1; seq <= next; ++seq) {
    if (value.deferred[held] === seq) { held++; continue }
    const row = items[item++]?.event
    if (!row || row.server_sequence !== seq) return invalid()
    const group = syncGroup(row.entity_type)
    if (group && blocked.includes(group)) invalid()
  }
  if (item !== items.length || held !== value.deferred.length) invalid()
}

export function profileHeaders(headers: Headers, selective = false): Headers {
  headers.set('X-Worta-Game-Reader', '24')
  headers.set('X-Worta-Sync-Profile', String(SYNC_PROFILE))
  if (selective) headers.set('X-Worta-Selective', '1')
  return headers
}

// Older servers reject the new header during CORS preflight. Remember only
// transport support for this process. Each write still requires its own gate.
let localStreakHeaderSupported = false
export function confirmLocalStreakHeader() {
  localStreakHeaderSupported = true
}

export async function historyRequest<T>(path: string, options: Parameters<typeof apiRequest>[1] & { headers: Headers }): Promise<T> {
  const reader = 'X-Worta-Local-Streak-Reader'
  if (localStreakHeaderSupported) options.headers.set(reader, '1')
  try {
    return await apiRequest<T>(path, options)
  } catch (error) {
    // This challenge precedes admission. Retry the identical request once,
    // keeping sealed bytes, producer provenance and any pinned cursor intact.
    if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'local_streak_reader_required'
      || options.headers.has(reader)) throw error
    confirmLocalStreakHeader()
    options.headers.set(reader, '1')
    return apiRequest<T>(path, options)
  }
}

export function snapshotHeaders(headers: Headers, saving: boolean, source?: string | null): Headers {
  if (saving) {
    const producer = source === undefined ? currentVersion() : source
    checkProducers([producer], 1)
    headers.set('X-Worta-Producers', producer ?? '-')
  }
  return profileHeaders(headers)
}

export async function readCompatibility(token: string, signal?: AbortSignal): Promise<SyncGroup[] | null> {
  const headers = profileHeaders(new Headers({ Authorization: 'Bearer ' + token }), true)
  try {
    const result = await apiRequest<{ profile: number; blocked: unknown }>('/api/v3/sync/encrypted/compatibility',
      { headers, signal, maxResponseBytes: 1024 })
    if (!result || result.profile !== SYNC_PROFILE || Object.keys(result).length !== 2) return invalid()
    return checkGroups(result.blocked)
  } catch (error) {
    // Pre-negotiation servers only understand the original complete history.
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

/** All encrypted writes, including frozen v2 resolutions and Web mixed reward
 * batches, pass through this boundary. Do not change any sealed bytes. */
export async function postEncryptedBatch<T>(path: string, options: {
  method: 'POST'; headers: Headers; rawBody: string; signal?: AbortSignal; unknownProducer?: true
}): Promise<T> {
  const { unknownProducer, ...request } = options
  const headers = profileHeaders(options.headers)
  headers.set('Accept', 'application/json; worta-document-delta=1')
  const { device_id, items } = JSON.parse(options.rawBody) as {
    device_id: string; items: { event: { event_id: string } }[]
  }
  if (items.length) {
    let sources: (string | null)[]
    if (desktop()) {
      const { invoke } = await import('@tauri-apps/api/core')
      sources = await invoke('sync_event_source_versions', { deviceId: device_id, eventIds: items.map(i => i.event.event_id) })
    } else {
      sources = items.map(() => unknownProducer ? null : currentVersion())
    }
    checkProducers(sources, items.length)
    headers.set('X-Worta-Producers', sources.map(source => source ?? '-').join(','))
  }
  return historyRequest<T>(path, { ...request, headers })
}
