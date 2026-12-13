// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { generateAccountMasterKey } from '@/crypto'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { openPreferences, sealPreferences } from '@/platform/web/webPreferences'
import { mergePreferences, sharedValues, syncDesktopPreferences, PreferenceConflict } from './desktopPreferences'
import type { PreferenceContext } from './sharedPreferences'
import { ApiError } from '@/api/client'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
afterEach(() => { vi.restoreAllMocks(); vi.mocked(invoke).mockReset() })

it('keeps machine settings and invalid legacy values out of the envelope', () => {
  expect(sharedValues({ start_day_time:'03:00', background_synch:true, user_agreement:true,
    developer_mode:true, inventory_filter:'private', notification_display_time:-1, game_mode:false,
  })).toEqual({start_day_time:'03:00:00',game_mode:false})
})

it('merges independent edits, rejects a rollback and requires a choice for the same key', () => {
  const prior = {revision:3,values:{language:'en', game_mode:true}} as const
  const remote = {revision:4,values:{language:'es',game_mode:true}} as const
  const local = {language:'de', game_mode:false} as const
  expect(() => mergePreferences(prior, local, remote)).toThrow(PreferenceConflict)
  expect(mergePreferences(prior, local, remote, 'local')).toEqual(local)
  expect(mergePreferences(prior, local, remote, 'server')).toEqual({game_mode:false})
  expect(() => mergePreferences(remote, local, prior)).toThrow('invalid_preferences_revision')
  expect(() => mergePreferences(prior, local, {...remote,revision:3})).toThrow('invalid_preferences_revision')
})

it('roundtrips web ciphertext through desktop, verifies a lost PUT and guards SQLite writes', async () => {
  const key = await generateAccountMasterKey()
  const scope = {canonicalUserId:'owner'}
  const op:PreferenceContext = {scope,signal:new AbortController().signal,check:vi.fn(),
    request:send=>send('test'), changed:()=>new PreferenceConflict(), lease:{use:run=>run(key)}}
  const prior = {revision:1, values:{language:'fr'}} as const
  let stored = {revision:1, object:await sealPreferences(key,'owner',prior)}
  vi.spyOn(encryptedSyncV3Api,'preferences').mockImplementation(async()=>stored)
  const put = vi.spyOn(encryptedSyncV3Api,'savePreferences').mockImplementation(async(_,revision,object)=>{
    stored = {revision,object:structuredClone(object)}
    throw new ApiError(503,'unavailable','')
  })
  let local:Record<string,unknown> = {background_synch:false,game_mode:false}
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'get_settings') return structuredClone(local)
    const {values,expected} = args as {values:Record<string,unknown>,expected:Record<string,unknown>}
    expect(expected.game_mode).toBe(local.game_mode)
    expect(values.background_synch).toBeUndefined()
    local = {...local,...values}
  })
  await syncDesktopPreferences(op)
  expect(local.language).toBe('fr')
  expect(await openPreferences(key,'owner',2,stored.object)).toEqual({revision:2,values:{language:'fr',game_mode:false}})
  expect(await syncDesktopPreferences(op)).toBe(false)
  expect(put).toHaveBeenCalledTimes(1)
  scope.canonicalUserId='second'
  vi.mocked(encryptedSyncV3Api.preferences).mockResolvedValue(null)
  await expect(syncDesktopPreferences(op)).rejects.toThrow(PreferenceConflict)
  await syncDesktopPreferences(op,'server')
  await syncDesktopPreferences(op)
  expect(put).toHaveBeenCalledTimes(1)
})
