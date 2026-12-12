import { encodeV3MetadataPush, type V3MetadataPushItem } from '@/api/encryptedSyncV3'
import { decodeBase64Url } from '@/api/base64url'
import { openStructuralEvent, sealStructuralEvent, type StagePortable, type StructuralEvent } from '@/cloud/stageCodec'
import type { AccountMasterKey } from '@/crypto'
import { BrowserPersistenceError } from './persistence'
import type { ReplaySnapshot } from './replayInventory'
import { readReplayStages } from './replayStageView'
import type { BrowserOutboxRecord, BrowserSyncScope } from './syncDurability'
import { replaySame } from './replayRecords'

export interface StageEdit {
  complete?: boolean
  projectId: string; cursor: number; stageId: string; eventId: string; orderEventId: string
  balance?: { total: number; eventId: string }
  options?: Pick<StagePortable, 'work_method' | 'streak_enabled' | 'auto_freeze'>
  name: string; goal: number | null; deadline: string | null; personalGoal: number; updatedAt: string; create: boolean
}

function stale(): never { throw new BrowserPersistenceError('stale_authority') }

export async function planStage(scope: BrowserSyncScope, snapshot: ReplaySnapshot, edit: StageEdit,
  amk: AccountMasterKey, current: () => boolean) {
  const { projectId, stageId, updatedAt, name, goal } = edit
  const stages = await readReplayStages(scope, snapshot, projectId, amk, current)
  const prior = stages.find(value => value.id === stageId)
  if (edit.create === !!prior || !name.trim() || goal !== null && (!Number.isFinite(goal) || goal <= 0)
    || !Number.isFinite(edit.personalGoal) || edit.personalGoal < 0
    || edit.deadline !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(edit.deadline)
      || !Number.isFinite(Date.parse(edit.deadline)) || new Date(edit.deadline).toISOString().slice(0, 10) !== edit.deadline)
    || !stages.length || stages.length >= 4096 && edit.create || snapshot.manifest?.applied_cursor !== edit.cursor) stale()
  const order = snapshot.owners.find(head => head.owner_kind === 'stage_order' && head.project_id === projectId)
  const metadata = snapshot.owners.find(head => head.owner_kind === 'project_metadata' && head.owner_id === projectId)
  const source = snapshot.owners.find(head => head.owner_kind === 'stage' && head.project_id === projectId && head.stage_id === stageId)
  const metadataId = metadata?.tip_event_ids[0]
  if (!order || order.tip_event_ids.length !== 1 || !metadataId || metadata?.tip_event_ids.length !== 1
    || !!source !== !!prior || source && source.tip_event_ids.length !== 1) stale()
  const template: StagePortable = prior?.portable ?? {
    name, goal, unit: stages[0]!.portable!.unit, infinite: goal === null, deadline: null,
    personal_goal: 0, status: 'активен', work_method: 'app', created_at: updatedAt,
    completed_at: null, auto_freeze: false, streak_enabled: true,
  }
  const header = (kind: 'stage' | 'stage_order', id: string, eventId: string, head: typeof source) => {
    const parent = head?.history.find(value => value.event_id === head.tip_event_ids[0])
    if (head && (!parent || !('metadata_event_id' in parent) || parent.metadata_event_id !== metadataId || parent.operation === 'delete')) stale()
    return { account_id: scope.canonicalUserId, device_id: scope.deviceId, project_id: projectId,
      bootstrap_id: order.bootstrap_id, entity_id: id, entity_type: kind, event_id: eventId,
      metadata_event_id: metadataId, parent_event_ids: parent ? [parent.event_id] : [],
      operation: parent ? 'update' as const : 'create' as const, updated_at: updatedAt,
      generation: (parent?.generation ?? 0) + 1, revision: (parent?.revision ?? 0) + 1 }
  }
  const events: StructuralEvent[] = [{ version: 1, header: header('stage', stageId, edit.eventId, source),
    stage: { ...template, ...edit.options, name: name.trim(), goal, infinite: goal === null, deadline: edit.deadline, personal_goal: edit.personalGoal }, stage_ids: null, stage_heads: null, deleted_at: null }]
  if (edit.create) {
    const heads = Object.fromEntries(snapshot.owners.flatMap(head => head.owner_kind === 'stage' && head.project_id === projectId
      ? [[head.stage_id, head.tip_event_ids]] : []))
    heads[stageId] = [edit.eventId]
    events.push({ version: 1, header: header('stage_order', 'stage_order', edit.orderEventId, order), stage: null,
      stage_ids: [...stages.map(value => value.id), stageId], stage_heads: heads, deleted_at: null })
  }
  return events
}

export async function stageBody(event: StructuralEvent, amk: AccountMasterKey) {
  const h = event.header, object = await sealStructuralEvent(amk, event)
  try {
    return encodeV3MetadataPush(h.device_id, [{ object, event: {
      event_id: h.event_id, entity_id: h.entity_id, entity_type: h.entity_type, project_id: h.project_id,
      operation: 'upsert', updated_at: h.updated_at, revision: h.revision, deleted_at: null,
    } }])
  } finally { object.nonce.fill(0); object.ciphertext.fill(0) }
}

export async function checkStageBody(item: BrowserOutboxRecord, expected: StructuralEvent, amk: AccountMasterKey) {
  const wire = JSON.parse(item.raw_body).items[0], h = expected.header
  const decoded: V3MetadataPushItem = { event: wire.event, object: { ...wire.object,
    nonce: decodeBase64Url(wire.object.nonce), ciphertext: decodeBase64Url(wire.object.ciphertext) } }
  if (item.event_id !== h.event_id || encodeV3MetadataPush(h.device_id, [decoded]) !== item.raw_body
    || wire.event.updated_at !== h.updated_at || wire.event.revision !== h.revision || wire.event.operation !== 'upsert'
    || wire.event.entity_id !== h.entity_id || wire.event.entity_type !== h.entity_type || wire.event.project_id !== h.project_id
    || !replaySame(await openStructuralEvent(amk, { account_id: h.account_id, project_id: h.project_id,
      entity_id: h.entity_id, entity_type: h.entity_type, event_id: h.event_id }, decoded.object), expected)) stale()
  return decoded
}
