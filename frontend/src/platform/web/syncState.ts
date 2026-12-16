import { cloudProjectsApi } from '@/api/cloudProjects'
import { encryptedSyncV2Api, parseV2Capabilities } from '@/api/encryptedSyncV2'
import { validateAccountRegistry } from './accountRegistry'

type Request = <T>(send: (token: string) => Promise<T>) => Promise<T>

// Each boundary gets a fresh pair. Never reuse either side across a page
// replay, a write, a change of identity or a retry.
export async function readSyncState(request: Request, signal: AbortSignal, recovery = false) {
  if (recovery) {
    const value = await request(token => cloudProjectsApi.listBootstraps(token, signal, true))
    signal.throwIfAborted()
    if (value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === 2 && Object.hasOwn(value, 'registry') && Object.hasOwn(value, 'mode')) {
      const { registry, mode } = value as Record<string, unknown>
      return { registry: validateAccountRegistry(registry), mode: parseV2Capabilities(mode) }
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
