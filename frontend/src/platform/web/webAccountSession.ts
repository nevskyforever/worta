import { ApiError } from '@/api/client'
import { setWebJournalProvider } from '@/diagnostics/service'
import { useLocaleStore } from '@/stores/locale'
import { BrowserCloudAccountSession } from './cloudAccountSession'

// The Web application owns this in-memory session. Navigation leaves its key
// lease intact. The session itself revokes on logout, lock and pagehide.
let session: BrowserCloudAccountSession | undefined

export function webAccountSession(): BrowserCloudAccountSession {
  if (!session) {
    session = new BrowserCloudAccountSession()
    setWebJournalProvider(() => session?.status === 'unlocked' ? session.diagnostics : undefined)
  }
  return session
}

// Resolve the initial route only after both login and trusted-key restoration.
// Concurrent navigations share one attempt. Lock and logout must never retry it.
let startup: Promise<void> | undefined
let restoreError: unknown

export async function prepareWebAccountSession() {
  const account = webAccountSession()
  startup ??= (async () => {
    try {
      if (account.status === 'logged_out' && localStorage.getItem('worta.remember') === '1') {
        await account.restore(useLocaleStore().language)
      }
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) localStorage.removeItem('worta.remember')
      else restoreError = cause
    }
  })()
  await startup
  return account
}

export function takeRestoreError(account: BrowserCloudAccountSession) {
  if (account !== session) return
  const cause = restoreError
  restoreError = undefined
  return cause
}
