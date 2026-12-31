// @vitest-environment node
import {describe,it,expect,vi,beforeEach} from 'vitest'
import {invoke} from '@tauri-apps/api/core'
import {expectBlockedPageRecovery} from '@/test/blockedSyncPage'
import {DocumentSyncRuntime,DOCUMENT_READER_SUPPORT} from './documentSyncRuntime'
import {NormalUserAuthRuntime} from '@/auth/userAuth'
import {encryptedSyncV2Api} from '@/api/encryptedSyncV2'
import {encryptedSyncV3Api} from '@/api/encryptedSyncV3'
import {syncApi} from '@/api/sync'
import {frameDocumentEvent,unframeDocumentEvent,type DocumentEvent} from './documentCodec'
import {sealWebMaterial} from '@/platform/web/materialAuthor'
import {appendWebMaterial,emptyMaterials} from '@/platform/web/webMaterials'
import type {BrowserCloudProjectRead} from '@/platform/web/cloudRead'
import type {ProjectMetadataEvent} from './projectMetadataCodec'
import metadataFixture from './__fixtures__/projectMetadataV2.json'
import fixture from './__fixtures__/documentCodecV1.json'
import {asAccountMasterKey,encryptObjectBytes,decryptObjectBytes} from '@/crypto'
vi.mock('@tauri-apps/api/core',()=>({invoke:vi.fn()}))
const USER=fixture.examples[0]!.event.header.account_id,DEVICE=fixture.examples[0]!.event.header.device_id
async function setup(){
 const auth=new NormalUserAuthRuntime({login:vi.fn().mockResolvedValue({access_token:'token',refresh_token:'refresh',access_expires_in:60}),refresh:vi.fn(),logout:vi.fn(),me:vi.fn().mockResolvedValue({id:USER,username:'u',email:'u@example.test',email_verified:true,role:'user',status:'active',created_at:'2026-10-02T00:00:00Z'})})
 await auth.login('u','p');const context=auth.requireContext()
 const bindings={ensureForCurrentUser:vi.fn(async()=>({context}))},identity={read:vi.fn(async()=>({local_account_id:'a',device_id:DEVICE}))}
 const amk=asAccountMasterKey(new Uint8Array(32))
 const lease={canonicalUserId:USER,authEpoch:context.authEpoch,isCurrent:()=>true,use:(f:(k:typeof amk)=>Promise<unknown>)=>f(amk)}
 const runtime=new DocumentSyncRuntime(auth,bindings as never,identity as never,{leaseForAccount:()=>lease} as never)
 vi.spyOn(encryptedSyncV3Api,'compressionReaderCapabilities').mockResolvedValue(undefined)
 vi.spyOn(encryptedSyncV3Api,'compressionWriter').mockResolvedValue({ready:false,missing_devices:1})
 vi.spyOn(syncApi,'registerDevice').mockResolvedValue({protocol_version:1,device_id:DEVICE,last_ack_cursor:0})
 vi.spyOn(encryptedSyncV2Api,'capabilities').mockResolvedValue({supported_transport_version:2,writer_transport_version:3,cutover_epoch:2} as never)
 vi.spyOn(encryptedSyncV3Api,'noteReaderCapabilities').mockResolvedValue(undefined)
 vi.spyOn(encryptedSyncV3Api,'documentReaderCapabilities').mockResolvedValue(undefined)
 vi.spyOn(encryptedSyncV3Api,'documentDeltaReader').mockResolvedValue(undefined)
 const gate=vi.spyOn(encryptedSyncV3Api,'documentReaderGate').mockResolvedValue({ready:true,missing_devices:0})
 return {runtime,auth,identity,gate,amk}
}
beforeEach(()=>{vi.restoreAllMocks();vi.mocked(invoke).mockReset()})
it('reconciles existing document histories only through the reader gate and native account scope',async()=>{
 const {runtime,gate}=await setup()
 gate.mockResolvedValue({ready:false,missing_devices:1})
 await expect(runtime.reconcileDocuments('a',DEVICE)).rejects.toThrow('document_readers_not_ready')
 expect(invoke).not.toHaveBeenCalled()
 gate.mockResolvedValue({ready:true,missing_devices:0})
 vi.mocked(invoke).mockResolvedValue({queued:1,pending:true})
 await expect(runtime.reconcileDocuments('a',DEVICE)).resolves.toEqual({queued:1,pending:true})
 expect(invoke).toHaveBeenCalledWith('document_sync_command',{scope:expect.objectContaining({account_id:'a',device_id:DEVICE}),request:{action:'reconcile'}})
})
describe('document authority production orchestration',()=>{
 it('capability readiness is never publication consent',async()=>{
  const {runtime,gate}=await setup();await runtime.declareSupport('a',DEVICE)
  expect(encryptedSyncV3Api.documentReaderCapabilities).toHaveBeenCalledWith('token',DEVICE,DOCUMENT_READER_SUPPORT)
  expect(encryptedSyncV3Api.documentDeltaReader).toHaveBeenCalledWith('token',DEVICE)
  expect(invoke).not.toHaveBeenCalled();gate.mockResolvedValue({ready:false,missing_devices:1})
  await expect(runtime.beginDocuments('a',DEVICE,'P')).rejects.toThrow('document_readers_not_ready');expect(invoke).not.toHaveBeenCalled()
  gate.mockResolvedValue({ready:true,missing_devices:0});vi.mocked(invoke).mockResolvedValue({owners:[]})
  await runtime.beginDocuments('a',DEVICE,'P');expect(invoke).toHaveBeenCalledWith('document_sync_command',expect.objectContaining({request:expect.objectContaining({action:'begin',project_id:'P'})}))
 })
 it('seals unchanged codec10 frame with C11 and retries exact frozen ciphertext after lost response',async()=>{
  const {runtime}=await setup();const event=structuredClone(fixture.examples[0]!.event) as DocumentEvent,frame=[...await frameDocumentEvent(event)]
  let sealed:{nonce:number[];ciphertext:number[]}|undefined
  vi.mocked(invoke).mockImplementation(async(_command,args)=>{const r=(args as {request:{action:string;sealed?:boolean;nonce:number[];ciphertext:number[]}}).request;if(r.action==='pending')return [{event,frame,nonce:sealed?.nonce??null,ciphertext:sealed?.ciphertext??null}];if(r.action==='seal')sealed={nonce:r.nonce,ciphertext:r.ciphertext}})
  expect(await runtime.sealDocuments('a',DEVICE)).toBe(1);expect(sealed?.nonce).toHaveLength(24)
  expect(vi.mocked(invoke).mock.calls.some(c=>(c[1] as {request:{action:string}}).request.action==='receipt')).toBe(false)
  const push=vi.spyOn(encryptedSyncV3Api,'pushDocuments').mockRejectedValueOnce(new Error('lost_response')).mockResolvedValueOnce({protocol_version:3,encrypted_sync_version:3,results:[{event_id:event.header.event_id,server_sequence:5,duplicate:true}],current_cursor:5})
  await expect(runtime.uploadDocuments('a',DEVICE)).rejects.toThrow('lost_response');expect(await runtime.uploadDocuments('a',DEVICE)).toBe(1)
  expect(push.mock.calls[0]).toEqual(push.mock.calls[1]);expect(push.mock.calls[0]![2][0]!.object.crypto_version).toBe(1)
 })
 it('distinguishes a full page of waiting versions from an exhausted reader', async () => {
  const { runtime, amk } = await setup()
  const event = fixture.examples[0]!.event as DocumentEvent
  const h = event.header
  const sealed = await encryptObjectBytes(amk, {
   userId: USER, projectId: h.project_id, entityType: 'document', entityId: h.entity_id,
  }, await frameDocumentEvent(event))
  const row = { event_id: h.event_id, server_sequence: 66, project_id: h.project_id, entity_id: h.entity_id,
   source_device_id: h.device_id, revision: h.revision, updated_at: h.updated_at,
   nonce: [...sealed.nonce], ciphertext: [...sealed.ciphertext] }
  vi.mocked(invoke).mockImplementation(async (_command, args) => {
   const request = (args as { request: { action: string; after: number } }).request
   if (request.action === 'apply') return 'waiting'
   return request.action === 'received' && request.after === 0 ? [row] : []
  })
  expect(await runtime.readOnce('a', DEVICE, 1, 1)).toMatchObject({
   waitingThrough: 66, applied: 0, conflicts: 0, blocked: ['waiting'],
  })
  expect((await runtime.readOnce('a', DEVICE, 1, 2)).waitingThrough).toBeUndefined()
 })
 it('applies the next document owner after a blocked first page',async()=>{
  const {runtime}=await setup()
  const event=fixture.examples[0]!.event as DocumentEvent
  await expectBlockedPageRecovery(runtime,'document',event.header,await frameDocumentEvent(event))
 })
 it('unsupported codec is durably blocked with exact encrypted evidence and never applied',async()=>{const {runtime}=await setup();const event=fixture.examples[0]!.event as DocumentEvent;const bytes=await frameDocumentEvent(event);bytes[9]=11;const o=await encryptObjectBytes(asAccountMasterKey(new Uint8Array(32)),{userId:USER,projectId:event.header.project_id,entityType:'document',entityId:event.header.entity_id},bytes);const row={event_id:event.header.event_id,server_sequence:7,project_id:event.header.project_id,entity_id:event.header.entity_id,source_device_id:DEVICE,revision:1,updated_at:event.header.updated_at,nonce:[...o.nonce],ciphertext:[...o.ciphertext]};vi.mocked(invoke).mockImplementation(async(_c,args)=>{const r=(args as {request:{action:string;after:number}}).request;return r.action==='received'&&r.after===0?[row]:[]});const result=await runtime.readOnce('a',DEVICE,1,2);expect(result.blocked).toEqual(['document_codec_unsupported']);expect(invoke).toHaveBeenCalledWith('document_sync_command',expect.objectContaining({request:{action:'block',event_id:row.event_id,nonce:row.nonce,ciphertext:row.ciphertext,code:'document_codec_unsupported'}}));expect(vi.mocked(invoke).mock.calls.some(c=>(c[1] as {request:{action:string}}).request.action==='apply')).toBe(false)})

 it('retains authenticated invalid compressed event, does not apply/ACK, and visits later events once',async()=>{
  const {runtime}=await setup();const event=fixture.examples[0]!.event as DocumentEvent;const bytes=await frameDocumentEvent(event);bytes[11]=1
  const o=await encryptObjectBytes(asAccountMasterKey(new Uint8Array(32)),{userId:USER,projectId:event.header.project_id,entityType:'document',entityId:event.header.entity_id},bytes)
  const row={event_id:event.header.event_id,server_sequence:7,project_id:event.header.project_id,entity_id:event.header.entity_id,source_device_id:DEVICE,revision:1,updated_at:event.header.updated_at,nonce:[...o.nonce],ciphertext:[...o.ciphertext]};const visits:number[]=[]
  vi.mocked(invoke).mockImplementation(async(_c,args)=>{const r=(args as {request:{action:string;after:number}}).request;if(r.action==='received'){visits.push(r.after);return r.after===0?[row]:[]}})
  const result=await runtime.readOnce('a',DEVICE,1,2);expect(result.blocked).toEqual(['compression_invalid_stream']);expect(visits).toEqual([0,7])
  expect(invoke).toHaveBeenCalledWith('document_sync_command',expect.objectContaining({request:{action:'block',event_id:row.event_id,nonce:row.nonce,ciphertext:row.ciphertext,code:'compression_invalid_stream'}}))
  expect(vi.mocked(invoke).mock.calls.some(c=>['apply','ack','seal'].includes((c[1] as {request:{action:string}}).request.action))).toBe(false)
 })

})


