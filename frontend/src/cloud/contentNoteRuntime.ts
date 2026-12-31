import { invoke } from '@tauri-apps/api/core'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { syncApi } from '@/api/sync'
import { encodeBase64Url } from '@/api/base64url'
import { encryptObjectBytes } from '@/crypto'
import { KeyNotProvisionedError } from '@/auth/keyContext'
import { SQLiteNoteSyncResolutionRepository } from '@/infrastructure/sqlite/noteSyncResolutionRepository'
import { sealPendingNoteResolutions } from './noteSyncResolutionSealing'
import { ContentNoteReader } from './contentNoteReader'
import { unframeContentNote } from './contentNoteCodec'
import { canonicalizeSyncTimestamp } from './syncTimestamp'
import type { MetadataScope } from '@/infrastructure/sqlite/projectMetadataMigrationRepository'

export interface ContentNoteMigrationView {
  state: 'content_local'|'candidate_captured'|'publication_pending'|'published_self_echo_pending'|'active'|'conflict'|'blocked'
  activated:boolean
  candidates:Array<{note_id:string;title?:string|null;blocker:string|null;event_id:string|null;publication:string|null;outcome:string|null}>
}
interface ContentNoteConflict {
  kind?: 'import'
  group_id: string
  note_id: string
  generation: number
  local: unknown
  versions: Array<{
    event_id: string
    operation: 'upsert' | 'delete'
    revision: number
    note: { updated_at?: string; deleted_at?: string }
  }>
}

// A tombstone wins even with clock skew. Imports have no common ancestor.
// For concurrent edits SQLite reconstructs the base from its own evidence.
function automaticNoteChoice(group: ContentNoteConflict): string {
  if (group.versions.length < 2) throw new Error('invalid_note_payload')
  let best: { deleted: boolean; time: string; id: string } | undefined
  for (const { event_id: id, operation, note } of group.versions) {
    const deleted = operation === 'delete'
    const timestamp = deleted ? note?.deleted_at : note?.updated_at
    if ((!deleted && operation !== 'upsert') || !timestamp || !id) throw new Error('invalid_note_payload')
    const time = canonicalizeSyncTimestamp(timestamp)
    if (!best || (deleted && !best.deleted) || (deleted === best.deleted &&
      (time > best.time || (time === best.time && id > best.id)))) best = { deleted, time, id }
  }
  return best!.deleted || group.kind === 'import' ? best!.id : 'auto_merge'
}

interface Pending {event_id:string;frame:number[];nonce:number[]|null;ciphertext:number[]|null}
import { NOTE_READER_SUPPORT } from './materialReaders'
export { NOTE_READER_SUPPORT }

