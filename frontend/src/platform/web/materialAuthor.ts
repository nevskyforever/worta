import { openNoteTransport } from './noteTransport'
import { frameContentNote } from '@/cloud/contentNoteCodec'
import type { NoteSyncRecord } from '@/cloud/noteSyncCodec'
import { encodeV3NotePush, encodeV3DocumentPush, encodeV3MapPush, type V3MetadataPushItem } from '@/api/encryptedSyncV3'
import { decodeBase64Url } from '@/api/base64url'
import { frameDocumentEvent, type PortableDocument } from '@/cloud/documentCodec'
import { frameMapEvent, mapEntityId, type MapHeader } from '@/cloud/mapCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { encryptObjectBytes, type AccountMasterKey } from '@/crypto'
import { authenticateReplayDocuments } from './documentApply'
import { authenticateReplayMaps } from './mapApply'
import { readReplayStages } from './replayStageView'
import type { ReplaySnapshot } from './replayInventory'
import type { BrowserSyncScope } from './syncDurability'
import { BrowserPersistenceError } from './persistence'

export type MaterialEdit = { projectId: string; stageId: string | null; cursor: number; eventId: string } & (
  | { kind: 'document'; title: string; content: PortableDocument['content_json'] }
  | { kind: 'note'; noteId: string; create: boolean; title: string; content: string
      checklist: NoteSyncRecord['checklist']; tags: string[]; pinned: boolean }
  | { kind: 'map'; data: Record<string, unknown> }
)

function stale(): never { throw new BrowserPersistenceError('stale_authority') }

export function decodeMaterial(raw: string, scope: BrowserSyncScope): V3MetadataPushItem {
  const body = JSON.parse(raw), item = body.items[0], kind = item.event.entity_type
  if (kind !== 'document' && kind !== 'map' && kind !== 'note') stale()
  const decoded = { event: item.event, object: { ...item.object, nonce: decodeBase64Url(item.object.nonce),
    ciphertext: decodeBase64Url(item.object.ciphertext) } }
  if ((kind === 'document' ? encodeV3DocumentPush : kind === 'note' ? encodeV3NotePush : encodeV3MapPush)(scope.deviceId, [decoded]) !== raw) stale()
  return decoded
}