describe('C18.7.02 production Document writer compression gate',()=>{
 for(const ready of [false,true])it('fresh eligible frame follows explicit account capability '+ready,async()=>{
  const {runtime}=await setup()
  vi.mocked(encryptedSyncV3Api.compressionWriter).mockResolvedValue({ready,missing_devices:ready?0:1})
  const event=structuredClone(fixture.examples[0]!.event) as DocumentEvent
  event.document!.content_json={type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Portable manuscript paragraph. '.repeat(100)}]}]}
  const original=await frameDocumentEvent(event)
  let sealedFrame:number[]=[];let nonce:number[]=[];let ciphertext:number[]=[]
  vi.mocked(invoke).mockImplementation(async(_c,args)=>{const r=(args as {request:{action:string;frame:number[];nonce:number[];ciphertext:number[]}}).request
   if(r.action==='pending')return [{event,frame:[...original],nonce:null,ciphertext:null}]
   if(r.action==='seal'){sealedFrame=r.frame;nonce=r.nonce;ciphertext=r.ciphertext}
  })
  expect(await runtime.sealDocuments('a',DEVICE)).toBe(1)
  expect(sealedFrame[11]).toBe(ready?1:0)
  const opened=await decryptObjectBytes(asAccountMasterKey(new Uint8Array(32)),{userId:USER,projectId:event.header.project_id,entityType:'document',entityId:event.header.entity_id},{crypto_version:1,aad_version:1,nonce:Uint8Array.from(nonce),ciphertext:Uint8Array.from(ciphertext)})
  expect([...opened]).toEqual(sealedFrame)
  expect(await import('./documentCodec').then(m=>m.unframeDocumentEvent(opened))).toEqual(event)
  expect(original[11]).toBe(0)
 })
})

describe('encrypted document history across Web and Desktop', () => {
 const ready = { compression_id1: true, document_delta_v1: true }

 async function webHistory() {
  const { runtime, amk } = await setup()
  const scope = { accountId: 'web', canonicalUserId: USER, deviceId: crypto.randomUUID() }
  const plan = metadataFixture[0]!.event as ProjectMetadataEvent
  const metadata = { ...plan.header, account_id: USER, event_id: crypto.randomUUID() }
  const projectId = metadata.project_id
  const materials = emptyMaterials()
  const read: BrowserCloudProjectRead = { kind: 'materials', cursor: 1, projectId, metadata: plan.metadata!,
   planHead: { header: metadata, epoch: 2 }, materials, ready: false, declarationAllowed: false, writerAuthorized: false }
  const paragraphs = Array.from({ length: 160 }, (_, i) => ({
   type: 'paragraph', content: [{ type: 'text', text: `Абзац ${i} — ${i ** 4}.` }],
  }))
  const edit = { kind: 'document' as const, projectId, stageId: null, cursor: 1, eventId: crypto.randomUUID(),
   title: 'Глава', content: { type: 'doc', content: paragraphs } }
  const first = await sealWebMaterial(scope, read, edit, amk)
  const aad = { userId: USER, projectId, entityType: 'document', entityId: first.item.event.entity_id }
  const base = await decryptObjectBytes(amk, aad, first.item.object)
  const parent = await unframeDocumentEvent(base)
  await appendWebMaterial(amk, materials, metadata, undefined,
   { ...first.item.event, device_id: scope.deviceId, server_sequence: 2 }, first.item.object)

  const revised = structuredClone(edit.content)
  revised.content[73]!.content[0]!.text = 'Правка в Web 🖋'
  const { item } = await sealWebMaterial(scope, { ...read, cursor: 2 },
   { ...edit, cursor: 2, eventId: crypto.randomUUID(), content: revised }, amk, async () => ready)
  const delta = await decryptObjectBytes(amk, aad, item.object)
  expect([...delta.slice(9, 11)]).toEqual([10, 2])
  const event: DocumentEvent = { ...parent, document: { ...parent.document!, content_json: revised },
   header: { ...parent.header, operation: 'update', revision: 2, generation: 2,
    event_id: item.event.event_id, updated_at: item.event.updated_at, parents: [parent.header.event_id] } }
  const row = { ...item.event, source_device_id: scope.deviceId, server_sequence: 3,
   nonce: [...item.object.nonce], ciphertext: [...item.object.ciphertext] }
  await appendWebMaterial(amk, materials, metadata, undefined,
   { ...item.event, device_id: scope.deviceId, server_sequence: 3 }, item.object)
  return { runtime, amk, metadata, materials, aad, base, parent, row, event }
 }

 function receive(row: Awaited<ReturnType<typeof webHistory>>['row'], parent: Uint8Array | null | string) {
  vi.mocked(invoke).mockImplementation(async (_command, args) => {
   const { action } = (args as { request: { action: string } }).request
   if (action === 'received') return [row]
   if (action === 'parent_frame') {
    // Rust commands reject with a string when the SQLite proof is invalid.
    if (typeof parent === 'string') return Promise.reject(parent)
    return parent && [...parent]
   }
   if (action === 'apply') return 'applied'
  })
 }
 const requests = () => vi.mocked(invoke).mock.calls.map(([, args]) =>
  (args as { request: { action: string; frame?: number[] } }).request)

 it.each([
  { gate: 'all readers ready', admission: ready, version: 2 },
  { gate: 'legacy document reader', admission: { compression_id1: true, document_delta_v1: false }, version: 1 },
  { gate: 'unavailable gate', admission: null, version: 1 },
 ])('applies Web v2 as exact v1, then Web reads the Desktop edit with $gate', async ({ admission, version }) => {
  const { runtime, amk, metadata, materials, aad, base, row, event } = await webHistory()
  receive(row, base)
  await expect(runtime.readOnce('a', DEVICE, 8, 1)).resolves.toMatchObject({ applied: 1, blocked: [] })
  expect(invoke).toHaveBeenCalledWith('document_sync_command', {
   scope: { account_id: 'a', canonical_user_id: USER, device_id: DEVICE },
   request: { action: 'parent_frame', project_id: row.project_id, entity_id: row.entity_id, event_id: event.header.parents[0] },
  })
  const applied = requests().find(r => r.action === 'apply')!
  expect(applied).toEqual({ action: 'apply', frame: [...await frameDocumentEvent(event)],
   nonce: row.nonce, ciphertext: row.ciphertext })

  const next = structuredClone(event)
  next.header = { ...event.header, device_id: DEVICE, event_id: crypto.randomUUID(),
   parents: [row.event_id], revision: 3, generation: 3 }
  next.document!.title = 'Правка на Desktop'
  const original = [...await frameDocumentEvent(next)]
  let sealed: { frame: number[]; nonce: number[]; ciphertext: number[] } | undefined
  vi.mocked(invoke).mockImplementation(async (_command, args) => {
   const r = (args as { request: { action: string; event_id: string; frame: number[]; nonce: number[]; ciphertext: number[] } }).request
   if (r.action === 'pending') return [{ event: next, frame: original, nonce: sealed?.nonce ?? null, ciphertext: sealed?.ciphertext ?? null }]
   if (r.action === 'parent_frame' && r.event_id === row.event_id) return [...applied.frame!]
   if (r.action === 'seal') sealed = r
  })
  const gate = vi.spyOn(encryptedSyncV3Api, 'materialWriter')
  if (admission) gate.mockResolvedValue(admission)
  else gate.mockRejectedValue(new Error('unavailable'))
  const push = vi.spyOn(encryptedSyncV3Api, 'pushDocuments').mockResolvedValue({
   protocol_version: 3, encrypted_sync_version: 3, current_cursor: 4,
   results: [{ event_id: next.header.event_id, server_sequence: 4, duplicate: false }],
  })
  expect(await runtime.sealDocuments('a', DEVICE)).toBe(1)
  expect(gate).toHaveBeenCalledWith('token', DEVICE, false, true)
  expect(await runtime.uploadDocuments('a', DEVICE)).toBe(1)
  const item = push.mock.calls[0]![2][0]!
  const transport = await decryptObjectBytes(amk, aad, item.object)
  expect([...transport.slice(9, 11)]).toEqual([10, version])
  expect(sealed?.frame).toEqual(version === 2 ? original : [...transport])
  if (admission) expect(transport.length).toBeLessThan(original.length)
  else expect([...transport]).toEqual(original)
  await appendWebMaterial(amk, materials, metadata, undefined,
   { ...item.event, device_id: DEVICE, server_sequence: 4 }, item.object)
  expect(materials.documents).toEqual([next.document])
 })

 it.each([
  ['missing parent', 'document_parent_unknown'],
  ['substituted parent', 'document_parent_invalid'],
  ['native proof rejected', 'document_parent_invalid'],
  ['damaged ciphertext', 'decrypt_failed'],
 ])('retains the encrypted evidence without apply or ACK for %s', async (failure, code) => {
  const { runtime, parent, row, base } = await webHistory()
  if (failure === 'substituted parent') parent.document!.title = 'Подмена с тем же идентификатором'
  if (failure === 'damaged ciphertext') row.ciphertext[0]! ^= 1
  receive(row, failure === 'missing parent' ? null
   : failure === 'native proof rejected' ? 'document_parent_invalid' : await frameDocumentEvent(parent))
  await expect(runtime.readOnce('a', DEVICE, 8, 1)).resolves.toMatchObject({
   applied: 0, conflicts: 0, blocked: [code], hasRemainingWork: true,
  })
  expect(requests().map(r => r.action)).toEqual(failure === 'damaged ciphertext'
   ? ['received', 'block'] : ['received', 'parent_frame', 'block'])
  expect(requests().at(-1)).toEqual({ action: 'block', event_id: row.event_id, nonce: row.nonce, ciphertext: row.ciphertext, code })
  if (failure === 'missing parent') {
   receive(row, base)
   await expect(runtime.readOnce('a', DEVICE, 8, 1)).resolves.toMatchObject({ applied: 1, blocked: [] })
  }
 })
})
