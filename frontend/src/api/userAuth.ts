import { ApiError, apiRequest } from './client'
import { loginWithTotp, type TotpProof } from './totp'

export interface UserAuthTokens {
  access_token: string
  refresh_token: string
  access_expires_in: number
}

export interface CurrentUserAccount {
  id: string
  username: string
  email: string
  email_verified: boolean
  can_administer?: boolean
  role: string
  status: string
  created_at: string
}

export function loginErrorMessage(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null
  if (error.status === 403 && error.code === 'account_blocked') return 'Аккаунт заблокирован.'
  if (error.status === 401 && error.code === 'invalid_credentials') {
    return 'Неверный логин, адрес электронной почты или пароль.'
  }
  return null
}

function authorization(accessToken: string): Headers {
  return new Headers({ Authorization: `Bearer ${accessToken}` })
}

export const userAuthApi = {
  login(username: string, password: string): Promise<UserAuthTokens> {
    return loginWithTotp(
      apiRequest<UserAuthTokens>('/api/v1/auth/login', { method: 'POST', body: { username, password } }),
      proof => apiRequest<UserAuthTokens>('/api/v1/auth/login', { method: 'POST', body: proof }),
    )
  },
  refresh(refreshToken: string): Promise<UserAuthTokens> {
    return apiRequest('/api/v1/auth/refresh', { method: 'POST', body: { refresh_token: refreshToken } })
  },
  me(accessToken: string): Promise<CurrentUserAccount> {
    return apiRequest('/api/v1/account/me', { headers: authorization(accessToken) })
  },
  logout(accessToken: string): Promise<void> {
    // A non-remembered Web session is also revoked during pagehide.
    return apiRequest('/api/v1/auth/logout', { method: 'POST', keepalive: true, headers: authorization(accessToken) })
  },
}

export type UserAuthTransport = typeof userAuthApi

export type BrowserTokens = Omit<UserAuthTokens, 'refresh_token'> & { refresh_token: null }

async function browserSession(action: 'login' | 'restore', body?: { username: string; password: string } | TotpProof): Promise<BrowserTokens> {
  const request = () => apiRequest<Omit<UserAuthTokens, 'refresh_token'>>('/api/v1/auth/browser/' + action,
    { method: 'POST', headers: { 'X-Worta-Browser': '1' }, body })
  const response = navigator.locks ? await navigator.locks.request('worta-session', request) : await request()
  return { access_token: response.access_token, access_expires_in: response.access_expires_in, refresh_token: null }
}

export const browserAuthApi = {
  login: (username: string, password: string) => loginWithTotp(
    browserSession('login', { username, password }),
    proof => browserSession('login', proof),
  ),
  restore: () => browserSession('restore'),
  forget: () => apiRequest<void>('/api/v1/auth/browser/forget', { method: 'POST', headers: { 'X-Worta-Browser': '1' } }),
}