export async function sealMaterial(scope: BrowserSyncScope, snapshot: ReplaySnapshot, edit: MaterialEdit,
  amk: AccountMasterKey, current: () => boolean) {
  const { projectId, stageId, kind, eventId, cursor } = edit
  const manifest = snapshot.manifest
  if (!current() || !manifest || manifest.phase !== 'received' || manifest.receive_cursor !== cursor
    || manifest.applied_cursor !== cursor || manifest.anchor.registry.current_cursor !== cursor) stale()
  const stages = await readReplayStages(scope, snapshot, projectId, amk, current)
  const metadata = snapshot.owners.find(head => head.owner_kind === 'project_metadata' && head.owner_id === projectId)
  const stage = snapshot.owners.find(head => head.owner_kind === 'stage' && head.project_id === projectId && head.stage_id === stageId)
  if (!metadata || metadata.tip_event_ids.length !== 1 || !snapshot.bindings.some(binding => binding.project_id === projectId
    && binding.mode === 'import_remote' && binding.phase === 'captured' && binding.remote_state === 'active'
    && binding.bootstrap_id === metadata.bootstrap_id)) stale()
  if (stageId !== null && (!stages.some(value => value.id === stageId) || !stage || stage.tip_event_ids.length !== 1)) stale()
  const document = kind === 'document' ? (await authenticateReplayDocuments(scope, snapshot, amk, current))
    .find(value => value.project_id === projectId && value.stage_id === stageId) : undefined
  const map = kind === 'map' ? (await authenticateReplayMaps(scope, snapshot, amk, current))
    .find(value => value.project_id === projectId && value.stage_id === stageId) : undefined
  const entityId = edit.kind === 'note' ? edit.noteId : kind === 'map' ? await mapEntityId(stageId) : document?.id ?? crypto.randomUUID()
  const prior = snapshot.rows.filter(row => {
    const event = JSON.parse(row.wire_item).event
    return event.entity_type === kind && event.entity_id === entityId && event.project_id === projectId
  }).at(-1)
  let note: NoteSyncRecord | undefined
  if (edit.kind === 'note') {
    if (edit.create === !!prior || snapshot.author?.intents.length || snapshot.noteHistory?.some(r => r.record_kind === 'group')) stale()
    if (prior) {
      if (prior.state !== 'note_proven' && prior.state !== 'content_note_proven') stale()
      const { plaintext } = await openNoteTransport(scope, amk, prior.protocol_version, prior.wire_item,
        prior.state === 'note_proven' ? 'legacy' : 'content_note_v1')
      if (plaintext.mutation === 'delete' || plaintext.note.stage_id !== stageId || plaintext.note.source_type !== 'project') stale()
      note = plaintext.note
    }
  } else if (!!prior !== !!(document || map) || prior && prior.state !== kind + '_proven'
    || map && map.event_id !== prior?.event_id || !current()) stale()
  const revision = prior ? JSON.parse(prior.wire_item).event.revision + 1 : 1
  const header: MapHeader = {
    account_id: scope.canonicalUserId, device_id: scope.deviceId, project_id: projectId, stage_id: stageId,
    bootstrap_id: metadata.bootstrap_id, metadata_event_id: metadata.tip_event_ids[0]!,
    stage_event_ids: stageId === null ? [] : [stage!.tip_event_ids[0]!], event_id: eventId, entity_id: entityId,
    revision, generation: revision, operation: prior ? 'update' : 'create', parents: prior ? [prior.event_id] : [],
    updated_at: canonicalizeSyncTimestamp(new Date().toISOString()),
  }
  const base = { version: 1, header, mutation: 'upsert', deleted_at: null } as const
  const frame = edit.kind === 'note' ? frameContentNote({
    version: 1, account_id: header.account_id, device_id: header.device_id,
    dependencies: { bootstrap_id: header.bootstrap_id, metadata_event_id: header.metadata_event_id, stage_event_ids: header.stage_event_ids },
    event: { version: 1, mutation: note ? 'update' : 'create',
      header: { event_id: eventId, parent_event_id: prior?.event_id ?? null, project_id: projectId, entity_id: entityId,
        entity_type: 'note', operation: 'upsert', revision, updated_at: header.updated_at, deleted_at: null },
      note: { ...(note ?? { id: entityId, project_id: projectId, stage_id: stageId, source_type: 'project',
        source_map_id: null, source_node_id: null, content_format: 'plain', checklist: [], color: '', pinned: false,
        archived: false, sort_order: 0, tags: [], metadata: {}, created_at: header.updated_at }),
        title: edit.title, content: edit.content, updated_at: header.updated_at,
        tags: edit.tags, pinned: edit.pinned, checklist: edit.checklist } },
  }) : edit.kind === 'document'
    ? await frameDocumentEvent({ ...base, document: { id: entityId, project_id: projectId, stage_id: stageId,
      title: edit.title, content_json: edit.content, content_format: 'tiptap-json/v1', extensions: {},
      created_at: document ? document.created_at : header.updated_at } })
    : await frameMapEvent({ ...base, map: { data: edit.data, annotations: map?.annotations ?? {} } })
  try {
    const object = await encryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId, entityId, entityType: kind }, frame)
    try {
      const item: V3MetadataPushItem = { event: { event_id: eventId, entity_id: entityId, project_id: projectId,
        revision, entity_type: kind, operation: 'event', updated_at: header.updated_at, deleted_at: null }, object }
      return (kind === 'document' ? encodeV3DocumentPush : kind === 'note' ? encodeV3NotePush : encodeV3MapPush)(scope.deviceId, [item])
    } finally { object.nonce.fill(0); object.ciphertext.fill(0) }
  } finally { frame.fill(0) }
}
