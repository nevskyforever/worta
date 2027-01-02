import { postEncryptedBatch, checkSelection, confirmLocalStreakHeader, historyRequest, profileHeaders, readCompatibility, snapshotHeaders, type SyncSelection } from './syncCompatibility'
import { decodeBase64Url, encodeBase64Url } from './base64url'
import { apiRequest, ApiError } from './client'
import { MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES, MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES, MAX_ENCRYPTED_SYNC_WIRE_BODY_BYTES } from './encryptedSync'
import { parseSyncTimestamp } from '@/cloud/syncTimestamp'
import { ACCOUNT_ENTITY_TYPES, encodeAccountTuple, type AccountObjectEnvelope } from '@/crypto/accountObjectCrypto'
import type { ObjectCryptoEnvelope } from '@/crypto'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const fail = (): never => { throw new TypeError('invalid_encrypted_sync_v3') }
const exact = (value: unknown, names: readonly string[]): boolean => typeof value === 'object' && value !== null
  && !Array.isArray(value) && Object.keys(value).length === names.length && names.every(name => Object.prototype.hasOwnProperty.call(value, name))
const safe = (value: unknown, minimum: number): value is number => Number.isSafeInteger(value) && (value as number) >= minimum
const mapId = (value: string): boolean => value === 'project-map' || /^stage-map-[0-9a-f]{64}$/.test(value)
const headers = (token: string) => new Headers({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' })
function historyHeaders(token: string, selective = false) {
  const result = profileHeaders(headers(token), selective)
  result.set('Accept', 'application/json; worta-document-delta=1')
  return result
}

export interface V3Descriptor {
  event_id: string; device_id: string; server_sequence: number; project_id: string; entity_id: string
  entity_type: 'note' | 'project_metadata' | 'stage' | 'stage_order' | 'map' | 'document' | 'progress' | 'project_game'; operation: 'upsert' | 'delete' | 'resolution' | 'event'
  revision: number; updated_at: string; deleted_at: string | null
}
export interface AccountDescriptor {
  event_id: string; device_id: string; server_sequence: number; canonical_user_id: string; scope: 'account';
  entity_id: string; entity_type: typeof ACCOUNT_ENTITY_TYPES[number]; operation: 'upsert' | 'delete';
  revision: number; updated_at: string; deleted_at: string | null
}
export type V3PullItem = { event: V3Descriptor; object: ObjectCryptoEnvelope } | { event: AccountDescriptor; object: AccountObjectEnvelope }
export function isAccountItem(item: V3PullItem): item is { event: AccountDescriptor; object: AccountObjectEnvelope } { return 'scope' in item.event }

export interface V3PullResponse { compatibility?: SyncSelection; protocol_version: 3; encrypted_sync_version: 3; items: V3PullItem[]; next_cursor: number; has_more: boolean }
export interface V3MetadataPushItem {
  event: Pick<V3Descriptor, 'event_id' | 'project_id' | 'entity_id' | 'entity_type' | 'operation' | 'revision' | 'updated_at' | 'deleted_at'>
  object: ObjectCryptoEnvelope
}
export interface V3PushResponse { protocol_version: 3; encrypted_sync_version: 3; results: Array<{ event_id: string; server_sequence: number; duplicate: boolean }>; current_cursor: number }

export function parseV3Pull(value: unknown, since: number, limit: number, selective = false): V3PullResponse {
  const extended = selective && value !== null && typeof value === 'object' && Object.hasOwn(value, 'compatibility')
  if (!safe(since, 0) || !safe(limit, 1) || limit > 500 || !exact(value, ['protocol_version', 'encrypted_sync_version', 'items', 'next_cursor', 'has_more', ...(extended ? ['compatibility'] : [])])) fail()
  const page = value as V3PullResponse
  if (page.protocol_version !== 3 || page.encrypted_sync_version !== 3 || !Array.isArray(page.items)
    || page.items.length > limit || !safe(page.next_cursor, since) || typeof page.has_more !== 'boolean') fail()
  let previous = since, total = 0
  const ids = new Set<string>()
  const items = page.items.map((item: unknown): V3PullItem => {
    if (!exact(item, ['event', 'object'])) fail()
    const row = item as V3PullItem
    if (typeof row.event !== 'object' || row.event === null || Array.isArray(row.event)) fail()
    const account = 'scope' in row.event
    if (!exact(row.event, account ? ['event_id','device_id','server_sequence','canonical_user_id','scope','entity_id','entity_type','operation','revision','updated_at','deleted_at'] : ['event_id', 'device_id', 'server_sequence', 'project_id', 'entity_id', 'entity_type', 'operation', 'revision', 'updated_at', 'deleted_at'])
      || !exact(row.object, ['crypto_version', 'aad_version', 'nonce', 'ciphertext'])) fail()
    const e = row.event as Omit<V3Descriptor, 'entity_type'> & { entity_type: string; canonical_user_id?: string; scope?: 'account' }
    if (account) {
      if (!UUID.test(e.canonical_user_id ?? '') || e.scope !== 'account' || !ACCOUNT_ENTITY_TYPES.includes(e.entity_type as typeof ACCOUNT_ENTITY_TYPES[number]) || !['upsert','delete'].includes(e.operation)) fail()
      try { encodeAccountTuple({ userId: e.canonical_user_id!, scope: e.scope!, entityId: e.entity_id, entityType: e.entity_type }) } catch { fail() }
    }
    if (!UUID.test(e.event_id) || !UUID.test(e.device_id) || ids.has(e.event_id)
      || !account && (typeof e.project_id !== 'string' || !e.project_id || e.project_id.length > 512)
      || typeof e.entity_id !== 'string' || !e.entity_id || e.entity_id.length > 512
      || !account && !['note', 'project_metadata', 'stage', 'stage_order', 'map', 'document', 'progress', 'project_game'].includes(e.entity_type) || !['upsert', 'delete', 'resolution', 'event'].includes(e.operation)
      || e.operation === 'event' && !['note', 'map', 'document', 'progress', 'project_game'].includes(e.entity_type)
      || e.entity_type === 'map' && (e.operation !== 'event' || e.deleted_at !== null || !mapId(e.entity_id))
      || ['document','progress','project_game'].includes(e.entity_type) && (e.operation !== 'event' || e.deleted_at !== null)
      || e.entity_type === 'project_game' && !(e.entity_id === `game:project:${e.event_id}` || e.entity_id.startsWith('game:stage:') && e.entity_id.endsWith(`:${e.event_id}`) && e.entity_id.length > 48)
      || e.entity_type === 'account_game' && (e.entity_id !== `game:${e.event_id}` || e.operation !== 'upsert' || e.deleted_at !== null)
      || e.entity_type === 'project_metadata' && e.entity_id !== e.project_id
      || e.entity_type === 'stage_order' && (e.entity_id !== 'stage_order' || e.operation !== 'upsert')
      || e.entity_type === 'stage' && e.operation === 'resolution'
      || !safe(e.server_sequence, previous + 1) || !safe(e.revision, e.operation === 'resolution' ? 2 : 1)
      || typeof e.updated_at !== 'string' || (e.operation === 'delete' ? typeof e.deleted_at !== 'string' : e.deleted_at !== null)) fail()
    try { parseSyncTimestamp(e.updated_at); if (e.deleted_at !== null) parseSyncTimestamp(e.deleted_at) } catch { fail() }
    const object = row.object as unknown as { crypto_version: number; aad_version: number; nonce: string; ciphertext: string }
    if (object.crypto_version !== (account ? 2 : 1) || object.aad_version !== (account ? 2 : 1) || typeof object.nonce !== 'string' || typeof object.ciphertext !== 'string') fail()
    const nonce = decodeBase64Url(object.nonce, { expectedLength: 24 })
    const ciphertext = decodeBase64Url(object.ciphertext, { minimumLength: 16, maximumLength: MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES })
    if (encodeBase64Url(nonce) !== object.nonce || encodeBase64Url(ciphertext) !== object.ciphertext) fail()
    total += ciphertext.length
    if (total > MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES) fail()
    ids.add(e.event_id); previous = e.server_sequence
    return account ? { event: row.event as AccountDescriptor, object: { crypto_version: 2, aad_version: 2, nonce, ciphertext } } : { event: e as V3Descriptor, object: { crypto_version: 1, aad_version: 1, nonce, ciphertext } }
  })
  if (extended) checkSelection(page.compatibility!, since, limit, page.next_cursor, page.has_more, items)
  else if (page.next_cursor !== previous || previous - since !== items.length || (!items.length && page.has_more)) fail()
  return { ...page, items }
}

export function encodeV3MetadataPush(deviceId: string, items: readonly V3MetadataPushItem[]): string {
  return encodeV3ProjectPush(deviceId, items, false)
}
export function encodeV3MapPush(deviceId: string, items: readonly V3MetadataPushItem[]): string {
  return encodeV3ProjectPush(deviceId, items, true)
}
export function encodeV3NotePush(deviceId:string,items:readonly V3MetadataPushItem[]):string{return encodeV3ProjectPush(deviceId,items,'note')}
export function encodeV3DocumentPush(deviceId:string,items:readonly V3MetadataPushItem[]):string{return encodeV3ProjectPush(deviceId,items,'document')}
function encodeV3ProjectPush(deviceId: string, items: readonly V3MetadataPushItem[], family: boolean | 'note_order' | 'note' | 'document' | 'progress' | 'project_game', progressTail = false): string {
  if (!UUID.test(deviceId) || !items.length || items.length > 100) fail()
  let total = 0
  const ids = new Set<string>()
  const wire = items.map((item, index) => {
    const maps = progressTail && index === items.length - 1 ? 'progress'
      : family === 'note_order' ? (item.event.entity_type === 'map' ? true : 'note') : family
    const e = item.event
    if (!exact(e, ['event_id', 'project_id', 'entity_id', 'entity_type', 'operation', 'revision', 'updated_at', 'deleted_at'])
      || !UUID.test(e.event_id) || ids.has(e.event_id) || !(maps ? e.entity_type === (typeof maps==='string'?maps:'map') : ['project_metadata', 'stage', 'stage_order'].includes(e.entity_type))
      || maps && (e.operation !== 'event' || maps===true && !mapId(e.entity_id) || e.deleted_at !== null)
      || e.entity_type === 'project_game' && !(e.entity_id === `game:project:${e.event_id}` || e.entity_id.startsWith('game:stage:') && e.entity_id.endsWith(`:${e.event_id}`) && e.entity_id.length > 48)
      || e.entity_type === 'project_metadata' && e.entity_id !== e.project_id
      || e.entity_type === 'stage_order' && (e.entity_id !== 'stage_order' || e.operation !== 'upsert')
      || e.entity_type === 'stage' && e.operation === 'resolution'
      || !e.entity_id || e.entity_id.length > 512 || !e.project_id || e.project_id.length > 512
      || !(maps ? e.operation === 'event' : ['upsert', 'delete', 'resolution'].includes(e.operation)) || !safe(e.revision, e.operation === 'resolution' ? 2 : 1)
      || typeof e.updated_at !== 'string' || (e.operation === 'delete' ? typeof e.deleted_at !== 'string' : e.deleted_at !== null)
      || item.object.crypto_version !== 1 || item.object.aad_version !== 1
      || item.object.nonce.length !== 24 || item.object.ciphertext.length < 16) fail()
    try { parseSyncTimestamp(e.updated_at); if (e.deleted_at !== null) parseSyncTimestamp(e.deleted_at) } catch { fail() }
    total += item.object.ciphertext.length
    if (total > MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES) fail()
    ids.add(e.event_id)
    return { event: e, object: { crypto_version: 1, aad_version: 1,
      nonce: encodeBase64Url(item.object.nonce), ciphertext: encodeBase64Url(item.object.ciphertext) } }
  })
  const body = JSON.stringify({ protocol_version: 3, encrypted_sync_version: 3, device_id: deviceId, items: wire })
  if (new TextEncoder().encode(body).length > MAX_ENCRYPTED_SYNC_WIRE_BODY_BYTES) fail()
  return body
}

export { parsePush as parseV3PushResponse }

function parsePush(value: unknown, expected: readonly string[]): V3PushResponse {
  if (!exact(value, ['protocol_version', 'encrypted_sync_version', 'results', 'current_cursor'])) fail()
  const result = value as V3PushResponse
  if (result.protocol_version !== 3 || result.encrypted_sync_version !== 3 || !safe(result.current_cursor, 0)
    || !Array.isArray(result.results) || result.results.length !== expected.length) fail()
  const remaining = new Set(expected)
  for (const receipt of result.results) {
    if (!exact(receipt, ['event_id', 'server_sequence', 'duplicate']) || !remaining.delete(receipt.event_id)
      || !safe(receipt.server_sequence, 1) || receipt.server_sequence > result.current_cursor
      || typeof receipt.duplicate !== 'boolean') fail()
  }
  return result
}

export function encodeV3ProgressPush(deviceId:string,items:readonly V3MetadataPushItem[]):string{return encodeV3ProjectPush(deviceId,items,'progress')}
export function encodeV3GamePush(deviceId:string,items:readonly V3MetadataPushItem[]):string{return encodeV3ProjectPush(deviceId,items,'project_game')}
export interface AccountPushItem { event: Omit<AccountDescriptor,'device_id'|'server_sequence'>; object: AccountObjectEnvelope }
type NativeGameVersion = 3|4|5|6|7|8|9|10|11|12|13|14|15|16|17|18|19|20|21|22|23|24|25
export function encodeAccountPush(deviceId:string,items:readonly AccountPushItem[]):string {
  if (!UUID.test(deviceId)||!items.length||items.length>100) fail()
  const wire=items.map(({event:e,object:o})=>{
    if (!exact(e,['event_id','canonical_user_id','scope','entity_id','entity_type','operation','revision','updated_at','deleted_at']) || !UUID.test(e.event_id)||!UUID.test(e.canonical_user_id)||e.scope!=='account'||!ACCOUNT_ENTITY_TYPES.includes(e.entity_type)||!safe(e.revision,1)||!['upsert','delete'].includes(e.operation)||o.crypto_version!==2||o.aad_version!==2||o.nonce.length!==24||o.ciphertext.length<16||o.ciphertext.length>MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES) fail()
    if(e.entity_type==='account_game'&&(e.entity_id!==`game:${e.event_id}`||e.operation!=='upsert'||e.deleted_at!==null))fail()
    encodeAccountTuple({userId:e.canonical_user_id,scope:'account',entityId:e.entity_id,entityType:e.entity_type})
    parseSyncTimestamp(e.updated_at); if(e.operation==='delete'){if(e.deleted_at===null)fail();parseSyncTimestamp(e.deleted_at!)}else if(e.deleted_at!==null)fail()
    return {event:e,object:{crypto_version:2,aad_version:2,nonce:encodeBase64Url(o.nonce),ciphertext:encodeBase64Url(o.ciphertext)}}
  })
  if (new Set(items.map(i=>i.event.event_id)).size!==items.length||items.reduce((n,i)=>n+i.object.ciphertext.length,0)>MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES) fail()
  const body=JSON.stringify({protocol_version:3,encrypted_sync_version:3,device_id:deviceId,items:wire});if(new TextEncoder().encode(body).length>MAX_ENCRYPTED_SYNC_WIRE_BODY_BYTES)fail();return body
}
async function requestV3Pull(token: string, deviceId: string, since: number, limit: number, signal?: AbortSignal, selective = false): Promise<unknown> {
  if (!UUID.test(deviceId) || !safe(since, 0) || !safe(limit, 1) || limit > 500) fail()
  const query = new URLSearchParams({ device_id: deviceId, since: String(since), limit: String(limit), protocol_version: '3', encrypted_sync_version: '3' })
  return historyRequest<unknown>(`/api/v3/sync/encrypted/pull?${query}`, { headers: historyHeaders(token, selective), signal, maxResponseBytes: MAX_ENCRYPTED_SYNC_WIRE_BODY_BYTES })
}

export const encryptedSyncV3Api = {
  compatibility: readCompatibility,
  documentDeltaReader: (token: string, deviceId: string, signal?: AbortSignal): Promise<void> => {
    if (!UUID.test(deviceId)) fail()
    return apiRequest('/api/v3/sync/encrypted/document-delta-reader-capabilities', {
      method: 'PUT', headers: headers(token), body: { device_id: deviceId, document_delta_v1: true }, signal,
    })
  },
  async materialWriter(token: string, deviceId: string, scopedWeb: boolean, delta: boolean, signal?: AbortSignal) {
    if (!UUID.test(deviceId)) fail()
    const gate = await apiRequest<{ compression_id1: boolean; document_delta_v1: boolean }>('/api/v3/sync/encrypted/material-writer', {
      method: 'POST', headers: headers(token), signal,
      body: { device_id: deviceId, scoped_web: scopedWeb, document_delta_v1: delta },
    })
    if (!exact(gate, ['compression_id1', 'document_delta_v1']) || typeof gate.compression_id1 !== 'boolean'
      || typeof gate.document_delta_v1 !== 'boolean' || gate.document_delta_v1 && (!gate.compression_id1 || !delta)) fail()
    return gate
  },
  compressionReaderCapabilities: (token: string, deviceId: string): Promise<void> => apiRequest('/api/v3/sync/encrypted/compression-reader-capabilities', {method:'PUT', headers:headers(token), body:{device_id:deviceId, compression_id1:true}}),
  compressionWriter: (token: string, deviceId: string): Promise<{ready:boolean;missing_devices:number}> => apiRequest<unknown>('/api/v3/sync/encrypted/compression-writer', {method:'POST', headers:headers(token), body:{device_id:deviceId}}).then(value => {
    if (!exact(value,['ready','missing_devices'])) fail()
    const gate=value as {ready:boolean;missing_devices:number}
    if (typeof gate.ready!=='boolean'||!safe(gate.missing_devices,0)||gate.ready&&gate.missing_devices!==0) fail()
    return gate
  }),
  gameReaderCapabilities: (token: string, deviceId: string): Promise<void> => {
    if (!UUID.test(deviceId)) fail()
    const project = { frame_version: 1, codec_id: 12, codec_version: 1, reader_version: 1, compression_zero: true }
    const account = {
      frame_version: 1, codec_id: 13, codec_version: 2, reader_version: 2, compression_zero: true,
      skill_events: true, consumable_events: true, cabinet_events: true, creative_surge_events: true,
      awards_events: true, quests_events: true, bank_events: true, weekly_events: true, sessions_events: true,
      specialization_events: true, daily_events: true, creative_events: true, equipment_events: true,
      item_effect_events: true, route_token_events: true, legacy_buff_events: true, savings_events: true,
    }
    const extensions = ['merge_events', 'reconcile_events', 'auto_freeze_events', 'streak_reward_events', 'activity_events', 'local_streak_events'] as const
    const declare = (support: typeof account & Partial<Record<typeof extensions[number], true>>) =>
      apiRequest<void>('/api/v3/sync/encrypted/game-reader-capabilities', {
        method: 'PUT', headers: headers(token), body: { device_id: deviceId, project, account: support },
      })
    return declare({ ...account, ...Object.fromEntries(extensions.map(key => [key, true])) }).catch((error: unknown) => {
      // Only a declaration can fall back. The gate and push keep the exact version.
      if (!(error instanceof ApiError) || error.status !== 422 || error.code !== 'invalid_request') throw error
      const fields = (error.details as { detail?: { fields?: unknown } } | undefined)?.detail?.fields
      if (!Array.isArray(fields) || fields.length > extensions.length || !fields.every(field => field?.type === 'extra_forbidden')) throw error
      const unknownFields = new Set(fields.map(field => field.field))
      if (!fields.length || unknownFields.size !== fields.length) throw error
      const unsupported = extensions.slice(-fields.length)
      if (!unsupported.every(key => unknownFields.has('body.account.' + key))) throw error
      return declare({ ...account, ...Object.fromEntries(extensions.slice(0, -fields.length).map(key => [key, true])) })
    })
  },
  gameReaderGate:(token:string,version?:NativeGameVersion):Promise<{ready:boolean;missing_devices:number}>=>apiRequest<unknown>('/api/v3/sync/encrypted/game-reader-capabilities'+(version?'?web_game_version='+version:''),{headers:headers(token)}).then(value=>{
    // Older servers can ignore query parameters. Only an explicit echo admits v25.
    if (!exact(value, version === 25 ? ['ready', 'missing_devices', 'web_game_version'] : ['ready', 'missing_devices'])) fail()
    const result = value as { ready: boolean; missing_devices: number; web_game_version?: number }
    if (typeof result.ready !== 'boolean' || !safe(result.missing_devices, 0)
      || version === 25 && (result.web_game_version !== 25 || result.ready && result.missing_devices !== 0)) fail()
    if (version === 25) confirmLocalStreakHeader()
    return { ready: result.ready, missing_devices: result.missing_devices }
  }),
  pushGame:(token:string,deviceId:string,items:readonly V3MetadataPushItem[],version?:24):Promise<V3PushResponse>=>postEncryptedBatch<unknown>('/api/v3/sync/encrypted/push'+(version?'?native_game_version=24':''),{method:'POST',headers:headers(token),rawBody:encodeV3GamePush(deviceId,items)}).then(value=>parsePush(value,items.map(i=>i.event.event_id))),
  async webProgressWriteReady(token: string, signal: AbortSignal): Promise<boolean> {
    const value = await apiRequest<unknown>('/api/v3/sync/encrypted/progress-reader-capabilities?web_progress_version=1', {
      headers: headers(token), signal,
    })
    if (!exact(value, ['ready', 'missing_devices', 'web_progress_version'])) return false
    const gate = value as {ready: unknown; missing_devices: unknown; web_progress_version: unknown}
    return gate.ready === true && gate.missing_devices === 0 && gate.web_progress_version === 1
  },
  progressReaderCapabilities:(token:string,deviceId:string,support:{frame_version:1;codec_id:11;codec_version:1;reader_version:1;compression_zero:true}):Promise<void>=>{
    if(!UUID.test(deviceId))fail()
    return apiRequest('/api/v3/sync/encrypted/progress-reader-capabilities',{method:'PUT',headers:headers(token),body:{device_id:deviceId,...support}})
  },
  progressReaderGate:(token:string):Promise<{ready:boolean;missing_devices:number}>=>apiRequest<unknown>('/api/v3/sync/encrypted/progress-reader-capabilities',{headers:headers(token)}).then(value=>{
    if(!exact(value,['ready','missing_devices']))fail()
    const result=value as {ready:boolean;missing_devices:number}
    if(typeof result.ready!=='boolean'||!safe(result.missing_devices,0))fail()
    return result
  }),
  documentReaderCapabilities:(token:string,deviceId:string,support:{frame_version:1;codec_id:10;codec_version:1;reader_version:1;compression_zero:true}):Promise<void>=>{
    if(!UUID.test(deviceId))fail()
    return apiRequest('/api/v3/sync/encrypted/document-reader-capabilities',{method:'PUT',headers:headers(token),body:{device_id:deviceId,...support}})
  },
  documentReaderGate:(token:string):Promise<{ready:boolean;missing_devices:number}>=>apiRequest<unknown>('/api/v3/sync/encrypted/document-reader-capabilities',{headers:headers(token)}).then(value=>{
    if(!exact(value,['ready','missing_devices']))fail()
    const result=value as {ready:boolean;missing_devices:number}
    if(typeof result.ready!=='boolean'||!safe(result.missing_devices,0))fail()
    return result
  }),
  mapReaderCapabilities:(token:string,deviceId:string,support:{frame_version:1;codec_id:9;codec_version:1;reader_version:1;compression_zero:true}):Promise<void>=>{
    if(!UUID.test(deviceId))fail()
    return apiRequest('/api/v3/sync/encrypted/map-reader-capabilities',{method:'PUT',headers:headers(token),body:{device_id:deviceId,...support}})
  },
  mapReaderGate:(token:string):Promise<{ready:boolean;missing_devices:number}>=>apiRequest<unknown>('/api/v3/sync/encrypted/map-reader-capabilities',{headers:headers(token)}).then(value=>{
    if(!exact(value,['ready','missing_devices']))fail()
    const result=value as {ready:boolean;missing_devices:number}
    if(typeof result.ready!=='boolean'||!safe(result.missing_devices,0))fail()
    return result
  }),
  pushMaps:(token:string,deviceId:string,items:readonly V3MetadataPushItem[]):Promise<V3PushResponse>=>postEncryptedBatch<unknown>('/api/v3/sync/encrypted/push',{method:'POST',headers:headers(token),rawBody:encodeV3MapPush(deviceId,items)}).then(value=>parsePush(value,items.map(i=>i.event.event_id))),
  pushProgress:(token:string,deviceId:string,items:readonly V3MetadataPushItem[],version?:24):Promise<V3PushResponse>=>postEncryptedBatch<unknown>('/api/v3/sync/encrypted/push'+(version?'?native_game_version=24':''),{method:'POST',headers:headers(token),rawBody:encodeV3ProgressPush(deviceId,items)}).then(value=>parsePush(value,items.map(i=>i.event.event_id))),
  async materialCapabilities(token: string, signal: AbortSignal) {
    const value = await apiRequest<unknown>('/api/v3/sync/encrypted/workspace/materials', { headers: headers(token), signal })
    if (!exact(value, ['version', 'map', 'document', 'stage', 'note'])) fail()
    const gate = value as {version: unknown; document: unknown; map: unknown; stage: unknown; note: unknown}
    return { note: gate.version === 1 && gate.note === true, stage: gate.version === 1 && gate.stage === true, document: gate.version === 1 && gate.document === true, map: gate.version === 1 && gate.map === true }
  },
  async projectPauses(token: string, deviceId: string, signal: AbortSignal) {
    const ids = await apiRequest<unknown>('/api/v3/sync/encrypted/project-pauses?device_id=' + encodeURIComponent(deviceId),
      {headers: headers(token), signal})
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id || id.length > 512)
      || new Set(ids).size !== ids.length) return fail()
    return ids as string[]
  },
  async setProjectPaused(token: string, deviceId: string, projectId: string, paused: boolean, signal: AbortSignal) {
    const result = await apiRequest<unknown>('/api/v3/sync/encrypted/project-pauses', {
      method: 'PUT', headers: headers(token), signal, body: {device_id: deviceId, project_id: projectId, paused},
    })
    if (result !== paused) return fail()
  },
  async workPosition(token: string, eventId: string, signal: AbortSignal, save?: AccountObjectEnvelope) {
    if (typeof eventId !== 'string' || !UUID.test(eventId)) return fail()
    if (save && (!exact(save, ['crypto_version','aad_version','nonce','ciphertext'])
      || save.crypto_version !== 2 || save.aad_version !== 2
      || !(save.nonce instanceof Uint8Array) || save.nonce.length !== 24
      || !(save.ciphertext instanceof Uint8Array) || save.ciphertext.length !== 2064)) return fail()
    const data = await apiRequest<Record<string, unknown> | null>('/api/v3/sync/encrypted/work-positions/' + eventId, {
      headers: snapshotHeaders(headers(token), !!save), signal, maxResponseBytes: 4096,
      ...(save && { method: 'PUT', body: { crypto_version: 2, aad_version: 2,
        nonce: encodeBase64Url(save.nonce), ciphertext: encodeBase64Url(save.ciphertext) } }),
    })
    if (data === null && !save) return null
    if (!data || !exact(data, ['crypto_version','aad_version','nonce','ciphertext'])
      || data.crypto_version !== 2 || data.aad_version !== 2
      || typeof data.nonce !== 'string' || typeof data.ciphertext !== 'string') return fail()
    return { crypto_version: 2 as const, aad_version: 2 as const,
      nonce: decodeBase64Url(data.nonce, { expectedLength: 24 }),
      ciphertext: decodeBase64Url(data.ciphertext, { expectedLength: 2064 }) }
  },
  async preferences(token: string, signal: AbortSignal) {
    const data = await apiRequest<{revision:number; object:Record<string,unknown>} | null>(
      '/api/v3/sync/encrypted/preferences', { headers: snapshotHeaders(headers(token), false), signal })
    if (data === null) return null
    if (!exact(data, ['revision','object']) || !safe(data.revision,1)
      || !exact(data.object,['crypto_version','aad_version','nonce','ciphertext'])) return fail()
    const o = data.object
    if (o.crypto_version !== 2 || o.aad_version !== 2 || typeof o.nonce !== 'string' || typeof o.ciphertext !== 'string') return fail()
    return {revision:data.revision, object:{crypto_version:2 as const, aad_version:2 as const,
      nonce:decodeBase64Url(o.nonce,{expectedLength:24}), ciphertext:decodeBase64Url(o.ciphertext,{expectedLength:1040})}}
  },
  async savePreferences(token:string, revision:number, object:AccountObjectEnvelope, signal:AbortSignal, version?:24) {
    const saved = await apiRequest<unknown>('/api/v3/sync/encrypted/preferences' + (version ? '?web_game_version=24' : ''), {
      method:'PUT', headers:snapshotHeaders(headers(token), true), signal, body:{revision, object:{...object,
        nonce:encodeBase64Url(object.nonce), ciphertext:encodeBase64Url(object.ciphertext)}} })
    if (saved !== revision) fail()
  },
  async notificationReceipts(token: string, events: string[], mark: boolean, signal: AbortSignal) {
    const ids = await apiRequest<unknown>('/api/v3/sync/encrypted/notifications/receipts?mark=' + mark,
      { method: 'POST', headers: headers(token), body: { events }, signal })
    if (!Array.isArray(ids) || ids.some(id => !events.includes(id)) || new Set(ids).size !== ids.length
      || mark && ids.length !== events.length) fail()
    return ids as string[]
  },
  async pushReward(token: string, deviceId: string, facts: V3MetadataPushItem[], actions: V3MetadataPushItem[],
    rewards: AccountPushItem[], cursor: number, epoch: number, parent: string | null, gameParent: string, signal: AbortSignal,
    completion?: { parentId: string; cover?: boolean }, version?: 23 | 24) {
    const query = new URLSearchParams({ expected_cursor: String(cursor), expected_epoch: String(epoch),
      progress_version: '1', reward_parent: gameParent })
    if (version) query.set('web_game_version', String(version))
    if (parent) query.set('progress_parent', parent)
    if (completion) {
      if (!parent || !UUID.test(completion.parentId) || facts.length !== 1 || rewards.length !== 1) fail()
      query.set('structure_version', '1')
      query.set('workspace_parent', completion.parentId)
      if (completion.cover) query.set('cover_version', '2')
    }
    const batch = JSON.parse(completion ? encodeV3MetadataPush(deviceId, facts) : encodeV3ProgressPush(deviceId, facts))
    batch.items.push(...JSON.parse(encodeV3GamePush(deviceId, actions)).items,
      ...JSON.parse(encodeAccountPush(deviceId, rewards)).items)
    const rawBody = JSON.stringify(batch)
    if (new TextEncoder().encode(rawBody).length > MAX_ENCRYPTED_SYNC_WIRE_BODY_BYTES) fail()
    const ids = [...facts, ...actions, ...rewards].map(item => item.event.event_id)
    const result = parsePush(await postEncryptedBatch<unknown>('/api/v3/sync/encrypted/workspace/push?' + query,
      { method: 'POST', headers: headers(token), rawBody, signal }), ids)
    if (result.results.some((row, i) => row.event_id !== ids[i] || row.server_sequence !== cursor + i + 1
      || row.duplicate !== result.results[0]!.duplicate)) fail()
  },
  async pushWorkspace(token: string, deviceId: string, items: readonly V3MetadataPushItem[],
    snapshot: { cursor: number; epoch: number; parentId: string | null; bootstrapId?: string; cover?: boolean; orderParent?: string; progressParent?: string | null; activityProgress?: boolean; mapParents?: (string | null)[]; noteParents?: (string | null)[]; retainedNoteIndices?: number[]; unknownProducer?: true }, signal: AbortSignal): Promise<V3PushResponse> {
    const { cursor, epoch, parentId } = snapshot
    const first = items[0]?.event ?? fail()
    if (!safe(cursor, 0) || !safe(epoch, 0) || (parentId !== null && !UUID.test(parentId))) fail()
    const progress = snapshot.progressParent !== undefined
    const standalone = progress && items.length === 1
    if (progress && (items.at(-1)?.event.entity_type !== 'progress'
      || (items.at(-1)?.event.revision === 1) !== (snapshot.progressParent === null)
      || (snapshot.progressParent && !UUID.test(snapshot.progressParent)))) fail()
    const pair = first.entity_type === 'stage' && first.revision === 1
    const initial = first.entity_type === 'project_metadata' && first.revision > 1
      && items[1]?.event.entity_type === 'stage' && items[2]?.event.entity_type === 'stage_order'
      && items[1].event.revision === 1 && (items[2].event.revision === 1) === !snapshot.orderParent
      && items.slice(1).every(item => item.event.project_id === first.project_id)
    const reorder = snapshot.noteParents !== undefined
    if (reorder && (snapshot.mapParents || !items.some(item => item.event.entity_type === 'note')
      || items.some(item => item.event.revision < 2))) fail()
    const parents = snapshot.noteParents ?? snapshot.mapParents
    if (parents && (parentId !== null || progress || items.length < 2 || parents.length !== items.length
      || new Set(items.map(item => item.event.entity_id)).size !== items.length
      || items.some(({ event }, i) => (event.entity_type !== 'map' && !(reorder && event.entity_type === 'note')) || event.project_id !== first.project_id
        || (event.revision === 1 ? parents[i] !== null : !UUID.test(parents[i] ?? ''))))) fail()
    if (items.length !== (parents ? parents.length : initial ? 3 : pair ? 2 : standalone ? 0 : 1) + Number(progress) || pair && (items[1]?.event.entity_type !== 'stage_order'
      || items[1].event.project_id !== first.project_id)) fail()
    const family = first.entity_type
    const framed = family === 'map' || family === 'document' || family === 'note'
    if (!framed && items.some((item, i) => !(progress && i === items.length - 1) && item.event.operation !== 'upsert')) fail()
    const rawBody = encodeV3ProjectPush(deviceId, items, reorder ? 'note_order' : framed ? family === 'map' ? true : family : false, progress)
    const query = new URLSearchParams({ expected_cursor: String(cursor), expected_epoch: String(epoch) })
    if (snapshot.cover) {
      if (family !== 'project_metadata' || first.revision < 2) fail()
      query.set('cover_version', '2')
    }
    if (snapshot.bootstrapId !== undefined) {
      if (!UUID.test(snapshot.bootstrapId) || family !== 'project_metadata' || first.revision !== 1 || parentId !== null) fail()
      if (progress && (snapshot.progressParent !== null || items.length !== 2 ||
        items[1]?.event.project_id !== first.project_id || items[1].event.entity_id !== 'project')) fail()
      query.set('workspace_bootstrap', snapshot.bootstrapId)
    }
    if (parentId !== null) query.set('workspace_parent', parentId)
    if (snapshot.orderParent) {
      if (!initial || !UUID.test(snapshot.orderParent)) fail()
      query.set('order_parent', snapshot.orderParent)
    }
    if (family === 'stage' || family === 'stage_order' || family === 'project_metadata' && first.revision > 1) query.set('structure_version', '1')
    if (progress) {
      query.set('progress_version', '1')
      if (snapshot.activityProgress) query.set('web_game_version', '24')
      if (snapshot.progressParent) query.set('progress_parent', snapshot.progressParent)
    }
    if (framed) query.set('material_version', '1')
    for (const parent of parents ?? []) query.append(reorder ? 'note_parent' : 'map_parent', parent ?? 'new')
    if (snapshot.retainedNoteIndices !== undefined) {
      const indices = snapshot.retainedNoteIndices
      if (!Array.isArray(indices) || !indices.length || indices.length > items.length || progress) fail()
      const resolutions = new Set<string>()
      for (const [offset, index] of indices.entries()) {
        const event = items[index]?.event
        const parent = (parents ? parents[index] : parentId) ?? fail()
        if (!safe(index, 0) || (offset > 0 && index <= indices[offset - 1]!) || resolutions.has(parent)
          || event?.entity_type !== 'note' || event.operation !== 'event' || event.revision < 3) fail()
        resolutions.add(parent)
        query.append('retained_note', String(index))
      }
    }
    const ids = items.map(item => item.event.event_id)
    const result = parsePush(await postEncryptedBatch<unknown>('/api/v3/sync/encrypted/workspace/push?' + query,
      { method: 'POST', headers: headers(token), rawBody, signal, unknownProducer: snapshot.unknownProducer }), ids)
    if (result.results.some((row, index) => row.event_id !== ids[index] || row.server_sequence !== cursor + index + 1
      || row.duplicate !== result.results[0]!.duplicate)) fail()
    return result
  },
  pushSealedProgress(token: string, eventId: string, rawBody: string, signal: AbortSignal,
    pin?: { cursor: number; epoch: number; parentId: string; unknownProducer?: true; activityProgress?: boolean }): Promise<V3PushResponse> {
    const body = JSON.parse(rawBody)
    const item = body.items?.[0]
    if (!item || item.event?.event_id !== eventId || !item.object) fail()
    const encoded = encodeV3ProgressPush(body.device_id, [{
      event: item.event, object: { ...item.object, nonce: decodeBase64Url(item.object.nonce), ciphertext: decodeBase64Url(item.object.ciphertext) },
    }])
    if (encoded !== rawBody) fail()
    if (pin && (!safe(pin.cursor, 0) || !safe(pin.epoch, 0) || !UUID.test(pin.parentId))) fail()
    const query = pin ? '?' + new URLSearchParams({ web_progress_version: '1', ...(pin.activityProgress ? { web_game_version: '24' } : {}), expected_cursor: String(pin.cursor),
      expected_epoch: String(pin.epoch), progress_parent: pin.parentId }) : ''
    return postEncryptedBatch<unknown>('/api/v3/sync/encrypted/push' + query, { method: 'POST', headers: headers(token), rawBody, signal, unknownProducer: pin?.unknownProducer })
      .then(value => parsePush(value, [eventId]))
  },
  pushDocuments:(token:string,deviceId:string,items:readonly V3MetadataPushItem[]):Promise<V3PushResponse>=>postEncryptedBatch<unknown>('/api/v3/sync/encrypted/push',{method:'POST',headers:headers(token),rawBody:encodeV3DocumentPush(deviceId,items)}).then(value=>parsePush(value,items.map(i=>i.event.event_id))),
  noteReaderCapabilities:(token:string,deviceId:string,support:{reader_transport_version:3;frame_version:1;codec8_version:1;compression_zero:true;ordinary_reader_version:1;resolution_reader_version:2}):Promise<void>=>{
    if(!UUID.test(deviceId))fail()
    return apiRequest('/api/v3/sync/encrypted/note-reader-capabilities',{method:'PUT',headers:headers(token),body:{device_id:deviceId,...support}})
  },
  noteReaderGate:(token:string):Promise<{ready:boolean;missing_devices:number}>=>apiRequest<unknown>('/api/v3/sync/encrypted/note-reader-capabilities',{headers:headers(token)}).then(value=>{
    if(!exact(value,['ready','missing_devices']))fail()
    const result=value as {ready:boolean;missing_devices:number}
    if(typeof result.ready!=='boolean'||!safe(result.missing_devices,0))fail()
    return result
  }),
  async pushCatalog(token: string, deviceId: string, items: AccountPushItem[], cursor: number, epoch: number, signal: AbortSignal) {
    const query = new URLSearchParams({catalog_version:'1', expected_cursor:String(cursor), expected_epoch:String(epoch)})
    const raw = await postEncryptedBatch<unknown>('/api/v3/sync/encrypted/account/push?' + query, {
      method:'POST', headers:headers(token), rawBody:encodeAccountPush(deviceId, items), signal,
    })
    const response = parsePush(raw, items.map(item => item.event.event_id))
    if (response.current_cursor !== cursor + items.length || response.results.some((row,i) =>
      row.server_sequence !== cursor + i + 1 || row.event_id !== items[i]!.event.event_id)) fail()
  },
  async tradeGame(token: string, deviceId: string, item: AccountPushItem, cursor: number, epoch: number,
    parent: string | null, signal: AbortSignal, version?: 3 | 4 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 19 | 22) {
    if ((version && parent === null) || (parent === null ? item.event.revision !== 1 : !UUID.test(parent))
      || !safe(cursor, parent === null ? 0 : 1) || !safe(epoch, 0) || item.event.entity_type !== 'account_game') fail()
    const query = new URLSearchParams({web_game_version: parent === null ? '2' : String(version ?? 1), expected_cursor: String(cursor), expected_epoch: String(epoch)})
    if (parent !== null) query.set('game_parent', parent)
    const raw = await postEncryptedBatch<unknown>('/api/v3/sync/encrypted/account/push?' + query, {
      method: 'POST', headers: headers(token), rawBody: encodeAccountPush(deviceId, [item]), signal,
    })
    const response = parsePush(raw, [item.event.event_id])
    if (response.results[0]?.server_sequence !== cursor + 1) fail()
  },
  async pushAccount(token:string, deviceId:string, items:readonly AccountPushItem[], version?:NativeGameVersion):Promise<V3PushResponse> {
    if (version === 25 && (items.length !== 1 || items[0]!.event.entity_type !== 'account_game')) fail()
    const result = await postEncryptedBatch<unknown>('/api/v3/sync/encrypted/account/push'+(version?'?native_game_version='+version:''),
      {method:'POST', headers:headers(token), rawBody:encodeAccountPush(deviceId,items)})
    return parsePush(result, items.map(i => i.event.event_id))
  },
  readerReady: (token: string, deviceId: string, initialWebSetup?: boolean, signal?: AbortSignal): Promise<void> => {
    if (!UUID.test(deviceId)) fail()
    return apiRequest<void>('/api/v3/sync/encrypted/reader-ready', { method: 'POST', headers: headers(token), body: { device_id: deviceId, reader_transport_version: 3, initial_web_setup: initialWebSetup }, signal })
  },
  cutover: (token: string, epoch: number, initialWebDeviceId?: string, signal?: AbortSignal): Promise<{ writer_transport_version: 3; cutover_epoch: number }> => {
    if (!safe(epoch, 0)) fail()
    return apiRequest<unknown>('/api/v3/sync/encrypted/cutover', { method: 'POST', headers: headers(token), body: { expected_cutover_epoch: epoch, initial_web_device_id: initialWebDeviceId }, signal }).then(value => {
      if (!exact(value, ['writer_transport_version', 'cutover_epoch'])) fail()
      const result = value as { writer_transport_version: 3; cutover_epoch: number }
      if (result.writer_transport_version !== 3 || !safe(result.cutover_epoch, epoch + 1)) fail()
      return result
    })
  },
  coverReaderCapabilities: (token:string,deviceId:string,readerVersion:0|2=2):Promise<void> => apiRequest('/api/v3/sync/encrypted/cover-reader-capabilities', {method:'PUT',headers:headers(token),body:{device_id:deviceId,frame_version:1,codec_id:1,metadata_codec_version:2,cover_crypto_version:1,cover_aad_version:1,compression_zero:true,reader_version:readerVersion}}),
  coverReaderGate: (token:string):Promise<{ready:boolean;missing_devices:number}> => apiRequest<unknown>('/api/v3/sync/encrypted/cover-reader-capabilities',{headers:headers(token)}).then(value=>{
    if(!exact(value,['ready','missing_devices']))fail()
    const gate=value as {ready:boolean;missing_devices:number}
    if(typeof gate.ready!=='boolean'||!safe(gate.missing_devices,0))fail()
    return gate
  }),
  pushCoverMetadata: (token:string,deviceId:string,items:readonly V3MetadataPushItem[]):Promise<V3PushResponse> =>
    postEncryptedBatch<unknown>('/api/v3/sync/encrypted/cover-metadata/push',{method:'POST',headers:headers(token),rawBody:encodeV3MetadataPush(deviceId,items)}).then(value=>parsePush(value,items.map(item=>item.event.event_id))),
  pushNotes: (token: string, deviceId: string, items: readonly V3MetadataPushItem[], signal?: AbortSignal): Promise<V3PushResponse> =>
    postEncryptedBatch<unknown>('/api/v3/sync/encrypted/push', { method: 'POST', headers: headers(token), rawBody: encodeV3NotePush(deviceId, items), signal })
      .then(value => parsePush(value, items.map(item => item.event.event_id))),
  pushMetadata: (token: string, deviceId: string, items: readonly V3MetadataPushItem[], signal?: AbortSignal, unknownProducer?: true): Promise<V3PushResponse> =>
    postEncryptedBatch<unknown>('/api/v3/sync/encrypted/push', { method: 'POST', headers: headers(token), rawBody: encodeV3MetadataPush(deviceId, items), signal, unknownProducer })
      .then(value => parsePush(value, items.map(item => item.event.event_id))),
  async pull(token: string, deviceId: string, since: number, limit = 200, signal?: AbortSignal, selective = false): Promise<V3PullResponse> {
    return parseV3Pull(await requestV3Pull(token, deviceId, since, limit, signal, selective), since, limit, selective)
  },
  /** Accepted original wire values for durable staging; no crypto normalization or apply evidence. */
  async pullRaw(token: string, deviceId: string, since: number, limit = 100, signal?: AbortSignal): Promise<string> {
    const value = await requestV3Pull(token, deviceId, since, limit, signal)
    const parsed = parseV3Pull(value, since, limit)
    try { return JSON.stringify(value) }
    finally { for (const item of parsed.items) { item.object.nonce.fill(0); item.object.ciphertext.fill(0) } }
  },
  /** Account-scoped ciphertext only; this is neither a device capability nor an ACK. */
  async recoveryRaw(token: string, since: number, limit: number, cursor: number, epoch: number, signal?: AbortSignal, selective = false): Promise<string> {
    if (!safe(since, 0) || !safe(limit, 1) || limit > 100 || !safe(cursor, since) || !safe(epoch, 0)) fail()
    const query = new URLSearchParams({ since: String(since), limit: String(limit), expected_cursor: String(cursor), expected_epoch: String(epoch) })
    let value: unknown
    for (let attempt = 0; ; attempt++) {
      try {
        value = await historyRequest<unknown>(`/api/v3/recovery/encrypted/history?${query}`, { headers: historyHeaders(token, selective), signal, maxResponseBytes: MAX_ENCRYPTED_SYNC_WIRE_BODY_BYTES })
        break
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 429 || attempt >= 5) throw error
        // Recovery GET's existing budget returns Retry-After: 1. Keep the
        // same pinned snapshot and respect its budget; cancellation still wins.
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')) }
          const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, 1000)
          if (signal?.aborted) abort()
          else signal?.addEventListener('abort', abort, { once: true })
        })
      }
    }
    const extended = selective && value !== null && typeof value === 'object' && Object.hasOwn(value, 'compatibility')
    if (!exact(value, [...(extended ? ['compatibility'] : []), 'delivery_version', 'current_cursor', 'cutover_epoch', 'writer_transport_version', 'items', 'next_cursor', 'has_more'])) fail()
    const outer = value as {compatibility?:SyncSelection;delivery_version:number;current_cursor:number;cutover_epoch:number;writer_transport_version:number;items:unknown[];next_cursor:number;has_more:boolean}
    if (outer.delivery_version !== 1 || outer.current_cursor !== cursor || outer.cutover_epoch !== epoch || outer.writer_transport_version !== 3) fail()
    const wire = { protocol_version: 3, encrypted_sync_version: 3, items: outer.items, next_cursor: outer.next_cursor, has_more: outer.has_more,
      ...(extended ? { compatibility: outer.compatibility } : {}) }
    const parsed = parseV3Pull(wire, since, limit, selective)
    try {
      if (!extended && parsed.items.some((item, index) => item.event.server_sequence !== since + index + 1)
        || parsed.next_cursor > cursor || parsed.has_more !== (parsed.next_cursor < cursor)) fail()
      return JSON.stringify(wire)
    } finally { for (const item of parsed.items) { item.object.nonce.fill(0); item.object.ciphertext.fill(0) } }
  },
  ack: (token: string, deviceId: string, cursor: number): Promise<void> => {
    if (!UUID.test(deviceId) || !safe(cursor, 0)) fail()
    return historyRequest<void>('/api/v3/sync/encrypted/ack', { method: 'POST', headers: historyHeaders(token), body: { protocol_version: 3, encrypted_sync_version: 3, device_id: deviceId, cursor } })
  },
}
