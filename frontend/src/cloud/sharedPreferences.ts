import { ApiError } from '@/api/client'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import type { AuthoritativeKeyContextLease } from '@/auth/keyContext'
import { canonical } from './projectMetadataCodec'
import { openPreferences, sealPreferences, type PreferenceSnapshot } from '@/platform/web/webPreferences'

export interface PreferenceContext {
  lease: Pick<AuthoritativeKeyContextLease, 'use'>
  scope: {canonicalUserId: string}
  signal: AbortSignal
  check(): void
  changed(): Error
  request<T>(send: (token: string) => Promise<T>): Promise<T>
}

export async function readPreferences(op: PreferenceContext): Promise<PreferenceSnapshot> {
  const data = await op.request(token => encryptedSyncV3Api.preferences(token,op.signal))
  if (!data) return {revision:0,values:{}}
  const snapshot = await op.lease.use(amk => openPreferences(amk,op.scope.canonicalUserId,data.revision,data.object))
  op.check()
  return snapshot
}

export async function writePreferences(op: PreferenceContext, prior:PreferenceSnapshot, patch:PreferenceSnapshot['values']) {
  const next = {revision:prior.revision+1, values:{...prior.values,...patch}}
  const envelope = await op.lease.use(amk => sealPreferences(amk,op.scope.canonicalUserId,next))
  try {
    let uncertain: ApiError | undefined
    try {
      await op.request(token => encryptedSyncV3Api.savePreferences(token,next.revision,envelope,op.signal))
    } catch (error) {
      op.check()
      if (!(error instanceof ApiError) || (error.status !== 0 && error.status < 500)) throw error
      uncertain = error
    }
    // A transport failure can follow a committed PUT. Only accept this exact
    // encrypted revision, even if another device saved identical values.
    const current = await op.request(token => encryptedSyncV3Api.preferences(token,op.signal))
    if (uncertain && (current?.revision ?? 0) === prior.revision) throw uncertain
    if (!current || current.revision !== next.revision ||
        !envelope.nonce.every((byte,i) => byte === current.object.nonce[i]) ||
        !envelope.ciphertext.every((byte,i) => byte === current.object.ciphertext[i])) {
      throw op.changed()
    }
    const verified = await op.lease.use(amk => openPreferences(amk,op.scope.canonicalUserId,current.revision,current.object))
    op.check()
    if (canonical(verified) !== canonical(next)) throw op.changed()
    return verified
  } finally { envelope.nonce.fill(0); envelope.ciphertext.fill(0) }
}
