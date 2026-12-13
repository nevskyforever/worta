// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/api/client'
import type { CurrentUserAccount, UserAuthTransport } from '@/api/userAuth'
import { NormalUserAuthRuntime } from './userAuth'

function user(id: string, username: string): CurrentUserAccount {
  return { id, username, email: `${username}@example.test`, email_verified: true, role: 'user', status: 'active', created_at: 'now' }
}

function transport(accounts: CurrentUserAccount[]): UserAuthTransport {
  let index = 0
  return {
    login: vi.fn(async () => ({ access_token: `access-${index}`, refresh_token: `refresh-${index}`, access_expires_in: 60 })),
    refresh: vi.fn(async () => ({ access_token: `access-r-${index}`, refresh_token: `refresh-r-${index}`, access_expires_in: 60 })),
    me: vi.fn(async () => accounts[index++]!),
    logout: vi.fn(async () => undefined),
  }
}

describe('normal-user authentication runtime', () => {
  it('derives canonical identity from /account/me and invalidates on logout', async () => {
    const api = transport([user('00000000-0000-0000-0000-000000000101', 'one')])
    const auth = new NormalUserAuthRuntime(api)
    const context = await auth.login('caller-name', 'password-not-retained')

    expect(context.userId).toBe('00000000-0000-0000-0000-000000000101')
    expect(auth.state).toBe('authenticated')
    await auth.logout()
    expect(auth.state).toBe('unauthenticated')
    expect(auth.isCurrent(context)).toBe(false)
    expect(api.logout).toHaveBeenCalledWith('access-0')
  })

  it('invalidates the prior generation on account switch and token replacement', async () => {
    const api = transport([
      user('00000000-0000-0000-0000-000000000101', 'one'),
      user('00000000-0000-0000-0000-000000000101', 'one'),
      user('00000000-0000-0000-0000-000000000102', 'two'),
    ])
    const auth = new NormalUserAuthRuntime(api)
    const first = await auth.login('one', 'password')
    const refreshed = await auth.refresh()
    expect(refreshed.authEpoch).toBeGreaterThan(first.authEpoch)
    expect(auth.isCurrent(first)).toBe(false)
    const switched = await auth.login('two', 'password')
    expect(switched.authEpoch).toBeGreaterThan(refreshed.authEpoch)
    expect(switched.userId).toBe('00000000-0000-0000-0000-000000000102')
    expect(auth.isCurrent(refreshed)).toBe(false)
  })

  it('closes the auth epoch immediately but completes logout only after invalidation drains', async () => {
    const api = transport([user('00000000-0000-0000-0000-000000000101', 'one')])
    const auth = new NormalUserAuthRuntime(api)
    const context = await auth.login('one', 'password')
    let release!: () => void
    const drained = new Promise<void>(resolve => { release = resolve })
    auth.onInvalidated(() => drained)

    let completed = false
    const logout = auth.logout().then(() => { completed = true })
    await Promise.resolve()

    expect(auth.state).toBe('unauthenticated')
    expect(auth.isCurrent(context)).toBe(false)
    expect(completed).toBe(false)
    expect(api.logout).not.toHaveBeenCalled()

    release()
    await logout
    expect(completed).toBe(true)
    expect(api.logout).toHaveBeenCalledWith('access-0')
  })

  it.each([401, 403])('fails closed when an authenticated request is rejected with %s', async status => {
    const auth = new NormalUserAuthRuntime(transport([user('00000000-0000-0000-0000-000000000101', 'one')]))
    const context = await auth.login('one', 'password')
    await expect(auth.authorized(async () => {
      throw new ApiError(status, status === 401 ? 'invalid_token' : 'forbidden', 'rejected')
    })).rejects.toBeInstanceOf(ApiError)
    expect(auth.state).toBe(status === 401 ? 'unauthenticated' : 'authenticated')
    expect(auth.isCurrent(context)).toBe(status !== 401)
  })

  it('rejects admin identity in the normal-user runtime', async () => {
    const admin = { ...user('00000000-0000-0000-0000-000000000101', 'admin'), role: 'admin' }
    const auth = new NormalUserAuthRuntime(transport([admin]))
    await expect(auth.login('admin', 'password')).rejects.toThrow()
    expect(auth.state).toBe('unauthenticated')
  })
})

it('renews remembered access once and refuses a cookie belonging to another account', async () => {
  const { browserAuthApi } = await import('@/api/userAuth')
  const first = user('00000000-0000-0000-0000-000000000101', 'one')
  const second = user('00000000-0000-0000-0000-000000000102', 'two')
  const auth = new NormalUserAuthRuntime(transport([first, first, second]))
  const issue = vi.spyOn(browserAuthApi, 'restore').mockResolvedValue({
    access_token: 'access', refresh_token: null, access_expires_in: 60,
  })
  vi.useFakeTimers()
  try {
    const context = await auth.loginBrowser()
    vi.advanceTimersByTime(60000)
    const send = vi.fn(async () => true)
    await Promise.all([auth.authorized(send), auth.authorized(send)])
    expect(issue).toHaveBeenCalledTimes(2)
    expect(auth.isCurrent(context)).toBe(true)
    vi.advanceTimersByTime(60000)
    await expect(auth.authorized(send)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(2)
    expect(auth.isCurrent(context)).toBe(false)
  } finally {
    issue.mockRestore()
    vi.useRealTimers()
  }
})

it('restores a desktop login with a rotated refresh credential and clears it on logout', async () => {
  const account = user('00000000-0000-0000-0000-000000000101', 'writer')
  const api = transport([account, account, account])
  let saved: { userId: string; token: string } | null = null
  const vault = {
    enabled: () => !!saved, load: async () => saved,
    save: async (userId: string, token: string) => { saved = { userId, token } },
    clear: async () => { saved = null },
  }
  await new NormalUserAuthRuntime(api, vault).login('writer', 'secret', true)
  expect(saved).toEqual({ userId: account.id, token: 'refresh-0' })
  const restored = new NormalUserAuthRuntime(api, vault)
  expect(await restored.restoreDesktop()).toMatchObject({ userId: account.id })
  expect(saved).toEqual({ userId: account.id, token: 'refresh-r-1' })
  expect(api.login).toHaveBeenCalledTimes(1)
  await restored.logout()
  expect(await new NormalUserAuthRuntime(api, vault).restoreDesktop()).toBeNull()
  await restored.login('writer', 'secret')
  expect(saved).toBeNull()
})

it('rejects a desktop replacement belonging to a different account', async () => {
  const vault = {
    enabled: () => true, load: async () => ({userId:'previous',token:'saved'}),
    save: vi.fn(), clear: vi.fn(),
  }
  const auth = new NormalUserAuthRuntime(transport([user('00000000-0000-0000-0000-000000000101','other')]), vault)
  await expect(auth.restoreDesktop()).rejects.toThrow()
  expect(vault.save).not.toHaveBeenCalled()
  expect(vault.clear).toHaveBeenCalledOnce()
  expect(auth.state).toBe('unauthenticated')
})
