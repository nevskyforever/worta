import type { ProgressPublicationProof } from './progressOutbound'
import { canonical } from '@/cloud/projectMetadataCodec'
import { BrowserPersistenceError } from './persistence'
import { validateBrowserInboxRecord, type BrowserReceivedInboxRecord, type BrowserSyncScope } from './syncDurability'
import { validateLocalEnvelope, type LocalEnvelope } from './localAuthorityRecords'
export interface ProgressLedger {
 account_id:string;device_id:string;project_id:string;entity_id:string;event_id:string;server_sequence:number;outcome:'applied';wire_item:string;previous_projection?:ProgressProjection;publication_proof?:ProgressPublicationProof
}
export interface ProgressProjection {
 account_id:string;device_id:string;project_id:string;entity_id:string;head_event_id:string;envelope:LocalEnvelope
}
export interface ProgressProof {record_version:1;owner_kind:'progress';outcome:'applied';ledger_digest:string;projection_digest:string}
export interface ProgressInbox extends Omit<BrowserReceivedInboxRecord,'record_version'|'state'>{record_version:13;state:'progress_proven';progress_proof:ProgressProof}

// Opt in only for a complete local range containing proven progress.
// Missing rows, new suffixes and empty-tail checks still need the full reply.
export function retainedProgressPage(rows: readonly { state: string; server_sequence: number; wire_item: string }[],
  since: number, limit: number, canonicalUserId: string) {
  if (since + limit > rows.length) return
  const page = rows.slice(since, since + limit)
  if (!page.some(row => row.state === 'progress_proven')
    || page.some((row, i) => row.server_sequence !== since + i + 1)) return
  return { canonicalUserId, wires: page.map(row => row.wire_item) }
}

// Keep recovery within V10's existing per-pass limit. A local echo must still
// take the single-event path with its own outbox, receipt and publication proof.
export const MAX_PROGRESS_BATCH = 32
export function progressRunLength(rows: readonly unknown[], sequence: number, deviceId: string): number {
  let count = 0
  let first: { project_id: string; entity_id: string } | undefined
  while (count < MAX_PROGRESS_BATCH) {
    const row = rows[sequence - 1 + count] as BrowserReceivedInboxRecord | undefined
    if (row?.state !== 'received' || row.protocol_version !== 3 || row.server_sequence !== sequence + count) break
    const { event } = JSON.parse(row.wire_item)
    if (event.entity_type !== 'progress' || event.operation !== 'event' || event.device_id === deviceId) break
    if (first && (event.project_id !== first.project_id || event.entity_id !== first.entity_id)) break
    first ??= event
    count++
  }
  return count
}
function fail():never{throw new BrowserPersistenceError('corrupt_record')}
export async function progressDigest(value:unknown){const bytes=new TextEncoder().encode(canonical(value));try{return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('')}finally{bytes.fill(0)}}
export function validateProgressInbox(value:unknown,s:BrowserSyncScope):ProgressInbox{
 const r=value as ProgressInbox
 if(!r||Object.keys(r).sort().join(',')!=='account_id,device_id,event_id,progress_proof,protocol_version,record_version,server_sequence,state,wire_item'||r.record_version!==13||r.state!=='progress_proven')fail()
 const {progress_proof:p,...base}=r;validateBrowserInboxRecord({...base,record_version:1,state:'received'},s)
 const e=JSON.parse(r.wire_item).event
 if(r.protocol_version!==3||e.entity_type!=='progress'||e.operation!=='event'||!Number.isSafeInteger(e.revision)||e.revision<1||e.deleted_at!==null
  ||!p||Object.keys(p).sort().join(',')!=='ledger_digest,outcome,owner_kind,projection_digest,record_version'||p.record_version!==1||p.owner_kind!=='progress'||p.outcome!=='applied'||![p.ledger_digest,p.projection_digest].every(x=>/^[a-f0-9]{64}$/.test(x)))fail()
 return structuredClone(r)
}
export function joinProgressRecords(s:BrowserSyncScope,r:ProgressInbox,ledgers:unknown[],projections:unknown[]){
 const e=JSON.parse(r.wire_item).event,l=ledgers.find(x=>(x as ProgressLedger).event_id===r.event_id) as ProgressLedger|undefined
 const archived=ledgers.flatMap(x=>(x as ProgressLedger).previous_projection?[(x as ProgressLedger).previous_projection!]:[])
 const matching=[...projections,...archived].filter(x=>(x as ProgressProjection).head_event_id===r.event_id) as ProgressProjection[]
 const previousDelivered = ledgers.reduce<ProgressLedger | undefined>((latest, value) => {
  const candidate = value as ProgressLedger
  return candidate.project_id === e.project_id && candidate.entity_id === e.entity_id
   && candidate.server_sequence < r.server_sequence && (!latest || candidate.server_sequence > latest.server_sequence)
   ? candidate : latest
 }, undefined)
 const p=matching[0],keys='account_id,device_id,entity_id,event_id,outcome,project_id,server_sequence,wire_item'
 const later = ledgers.some(value => {
  const candidate = value as ProgressLedger
  return candidate.project_id === e.project_id && candidate.entity_id === e.entity_id
   && candidate.server_sequence > r.server_sequence
 })
 if (projections.includes(p) === later) fail()
 const expectedKeys = keys.split(',')
 if (previousDelivered) expectedKeys.push('previous_projection')
 if (e.device_id === s.deviceId) expectedKeys.push('publication_proof')
 if(!l||!p||matching.length!==1||Object.keys(l).sort().join(',')!==expectedKeys.sort().join(',')
 ||Object.keys(p).sort().join(',')!=='account_id,device_id,entity_id,envelope,head_event_id,project_id'
 ||l.account_id!==s.accountId||l.device_id!==s.deviceId||l.project_id!==e.project_id||l.entity_id!==e.entity_id||l.server_sequence!==r.server_sequence||l.outcome!=='applied'||l.wire_item!==r.wire_item
 ||p.account_id!==s.accountId||p.device_id!==s.deviceId||p.project_id!==l.project_id||p.entity_id!==l.entity_id)fail()
 if(previousDelivered){
  const previous=l.previous_projection,parent=ledgers.find(x=>(x as ProgressLedger).event_id===previous?.head_event_id) as ProgressLedger|undefined
  if(!previous||!parent||previous.account_id!==s.accountId||previous.device_id!==s.deviceId||previous.project_id!==e.project_id||previous.entity_id!==e.entity_id
   ||parent.project_id!==e.project_id||parent.entity_id!==e.entity_id||parent.server_sequence>=r.server_sequence||parent.event_id!==previousDelivered.event_id)fail()
 }
 if (e.device_id === s.deviceId) {
  if (l.publication_proof?.version !== 1) fail()
  validateLocalEnvelope(l.publication_proof!.envelope)
 }
 validateLocalEnvelope(p.envelope);return {ledger:l,projection:p}
}
