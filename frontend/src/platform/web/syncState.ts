import { cloudProjectsApi } from '@/api/cloudProjects'
import { encryptedSyncV2Api } from '@/api/encryptedSyncV2'

type Request = <T>(send: (token: string) => Promise<T>) => Promise<T>

// Each boundary gets a fresh pair. Never reuse either side across a page
// replay, a write, a change of identity or a retry.
export async function readSyncState(request: Request, signal: AbortSignal) {
  const [mode, registry] = await Promise.all([
    request(token => encryptedSyncV2Api.capabilities(token, signal)),
    request(token => cloudProjectsApi.listBootstraps(token, signal)),
  ])
  return { mode, registry }
}
