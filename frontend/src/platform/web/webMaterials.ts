import type { V3Descriptor } from '@/api/encryptedSyncV3'
import { contentNoteRecord, type ContentNoteEvent } from '@/cloud/contentNoteCodec'
import type { DocumentEvent, PortableDocument } from '@/cloud/documentCodec'
import type { MapEvent } from '@/cloud/mapCodec'
import type { MetadataHeader } from '@/cloud/projectMetadataCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { decodeNoteSyncResolutionV2 } from '@/cloud/noteSyncResolutionV2Codec'
import { decodeNoteSyncPlaintext, noteSyncEligibility } from '@/cloud/noteSyncCodec'
import { decryptObjectBytes, type AccountMasterKey, type ObjectCryptoEnvelope } from '@/crypto'
import { openBrowserCanonicalObject } from './canonicalReaders'
import type { NativeLegacyNote } from './localAuthorityRecords'
import type { BrowserProjectMap } from './mapApply'
import type { WebStructure } from './webStructure'

/** One authenticated account scan. Never persisted, declared as reader readiness or ACKed. */
export interface WebMaterials {
  documents: PortableDocument[]
  maps: BrowserProjectMap[]
  notes: NativeLegacyNote[]
  heads: V3Descriptor[]
}

// Native map_sync::projection updates both timestamps. Use authenticated heads
// so deleting the last note does not erase the owner's last editing time.
export function resourceDates(heads: WebMaterials['heads']) {
  let notes: string | null = null
  let maps: string | null = null
  for (const head of heads) {
    if (head.entity_type !== 'map' && head.entity_type !== 'note') continue
    const time = canonicalizeSyncTimestamp(head.updated_at)
    if (!notes || time > notes) notes = time
    if (head.entity_type === 'map' && (!maps || time > maps)) maps = time
  }
  return { notes_updated_at: notes, mindmap_updated_at: maps }
}

export function emptyMaterials(): WebMaterials {
  return { documents: [], maps: [], notes: [], heads: [] }
}

function invalid(): never { throw new Error('invalid_material_history') }

async function openLegacyNote(amk: AccountMasterKey, userId: string, wire: V3Descriptor, object: ObjectCryptoEnvelope) {
  if (wire.entity_type !== 'note' || !['upsert', 'delete', 'resolution'].includes(wire.operation)) invalid()
  const bytes = await decryptObjectBytes(amk, { userId, projectId: wire.project_id, entityId: wire.entity_id, entityType: 'note' }, object)
  try {
    const event = wire.operation === 'resolution' ? decodeNoteSyncResolutionV2(bytes) : decodeNoteSyncPlaintext(bytes)
    const h = event.header
    if (h.event_id !== wire.event_id || h.entity_id !== wire.entity_id || h.project_id !== wire.project_id
      || h.operation !== wire.operation || h.revision !== wire.revision
      || h.updated_at !== canonicalizeSyncTimestamp(wire.updated_at)) invalid()
    if (event.version === 1) {
      if (!noteSyncEligibility(event).eligible
        || event.header.deleted_at !== (wire.deleted_at === null ? null : canonicalizeSyncTimestamp(wire.deleted_at))) invalid()
    } else if (wire.deleted_at !== null || !noteSyncEligibility(event.result).eligible
      || event.resolution.strategy === 'keep_both' && !noteSyncEligibility({ note: event.resolution.retained_note }).eligible) invalid()
    return event
  } finally { bytes.fill(0) }
}

export async function appendInitialDesktopNote(amk: AccountMasterKey, view: WebMaterials, userId: string,
  wire: V3Descriptor, object: ObjectCryptoEnvelope) {
  if (wire.operation !== 'upsert' || wire.deleted_at !== null || wire.revision !== 1
    || view.notes.some(note => note.id === wire.entity_id)) invalid()
  const event = await openLegacyNote(amk, userId, wire, object)
  if (event.mutation !== 'create') invalid()
  view.notes.push({ ...event.note, revision: wire.revision })
  view.heads.push(wire)
}

// A Desktop notification scan needs proof of note ancestry, never a winning
// version. Keep branches local to this scan and out of the editable Web view.
interface NoteBranches {
  stage: string | null
  format: string
  revisions: Map<string, number>
  tips: Set<string>
}

export interface NotificationNoteHistory {
  metadataIds: Set<string>
  notes: Map<string, NoteBranches>
}

function verifyNotificationNote(history: NotificationNoteHistory, event: ContentNoteEvent['event'],
  prior: V3Descriptor | undefined, initial: NativeLegacyNote | undefined) {
  const note = event.version === 1 ? event.note : event.result.note
  const h = event.header
  let chain = history.notes.get(h.entity_id)
  if (!chain) {
    // The first parent may be an authenticated legacy bootstrap note.
    if (prior && !initial) invalid()
    chain = { stage: initial ? initial.stage_id : note.stage_id, format: initial?.content_format ?? note.content_format,
      revisions: new Map(), tips: new Set() }
    if (prior) {
      chain.revisions.set(prior.event_id, prior.revision)
      chain.tips.add(prior.event_id)
    }
    history.notes.set(h.entity_id, chain)
  }
  if (note.stage_id !== chain.stage || note.content_format !== chain.format) invalid()
  const parents = event.version === 2 ? event.resolution.resolved_event_ids : h.parent_event_id ? [h.parent_event_id] : []
  if (!parents.length && (chain.revisions.size || event.mutation !== 'create')) invalid()
  let revision = 0
  for (const id of parents) {
    const value = chain.revisions.get(id)
    if (!value || event.version === 2 && !chain.tips.has(id)) invalid()
    revision = Math.max(revision, value)
  }
  if (h.revision !== revision + 1) invalid()
  for (const id of parents) chain.tips.delete(id)
  chain.tips.add(h.event_id)
  chain.revisions.set(h.event_id, h.revision)
}

