import { beforeEach, describe, expect, it, vi } from 'vitest'
import { adminApi, adminSession, onAdminSessionInvalidated } from './admin'

function inMemoryStorageStub() {
  return {
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
    clear: vi.fn(),
  }
}

describe('admin API memory session', () => {
  beforeEach(() => { vi.unstubAllGlobals(); adminSession.clear(); onAdminSessionInvalidated(null); vi.restoreAllMocks() })

  it('uses bearer authentication without browser token storage', async () => {
    const localStorage = inMemoryStorageStub()
    const sessionStorage = inMemoryStorageStub()
    vi.stubGlobal('localStorage', localStorage)
    vi.stubGlobal('sessionStorage', sessionStorage)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'access-one', refresh_token: 'refresh-one', access_expires_in: 60,
    }), { status: 200 })).mockResolvedValueOnce(new Response(JSON.stringify({
      id: '1', username: 'Admin', email: 'admin@example.test', email_verified: true,
      role: 'admin', status: 'active', created_at: '2026-01-01T00:00:00Z',
    }), { status: 200 })).mockResolvedValueOnce(new Response(JSON.stringify({ users: [], total: 0, limit: 50, offset: 0 }), { status: 200 }))
    await adminSession.login('Admin', 'password')
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).admin_mode).toBe(true)
    await adminApi.users()
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ headers: expect.any(Headers) })
    expect((fetchMock.mock.calls[2]?.[1] as RequestInit).headers as Headers).toHaveProperty('get')
    expect(((fetchMock.mock.calls[2]?.[1] as RequestInit).headers as Headers).get('Authorization')).toBe('Bearer access-one')
    expect(localStorage.getItem).not.toHaveBeenCalled()
    expect(localStorage.setItem).not.toHaveBeenCalled()
    expect(sessionStorage.getItem).not.toHaveBeenCalled()
    expect(sessionStorage.setItem).not.toHaveBeenCalled()
  })

  it('replaces both runtime tokens during refresh and clears on logout', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', access_expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: '1', username: 'Admin', email: 'a@b.test', email_verified: true, role: 'admin', status: 'active', created_at: '2026-01-01T00:00:00Z' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'new-a', refresh_token: 'new-r', access_expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await adminSession.login('Admin', 'password'); await adminSession.refresh(); await adminSession.logout()
    expect(adminSession.active()).toBe(false)
  })

  it('does not open the panel before account inspection or after cancelling a pending login', async () => {
    let finish!: (response: Response) => void
    const inspection = new Promise<Response>(resolve => { finish = resolve })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'first', refresh_token: 'r', access_expires_in: 60 }))
      .mockReturnValueOnce(inspection)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const pending = adminSession.login('Admin', 'password')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    const activeDuringInspection = adminSession.active()
    adminSession.clear()
    finish(Response.json({ role: 'admin', status: 'active' }))
    await expect(pending).rejects.toThrow()
    expect(activeDuringInspection).toBe(false)
    expect(adminSession.active()).toBe(false)
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/v1/auth/logout')
  })

  it('refuses incomplete credentials before fetching the account', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'first', access_expires_in: 60 }))
    await expect(adminSession.login('Admin', 'password')).rejects.toThrow()
    expect(adminSession.active()).toBe(false)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('never retries an old request under a replacement session', async () => {
    let finish!: (response: Response) => void
    const delayed = new Promise<Response>(resolve => { finish = resolve })
    const account = { role: 'admin', status: 'active' }
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'first', refresh_token: 'r', access_expires_in: 60 }))
      .mockResolvedValueOnce(Response.json(account))
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(Response.json({ access_token: 'second', refresh_token: 'r2', access_expires_in: 60 }))
      .mockResolvedValueOnce(Response.json(account))
    await adminSession.login('First', 'password')
    const pending = adminApi.users()
    await adminSession.login('Second', 'password')
    finish(Response.json({ detail: { code: 'invalid_token' } }, { status: 401 }))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(adminSession.active()).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it.each([false, true])('discards a delayed refresh after logout, including a new login (%s)', async signInAgain => {
    let finish!: (response: Response) => void
    const delayed = new Promise<Response>(resolve => { finish = resolve })
    const account = { role: 'admin', status: 'active' }
    const invalidated = vi.fn()
    onAdminSessionInvalidated(invalidated)
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'first', refresh_token: 'r', access_expires_in: 60 }))
      .mockResolvedValueOnce(Response.json(account))
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'second', refresh_token: 'r2', access_expires_in: 60 }))
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ users: [] }))
    await adminSession.login('Admin', 'password')
    const pending = adminSession.refresh()
    await adminSession.logout()
    if (signInAgain) await adminSession.login('Second', 'password')
    finish(Response.json({ access_token: 'stale', refresh_token: 'stale-r', access_expires_in: 60 }))
    await expect(pending).rejects.toThrow()
    expect(adminSession.active()).toBe(signInAgain)
    expect(invalidated).not.toHaveBeenCalled()
    if (signInAgain) {
      await adminApi.users()
      expect(new Headers(fetchMock.mock.calls.at(-1)?.[1]?.headers).get('Authorization')).toBe('Bearer second')
    }
  })

  it('refreshes once and retries an invalid access request with rotated tokens', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'old-a', refresh_token: 'old-r', access_expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: '1', username: 'Admin', email: 'a@b.test', email_verified: true, role: 'admin', status: 'active', created_at: '2026-01-01T00:00:00Z' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: { code: 'invalid_token', message: 'Invalid authentication token.' } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'new-a', refresh_token: 'new-r', access_expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ users: [], total: 0, limit: 50, offset: 0 }), { status: 200 }))
    await adminSession.login('Admin', 'password'); await adminApi.users()
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(((fetchMock.mock.calls[4]?.[1] as RequestInit).headers as Headers).get('Authorization')).toBe('Bearer new-a')
  })

  it('clears and signals an invalidated session when refresh fails', async () => {
    const invalidated = vi.fn(); onAdminSessionInvalidated(invalidated)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', access_expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: '1', username: 'Admin', email: 'a@b.test', email_verified: true, role: 'admin', status: 'active', created_at: '2026-01-01T00:00:00Z' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: { code: 'invalid_token', message: 'Invalid authentication token.' } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: { code: 'invalid_credentials', message: 'Invalid credentials.' } }), { status: 401 }))
    await adminSession.login('Admin', 'password')
    await expect(adminApi.users()).rejects.toBeInstanceOf(Error)
    expect(adminSession.active()).toBe(false); expect(invalidated).toHaveBeenCalledOnce()
  })

  it('clears tokens when account inspection denies a normal user', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', access_expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: '1', username: 'User', email: 'u@b.test', email_verified: true, role: 'user', status: 'active', created_at: '2026-01-01T00:00:00Z' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(adminSession.login('User', 'password')).rejects.toThrow('нет доступа')
    expect(adminSession.active()).toBe(false)
  })
})
