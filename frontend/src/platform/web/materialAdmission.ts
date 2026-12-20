import { ApiError } from '@/api/client'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import type { MaterialAdmission } from '@/cloud/materialFrame'

type Request = <T>(send: (token: string) => Promise<T>) => Promise<T>

// A registered browser which only reads must not hold back the other
// devices. The server checks registration and prior reader declarations.
export async function declareWebMaterialFormats(device: string, request: Request, signal: AbortSignal) {
  try {
    await request(t => encryptedSyncV3Api.compressionReaderCapabilities(t, device))
    await request(t => encryptedSyncV3Api.documentDeltaReader(t, device, signal))
    return true
  } catch (error) {
    if (error instanceof ApiError && ([404, 405].includes(error.status)
      || ['sync_device_not_registered', 'document_delta_prerequisites_required'].includes(error.code))) return false
    throw error
  }
}

// Scope the promise to one write batch. An unregistered Web session may
// request a writer decision but must never enroll itself as a reader.
export function webMaterialAdmission(device: string, request: Request, signal: AbortSignal): MaterialAdmission {
  const pending = new Map<boolean, ReturnType<MaterialAdmission>>()
  async function check(delta: boolean) {
    const authorize = () => request(t => encryptedSyncV3Api.materialWriter(t, device, true, delta, signal))
    try {
      const gate = await authorize()
      if (gate.compression_id1 && (!delta || gate.document_delta_v1)) return gate
      if (!await declareWebMaterialFormats(device, request, signal)) return gate
      return await authorize()
    } catch (error) {
      if (error instanceof ApiError && [404, 405].includes(error.status))
        return { compression_id1: false, document_delta_v1: false }
      throw error
    }
  }
  return delta => {
    if (!pending.has(delta)) pending.set(delta, check(delta))
    return pending.get(delta)!
  }
}