export async function appendWebMaterial(amk: AccountMasterKey, view: WebMaterials, metadata: MetadataHeader,
  structure: WebStructure | undefined, wire: V3Descriptor, object: ObjectCryptoEnvelope,
  notificationNotes?: NotificationNoteHistory) {
  const kind = wire.entity_type
  // Desktop continues to publish unframed project HTML notes after
  // bootstrap. Only the read-only notification scan accepts this route.
  const legacy = kind === 'note' && notificationNotes && wire.operation !== 'event'
  if (wire.project_id !== metadata.project_id || !['note', 'map', 'document'].includes(kind)
    || (!legacy && (wire.operation !== 'event' || wire.deleted_at !== null))) invalid()
  const index = view.heads.findIndex(row => row.entity_type === kind && row.entity_id === wire.entity_id)
  const prior = view.heads[index]
  if (prior && prior.server_sequence >= wire.server_sequence) invalid()
  if (!(kind === 'note' && notificationNotes) && wire.revision !== (prior?.revision ?? 0) + 1) invalid()
  const checkDependencies = (stageId: string | null, deps: ContentNoteEvent['dependencies']) => {
    const stage = structure?.stages.find(entry => entry.header.entity_id === stageId)
    // A native note can have been captured before an authenticated project rename.
    const knownMetadata = metadata.event_id === deps.metadata_event_id
      || kind === 'note' && notificationNotes?.metadataIds.has(deps.metadata_event_id)
    if (metadata.bootstrap_id !== deps.bootstrap_id || !knownMetadata
      || (stageId === null ? deps.stage_event_ids.length !== 0 : !stage || deps.stage_event_ids.length !== 1
        || deps.stage_event_ids[0] !== stage.header.event_id || !structure?.order?.stage_ids?.includes(stageId))) invalid()
  }
  const timestamp = canonicalizeSyncTimestamp(wire.updated_at)
  const openFrame = () => openBrowserCanonicalObject(amk, { accountId: metadata.account_id,
    projectId: wire.project_id, entityId: wire.entity_id, entityType: kind, eventId: wire.event_id }, object)
  if (legacy) {
    const event = await openLegacyNote(amk, metadata.account_id, wire, object)
    verifyNotificationNote(notificationNotes, event, prior, view.notes.find(note => note.id === wire.entity_id))
  } else if (kind === 'note') {
    const frame = await openFrame() as ContentNoteEvent
    const { event, device_id, dependencies } = frame
    if (event.header.revision !== wire.revision || canonicalizeSyncTimestamp(event.header.updated_at) !== timestamp
      || device_id !== wire.device_id) invalid()
    checkDependencies(contentNoteRecord(frame).stage_id, dependencies)
    const previous = view.notes.findIndex(note => note.id === wire.entity_id)
    if (notificationNotes) {
      verifyNotificationNote(notificationNotes, event, prior, view.notes[previous])
    } else {
      if (event.version !== 1 || (prior ? event.mutation === 'create' : event.mutation !== 'create')
        || event.header.parent_event_id !== (prior?.event_id ?? null)) invalid()
      if (prior && (view.notes[previous]?.stage_id !== event.note.stage_id
        || view.notes[previous]?.content_format !== event.note.content_format)) invalid()
      if (event.mutation === 'delete') view.notes.splice(previous, 1)
      else view.notes[previous < 0 ? view.notes.length : previous] = { ...event.note, revision: wire.revision }
    }
  } else {
    const event = await openFrame() as DocumentEvent | MapEvent
    const h = event.header
    if (event.mutation !== 'upsert' || h.device_id !== wire.device_id || h.updated_at !== timestamp
      || h.operation !== (prior ? 'update' : 'create') || h.revision !== wire.revision || h.generation !== h.revision
      || h.parents.length !== (prior ? 1 : 0) || h.parents[0] !== prior?.event_id) invalid()
    checkDependencies(h.stage_id, h)
    if ('document' in event) {
      const slot = view.documents.findIndex(doc => doc.stage_id === h.stage_id)
      if (!event.document || (prior ? view.documents[slot]?.id !== h.entity_id : slot >= 0)) invalid()
      view.documents[slot < 0 ? view.documents.length : slot] = event.document
    } else {
      const slot = view.maps.findIndex(map => map.stage_id === h.stage_id)
      if (!event.map || (prior ? view.maps[slot]?.event_id !== prior.event_id : slot >= 0)) invalid()
      view.maps[slot < 0 ? view.maps.length : slot] = { ...event.map, revision: h.revision, updated_at: h.updated_at, project_id: wire.project_id,
        event_id: wire.event_id, stage_id: h.stage_id }
    }
  }
  const identities = new Set(view.notes.map(note => note.id))
  for (const map of view.maps) {
    for (const annotation of Object.values(map.annotations)) {
      const { note_id } = annotation as { note_id: string }
      if (identities.has(note_id) || notificationNotes?.notes.has(note_id)) invalid()
      identities.add(note_id)
    }
  }
  view.heads[index < 0 ? view.heads.length : index] = wire
}
