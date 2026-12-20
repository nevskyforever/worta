import { ApiError, apiRequest } from './client'
import { loginWithTotp } from './totp'
import { validByteCount, validUserStorage, type UserStorage } from './cloudStorage'
import { adminIdle } from './adminIdle'

export interface AdminTokens { access_token: string; refresh_token: string; access_expires_in: number }
export type AdminLevel = 1 | 2 | 3
export type AccountStatus = 'pending' | 'active' | 'blocked' | 'rejected'
export interface AdminAccess { user_id: string; is_owner: boolean; admin_level: AdminLevel; pending_invitations: number }
export interface ContactState { read: boolean; answered: boolean; folder: 'inbox' | 'spam' | 'trash'; can_manage: boolean }
export type ContactFolder = ContactState['folder'] | 'read' | 'answered'
export type ContactAction = 'read' | 'spam' | 'trash' | 'restore'
export interface ContactHeader extends ContactState { uid: string; sender: string; subject: string; date: string; size: number }
export interface ContactInbox { uidvalidity: string; total: number; messages: ContactHeader[] }
export interface ContactReply { recipient: string; subject: string; signature: string; confirmation: string }
export interface ContactMessage extends ContactHeader {
  text: string
  truncated: boolean
  reply: ContactReply | null
  replies: Array<{ text: string; date: string }>
  copy_missing: boolean
}
export interface AdminUser {
  id: string
  username: string
  email: string
  email_verified: boolean
  role: 'user' | 'admin'
  status: AccountStatus
  registration_mode_at_signup: string | null
  created_at: string
  max_cloud_projects_override: number | null
  effective_max_cloud_projects: number
  is_owner: boolean
  admin_level: AdminLevel | null
  totp_enabled: boolean
  invitation_pending: boolean
  storage?: UserStorage
}
export interface AdminUsers {
  users: AdminUser[]
  total: number
  limit: number
  offset: number
  counts: Record<AccountStatus, number>
}
export interface RegistrationSettings { mode: 'open' | 'approval' | 'closed'; max_users: number | null; active_users: number }
export interface ReservedUsername { username_normalized: string; created_at: string }
export interface AdminInvitation {
  id: string
  username: string | null
  email: string
  admin_level: AdminLevel | null
  status: 'pending' | 'accepted' | 'revoked' | 'expired'
  created_at: string
  expires_at: string
}
export interface AccountMe { id: string; username: string; email: string; email_verified: boolean; role: string; status: string; created_at: string }

let tokens: AdminTokens | null = null
let idle: ReturnType<typeof adminIdle> | null = null
let refreshInFlight: Promise<void> | null = null
let generation = 0
let lifetime = new AbortController()
let sessionInvalidated: (() => void) | null = null

export function onAdminSessionInvalidated(callback: (() => void) | null): void {
  sessionInvalidated = callback
}

function clearSession(): void {
  generation++
  tokens = null
  idle = null
  refreshInFlight = null
  lifetime.abort()
  lifetime = new AbortController()
}

function requireCurrent(expected: number): void {
  if (expected !== generation) throw new DOMException('Административная сессия не открыта.', 'AbortError')
}

function validTokens(value: AdminTokens): boolean {
  return typeof value?.access_token === 'string' && !!value.access_token.trim()
    && typeof value.refresh_token === 'string' && !!value.refresh_token.trim()
    && Number.isFinite(value.access_expires_in) && value.access_expires_in > 0
}

function invalidate(expected: number): void {
  if (expected !== generation) return
  clearSession()
  sessionInvalidated?.()
}

export async function authorized<T>(path: string,
  { retryAfterRefresh = true, ...options }: Parameters<typeof apiRequest<T>>[1] & { retryAfterRefresh?: boolean } = {},
): Promise<T> {
  if (!tokens || !idle?.active()) return Promise.reject(new Error('Административная сессия не открыта.'))
  const expected = generation
  const request = async () => {
    requireCurrent(expected)
    const result = await apiRequest<T>(path, { ...options, cache: 'no-store', headers: { ...options.headers, Authorization: `Bearer ${tokens?.access_token ?? ''}` } })
    requireCurrent(expected)
    return result
  }
  try {
    return await request()
  } catch (error) {
    if (!retryAfterRefresh || !(error instanceof ApiError) || error.status !== 401 || error.code !== 'invalid_token') throw error
    requireCurrent(expected)
    await adminSession.refresh()
    return request()
  }
}

