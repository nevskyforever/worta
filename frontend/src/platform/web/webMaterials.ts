import type { V3Descriptor } from '@/api/encryptedSyncV3'
import { contentNoteRecord, type ContentNoteEvent } from '@/cloud/contentNoteCodec'
import type { DocumentEvent, PortableDocument } from '@/cloud/documentCodec'
import type { DocumentParent } from '@/cloud/documentDelta'
import type { MapEvent } from '@/cloud/mapCodec'
import { canonical, type MetadataHeader } from '@/cloud/projectMetadataCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { decodeNoteSyncResolutionV2 } from '@/cloud/noteSyncResolutionV2Codec'
import { decodeNoteSyncPlaintext, noteSyncEligibility, type NoteSyncRecord, type NoteSyncTombstone } from '@/cloud/noteSyncCodec'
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
  // A keep_both decision has one real descriptor and two live note IDs.
  // Only copies without a subsequent event need this additional parent.
  retainedNoteParents?: Array<{ noteId: string; resolution: V3Descriptor }>
}

export function noteParent(view: WebMaterials, noteId: string): V3Descriptor | undefined {
  return view.heads.find(row => row.entity_type === 'note' && row.entity_id === noteId)
    ?? view.retainedNoteParents?.find(row => row.noteId === noteId)?.resolution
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

// A replay may cross pages and contain parallel Desktop and Web edits. Keep
// snapshots only for live tips, and revision numbers for older parents.
interface NoteBranches {
  retainedFrom?: V3Descriptor
  stage: string | null
  format: string
  revisions: Map<string, number>
  deleted: Set<string>
  tips: Map<string, NoteSyncRecord | NoteSyncTombstone>
}

interface MaterialBranches {
  stage: string | null
  revisions: Map<string, number>
  deleted: Set<string>
  resolutions: Map<string, string[]>
  // Only live document tips need a decoded snapshot for a subsequent delta.
  tips: Map<string, DocumentParent | undefined>
}

export interface NoteHistory {
  metadataIds: Set<string>
  notes: Map<string, NoteBranches>
  materials: Map<string, MaterialBranches>
  parents: {
    get(id: string): DocumentParent | undefined
    remember(parent: DocumentParent): void
  }
}

function materialKey(wire: V3Descriptor) {
  return JSON.stringify([wire.project_id, wire.entity_type, wire.entity_id])
}

function verifyMaterial(history: NoteHistory, event: DocumentEvent | MapEvent,
  wire: V3Descriptor, prior: V3Descriptor | undefined) {
  const h = event.header, key = materialKey(wire)
  let chain = history.materials.get(key)
  if (!chain) {
    if (prior || h.operation !== 'create') invalid()
    chain = { stage: h.stage_id, revisions: new Map(), deleted: new Set(), resolutions: new Map(), tips: new Map() }
  } else if (!prior || h.operation === 'create' || chain.stage !== h.stage_id || chain.revisions.has(h.event_id)) invalid()
  // Two devices can independently resolve the exact same sorted set of
  // parents. Neither resolution covers the other. Both remain tips until
  // their descendants converge, even if the snapshots are byte-identical.
  const resolved = h.operation === 'resolution' && chain.resolutions.get(h.parents[0]!)
  const parallel = resolved && resolved.length === h.parents.length && resolved.every((id, i) => id === h.parents[i])
  let revision = 0
  for (const id of h.parents) {
    const r = chain.revisions.get(id)
    if (!r || (h.operation === 'resolution' ? !parallel && !chain.tips.has(id) : chain.deleted.has(id))) invalid()
    revision = Math.max(revision, r)
  }
  if (h.revision !== revision + 1) invalid()
  if (h.operation === 'resolution' && !parallel) chain.resolutions.set(h.parents[0]!, h.parents)
  for (const id of h.parents) {
    const parent = chain.tips.get(id)
    if (parent) history.parents.remember(parent)
    chain.tips.delete(id)
  }
  if (event.mutation === 'delete') chain.deleted.add(h.event_id)
  chain.revisions.set(h.event_id, h.revision)
  chain.tips.set(h.event_id, 'document' in event && event.document
    ? { document: event.document, revision: h.revision, eventId: h.event_id, bootstrapId: h.bootstrap_id } : undefined)
  history.materials.set(key, chain)
}

function verifyNote(history: NoteHistory, event: ContentNoteEvent['event'],
  prior: V3Descriptor | undefined, view: WebMaterials, wire: V3Descriptor) {
  const note = event.version === 1 ? event.note : event.result.note
  const h = event.header
  let chain = history.notes.get(h.entity_id)
  if (!chain) {
    // The first parent may be an authenticated legacy bootstrap note.
    const initial = view.notes.find(row => row.id === h.entity_id)
    if (prior && !initial) invalid()
    chain = { stage: initial ? initial.stage_id : note.stage_id, format: initial?.content_format ?? note.content_format,
      revisions: new Map(), deleted: new Set(), tips: new Map() }
    if (prior && initial) {
      const { revision, ...snapshot } = initial
      if (revision !== prior.revision) invalid()
      chain.revisions.set(prior.event_id, prior.revision)
      chain.tips.set(prior.event_id, snapshot)
    }
    history.notes.set(h.entity_id, chain)
  }
  if (note.stage_id !== chain.stage || note.content_format !== chain.format) invalid()
  const parents = event.version === 2 ? event.resolution.resolved_event_ids : h.parent_event_id ? [h.parent_event_id] : []
  if (!parents.length && (chain.revisions.size || event.mutation !== 'create')) invalid()
  let revision = 0
  for (const id of parents) {
    const value = chain.revisions.get(id)
    if (!value || (event.version === 2 ? !chain.tips.has(id) : chain.deleted.has(id))) invalid()
    revision = Math.max(revision, value)
  }
  if (h.revision !== revision + 1) invalid()
  if (event.version === 2 && 'selected_event_id' in event.resolution) {
    const chosen = chain.tips.get(event.resolution.selected_event_id)
    if (!chosen || canonical(chosen) !== canonical(note)) invalid()
  }
  if (event.version === 2 && event.resolution.strategy === 'keep_both') {
    // Desktop preserves the other live branch under a new ID. Only the ID
    // and creation/update timestamps may differ from its verified parent.
    const retained = event.resolution.retained_note
    const source = chain.tips.get(event.resolution.retained_event_id)
    if (chain.tips.size !== 2 || !source || 'deleted_at' in source
      || history.notes.has(retained.id) || view.notes.some(row => row.id === retained.id)
      || canonical({ ...source, id: retained.id, created_at: retained.created_at, updated_at: retained.updated_at })
        !== canonical(retained)) invalid()
    history.notes.set(retained.id, { stage: retained.stage_id, format: retained.content_format, retainedFrom: wire,
      revisions: new Map([[h.event_id, h.revision]]), deleted: new Set(), tips: new Map([[h.event_id, retained]]) })
    view.notes.push({ ...retained, revision: h.revision })
  }
  delete chain.retainedFrom
  for (const id of parents) chain.tips.delete(id)
  if ('deleted_at' in note) chain.deleted.add(h.event_id)
  chain.tips.set(h.event_id, note)
  chain.revisions.set(h.event_id, h.revision)
  if (event.version === 2) return parents
}

// Only expose a Web projection after the complete authenticated account scan.
// Notifications do not project notes and may still inspect unresolved branches.
export function projectVerifiedMaterials(history: NoteHistory, view: WebMaterials) {
  for (const head of view.heads) {
    if (head.entity_type !== 'note') {
      const chain = history.materials.get(materialKey(head))
      if (!chain || chain.tips.size !== 1 || !chain.tips.has(head.event_id)) invalid()
      continue
    }
    const chain = history.notes.get(head.entity_id)
    if (!chain) continue // Unchanged Desktop bootstrap note.
    const note = chain.tips.get(head.event_id)
    if (chain.tips.size !== 1 || !note) invalid()
    const slot = view.notes.findIndex(existing => existing.id === head.entity_id)
    if ('deleted_at' in note) {
      if (slot >= 0) view.notes.splice(slot, 1)
    } else {
      view.notes[slot < 0 ? view.notes.length : slot] = { ...note, revision: head.revision }
    }
  }
  delete view.retainedNoteParents
  for (const [noteId, { retainedFrom }] of history.notes) {
    if (retainedFrom) (view.retainedNoteParents ??= []).push({ noteId, resolution: retainedFrom })
  }
}

export async function appendWebMaterial(amk: AccountMasterKey, view: WebMaterials, metadata: MetadataHeader,
  structure: WebStructure | undefined, wire: V3Descriptor, object: ObjectCryptoEnvelope,
  history?: NoteHistory) {
  const kind = wire.entity_type
  // Desktop may publish unframed HTML notes after bootstrap. Select the
  // codec by descriptor only, never by retrying a failed frame decode.
  const legacy = kind === 'note' && history && wire.operation !== 'event'
  if (wire.project_id !== metadata.project_id || !['note', 'map', 'document'].includes(kind)
    || (!legacy && (wire.operation !== 'event' || wire.deleted_at !== null))) invalid()
  const index = view.heads.findIndex(row => row.entity_type === kind && row.entity_id === wire.entity_id)
  const prior = view.heads[index]
  if (prior && prior.server_sequence >= wire.server_sequence) invalid()
  if (!history && wire.revision !== (prior?.revision ?? 0) + 1) invalid()
  const checkDependencies = (stageId: string | null, deps: ContentNoteEvent['dependencies']) => {
    const stage = structure?.stages.find(entry => entry.header.entity_id === stageId)
    // A native edit can have been captured before an authenticated project rename.
    const knownMetadata = metadata.event_id === deps.metadata_event_id
      || history?.metadataIds.has(deps.metadata_event_id)
    if (metadata.bootstrap_id !== deps.bootstrap_id || !knownMetadata
      || (stageId === null ? deps.stage_event_ids.length !== 0 : !stage || deps.stage_event_ids.length !== 1
        || deps.stage_event_ids[0] !== stage.header.event_id || !structure?.order?.stage_ids?.includes(stageId))) invalid()
  }
  const timestamp = canonicalizeSyncTimestamp(wire.updated_at)
  const openFrame = () => openBrowserCanonicalObject(amk, { accountId: metadata.account_id,
    projectId: wire.project_id, entityId: wire.entity_id, entityType: kind, eventId: wire.event_id }, object, async header => {
    if (history) {
      const chain = history.materials.get(materialKey(wire)), id = header.parents[0]!
      if (!chain?.revisions.has(id) || chain.stage !== header.stage_id || chain.deleted.has(id)) return
      return chain.tips.get(id) ?? history.parents.get(id)
    }
    const document = view.documents.find(doc => doc.id === wire.entity_id)
    if (!document || !prior) return
    return { document, eventId: prior.event_id, revision: prior.revision, bootstrapId: metadata.bootstrap_id }
  })
  let parents: string[] | undefined
  if (legacy) {
    const event = await openLegacyNote(amk, metadata.account_id, wire, object)
    parents = verifyNote(history, event, prior, view, wire)
  } else if (kind === 'note') {
    const frame = await openFrame() as ContentNoteEvent
    const { event, device_id, dependencies } = frame
    if (event.header.revision !== wire.revision || canonicalizeSyncTimestamp(event.header.updated_at) !== timestamp
      || device_id !== wire.device_id) invalid()
    checkDependencies(contentNoteRecord(frame).stage_id, dependencies)
    const previous = view.notes.findIndex(note => note.id === wire.entity_id)
    if (history) {
      parents = verifyNote(history, event, prior, view, wire)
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
    if (h.device_id !== wire.device_id || h.updated_at !== timestamp
      || h.revision !== wire.revision || h.generation !== h.revision) invalid()
    checkDependencies(h.stage_id, h)
    if (history) {
      verifyMaterial(history, event, wire, prior)
      parents = h.parents
    } else if (event.mutation !== 'upsert' || h.operation !== (prior ? 'update' : 'create')
      || h.parents.length !== (prior ? 1 : 0) || h.parents[0] !== prior?.event_id) invalid()
    // This projection stays private to the scan until every owner has a
    // single authenticated tip. A parallel edit can follow a tombstone.
    if ('document' in event) {
      const slot = view.documents.findIndex(doc => doc.stage_id === h.stage_id)
      if (slot >= 0 ? !prior || view.documents[slot]?.id !== h.entity_id : prior && !history) invalid()
      if (event.document) view.documents[slot < 0 ? view.documents.length : slot] = event.document
      else if (slot >= 0) view.documents.splice(slot, 1)
    } else {
      const slot = view.maps.findIndex(map => map.stage_id === h.stage_id)
      if (slot >= 0 ? !prior || view.maps[slot]?.event_id !== prior.event_id : prior && !history) invalid()
      if (event.map) view.maps[slot < 0 ? view.maps.length : slot] = { ...event.map, revision: h.revision, updated_at: h.updated_at, project_id: wire.project_id,
        event_id: wire.event_id, stage_id: h.stage_id }
      else if (slot >= 0) view.maps.splice(slot, 1)
    }
  }
  const identities = new Set(view.notes.map(note => note.id))
  for (const map of view.maps) {
    for (const annotation of Object.values(map.annotations)) {
      const { note_id } = annotation as { note_id: string }
      if (identities.has(note_id) || history?.notes.has(note_id)) invalid()
      identities.add(note_id)
    }
  }
  view.heads[index < 0 ? view.heads.length : index] = wire
  return parents
}
