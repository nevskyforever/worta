// @vitest-environment node
import {beforeEach,describe,expect,it,vi} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {GameSyncRuntime} from './gameSyncRuntime'
import {frameGameEvent,type GameEvent} from './gameCodec'
import fixture from './__fixtures__/gameCodecV1.json'
import {NormalUserAuthRuntime,StaleAuthContextError} from '@/auth/userAuth'
import {encryptedSyncV2Api} from '@/api/encryptedSyncV2'
import {encryptedSyncV3Api} from '@/api/encryptedSyncV3'
import {syncApi} from '@/api/sync'
import {asAccountMasterKey,decryptObjectBytes,encryptObjectBytes} from '@/crypto'
import {decryptAccountObject,encryptAccountObject} from '@/crypto/accountObjectCrypto'
vi.mock('@tauri-apps/api/core',()=>({invoke:vi.fn()}))
const USER=fixture.examples[0]!.event.header.account_id,DEVICE=fixture.examples[0]!.event.header.device_id
const amk=asAccountMasterKey(new Uint8Array(32))
const genesis=(scope:'project'|'account')=>structuredClone(fixture.examples.find(e=>e.event.header.scope===scope&&e.event.action.kind==='genesis')!.event) as GameEvent
async function setup(){
  const auth=new NormalUserAuthRuntime({login:vi.fn().mockResolvedValue({access_token:'token',refresh_token:'refresh',access_expires_in:60}),refresh:vi.fn(),logout:vi.fn(),me:vi.fn().mockResolvedValue({id:USER,username:'u',email:'u@example.test',email_verified:true,role:'user',status:'active',created_at:'2026-10-02T00:00:00Z'})})
  await auth.login('u','p');const context=auth.requireContext()
  const lease={canonicalUserId:USER,authEpoch:context.authEpoch,isCurrent:()=>true,use:(f:(k:typeof amk)=>Promise<unknown>)=>f(amk)}
  const runtime=new GameSyncRuntime(auth,{ensureForCurrentUser:vi.fn(async()=>({context}))} as never,{read:vi.fn(async()=>({local_account_id:'a',device_id:DEVICE}))} as never,{leaseForAccount:()=>lease} as never)
  vi.spyOn(syncApi,'registerDevice').mockResolvedValue({protocol_version:1,device_id:DEVICE,last_ack_cursor:0})
  vi.spyOn(encryptedSyncV3Api,'compressionReaderCapabilities').mockRejectedValue(new Error('offline'))
  vi.spyOn(encryptedSyncV2Api,'capabilities').mockResolvedValue({supported_transport_version:2,writer_transport_version:3,cutover_epoch:2} as never)
  for(const method of ['noteReaderCapabilities','mapReaderCapabilities','documentReaderCapabilities','progressReaderCapabilities','gameReaderCapabilities'] as const)vi.spyOn(encryptedSyncV3Api,method).mockResolvedValue(undefined)
  const gate=vi.spyOn(encryptedSyncV3Api,'gameReaderGate').mockResolvedValue({ready:true,missing_devices:0})
  return {runtime,gate,auth}
}
beforeEach(()=>{vi.restoreAllMocks();vi.mocked(invoke).mockReset()})
describe('paired Game production runtime',()=>{
  it('declares both readers without capture and blocks publication for a third device',async()=>{
    const {runtime,gate}=await setup()
    vi.mocked(invoke).mockImplementation(async(_cmd,args)=>
      (args as {request:{action:string}}).request.action==='check_reader'?true:{owners:[]})
    expect(await runtime.tryDeclareGameSupport('a',DEVICE)).toBe(true)
    expect(invoke).toHaveBeenCalledExactlyOnceWith('game_sync_command',{
      scope:{account_id:'a',canonical_user_id:USER,device_id:DEVICE},request:{action:'check_reader'},
    })
    for (const register of [syncApi.registerDevice, encryptedSyncV3Api.noteReaderCapabilities,
      encryptedSyncV3Api.mapReaderCapabilities, encryptedSyncV3Api.documentReaderCapabilities,
      encryptedSyncV3Api.progressReaderCapabilities, encryptedSyncV3Api.gameReaderCapabilities]) {
      expect(register).toHaveBeenCalledOnce()
    }
    expect(encryptedSyncV3Api.gameReaderCapabilities).toHaveBeenCalledWith('token',DEVICE)
    gate.mockResolvedValue({ready:false,missing_devices:1})
    await expect(runtime.beginGame('a',DEVICE)).rejects.toThrow('game_readers_not_ready')
    await expect(runtime.reconcileGame('a',DEVICE)).rejects.toThrow('game_readers_not_ready')
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(vi.mocked(invoke).mock.calls.every(c=>(c[1] as {request:{action:string}}).request.action==='check_reader')).toBe(true)
    await expect(runtime.sealGame('a',DEVICE)).rejects.toThrow('game_readers_not_ready')
    await expect(runtime.uploadGame('a',DEVICE)).rejects.toThrow('game_readers_not_ready')
    expect(vi.mocked(invoke).mock.calls.some(c=>(c[1] as {request:{action:string}}).request.action==='begin')).toBe(false)
    gate.mockResolvedValue({ready:true,missing_devices:0});await runtime.beginGame('a',DEVICE)
    expect(invoke).toHaveBeenCalledWith('game_sync_command',expect.objectContaining({request:expect.objectContaining({action:'begin'})}))
  })
  it.each([false,null,{owners:[]}])('requires explicit native reader confirmation for %j',async response=>{
    const {runtime}=await setup();vi.mocked(invoke).mockResolvedValue(response)
    await expect(runtime.tryDeclareGameSupport('a',DEVICE)).rejects.toThrow('game_scope_mismatch')
    expect(syncApi.registerDevice).not.toHaveBeenCalled()
    expect(encryptedSyncV3Api.gameReaderCapabilities).not.toHaveBeenCalled()
  })
  it('rejects a reader confirmation after logout',async()=>{
    const {runtime,auth}=await setup()
    vi.mocked(invoke).mockImplementationOnce(async()=>{await auth.logout();return true})
    await expect(runtime.tryDeclareGameSupport('a',DEVICE)).rejects.toBeInstanceOf(StaleAuthContextError)
    expect(syncApi.registerDevice).not.toHaveBeenCalled()
    expect(encryptedSyncV3Api.gameReaderCapabilities).not.toHaveBeenCalled()
  })
  it('only queues a decision through the gated native reconciler', async () => {
    const {runtime}=await setup()
    vi.mocked(invoke).mockResolvedValue({queued:1,pending:true})
    expect(await runtime.reconcileGame('a',DEVICE)).toEqual({queued:1,pending:true})
    expect(invoke).toHaveBeenCalledExactlyOnceWith('game_sync_command',expect.objectContaining({
      request: {action:'reconcile',now:expect.any(String)},
    }))
  })
  it.each(['project','account'] as const)('seals %s with its production crypto domain and retries exact bytes',async scope=>{
    const {runtime}=await setup();const event=genesis(scope),frame=[...frameGameEvent(event)],h=event.header
    let sealed:{nonce:number[];ciphertext:number[]}|undefined
    vi.mocked(invoke).mockImplementation(async(_command,args)=>{const r=(args as {request:{action:string;nonce:number[];ciphertext:number[]}}).request;if(r.action==='pending')return [{event,frame,nonce:sealed?.nonce??null,ciphertext:sealed?.ciphertext??null}];if(r.action==='seal')sealed={nonce:r.nonce,ciphertext:r.ciphertext}})
    expect(await runtime.sealGame('a',DEVICE)).toBe(1)
    const envelope={nonce:Uint8Array.from(sealed!.nonce),ciphertext:Uint8Array.from(sealed!.ciphertext)}
    const decoded=h.scope==='project'
      ?await decryptObjectBytes(amk,{userId:USER,projectId:h.project_id,entityType:'project_game',entityId:h.entity_id},{...envelope,crypto_version:1,aad_version:1})
      :await decryptAccountObject(amk,{userId:USER,scope:'account',entityType:'account_game',entityId:h.entity_id},{...envelope,crypto_version:2,aad_version:2})
    expect([...decoded]).toEqual(frame)
    const push=vi.spyOn(encryptedSyncV3Api,scope==='project'?'pushGame':'pushAccount').mockRejectedValueOnce(new Error('lost_response')).mockResolvedValueOnce({protocol_version:3,encrypted_sync_version:3,results:[{event_id:h.event_id,server_sequence:5,duplicate:true}],current_cursor:5})
    await expect(runtime.uploadGame('a',DEVICE)).rejects.toThrow('lost_response');await runtime.uploadGame('a',DEVICE)
    expect(push.mock.calls[0]).toEqual(push.mock.calls[1])
    expect(push.mock.calls[0]![2][0]!.object.crypto_version).toBe(scope==='project'?1:2)
    expect(invoke).toHaveBeenCalledWith('game_sync_command',expect.objectContaining({request:expect.objectContaining({action:'receipt',server_sequence:5,duplicate:true})}))
  })
  it.each([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23])('checks reader support before uploading sealed v%i actions and requesting a receipt', async version => {
    const {runtime, gate} = await setup()
    const base = genesis('account')
    const event = {...base, version, action: version === 23 ? {kind:'reward'} : version === 22 ? {kind:'auto_freeze'} : version >= 20 ? {kind:'merge',selected_event_id:base.header.event_id} : version === 19 ? {kind:'bank',operation:'process',tenths:0,days:0,flag:false,at:'2026-12-13T00:00:00Z'} : version === 18 ? base.action : version === 17 ? {kind:'inventory',operation:'use',category:'Предметы',item_id:'Жетон новой цели',count:1,before_count:1,after_count:0,coins_delta:'0.000000',unit_price:'0.000000'} : version === 16 ? {kind:'inventory',operation:'use',category:'Зелья',item_id:'Часовое зелье познания',result:'2026-12-13T10:00:00Z',before_count:1,after_count:0,count:1,unit_price:'0.000000',coins_delta:'0.000000'} : version === 15 ? {kind:'inventory',operation:'use',category:'Предметы',item_id:'Нить ритуала',before_count:1,after_count:0,count:1,unit_price:'0.000000',coins_delta:'0.000000'} : version === 14 ? {kind:'creative',choice:'safe',success:true,resolved_at:'2026-12-13T10:00:00Z'} : version === 13 ? {kind:'daily',id:'symbols:normal'} : version === 12 ? {kind:'specialization',activate:true,id:'editor',at:'2026-12-13T10:00:00Z'} : version === 11 ? {kind:'session_cancel'} : version === 10 ? {kind:'weekly',key:'symbols',week_start:'2026-12-07'} : version === 9
      ? {kind:'bank',operation:'repay',tenths:0,days:0,flag:false,at:'2026-12-13T00:00:00Z'}
      : version === 8
      ? {kind:'quest',id:'reach_level_2',start:false,started_at:null}
      : version === 7
      ? {kind:'award',operation:'delete',id:'custom-1'}
      : version === 6
      ? {kind:'creative_surge',before_inspiration:'30.000000'}
      : version === 5
      ? {kind:'genesis',base:{cabinet:{relics:['ink_candle'],journeys:[]}}}
      : version === 3
      ? {kind:'skill',skill_id:'endurance',points:1,before_available:2}
      : {kind:'inventory',operation:'use',category:'Зелья',item_id:'Искра вдохновения',count:1,before_count:1,after_count:0,unit_price:'0.000000',coins_delta:'0.000000'}}
    const push = vi.spyOn(encryptedSyncV3Api, 'pushAccount').mockRejectedValue(new Error('lost_response'))
    vi.mocked(invoke).mockResolvedValue([{event,nonce:[1],ciphertext:[2]}])
    gate.mockImplementation(async (_, skills) => ({ready:!skills, missing_devices:skills ? 1 : 0}))
    await expect(runtime.uploadGame('a', DEVICE)).rejects.toThrow('game_readers_not_ready')
    expect(push).not.toHaveBeenCalled()
    gate.mockResolvedValue({ready:true,missing_devices:0})
    await expect(runtime.uploadGame('a', DEVICE)).rejects.toThrow('lost_response')
    expect(push.mock.calls[0]?.[3]).toBe(version)
    expect(invoke).not.toHaveBeenCalledWith('game_sync_command', expect.objectContaining({request:expect.objectContaining({action:'receipt'})}))
  })
  it.each([22, 25])('keeps a sealed v%i parent and its successor pending on a legacy server', async version => {
    const { runtime, gate } = await setup()
    const second = structuredClone(fixture.examples.find(e => e.name === 'inventory-buy')!.event)
    const id = crypto.randomUUID()
    const first = { version, header: { ...second.header, event_id: id, entity_id: 'game:' + id },
      action: version === 25
        ? { kind: 'local_activity_day', writing_day: '2026-10-02', utc_offset_minutes: 0, rewards_enabled: true }
        : { kind: 'planned_day', project_id: 'p', writing_day: '2026-10-02',
          targets: [{ stage_id: null, project_event_id: genesis('project').header.event_id }] } }
    second.header.parents = [first.header.event_id]
    second.header.revision++
    const rows = [
      { event: first, nonce: [1], ciphertext: [2] },
      { event: second, nonce: [3], ciphertext: [4] },
    ]
    vi.mocked(invoke).mockImplementation(async (_, args) =>
      (args as { request: { action: string } }).request.action === 'pending' ? rows : null)
    const push = vi.spyOn(encryptedSyncV3Api, 'pushAccount')
    gate.mockImplementation(async (_, requested) => {
      if (requested === version) throw new Error('web_game_parameters_invalid')
      return { ready: true, missing_devices: 0 }
    })
    await expect(runtime.uploadGame('a', DEVICE)).rejects.toThrow('web_game_parameters_invalid')
    expect(push).not.toHaveBeenCalled()
    expect(invoke).toHaveBeenCalledOnce()
    gate.mockResolvedValue({ ready: true, missing_devices: 0 })
    for (const [i, { event }] of rows.entries()) {
      push.mockResolvedValueOnce({ protocol_version: 3, encrypted_sync_version: 3, current_cursor: i + 1,
        results: [{ event_id: event.header.event_id, server_sequence: i + 1, duplicate: false }] })
    }
    expect(await runtime.uploadGame('a', DEVICE)).toBe(2)
    expect(push.mock.calls.map(call => call[3])).toEqual([version, undefined])
    expect(push.mock.calls[0]![2][0]!.object.ciphertext).toEqual(Uint8Array.of(2))
  })
  it('does not send a local day to a server that ignores the v25 query and reports the default gate ready', async () => {
    const { runtime, gate } = await setup()
    gate.mockRestore()
    const event = { ...genesis('account'), version: 25, action: { kind: 'local_activity_day' } }
    vi.mocked(invoke).mockResolvedValue([{ event, nonce: Array(24).fill(1), ciphertext: Array(32).fill(2) }])
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ready: true, missing_devices: 0 }))
    await expect(runtime.uploadGame('a', DEVICE)).rejects.toThrow('invalid_encrypted_sync_v3')
    expect(fetch.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
      'game-reader-capabilities', 'game-reader-capabilities', 'game-reader-capabilities?web_game_version=25',
    ])
    expect(invoke).toHaveBeenCalledOnce()
  })
  it('refuses to upload local days under another version or outside the account', async () => {
    const { runtime } = await setup()
    const account = genesis('account')
    const local = { ...account, version: 25, action: { kind: 'local_activity_day' } }
    const push = vi.spyOn(encryptedSyncV3Api, 'pushAccount')
    const projectPush = vi.spyOn(encryptedSyncV3Api, 'pushGame')
    for (const event of [{ ...local, version: 1 }, { ...local, header: genesis('project').header }, { ...account, version: 25 }]) {
      vi.mocked(invoke).mockResolvedValue([{ event, nonce: [1], ciphertext: [2] }])
      await expect(runtime.uploadGame('a', DEVICE)).rejects.toThrow('game_scope_mismatch')
    }
    expect(push).not.toHaveBeenCalled()
    expect(projectPush).not.toHaveBeenCalled()
  })
  it('decrypts and authenticates both reader domains without routing Game to catalogs',async()=>{
    const {runtime}=await setup();const rows:Array<Record<string,string|number|number[]|null>>=[]
    for(const scope of ['project','account'] as const){const e=genesis(scope),h=e.header,frame=frameGameEvent(e)
      const sealed=h.scope==='project'?await encryptObjectBytes(amk,{userId:USER,projectId:h.project_id,entityType:'project_game',entityId:h.entity_id},frame):await encryptAccountObject(amk,{userId:USER,scope:'account',entityType:'account_game',entityId:h.entity_id},frame)
      rows.push({event_id:h.event_id,source_device_id:h.device_id,entity_id:h.entity_id,project_id:h.scope==='project'?h.project_id:null,revision:h.revision,updated_at:h.updated_at,scope,nonce:[...sealed.nonce],ciphertext:[...sealed.ciphertext],server_sequence:rows.length+1})
    }
    let listed=false
    vi.mocked(invoke).mockImplementation(async(_c,args)=>{const r=(args as {request:{action:string}}).request;if(r.action==='received'){if(listed)return [];listed=true;return rows}if(r.action==='apply')return 'applied'})
    const result=await runtime.readGameOnce('a',DEVICE);expect(result.applied).toBe(2);expect(result.blocked).toEqual([])
    const calls=vi.mocked(invoke).mock.calls.filter(c=>(c[1] as {request:{action:string}}).request.action==='apply')
    expect(calls.map(c=>(c[1] as {request:{project:boolean}}).request.project)).toEqual([true,false])
  })
  it('retains corrupt ciphertext and continues reading eligible later rows',async()=>{
    const {runtime}=await setup();let pass=0
    const row={event_id:genesis('account').header.event_id,scope:'account',entity_id:genesis('account').header.entity_id,nonce:Array(24).fill(0),ciphertext:Array(32).fill(0),server_sequence:1}
    vi.mocked(invoke).mockImplementation(async(_c,args)=>{const r=(args as {request:{action:string}}).request;if(r.action==='received')return pass++===0?[row]:[]})
    const result=await runtime.readGameOnce('a',DEVICE,1,2);expect(result.blocked).toEqual(['decrypt_failed']);expect(pass).toBe(2)
    expect(invoke).toHaveBeenCalledWith('game_sync_command',expect.objectContaining({request:{action:'block',event_id:row.event_id,nonce:row.nonce,ciphertext:row.ciphertext,code:'decrypt_failed'}}))
    expect(vi.mocked(invoke).mock.calls.some(c=>(c[1] as {request:{action:string}}).request.action==='apply')).toBe(false)
  })
  it('does not advertise a reader when Game is still owned by the legacy store',async()=>{
    const {runtime}=await setup();vi.mocked(invoke).mockRejectedValue('game_codec_not_activated')
    expect(await runtime.tryDeclareGameSupport('a',DEVICE)).toBe(false)
    await expect(runtime.declareGameSupport('a',DEVICE)).rejects.toBe('game_codec_not_activated')
    expect(encryptedSyncV3Api.gameReaderCapabilities).not.toHaveBeenCalled()
  })
})