async function refreshOnce(): Promise<void> {
  if (refreshInFlight) return refreshInFlight
  const refreshToken = tokens?.refresh_token
  if (!refreshToken) throw new Error('Административная сессия не открыта.')
  const expected = generation
  refreshInFlight = apiRequest<AdminTokens>('/api/v1/auth/refresh', {
    method: 'POST', body: { refresh_token: refreshToken },
  }).then((result) => {
    requireCurrent(expected)
    if (!validTokens(result)) {
      throw new Error('Недействительный ответ обновления сессии.')
    }
    tokens = result
  }).finally(() => {
    if (expected === generation) refreshInFlight = null
  })
  return refreshInFlight
}

export const adminSession = {
  active: () => tokens !== null && idle?.active() === true,
  recordInput: (event: Event) => {
    if (event.isTrusted && !document.hidden) idle?.input()
  },
  lifetime: () => lifetime.signal,
  clear: clearSession,
  async login(username: string, password: string): Promise<AccountMe> {
    clearSession()
    const expected = generation
    const candidate = await loginWithTotp(
      apiRequest<AdminTokens>('/api/v1/auth/login', { method: 'POST', body: { username, password, admin_mode: true } }),
      proof => apiRequest<AdminTokens>('/api/v1/auth/login', { method: 'POST', body: proof }),
    )
    if (!validTokens(candidate)) throw new Error('Административная сессия не открыта.')
    const headers = { Authorization: `Bearer ${candidate.access_token}` }
    try {
      requireCurrent(expected)
      const account = await apiRequest<AccountMe>('/api/v1/account/me', { headers })
      requireCurrent(expected)
      if (account.role !== 'admin' || account.status !== 'active') {
        throw new Error('Для этой учётной записи нет доступа администратора.')
      }
      tokens = candidate
      idle = adminIdle(lifetime.signal, () => invalidate(expected),
        () => authorized<void>('/api/v1/admin/activity', { method: 'POST' }))
      return account
    } catch (error) {
      void apiRequest<void>('/api/v1/auth/logout', { method: 'POST', headers }).catch(() => undefined)
      throw error
    }
  },
  async refresh(): Promise<void> {
    if (!idle?.active()) throw new Error('Административная сессия не открыта.')
    const expected = generation
    try { await refreshOnce() } catch (error) { invalidate(expected); throw error }
  },
  async logout(): Promise<void> {
    const current = tokens
    clearSession()
    if (current) await apiRequest<void>('/api/v1/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${current.access_token}` } })
  },
}

export const adminApi = {
  access: () => authorized<AdminAccess>('/api/v1/admin/access'),
  contactInbox: (folder: ContactFolder, offset: number, limit: number, signal: AbortSignal) =>
    authorized<ContactInbox>(`/api/v1/admin/contact/inbox?folder=${folder}&offset=${offset}&limit=${limit}`, { signal }),
  contactMessage: (uid: string, uidvalidity: string, signal: AbortSignal) =>
    authorized<ContactMessage>(`/api/v1/admin/contact/inbox/${encodeURIComponent(uid)}?${new URLSearchParams({ uidvalidity })}`, { signal }),
  contactState: (uid: string, uidvalidity: string, action: ContactAction, signal: AbortSignal) =>
    authorized<ContactState>(`/api/v1/admin/contact/inbox/${encodeURIComponent(uid)}/state?${new URLSearchParams({ uidvalidity })}`, {
      method: 'POST', body: { action }, signal, retryAfterRefresh: false,
    }),
  contactReply: (uid: string, uidvalidity: string, text: string, confirmation: string, signal: AbortSignal) =>
    authorized<{ code: string }>(`/api/v1/admin/contact/inbox/${encodeURIComponent(uid)}/reply?${new URLSearchParams({ uidvalidity })}`, {
      method: 'POST', body: { text, confirmation }, signal, retryAfterRefresh: false,
    }),
  users: (query = '') => authorized<AdminUsers>(`/api/v1/admin/users${query ? `?${query}` : ''}`),
  invitations: (offset = 0) => authorized<AdminInvitation[]>(`/api/v1/admin/invitations?offset=${offset}`),
  issueInvitation: (email: string, admin_level: AdminLevel | null) =>
    authorized<AdminInvitation>('/api/v1/admin/invitations', { method: 'POST', body: { email, admin_level } }),
  changeRole: (id: string, admin_level: AdminLevel | null) =>
    authorized<AdminUser>(`/api/v1/admin/users/${id}/role`, { method: 'PATCH', body: { admin_level } }),
  deleteUser: (id: string, confirm_username: string) =>
    authorized<{ code: string }>(`/api/v1/admin/users/${id}`, { method: 'DELETE', body: { confirm_username } }),
  revokeInvitation: (id: string) => authorized<AdminInvitation>(`/api/v1/admin/invitations/${id}/revoke`, { method: 'POST' }),
  lifecycle: (id: string, action: 'approve' | 'reject' | 'block' | 'unblock') => authorized<AdminUser>(`/api/v1/admin/users/${id}/${action}`, { method: 'POST' }),
  revoke: (id: string) => authorized<{ code: string }>(`/api/v1/admin/users/${id}/sessions/revoke`, { method: 'POST' }),
  userLimit: (id: string, max_cloud_projects_override: number | null) => authorized(`/api/v1/admin/users/${id}/limits`, { method: 'PATCH', body: { max_cloud_projects_override } }),
  registration: () => authorized<RegistrationSettings>('/api/v1/admin/registration'),
  saveRegistration: (body: Partial<Pick<RegistrationSettings, 'mode' | 'max_users'>>) => authorized<RegistrationSettings>('/api/v1/admin/registration', { method: 'PATCH', body }),
  async storage() {
    const value = await authorized<{ quota_bytes: number }>('/api/v1/admin/storage')
    if (!validByteCount(value?.quota_bytes)) throw new Error('invalid_storage_quota')
    return value
  },
  async saveStorage(quota_bytes: number) {
    if (!validByteCount(quota_bytes)) throw new Error('invalid_storage_quota')
    const value = await authorized<{ quota_bytes: number }>('/api/v1/admin/storage', {
      method: 'PUT', body: { quota_bytes },
    })
    if (value?.quota_bytes !== quota_bytes) throw new Error('invalid_storage_quota')
    return value
  },
  async saveUserStorage(id: string, quota_bytes: number | null) {
    if (quota_bytes !== null && !validByteCount(quota_bytes)) throw new Error('invalid_storage_quota')
    const value = await authorized<UserStorage>(`/api/v1/admin/users/${encodeURIComponent(id)}/storage`, {
      method: 'PUT', body: { quota_bytes },
    })
    if (!validUserStorage(value) || value.override_bytes !== quota_bytes) throw new Error('invalid_storage_quota')
    return value
  },
  limits: () => authorized<{ max_cloud_projects: number }>('/api/v1/admin/limits'),
  saveLimits: (max_cloud_projects: number) => authorized<{ max_cloud_projects: number }>('/api/v1/admin/limits', { method: 'PATCH', body: { max_cloud_projects } }),
  reserved: () => authorized<ReservedUsername[]>('/api/v1/admin/reserved-usernames'),
  addReserved: (username: string) => authorized<ReservedUsername>('/api/v1/admin/reserved-usernames', { method: 'POST', body: { username } }),
  removeReserved: (username: string) => authorized<{ code: string }>(`/api/v1/admin/reserved-usernames?${new URLSearchParams({ username })}`, { method: 'DELETE' }),
}
