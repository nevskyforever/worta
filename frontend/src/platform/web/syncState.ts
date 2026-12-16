import { cloudProjectsApi } from '@/api/cloudProjects'
import { encryptedSyncV2Api, parseV2Capabilities } from '@/api/encryptedSyncV2'
import { validateAccountRegistry } from './accountRegistry'
import { encryptedSyncV3Api, sameOriginRecovery, type RetainedRecoveryPage } from '@/api/encryptedSyncV3'
import { BrowserReplayError, replayAnchor, replayExact, replaySame, type ReplayAnchor } from './replayRecords'

type Request = <T>(send: (token: string) => Promise<T>) => Promise<T>

// Each boundary gets a fresh pair. Never reuse either side across a page
// replay, a write, a change of identity or a retry.
export async function readSyncState(request: Request, signal: AbortSignal, recovery = false) {
  if (recovery) {
    let combined = false
    const value = await request(token => cloudProjectsApi.listBootstraps(token, signal, true, headers => {
      combined = headers.get('X-Worta-Recovery-State') === '1' && sameOriginRecovery()
    }))
    signal.throwIfAborted()
    if (value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === 2 && Object.hasOwn(value, 'registry') && Object.hasOwn(value, 'mode')) {
      const { registry, mode } = value as Record<string, unknown>
      return { registry: validateAccountRegistry(registry), mode: parseV2Capabilities(mode), ...(combined ? { combined: true } : {}) }
    }
    // Only a valid legacy registry permits the second GET. Never retry
    // malformed combined replies or authorization failures as an old server.
    const registry = validateAccountRegistry(value)
    const mode = await request(token => encryptedSyncV2Api.capabilities(token, signal))
    return { mode, registry }
  }
  const [mode, registry] = await Promise.all([
    request(token => encryptedSyncV2Api.capabilities(token, signal)),
    request(token => cloudProjectsApi.listBootstraps(token, signal)),
  ])
  return { mode, registry }
}

// Each request must independently match the full pinned registry and epoch.
// A missing state after negotiation is an error, never a downgrade to a plain page.
export function recoveryAtAnchor(token: string, anchor: ReplayAnchor, since: number, limit: number,
  signal: AbortSignal, retained?: RetainedRecoveryPage) {
  return encryptedSyncV3Api.recoveryRaw(token, since, limit, anchor.registry.current_cursor,
    anchor.transport.cutover_epoch, signal, retained, state => {
      if (!replayExact(state, ['registry', 'mode']) || !replaySame(replayAnchor(state.registry, state.mode), anchor))
        throw new BrowserReplayError('server_changed')
    })
}
