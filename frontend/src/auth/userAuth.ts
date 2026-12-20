import type { desktopSession } from './desktopSession'
import { QUOTA_EXCEEDED_EVENT, quotaExceeded } from '@/api/cloudStorage'
import { ApiError } from '@/api/client'
import { browserAuthApi, type BrowserTokens, userAuthApi, type CurrentUserAccount, type UserAuthTokens, type UserAuthTransport } from '@/api/userAuth'

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface AuthContextSnapshot {
  readonly userId: string
  readonly canAdminister?: boolean
  readonly username: string
  readonly authEpoch: number
}

export class AuthenticationRequiredError extends Error {
  readonly name = 'AuthenticationRequiredError'
}

export class StaleAuthContextError extends Error {
  readonly name = 'StaleAuthContextError'
}

type InvalidationListener = () => void | Promise<void>

function validTokens(value: UserAuthTokens | BrowserTokens, browser = false): boolean {
  return typeof value.access_token === 'string' && value.access_token.length > 0
    && (browser ? value.refresh_token === null : typeof value.refresh_token === 'string' && value.refresh_token.length > 0)
    && Number.isFinite(value.access_expires_in) && value.access_expires_in > 0
}

function validNormalUser(value: CurrentUserAccount): boolean {
  return CANONICAL_UUID.test(value.id) && value.role === 'user' && value.status === 'active'
}

export class NormalUserAuthRuntime {
  private tokens: UserAuthTokens | BrowserTokens | null = null
  private user: CurrentUserAccount | null = null
  private epoch = 0
  private renewAt = 0
  private renewal: Promise<void> | null = null
  private readonly listeners = new Set<InvalidationListener>()

  constructor(private readonly transport: UserAuthTransport = userAuthApi, private readonly vault?: typeof desktopSession) {}

  get state(): 'authenticated' | 'unauthenticated' {
    return this.tokens !== null && this.user !== null ? 'authenticated' : 'unauthenticated'
  }

  get authEpoch(): number {
    return this.epoch
  }

  onInvalidated(listener: InvalidationListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private async invalidate(): Promise<void> {
    this.renewal = null
    this.tokens = null
    this.user = null
    this.epoch += 1
    await Promise.all(Array.from(this.listeners, listener => listener()))
  }

  private activate(tokens: UserAuthTokens | BrowserTokens, user: CurrentUserAccount, browser = false): AuthContextSnapshot {
    if (!validTokens(tokens, browser) || !validNormalUser(user)) throw new AuthenticationRequiredError()
    this.renewAt = Date.now() + tokens.access_expires_in * 1000 * 0.9
    this.tokens = tokens
    this.user = user
    this.epoch += 1
    return this.requireContext()
  }

  async login(username: string, password: string, remember = false): Promise<AuthContextSnapshot> {
    const context = await this.start(() => this.transport.login(username, password))
    if (this.vault) {
      try {
        if (remember && this.tokens?.refresh_token) await this.vault.save(context.userId, this.tokens.refresh_token)
        else await this.vault.clear()
      } catch {
        await this.logout().catch(() => undefined)
        throw new Error('session_storage_unavailable')
      }
    }
    return context
  }

  async restoreDesktop(): Promise<AuthContextSnapshot | null> {
    const epoch = this.epoch
    const saved = await this.vault?.load()
    if (!saved || epoch !== this.epoch || this.state === 'authenticated') return null
    try {
      const context = await this.start(() => this.transport.refresh(saved.token))
      if (context.userId !== saved.userId || !this.tokens?.refresh_token) {
        await this.logout()
        throw new AuthenticationRequiredError()
      }
      await this.vault!.save(context.userId, this.tokens.refresh_token)
      return context
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) await this.vault?.clear()
      throw error
    }
  }

  loginBrowser(credentials?: { username: string; password: string }) {
    return this.start(() => credentials ? browserAuthApi.login(credentials.username, credentials.password) : browserAuthApi.restore(), true)
  }

  detach() { return this.invalidate() }

