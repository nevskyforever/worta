import { ApiError, apiRequest } from './client'

export interface StorageUsage {
  used_bytes: number
  quota_bytes: number
  free_bytes: number
}

export interface UserStorage extends StorageUsage {
  override_bytes: number | null
}

export function validByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function validUsage(value?: StorageUsage | null): value is StorageUsage {
  return !!value && validByteCount(value.used_bytes) && validByteCount(value.quota_bytes)
    && value.free_bytes === Math.max(0, value.quota_bytes - value.used_bytes)
}

export function validUserStorage(value?: UserStorage): value is UserStorage {
  return validUsage(value) && (value.override_bytes === null || value.override_bytes === value.quota_bytes)
}

export async function accountStorage(token: string, signal: AbortSignal): Promise<StorageUsage> {
  const usage = await apiRequest<StorageUsage>('/api/v1/account/storage', {
    headers: { Authorization: 'Bearer ' + token }, signal, credentials: 'omit',
  })
  if (!validUsage(usage)) throw new Error('invalid_storage_usage')
  return usage
}

export function quotaExceeded(reason: unknown): boolean {
  return reason instanceof ApiError && reason.status === 409 && reason.code === 'cloud_storage_quota_exceeded'
}

// Only signal that the current upload failed. Never expose an account ID or error payload.
export const QUOTA_EXCEEDED_EVENT = 'worta-cloud-quota-exceeded'
