// @vitest-environment node
import {describe,it,expect,vi,beforeEach} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {ContentNoteRuntime,NOTE_READER_SUPPORT} from './contentNoteRuntime'
import {NormalUserAuthRuntime} from '@/auth/userAuth'
import {encryptedSyncV2Api} from '@/api/encryptedSyncV2'
import {encryptedSyncV3Api} from '@/api/encryptedSyncV3'
import {syncApi} from '@/api/sync'
import {frameContentNote,type ContentNoteEvent} from './contentNoteCodec'
import fixture from './__fixtures__/contentNoteCodecV1.json'
import {asAccountMasterKey, decryptObjectBytes} from '@/crypto'
import resolutions from './__fixtures__/noteSyncPlaintextV2Resolution.json'
import {decodeBase64Url, encodeBase64Url} from '@/api/base64url'
vi.mock('@tauri-apps/api/core',()=>({invoke:vi.fn()}))
const USER=fixture.examples[0]!.event.account_id,DEVICE=fixture.examples[0]!.event.device_id
async function setup(){
 const auth=new NormalUserAuthRuntime({login:vi.fn().mockResolvedValue({access_token:'token',refresh_token:'refresh',access_expires_in:60}),refresh:vi.fn(),logout:vi.fn(),me:vi.fn().mockResolvedValue({id:USER,username:'u',email:'u@example.test',email_verified:true,role:'user',status:'active',created_at:'2026-10-02T00:00:00Z'})})
 await auth.login('u','p');const context=auth.requireContext()
 const bindings={ensureForCurrentUser:vi.fn(async()=>({context}))},identity={read:vi.fn(async()=>({local_account_id:'a',device_id:DEVICE}))}
 const amk=asAccountMasterKey(new Uint8Array(32))
 const lease={localAccountId:'a',canonicalUserId:USER,authEpoch:context.authEpoch,isCurrent:()=>true,use:(f:(k:typeof amk)=>Promise<unknown>)=>f(amk)}
 const runtime=new ContentNoteRuntime(auth,bindings as never,identity as never,{leaseForAccount:()=>lease} as never)
 vi.spyOn(syncApi,'registerDevice').mockResolvedValue({protocol_version:1,device_id:DEVICE,last_ack_cursor:0})
 vi.spyOn(encryptedSyncV2Api,'capabilities').mockResolvedValue({supported_transport_version:2,writer_transport_version:3,cutover_epoch:2} as never)
 vi.spyOn(encryptedSyncV3Api,'noteReaderCapabilities').mockResolvedValue(undefined)
 const gate=vi.spyOn(encryptedSyncV3Api,'noteReaderGate').mockResolvedValue({ready:true,missing_devices:0})
 return {runtime,auth,identity,gate,amk}
}
beforeEach(()=>{vi.restoreAllMocks();vi.mocked(invoke).mockReset()})
describe('explicit production codec8 writer',()=>{
 it('declares only its persisted device and never captures automatically',async()=>{
  const {runtime}=await setup();await runtime.declareSupport('a',DEVICE)
  expect(encryptedSyncV3Api.noteReaderCapabilities).toHaveBeenCalledWith('token',DEVICE,NOTE_READER_SUPPORT)
  expect(invoke).not.toHaveBeenCalled()
  await expect(runtime.declareSupport('a',USER)).rejects.toThrow()
  expect(encryptedSyncV3Api.noteReaderCapabilities).toHaveBeenCalledTimes(1)
 })
 it('missing participating capability blocks explicit capture; readiness alone does not capture',async()=>{
  const {runtime,gate}=await setup();gate.mockResolvedValue({ready:false,missing_devices:1})
  await expect(runtime.beginNotes('a',DEVICE,'P')).rejects.toThrow('content_note_readers_not_ready')
  expect(invoke).not.toHaveBeenCalled();gate.mockResolvedValue({ready:true,missing_devices:0})
  expect(invoke).not.toHaveBeenCalled();vi.mocked(invoke).mockResolvedValue({state:'candidate_captured',activated:false,candidates:[]})
  await runtime.beginNotes('a',DEVICE,'P')
  expect(invoke).toHaveBeenCalledWith('begin_content_note_migration',expect.objectContaining({scope:{account_id:'a',canonical_user_id:USER,device_id:DEVICE},projectId:'P'}))
 })
 it('preserves deletion, merges concurrent edits and keeps timestamp selection for imports without a base',async()=>{
  const {runtime,gate}=await setup()
  const edit=(event_id:string,updated_at:string)=>({event_id,operation:'upsert',note:{updated_at}})
  const deletion=(event_id:string,deleted_at:string)=>({event_id,operation:'delete',note:{deleted_at}})
  const first=deletion('first','2026-01-02T03:04:05Z')
  const last=deletion('last','2026-01-02T03:04:05.001000Z')
  const older=edit('z','2026-01-03T08:04:05.000001+05:00')
  const newer=edit('a','2026-01-03T03:04:05.000002Z')
  const tie=edit('b',newer.note.updated_at)
  const groups=[[last,first],[newer,first],[older,newer],[newer,tie],[tie,newer],[older,newer],[tie,newer]].map((versions,i)=>({
    group_id:String(i),note_id:'n'+i,local:null,generation:2,versions,
    ...(i>=5?{kind:'import'}:{}),
  }))
  vi.mocked(invoke).mockResolvedValueOnce(groups).mockResolvedValue(undefined)
  expect(await runtime.resolveConflicts('a',DEVICE,['p'])).toBe(7)
  expect(gate).toHaveBeenCalledOnce()
  for(const [i,selected] of ['last','first','auto_merge','auto_merge','auto_merge','a','b'].entries()){
    expect(invoke).toHaveBeenNthCalledWith(i+2,'choose_content_note_version',expect.objectContaining({
      projectId:'p',decision:groups[i],selected,scope:{account_id:'a',device_id:DEVICE,canonical_user_id:USER},
    }))
  }
 })
 it('keeps an ambiguous group open while resolving unrelated notes and never hides stale or proof failures',async()=>{
  const {runtime,gate}=await setup()
  const versions=['a','b'].map(event_id=>({event_id,operation:'upsert',note:{updated_at:'2026-01-02T03:04:05Z'}}))
  const groups=['first','second'].map(note_id=>({note_id,versions}))
  vi.mocked(invoke).mockResolvedValueOnce(groups).mockRejectedValueOnce('note_merge_ambiguous').mockResolvedValueOnce(undefined)
  expect(await runtime.resolveConflicts('a',DEVICE,['p'])).toBe(1)
  expect(gate).toHaveBeenCalledOnce()
  expect(vi.mocked(invoke).mock.calls.at(-1)?.[1]).toMatchObject({decision:groups[1],selected:'auto_merge'})
  vi.mocked(invoke).mockResolvedValueOnce(groups.slice(0,1)).mockRejectedValueOnce('note_merge_ambiguous')
  expect(await runtime.resolveConflicts('a',DEVICE,['p'])).toBe('pending')
  for (const reason of ['stale_note_resolution','note_resolution_missing_proof','note_resolution_invalid']) {
   vi.mocked(invoke).mockResolvedValueOnce(groups).mockRejectedValueOnce(reason)
   await expect(runtime.resolveConflicts('a',DEVICE,['p'])).rejects.toBe(reason)
  }
 })
 it('never guesses when timestamps, reader readiness or the current snapshot are invalid',async()=>{
  const {runtime,gate}=await setup()
  const group={kind:'import',versions:[{event_id:'local',operation:'upsert',note:{updated_at:'bad'}},
    {event_id:'remote',operation:'upsert',note:{updated_at:'2026-01-01T00:00:00Z'}}]}
  vi.mocked(invoke).mockResolvedValueOnce([group])
  await expect(runtime.resolveConflicts('a',DEVICE,['p'])).rejects.toThrow()
  group.versions[0]!.note.updated_at='2026-01-02T00:00:00Z'
  gate.mockResolvedValueOnce({ready:false,missing_devices:1})
  vi.mocked(invoke).mockResolvedValueOnce([group])
  await expect(runtime.resolveConflicts('a',DEVICE,['p'])).rejects.toThrow('content_note_readers_not_ready')
  expect(vi.mocked(invoke).mock.calls.every(([cmd])=>cmd==='read_content_note_conflicts')).toBe(true)
  vi.mocked(invoke).mockResolvedValueOnce([group,group]).mockRejectedValueOnce(new Error('stale_note_resolution'))
  await expect(runtime.resolveConflicts('a',DEVICE,['p'])).rejects.toThrow('stale_note_resolution')
  expect(vi.mocked(invoke).mock.calls.at(-1)?.[1]).toMatchObject({selected:'local'})
 })
 it('seals real C11 frame bytes and leaves activation to verified self echo',async()=>{
  const {runtime}=await setup();const event=structuredClone(fixture.examples[0]!.event) as ContentNoteEvent
  const frame=[...frameContentNote(event)]
  vi.mocked(invoke).mockImplementation(async(command)=>command==='list_pending_content_notes'?[{event_id:event.event.header.event_id,frame,nonce:null,ciphertext:null}]:command==='list_unsealed_note_resolution_intents'?[]:undefined)
  expect(await runtime.sealNotes('a',DEVICE)).toBe(1)
  const seal=vi.mocked(invoke).mock.calls.find(c=>c[0]==='seal_content_note')![1] as {frame:number[];envelope:{crypto_version:number;aad_version:number;nonce:string;ciphertext:string}}
  expect(seal.frame).toEqual(frame);expect(seal.envelope.crypto_version).toBe(1);expect(seal.envelope.aad_version).toBe(1)
  expect(vi.mocked(invoke).mock.calls.every(c=>c[0]!=='receipt_content_note')).toBe(true)
 })
 it('seals an unframed project decision even when there are no framed notes',async()=>{
  const {runtime,amk}=await setup()
  const item=resolutions.examples[0]!,h=item.plaintext.header
  const bytes=new TextEncoder().encode(item.canonical_json)
  const intent={account_id:'a',device_id:DEVICE,event_id:h.event_id,project_id:h.project_id,entity_id:h.entity_id,canonical_payload:encodeBase64Url(bytes)}
  vi.mocked(invoke).mockImplementation(async command=>{
    if(command==='list_pending_content_notes')return []
    if(command==='list_unsealed_note_resolution_intents')return [intent]
    if(command==='commit_sealed_note_resolution_event')return 'sealed'
    throw new Error(command)
  })
  expect(await runtime.sealNotes('a',DEVICE)).toBe(1)
  expect(invoke).toHaveBeenCalledWith('commit_sealed_note_resolution_event',{command:expect.objectContaining({
    event_id:h.event_id,account_id:'a',canonical_user_id:USER,device_id:DEVICE,expected_canonical_payload:intent.canonical_payload,
  })})
  const {command:{envelope}}=vi.mocked(invoke).mock.calls.at(-1)![1] as {command:{envelope:{crypto_version:1;aad_version:1;nonce:string;ciphertext:string}}}
  expect(await decryptObjectBytes(amk,{userId:USER,projectId:h.project_id,entityId:h.entity_id,entityType:'note'},
    {...envelope,nonce:decodeBase64Url(envelope.nonce),ciphertext:decodeBase64Url(envelope.ciphertext)})).toEqual(bytes)
 })
 it('uploads content notes through the real note encoder and verifies the receipt',async()=>{
  const {runtime}=await setup();const event=structuredClone(fixture.examples[0]!.event) as ContentNoteEvent
  vi.mocked(invoke).mockImplementation(async(command)=>command==='list_pending_content_notes'?[{event_id:event.event.header.event_id,frame:[...frameContentNote(event)],nonce:Array(24).fill(1),ciphertext:Array(32).fill(2)}]:undefined)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    protocol_version:3, encrypted_sync_version:3, current_cursor:5,
    results:[{event_id:event.event.header.event_id,server_sequence:5,duplicate:true}],
  }))
  expect(await runtime.uploadNotes('a',DEVICE)).toBe(1)
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body)).items[0].event).toMatchObject({
    entity_type:'note',operation:'event',event_id:event.event.header.event_id,
  })
  expect(invoke).toHaveBeenCalledWith('receipt_content_note',expect.objectContaining({duplicate:true,serverSequence:5}))
 })
 it('lost upload response retries the same descriptor and encrypted pair',async()=>{
  const {runtime}=await setup();const event=structuredClone(fixture.examples[0]!.event) as ContentNoteEvent
  vi.mocked(invoke).mockImplementation(async(command)=>command==='list_pending_content_notes'?[{event_id:event.event.header.event_id,frame:[...frameContentNote(event)],nonce:Array(24).fill(1),ciphertext:Array(32).fill(2)}]:undefined)
  const push=vi.spyOn(encryptedSyncV3Api,'pushNotes').mockRejectedValueOnce(new Error('lost_response')).mockResolvedValueOnce({protocol_version:3,encrypted_sync_version:3,results:[{event_id:event.event.header.event_id,server_sequence:5,duplicate:true}],current_cursor:5})
  await expect(runtime.uploadNotes('a',DEVICE)).rejects.toThrow('lost_response')
  expect(vi.mocked(invoke).mock.calls.every(c=>c[0]!=='receipt_content_note')).toBe(true)
  expect(await runtime.uploadNotes('a',DEVICE)).toBe(1)
  expect(push.mock.calls[0]).toEqual(push.mock.calls[1]);expect(push.mock.calls[0]![2][0]!.event.operation).toBe('event')
  expect(invoke).toHaveBeenCalledWith('receipt_content_note',expect.objectContaining({duplicate:true,serverSequence:5}))
 })
})
