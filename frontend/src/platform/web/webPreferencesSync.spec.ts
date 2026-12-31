// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { generateAccountMasterKey } from '@/crypto'
import { BrowserCloudAccountSession } from './cloudAccountSession'
import { openPreferences, sealPreferences, type PreferenceSnapshot } from './webPreferences'

afterEach(() => vi.restoreAllMocks())

const prior = { revision: 1, values: { language: 'ru', game_mode: false } } as const
const patch = { game_mode: true }
const conflict = () => new ApiError(409, 'preferences_changed', '')

async function setup() {
  const key = await generateAccountMasterKey(), owner = 'user'
  const session = new BrowserCloudAccountSession(), controller = new AbortController()
  const { signal } = controller
  const unlockedSync = vi.fn(() => ({
    scope: { canonicalUserId: owner }, signal, check: () => signal.throwIfAborted(),
    request: (send: (token: string) => Promise<unknown>) => send('test'),
    lease: { use: (fn: (value: typeof key) => Promise<unknown>) => fn(key) },
  }))
  Object.assign(session, { unlockedSync })
  const seal = async (snapshot: PreferenceSnapshot) => ({
    revision: snapshot.revision, object: await sealPreferences(key, owner, snapshot),
  })
  const put = vi.spyOn(encryptedSyncV3Api, 'savePreferences').mockRejectedValue(conflict())
  const get = vi.spyOn(encryptedSyncV3Api, 'preferences').mockRejectedValue(new Error('unexpected GET'))
  return { session, key, owner, controller, signal, unlockedSync, seal, put, get }
}

it('rebases independent preferences only after a rejected PUT and verifies the exact retry after a lost response', async () => {
  const { session, signal, owner, key, unlockedSync, seal, put, get } = await setup()
  const draft = { ...patch }
  const remote = { revision: 2, values: { ...prior.values, language: 'es' } } as const
  const merged = { revision: 3, values: { ...remote.values, ...patch } }
  get.mockResolvedValueOnce(await seal(remote))
  put.mockImplementationOnce(async () => {
    draft.game_mode = false // A later edit must not change this save.
    throw conflict()
  }).mockImplementationOnce(async (_, revision, object) => {
    expect(await openPreferences(key, owner, revision, object)).toEqual(merged)
    get.mockResolvedValueOnce({ revision, object: structuredClone(object) })
    throw new ApiError(503, 'unavailable', '')
  })
  await expect(session.savePreferences(prior, draft, signal)).resolves.toEqual(merged)
  expect(unlockedSync).toHaveBeenCalledOnce()
  expect(put.mock.calls.map(args => args[1])).toEqual([2, 3])
  expect(get).toHaveBeenCalledTimes(2)
})

it.each([
  { revision: 2, values: { ...prior.values, ...patch } },
  { revision: 2, values: { ...prior.values, language: 'de' as const } },
  { revision: 1, values: prior.values },
])('does not retry a concurrent edit to the same field, a coincident value or a stale revision', async remote => {
  const { session, signal, put, get, seal } = await setup()
  get.mockResolvedValueOnce(await seal(remote))
  await expect(session.savePreferences(prior, { ...patch, language: 'en' }, signal)).rejects.toMatchObject({ code: 'preferences_changed' })
  expect(put).toHaveBeenCalledOnce()
})

it('stops at three rejected writes and never retries across a session change', async () => {
  const { session, signal, put, get, seal, controller } = await setup()
  const log = vi.spyOn(session.diagnostics, 'record')
  get.mockResolvedValueOnce(await seal({ revision: 2, values: { ...prior.values, language: 'es' } }))
    .mockResolvedValueOnce(await seal({ revision: 3, values: { ...prior.values, language: 'fr' } }))
  await expect(session.savePreferences(prior, patch, signal)).rejects.toMatchObject({ code: 'preferences_changed' })
  expect(put).toHaveBeenCalledTimes(3)
  expect(get).toHaveBeenCalledTimes(2)
  expect(log).toHaveBeenCalledTimes(1)
  expect(log.mock.calls[0]).toMatchObject(['settings', 'conflict_resolution', 'failed', undefined,
    { conflicts: 1, error_code: 'sync_unresolved_conflict' }, 'error'])
  put.mockImplementationOnce(async () => { controller.abort(); throw conflict() })
  await expect(session.savePreferences(prior, patch, signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(put).toHaveBeenCalledTimes(4)
  expect(get).toHaveBeenCalledTimes(2)
})

it('rejects a mismatched echo after a retry even when the decrypted values would match', async () => {
  const { session, signal, put, get, seal } = await setup()
  const remote = { ...prior.values, language: 'es' } as const
  get.mockResolvedValueOnce(await seal({ revision: 2, values: remote }))
    .mockResolvedValueOnce(await seal({ revision: 3, values: { ...remote, ...patch } }))
  put.mockRejectedValueOnce(conflict()).mockResolvedValueOnce(undefined)
  await expect(session.savePreferences(prior, patch, signal)).rejects.toMatchObject({ code: 'server_changed' })
  expect(put).toHaveBeenCalledTimes(2)
  expect(get).toHaveBeenCalledTimes(2)
})

it('never retries a refusal reported during echo verification', async () => {
  const { session, signal, put, get } = await setup()
  put.mockResolvedValueOnce(undefined)
  get.mockRejectedValueOnce(conflict())
  await expect(session.savePreferences(prior, patch, signal)).rejects.toMatchObject({ code: 'preferences_changed' })
  expect(put).toHaveBeenCalledOnce()
  expect(get).toHaveBeenCalledOnce()
})
