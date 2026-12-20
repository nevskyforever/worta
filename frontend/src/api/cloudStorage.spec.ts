import { afterEach, describe, expect, it, vi } from 'vitest'
import { adminApi, adminSession } from './admin'
import { ApiError } from './client'
import { accountStorage, QUOTA_EXCEEDED_EVENT, validUsage, validUserStorage } from './cloudStorage'
import { NormalUserAuthRuntime } from '@/auth/userAuth'

const usage = { used_bytes: 35, quota_bytes: 90, free_bytes: 55 }
const user = { id: '00000000-0000-0000-0000-000000000001', username: 'test', email: 'test@example.org',
  email_verified: true, role: 'user', status: 'active', created_at: 'now' }
const login = { access_token: 'test-user', refresh_token: 'refresh', access_expires_in: 60 }

afterEach(() => {
  adminSession.clear()
  vi.restoreAllMocks()
})

describe('authenticated quota API', () => {
  it('reads with the current account and refuses invalid or inconsistent counters', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(Response.json({ ...usage, free_bytes: 0 }))
    const signal = new AbortController().signal
    expect(await accountStorage('test', signal)).toEqual(usage)
    expect(fetch.mock.calls[0]![0]).toBe('/api/v1/account/storage')
    expect(fetch.mock.calls[0]![1]?.cache).toBe('no-store')
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get('authorization')).toBe('Bearer test')
    await expect(accountStorage('test', signal)).rejects.toThrow('invalid_storage_usage')
    expect(validUsage({ ...usage, used_bytes: -2 })).toBe(false)
    expect(validUserStorage({ ...usage, override_bytes: 5 })).toBe(false)
  })

  it('reports the quota denial only for the current authenticated operation', async () => {
    const auth = new NormalUserAuthRuntime({
      login: async () => login, me: async () => user, refresh: async () => login, logout: async () => {},
    })
    await auth.login('test', 'test')
    const notify = vi.fn()
    window.addEventListener(QUOTA_EXCEEDED_EVENT, notify)
    try {
      const failure = new ApiError(409, 'cloud_storage_quota_exceeded', 'private')
      await expect(auth.authorized(async () => { throw failure })).rejects.toBe(failure)
      await expect(auth.authorized(async () => { throw new ApiError(409, 'conflict', '') })).rejects.toThrow()
      await expect(auth.authorized(async () => { await auth.logout(); throw failure })).rejects.toBe(failure)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify.mock.calls[0]![0].detail).toBeUndefined()
    } finally { window.removeEventListener(QUOTA_EXCEEDED_EVENT, notify) }
  })

  it('keeps global, individual and reset updates separate from project limits and registration', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(login))
      .mockResolvedValueOnce(Response.json({ role: 'admin', status: 'active' }))
      .mockResolvedValueOnce(Response.json({ quota_bytes: 90 }))
      .mockResolvedValueOnce(Response.json({ quota_bytes: 0 }))
      .mockResolvedValueOnce(Response.json({ ...usage, override_bytes: 90 }))
      .mockResolvedValueOnce(Response.json({ ...usage, override_bytes: null }))
    await adminSession.login('operator', 'test')
    expect(await adminApi.storage()).toEqual({ quota_bytes: 90 })
    await adminApi.saveStorage(0)
    await adminApi.saveUserStorage(user.id, 90)
    await adminApi.saveUserStorage(user.id, null)
    await expect(adminApi.saveStorage(Number.MAX_SAFE_INTEGER + 1)).rejects.toThrow('invalid_storage_quota')
    await expect(adminApi.saveUserStorage(user.id, -1)).rejects.toThrow('invalid_storage_quota')
    expect(fetch.mock.calls.slice(3).map(([url, opts]) => [url, opts?.method, JSON.parse(String(opts?.body))])).toEqual([
      ['/api/v1/admin/storage', 'PUT', { quota_bytes: 0 }],
      [`/api/v1/admin/users/${user.id}/storage`, 'PUT', { quota_bytes: 90 }],
      [`/api/v1/admin/users/${user.id}/storage`, 'PUT', { quota_bytes: null }],
    ])
  })
})
