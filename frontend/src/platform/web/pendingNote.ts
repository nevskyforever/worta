import { decodeBase64Url } from '@/api/base64url'
import type { ContentNoteEvent } from '@/cloud/contentNoteCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import type { AccountMasterKey } from '@/crypto'
import { openBrowserCanonicalObject } from './canonicalReaders'
import { decodeMaterial, type MaterialEdit } from './materialAuthor'
import { BrowserPersistenceError } from './persistence'
import type { ReplaySnapshot } from './replayInventory'
import { replaySame } from './replayRecords'
import type { BrowserOutboxRecord, BrowserSyncScope } from './syncDurability'

type NoteEdit = Extract<MaterialEdit, { kind: 'note' }>
export interface PendingNote {
  edit: NoteEdit
  html: boolean
  unchanged: boolean
  competingEventId?: string
}

export function unresolvedPublications(snapshot: ReplaySnapshot) {
  const received = new Set(snapshot.rows.map(row => row.event_id))
  return ((snapshot.author?.out ?? []) as BrowserOutboxRecord[])
    .filter(item => !received.has(item.event_id)).sort((a, b) => a.local_ordinal - b.local_ordinal)
}

/** Reopen only an unacknowledged, single Web note from the existing encrypted journal.
 * No draft is persisted, sent, or substituted for the confirmed projection on read. */
export async function inspectPendingNote(scope: BrowserSyncScope, snapshot: ReplaySnapshot, projectId: string,
  amk: AccountMasterKey, competing = false): Promise<PendingNote | null> {
  const manifest = snapshot.manifest, pending = unresolvedPublications(snapshot)
  const item = pending[0]
  if (!item || pending.length !== 1 || item.state !== 'sealed' || item.protocol_version !== 3
    || snapshot.author?.intents.length || snapshot.noteHistory?.some(r => r.record_kind === 'group')
    || item.account_id !== scope.accountId || item.device_id !== scope.deviceId
    || !manifest || manifest.phase !== 'received' || manifest.applied_cursor === undefined
    || manifest.applied_cursor + (competing ? 1 : 0) !== manifest.receive_cursor
    || manifest.receive_cursor !== manifest.anchor.registry.current_cursor
    || manifest.canonical_user_id !== scope.canonicalUserId || manifest.account_id !== scope.accountId
    || manifest.device_id !== scope.deviceId || snapshot.checkpoint?.next_local_ordinal !== item.local_ordinal + 1
    || snapshot.author?.receipts.some(r => (r as {event_id: string}).event_id === item.event_id)) return null
  const descriptor = JSON.parse(item.raw_body).items[0].event
  if (descriptor.entity_type !== 'note' || descriptor.project_id !== projectId || descriptor.operation !== 'event') return null
  const wire = decodeMaterial(item.raw_body, scope)
  const value = await openBrowserCanonicalObject(amk, { accountId: scope.canonicalUserId,
    projectId, entityId: wire.event.entity_id, entityType: 'note', eventId: item.event_id }, wire.object) as ContentNoteEvent
  const { event, dependencies } = value
  if (event.version !== 1 || value.device_id !== scope.deviceId || wire.event.event_id !== item.event_id
    || event.header.updated_at !== wire.event.updated_at || event.header.revision !== wire.event.revision)
    throw new BrowserPersistenceError('conflicting_record')

  const stageId = event.note.stage_id
  // The apply owner deliberately stops before overwriting a sealed local edit.
  // Verify a competing successor for display only. It still needs normal apply
  // after explicit abandonment, and can never authorize a retry or an ACK.
  let competingEventId: string | undefined
  if (competing) {
    const row = snapshot.rows.at(-1)
    if (!row || row.state !== 'received' || row.server_sequence !== manifest.receive_cursor) return null
    const { event: peer, object } = JSON.parse(row.wire_item)
    if (peer.entity_type !== 'note' || peer.project_id !== projectId || peer.entity_id !== event.note.id
      || peer.operation !== 'event' || peer.device_id === scope.deviceId || peer.event_id === item.event_id
      || peer.revision !== event.header.revision || peer.event_id !== row.event_id) return null
    const other = await openBrowserCanonicalObject(amk, {
      accountId: scope.canonicalUserId, projectId, entityId: event.note.id, entityType: 'note', eventId: peer.event_id,
    }, { ...object, nonce: decodeBase64Url(object.nonce), ciphertext: decodeBase64Url(object.ciphertext) }) as ContentNoteEvent
    if (other.device_id !== peer.device_id || other.event.version !== 1
      || other.event.header.revision !== peer.revision || other.event.header.parent_event_id !== event.header.parent_event_id
      || canonicalizeSyncTimestamp(other.event.header.updated_at) !== canonicalizeSyncTimestamp(peer.updated_at)
      || !replaySame(other.dependencies, dependencies) || other.event.note.stage_id !== stageId) return null
    competingEventId = row.event_id
  }
  const metadata = snapshot.owners.find(head => head.owner_kind === 'project_metadata' && head.owner_id === projectId)
  const stage = snapshot.owners.find(head => head.owner_kind === 'stage' && head.project_id === projectId && head.stage_id === stageId)
  const prior = snapshot.rows.slice(0, manifest.applied_cursor).filter(row => {
    const e = JSON.parse(row.wire_item).event
    return e.entity_type === 'note' && e.project_id === projectId && e.entity_id === event.note.id
  }).at(-1)
  const unchanged = !!metadata && metadata.bootstrap_id === dependencies.bootstrap_id
    && replaySame(metadata.tip_event_ids, [dependencies.metadata_event_id])
    && snapshot.bindings.some(b => b.project_id === projectId && b.mode === 'import_remote' && b.phase === 'captured'
      && b.remote_state === 'active' && b.bootstrap_id === dependencies.bootstrap_id)
    && (stageId === null || !!stage && replaySame(stage.tip_event_ids, dependencies.stage_event_ids))
    && (prior ? (prior.state === 'note_proven' || prior.state === 'content_note_proven')
      && prior.event_id === event.header.parent_event_id && event.mutation !== 'create'
      && JSON.parse(prior.wire_item).event.revision + 1 === event.header.revision
      : event.mutation === 'create' && event.header.parent_event_id === null && event.header.revision === 1)

  const note = event.mutation === 'delete' ? undefined : event.note
  if (competing && !unchanged) return null
  return { unchanged: !competing && unchanged, ...(competingEventId && { competingEventId }), html: event.note.content_format === 'html', edit: {
    kind: 'note', projectId, stageId, cursor: manifest.receive_cursor, eventId: item.event_id,
    editedAt: event.header.updated_at, noteId: event.note.id, create: event.mutation === 'create',
    remove: event.mutation === 'delete', title: note?.title ?? '', content: note?.content ?? '',
    pinned: note?.pinned ?? false, checklist: note?.checklist ?? [], tags: note?.tags ?? [],
    ...(note && { color: note.color, archived: note.archived, sortOrder: note.sort_order }),
  } }
}
