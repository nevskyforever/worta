// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { generateAccountMasterKey } from '@/crypto'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { openPreferences, sealPreferences } from '@/platform/web/webPreferences'
import { mergePreferences, sharedValues, syncDesktopPreferences, PreferenceConflict } from './desktopPreferences'
import { writePreferences, type PreferenceContext } from './sharedPreferences'
import { ApiError } from '@/api/client'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
afterEach(() => { vi.restoreAllMocks(); vi.mocked(invoke).mockReset() })

it('keeps machine settings and invalid legacy values out of the envelope', () => {
  expect(sharedValues({ start_day_time:'03:00', background_synch:true, user_agreement:true,
    developer_mode:true, inventory_filter:'private', notification_display_time:-1, game_mode:false,
  })).toEqual({start_day_time:'03:00:00',game_mode:false})
})

it('merges independent edits, prefers the confirmed revision for a concurrent key and rejects a rollback', () => {
  const prior = {revision:3,values:{language:'en', game_mode:true}} as const
  const remote = {revision:4,values:{language:'es',game_mode:true}} as const
  const local = {language:'de', game_mode:false} as const
  expect(mergePreferences(prior, local, remote)).toEqual({game_mode:false})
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
  await syncDesktopPreferences(op)
  expect(local.cloud_preferences_v1).toMatchObject({owner:'second',snapshot:{revision:0,values:{}}})
  await syncDesktopPreferences(op)
  expect(put).toHaveBeenCalledTimes(1)
})

async function setupPreferences() {
  const key = await generateAccountMasterKey()
  const scope = {canonicalUserId:'owner'}
  const op:PreferenceContext = {scope,signal:new AbortController().signal,check:vi.fn(),
    request:send=>send('test'), changed:()=>new PreferenceConflict(), lease:{use:run=>run(key)}}
  const prior = {revision:1, values:{language:'en',game_mode:false}} as const
  let stored = {revision:1, object:await sealPreferences(key,'owner',prior)}
  const get = vi.spyOn(encryptedSyncV3Api,'preferences').mockImplementation(async()=>stored)
  const put = vi.spyOn(encryptedSyncV3Api,'savePreferences').mockImplementation(async(_,revision,object)=>{
    stored = {revision,object:structuredClone(object)}
  })
  const local:Record<string,unknown> = {language:'de',game_mode:true,background_synch:false,
    cloud_preferences_v1:{owner:'owner',snapshot:prior,local:prior.values}}
  const commit = vi.fn((values:Record<string,unknown>)=>{Object.assign(local,values)})
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'get_settings') return structuredClone(local)
    expect(command).toBe('set_settings')
    const {values,expected} = args as {values:Record<string,unknown>,expected:Record<string,unknown>}
    expect(expected.cloud_preferences_v1).toEqual(local.cloud_preferences_v1)
    expect(expected.language).toBe(local.language)
    commit(values)
  })
  return {op,key,get,put,commit,local,read:()=>openPreferences(key,scope.canonicalUserId,stored.revision,stored.object)}
}

it('gates the complete streak schedule and verifies its encrypted round trip', async () => {
  const {op,local,put,read} = await setupPreferences()
  const rule = {streak_mode:'activity', streak_min_symbols:80, streak_change_day:'2027-01-01', streak_previous_threshold:0}
  Object.assign(local, rule)
  const gate = vi.spyOn(encryptedSyncV3Api,'gameReaderGate').mockResolvedValue({ready:false,missing_devices:1})
  await expect(syncDesktopPreferences(op)).rejects.toMatchObject({code:'game_readers_not_ready'})
  expect(put).not.toHaveBeenCalled()
  gate.mockResolvedValue({ready:true,missing_devices:0})
  expect(await syncDesktopPreferences(op)).toBe(true)
  expect(gate).toHaveBeenCalledWith('test',24)
  expect(put.mock.calls[0]?.[4]).toBe(24)
  expect((await read()).values).toMatchObject(rule)
  expect(await syncDesktopPreferences(op)).toBe(false)
  expect(put).toHaveBeenCalledOnce()
})

it('merges a concurrent mode and threshold change as one schedule', () => {
  const values = {streak_mode:'activity', streak_min_symbols:80, streak_change_day:'2027-01-01', streak_previous_threshold:0} as const
  const local = {...values, streak_min_symbols:10, streak_change_day:'2027-01-02', streak_previous_threshold:80}
  const remote = {revision:2, values:{...values, streak_mode:'goal', streak_change_day:'2027-01-03', streak_previous_threshold:80}} as const
  expect(mergePreferences({revision:1,values}, local, remote)).toEqual({})
  const patch = mergePreferences({revision:1,values}, local, remote, 'local')
  expect({...remote.values,...patch}).toEqual(local)
  expect(sharedValues({...local,streak_previous_threshold:-1})).toEqual({})
})