it('batches independent stage captures and checks the whole receipt before committing any item',async()=>{
  const {runtime}=await setup()
  const rows=Array.from({length:8},()=>{
    const event=genesis('project')
    event.header.event_id=crypto.randomUUID()
    event.header.entity_id='game:project:'+event.header.event_id
    return {event,nonce:[1],ciphertext:[2]}
  })
  vi.mocked(invoke).mockImplementation(async(_,args)=>(args as {request:{action:string}}).request.action==='pending'?rows:null)
  const results=rows.map(({event},i)=>({event_id:event.header.event_id,server_sequence:i+1,duplicate:false}))
  const response={protocol_version:3,encrypted_sync_version:3,results,current_cursor:8} as const
  const push=vi.spyOn(encryptedSyncV3Api,'pushGame').mockResolvedValueOnce({...response,results:results.slice().reverse()}).mockResolvedValue(response)
  await expect(runtime.uploadGame('a',DEVICE)).rejects.toThrow('game_exact_replay_mismatch')
  expect(invoke).not.toHaveBeenCalledWith('game_sync_command',expect.objectContaining({request:expect.objectContaining({action:'receipt'})}))
  expect(await runtime.uploadGame('a',DEVICE)).toBe(8)
  expect(push).toHaveBeenCalledTimes(2)
  expect(push.mock.calls[1]![2]).toHaveLength(8)
})
