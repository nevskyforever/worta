import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { decryptAccountObject, encryptAccountObject } from '@/crypto/accountObjectCrypto'
import { isMapViewport, type MapViewport } from '@/search/mapViewport'
import { canonical } from './projectMetadataCodec'
import type { PreferenceContext } from './sharedPreferences'

export type WorkPosition =
  | { kind: 'document'; selection: number }
  | { kind: 'map'; combined: boolean; viewport: MapViewport; savedAt: number }

export function validPosition(value: unknown): value is WorkPosition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const p = value as WorkPosition
  if (p.kind === 'document') return Object.keys(p).length === 2
    && Number.isSafeInteger(p.selection) && p.selection >= 1 && p.selection <= 0x7fffffff
  return p.kind === 'map' && Object.keys(p).length === 4 && typeof p.combined === 'boolean'
    && Number.isSafeInteger(p.savedAt) && p.savedAt >= 0 && isMapViewport(p.viewport)
}

type Context = Omit<PreferenceContext, 'changed'>
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

// This is an optional attachment to an authenticated event. Its absence never
// changes the material, the reader requirements, or the sync acknowledgement.
export async function exchangePosition(op: Context, eventId: string, position?: WorkPosition) {
  op.check()
  const context = { userId: op.scope.canonicalUserId, scope: 'account' as const,
    entityType: 'work_position', entityId: 'v1/' + eventId }
  const save = position && await op.lease.use(async key => {
    if (!validPosition(position)) throw new Error('invalid_work_position')
    const frame = new Uint8Array(2048)
    try {
      const raw = canonical(position)
      const { read, written } = encoder.encodeInto(raw, frame)
      if (read !== raw.length || written === frame.length) throw new Error('invalid_work_position')
      return await encryptAccountObject(key, context, frame)
    } finally { frame.fill(0) }
  })
  try {
    op.check()
    const envelope = await op.request(token => encryptedSyncV3Api.workPosition(token, eventId, op.signal, save))
    op.check()
    if (!envelope) {
      if (save) throw new Error('missing_work_position')
      return null
    }
    const bytes = await op.lease.use(key => decryptAccountObject(key, context, envelope))
    try {
      op.check()
      const end = bytes.indexOf(0)
      if (bytes.length !== 2048 || end < 0 || bytes.subarray(end).some(Boolean)) throw new Error('invalid_work_position')
      const raw = decoder.decode(bytes.subarray(0, end))
      const value: unknown = JSON.parse(raw)
      if (!validPosition(value) || canonical(value) !== raw || (position && canonical(position) !== raw))
        throw new Error('invalid_work_position')
      return value
    } finally { bytes.fill(0) }
  } finally { save?.nonce.fill(0); save?.ciphertext.fill(0) }
}