  private async start(issue: () => Promise<UserAuthTokens | BrowserTokens>, browser = false): Promise<AuthContextSnapshot> {
    const previous = this.tokens
    await this.invalidate()
    const expectedEpoch = this.epoch
    if (previous) void this.transport.logout(previous.access_token).catch(() => undefined)
    const tokens = await issue()
    try {
      const user = await this.transport.me(tokens.access_token)
      if (this.epoch !== expectedEpoch || this.state !== 'unauthenticated') {
        throw new StaleAuthContextError()
      }
      return this.activate(tokens, user, browser)
    } catch (error) {
      void this.transport.logout(tokens.access_token).catch(() => undefined)
      if (this.epoch === expectedEpoch && this.state === 'unauthenticated') {
        await this.invalidate()
      }
      throw error
    }
  }

  async refresh(): Promise<AuthContextSnapshot> {
    const current = this.tokens
    if (!current) throw new AuthenticationRequiredError()
    const expectedEpoch = this.epoch
    try {
      const replacement = current.refresh_token === null ? await browserAuthApi.restore() : await this.transport.refresh(current.refresh_token)
      const user = await this.transport.me(replacement.access_token)
      if (this.epoch !== expectedEpoch || this.tokens !== current) throw new StaleAuthContextError()
      await this.invalidate()
      const context = this.activate(replacement, user, current.refresh_token === null)
      if (replacement.refresh_token && this.vault?.enabled()) await this.vault.save(user.id, replacement.refresh_token)
      return context
    } catch (error) {
      if (!(error instanceof StaleAuthContextError)
        && this.epoch === expectedEpoch && this.tokens === current) {
        await this.invalidate()
      }
      throw error
    }
  }

  async logout(): Promise<void> {
    const current = this.tokens
    await this.invalidate()
    await Promise.all([this.vault?.clear(), current && this.transport.logout(current.access_token)])
  }

  requireContext(): AuthContextSnapshot {
    if (!this.user || !this.tokens) throw new AuthenticationRequiredError()
    return { ...(this.user.can_administer === true ? { canAdminister: true } : {}), userId: this.user.id, username: this.user.username, authEpoch: this.epoch }
  }

  isCurrent(context: AuthContextSnapshot): boolean {
    return this.state === 'authenticated'
      && context.authEpoch === this.epoch
      && context.userId === this.user?.id
  }

  private async renewSession(context: AuthContextSnapshot) {
    const previous = this.tokens!.refresh_token
    const tokens = previous === null ? await browserAuthApi.restore() : await this.transport.refresh(previous)
    const user = await this.transport.me(tokens.access_token)
    if (!this.isCurrent(context)) throw new StaleAuthContextError()
    if (!validTokens(tokens, previous === null) || !validNormalUser(user) || user.id !== context.userId) {
      await this.invalidate()
      throw new AuthenticationRequiredError()
    }
    this.renewAt = Date.now() + tokens.access_expires_in * 1000 * 0.9
    this.tokens = tokens
    if (tokens.refresh_token && this.vault?.enabled()) await this.vault.save(user.id, tokens.refresh_token)
  }

  async authorized<T>(request: (accessToken: string) => Promise<T>): Promise<{ value: T; context: AuthContextSnapshot }> {
    const context = this.requireContext()
    try {
      if ((this.tokens?.refresh_token === null || this.vault) && Date.now() >= this.renewAt) {
        this.renewal ??= this.renewSession(context).finally(() => {
          if (this.isCurrent(context)) this.renewal = null
        })
        await this.renewal
        if (!this.isCurrent(context)) throw new StaleAuthContextError()
      }
      const value = await request(this.tokens!.access_token)
      if (!this.isCurrent(context)) throw new StaleAuthContextError()
      return { value, context }
    } catch (error) {
      if (quotaExceeded(error) && this.isCurrent(context) && typeof window !== 'undefined') {
        window.dispatchEvent(new Event(QUOTA_EXCEEDED_EVENT))
      }
      if (error instanceof ApiError && error.status === 401 && this.isCurrent(context)) {
        await this.invalidate()
      }
      throw error
    }
  }
}