/** Reader support may be advertised automatically. Source capture remains explicit. */
export class ContentNoteRuntime extends ContentNoteReader {
  async declareSupport(accountId:string,deviceId:string):Promise<void>{
    const {scope,context}=await this.scope(accountId,deviceId)
    await this.auth.authorized(token=>syncApi.registerDevice(token,scope.device_id));this.assertCurrent(context)
    await this.auth.authorized(token=>encryptedSyncV3Api.noteReaderCapabilities(token,scope.device_id,NOTE_READER_SUPPORT));this.assertCurrent(context)
  }
  private async gate(accountId:string,deviceId:string):Promise<{scope:MetadataScope}>{
    await this.requireMode3(accountId,deviceId)
    const {scope,context}=await this.scope(accountId,deviceId)
    const response=await this.auth.authorized(token=>encryptedSyncV3Api.noteReaderGate(token));this.assertCurrent(context)
    if(!response.value.ready)throw new Error('content_note_readers_not_ready')
    return {scope}
  }
  async viewNotes(accountId:string,deviceId:string,projectId:string):Promise<ContentNoteMigrationView>{
    const {scope,context}=await this.scope(accountId,deviceId)
    const view=await invoke<ContentNoteMigrationView>('read_content_note_migration',{scope,projectId});this.assertCurrent(context);return view
  }
  async beginNotes(accountId:string,deviceId:string,projectId:string):Promise<ContentNoteMigrationView>{
    await this.declareSupport(accountId,deviceId)
    const {scope}=await this.gate(accountId,deviceId)
    const {context}=await this.scope(accountId,deviceId)
    const view=await invoke<ContentNoteMigrationView>('begin_content_note_migration',{scope,projectId,now:canonicalizeSyncTimestamp(new Date().toISOString())})
    this.assertCurrent(context);return view
  }
  async resolveConflicts(accountId: string, deviceId: string, projectIds: readonly string[]): Promise<number | 'pending'> {
    const { scope, context } = await this.scope(accountId, deviceId)
    let resolved = 0, pending = false
    for (const projectId of projectIds) {
      const groups = await invoke<ContentNoteConflict[]>('read_content_note_conflicts', { scope, projectId })
      this.assertCurrent(context)
      for (const decision of groups) {
        const selected = automaticNoteChoice(decision)
        if (!resolved && !pending) await this.gate(accountId, deviceId)
        this.assertCurrent(context)
        // Native rechecks all tips, generation, local state and causal evidence
        // before writing the resolution to the encrypted sync pipeline.
        try {
          await invoke('choose_content_note_version', { scope, projectId, decision, selected,
            now: canonicalizeSyncTimestamp(new Date().toISOString()) })
        } catch (error) {
          this.assertCurrent(context)
          // Only the native, read-only merger may defer a malformed or
          // oversized union. Stale state and authentication still stop us.
          if (selected !== 'auto_merge' || error !== 'note_merge_ambiguous') throw error
          pending = true
          continue
        }
        this.assertCurrent(context)
        if (++resolved === 8) return resolved
      }
    }
    if (pending && !resolved) return 'pending'
    return resolved
  }
  async sealNotes(accountId:string,deviceId:string):Promise<number>{
    const {scope}=await this.gate(accountId,deviceId)
    const {context}=await this.scope(accountId,deviceId)
    const pending=await invoke<Pending[]>('list_pending_content_notes',{scope,sealed:false});this.assertCurrent(context)
    for(const item of pending){
      const original=new Uint8Array(item.frame),event=unframeContentNote(original),h=event.event.header
      if(event.account_id!==scope.canonical_user_id||event.device_id!==scope.device_id||h.event_id!==item.event_id)throw new Error('content_note_scope_mismatch')
      const lease=this.keys.leaseForAccount(accountId);if(!lease)throw new KeyNotProvisionedError()
      let bytes:Uint8Array=original
      try{await lease.use(async amk=>{
        bytes=await this.compressionFrame(accountId,deviceId,original)
        const sealed=await encryptObjectBytes(amk,{userId:event.account_id,projectId:h.project_id,entityType:'note',entityId:h.entity_id},bytes);this.assertCurrent(context)
        await invoke('seal_content_note',{scope,eventId:item.event_id,frame:Array.from(bytes),envelope:{crypto_version:1,aad_version:1,nonce:encodeBase64Url(sealed.nonce),ciphertext:encodeBase64Url(sealed.ciphertext)}})
      })}finally{bytes.fill(0);original.fill(0)}
    }
    // Project HTML decisions have a separate durable outbox. Its native query
    // excludes framed decisions, which were sealed in the loop above.
    const resolutions = await sealPendingNoteResolutions(new SQLiteNoteSyncResolutionRepository(), this.keys, accountId)
    this.assertCurrent(context)
    if (resolutions === null) throw new KeyNotProvisionedError()
    // Either full batch means another pass may be necessary.
    return Math.max(pending.length, resolutions)
  }
  async uploadNotes(accountId:string,deviceId:string):Promise<number>{
    const {scope}=await this.gate(accountId,deviceId)
    const {context}=await this.scope(accountId,deviceId)
    const pending=await invoke<Pending[]>('list_pending_content_notes',{scope,sealed:true});this.assertCurrent(context)
    for(const item of pending){
      const original=new Uint8Array(item.frame),event=unframeContentNote(original),h=event.event.header
      if(!item.nonce||!item.ciphertext||h.event_id!==item.event_id||event.device_id!==deviceId||event.account_id!==scope.canonical_user_id)throw new Error('content_note_scope_mismatch')
      try{
        const response=await this.auth.authorized(token=>encryptedSyncV3Api.pushNotes(token,deviceId,[{event:{event_id:h.event_id,project_id:h.project_id,entity_id:h.entity_id,entity_type:'note',operation:'event',revision:h.revision,updated_at:h.updated_at,deleted_at:null},object:{crypto_version:1,aad_version:1,nonce:new Uint8Array(item.nonce!),ciphertext:new Uint8Array(item.ciphertext!)}}]));this.assertCurrent(context)
        const receipt=response.value.results[0]!
        await invoke('receipt_content_note',{scope,eventId:h.event_id,serverSequence:receipt.server_sequence,duplicate:receipt.duplicate})
      }finally{original.fill(0)}
    }
    return pending.length
  }
}