it.each(['desktop','web'])('clears the category from %s without extending the shared schema or restoring the old filter', async source=>{
  const {op,local,put,read}=await setupPreferences()
  local.inventory_filter='Предметы'
  await syncDesktopPreferences(op)
  const previous = await read()
  expect(previous.values.inventory_filter).toBe('Предметы')
  if (source==='desktop') local.inventory_filter='Все'
  else await writePreferences(op,previous,{inventory_filter:'Все'})
  expect(await syncDesktopPreferences(op)).toBe(true)
  expect(local.inventory_filter).toBe('Все')
  expect(await read()).toEqual({revision:3,values:{language:'de',game_mode:true}})
  expect(await syncDesktopPreferences(op)).toBe(false)
  expect(put).toHaveBeenCalledTimes(2)
})

it('rebases after a server CAS race and archives the displaced version only in SQLite', async()=>{
  const {op,key,get,put,commit,local,read}=await setupPreferences()
  put.mockImplementationOnce(async()=>{
    const concurrent={revision:2,values:{language:'fr',game_mode:false}} as const
    get.mockResolvedValueOnce({revision:2,object:await sealPreferences(key,'owner',concurrent)})
    throw new ApiError(409,'preferences_changed','')
  })
  expect(await syncDesktopPreferences(op)).toBe(true)
  expect(put.mock.calls.map(call=>call[1])).toEqual([2,3])
  expect(await read()).toEqual({revision:3,values:{language:'fr',game_mode:true}})
  expect(local).toMatchObject({language:'fr',game_mode:true,background_synch:false})
  const marker=local.cloud_preferences_v1 as {recovery:unknown[]}
  expect(marker.recovery).toEqual([{owner:'owner',revision:1,local:{language:'de',game_mode:true}}])
  expect(await syncDesktopPreferences(op)).toBe(false)
  expect(commit).toHaveBeenCalledOnce()
})

it('keeps a form save made after the PUT and before the SQLite CAS', async()=>{
  const {op,put,commit,local,read}=await setupPreferences()
  commit.mockImplementationOnce(()=>{
    local.language='es'
    throw 'settings_changed'
  })
  expect(await syncDesktopPreferences(op)).toBe(true)
  expect(put).toHaveBeenCalledTimes(2)
  expect(await read()).toEqual({revision:3,values:{language:'es',game_mode:true}})
  expect(local.language).toBe('es')
  expect(commit).toHaveBeenCalledTimes(2)
})

it('never sends inherited settings to a different account, including when a legacy local choice is supplied', async()=>{
  const {op,key,get,put,local,read}=await setupPreferences()
  op.scope.canonicalUserId='second'
  const remote={revision:5,values:{language:'fr'}} as const
  get.mockResolvedValueOnce({revision:5,object:await sealPreferences(key,'second',remote)})
  expect(await syncDesktopPreferences(op,'local')).toBe(true)
  expect(put).not.toHaveBeenCalled()
  expect(local.cloud_preferences_v1).toMatchObject({owner:'second',recovery:[{owner:'owner',local:{language:'de',game_mode:true}}]})
  local.language='es'
  get.mockResolvedValueOnce({revision:5,object:await sealPreferences(key,'second',remote)})
  expect(await syncDesktopPreferences(op)).toBe(true)
  expect(await read()).toEqual({revision:6,values:{language:'es'}})
})

it('does not retry or apply an unverified PUT response', async()=>{
  const {op,key,get,put,commit}=await setupPreferences()
  put.mockImplementationOnce(async()=>{
    const different={revision:2,values:{language:'de',game_mode:true}} as const
    get.mockResolvedValueOnce({revision:2,object:await sealPreferences(key,'owner',different)})
  })
  await expect(syncDesktopPreferences(op)).rejects.toThrow(PreferenceConflict)
  expect(put).toHaveBeenCalledOnce()
  expect(commit).not.toHaveBeenCalled()
})

it('bounds retries when SQLite keeps changing', async()=>{
  const {op,put,commit}=await setupPreferences()
  commit.mockImplementation(()=>{throw 'settings_changed'})
  await expect(syncDesktopPreferences(op)).rejects.toThrow(PreferenceConflict)
  expect(commit).toHaveBeenCalledTimes(3)
  expect(put).toHaveBeenCalledOnce()
})
