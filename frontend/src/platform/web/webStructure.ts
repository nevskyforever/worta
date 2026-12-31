import type { V3Descriptor, V3MetadataPushItem } from '@/api/encryptedSyncV3'
import { canonical, sealProjectMetadataEvent, type MetadataHeader, type ProjectMetadata } from '@/cloud/projectMetadataCodec'
import { openStructuralEvent, sealStructuralEvent, type StructuralEvent, type StructuralHeader } from '@/cloud/stageCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import type { AccountMasterKey, ObjectCryptoEnvelope } from '@/crypto'
import type { StageEdit } from './stageAuthor'

/** In-memory reduction for the bounded Web bootstrap, which starts with Metadata
 * instead of the native Note cohort. Never produces a local apply or ACK. */
export interface WebStructure {
  stages: StructuralEvent[]
  order: StructuralEvent | null
}

function invalid(): never { throw new Error('invalid_web_structure') }

export async function appendWebStage(amk: AccountMasterKey, view: WebStructure, metadata: MetadataHeader,
  wire: V3Descriptor, object: ObjectCryptoEnvelope, siblings?: Set<string>) {
  if (wire.entity_type !== 'stage' && wire.entity_type !== 'stage_order') invalid()
  const event = await openStructuralEvent(amk, { account_id: metadata.account_id, project_id: metadata.project_id,
    entity_id: wire.entity_id, entity_type: wire.entity_type, event_id: wire.event_id }, object)
  const h = event.header, index = view.stages.findIndex(stage => stage.header.entity_id === h.entity_id)
  const prior = h.entity_type === 'stage_order' ? view.order : view.stages[index]
  if (h.device_id !== wire.device_id || h.bootstrap_id !== metadata.bootstrap_id
    || h.metadata_event_id !== metadata.event_id || h.revision !== wire.revision || wire.operation !== 'upsert'
    || wire.deleted_at !== null || h.updated_at !== canonicalizeSyncTimestamp(wire.updated_at)
    || h.operation !== (prior ? 'update' : 'create')) invalid()
  // Desktop publishes concurrent settings or reorder edits before the
  // authenticated resolution. Keep just the sibling ids until that exact
  // decision arrives. No sibling can become a visible winner on its own.
  const sameOwner = prior && siblings && siblings.has(prior.header.event_id)
  if (sameOwner && event.version === 1 && h.revision === prior.header.revision) {
    if (siblings.size >= 64 || siblings.has(h.event_id) || h.generation !== prior.header.generation
      || h.metadata_event_id !== prior.header.metadata_event_id
      || canonical(h.parent_event_ids) !== canonical(prior.header.parent_event_ids)
      || canonical(event.stage_heads) !== canonical(prior.stage_heads)) invalid()
    siblings.add(h.event_id)
    return
  }
  const joined = siblings && siblings.size > 1
  if (joined && (!sameOwner || canonical(event.stage_heads) !== canonical(prior.stage_heads))) invalid()
  if (event.version !== (joined ? 2 : 1)
    || h.revision !== (prior?.header.revision ?? 0) + 1
    || h.generation !== (prior?.header.generation ?? 0) + 1
    || canonical(h.parent_event_ids) !== canonical(joined ? [...siblings].sort() : prior ? [prior.header.event_id] : [])) invalid()
  siblings?.clear()
  if (event.version === 1 && prior && (h.entity_type === 'stage' || prior.stage_ids?.length === event.stage_ids?.length))
    siblings?.add(h.event_id)
  if (h.entity_type === 'stage') {
    if (!event.stage || (view.order && view.order.stage_ids?.length !== view.stages.length)) invalid()
    if (prior) view.stages[index] = event
    else view.stages.push(event)
  } else {
    const ids = view.stages.map(stage => stage.header.entity_id)
    // Desktop publishes the initial empty order even for an unstaged project.
    // The codec has already required exact stage_heads and authenticated the parent.
    if (!ids.length) {
      if (view.order || event.stage_ids?.length !== 0) invalid()
      view.order = event
      return
    }
    if (!view.order || view.order.stage_ids?.length === ids.length) {
      // Desktop captures all initial stages before publishing one complete order.
      if (!view.order && view.stages.some(stage => stage.header.device_id !== h.device_id)) invalid()
      if (!event.stage_ids || event.stage_ids.length !== ids.length
        || view.stages.some(stage => canonical(event.stage_heads?.[stage.header.entity_id]) !== canonical([stage.header.event_id]))) invalid()
      view.stages = orderedStages(view, event.stage_ids)
      view.order = event
      return
    }
    if ((view.order?.stage_ids?.length ?? 0) + 1 !== ids.length
      || view.stages.at(-1)!.header.device_id !== h.device_id || canonical(ids) !== canonical(event.stage_ids)
      || view.stages.some(stage => canonical(event.stage_heads?.[stage.header.entity_id]) !== canonical([stage.header.event_id]))) invalid()
    view.order = event
  }
}

export async function sealWebStage(amk: AccountMasterKey, deviceId: string, parent: MetadataHeader,
  metadata: ProjectMetadata, structure: WebStructure | undefined, edit: StageEdit) {
  const prior = structure?.stages.find(stage => stage.header.entity_id === edit.stageId)
  if (edit.create === !!prior || !edit.name.trim() || edit.projectId !== parent.project_id
    || edit.goal !== null && edit.goal <= 0) invalid()
  const items: V3MetadataPushItem[] = []
  const first = !structure || !metadata.stages_enabled
  if (first && structure && (structure.stages.length || !structure.order || !edit.create)) invalid()
  const base = { account_id: parent.account_id, project_id: parent.project_id, bootstrap_id: parent.bootstrap_id,
    updated_at: edit.updatedAt, device_id: deviceId }
  const metadataId = first ? crypto.randomUUID() : parent.event_id
  function descriptor(h: MetadataHeader | StructuralHeader): V3MetadataPushItem['event'] {
    return { event_id: h.event_id, entity_type: 'entity_type' in h ? h.entity_type : 'project_metadata',
      project_id: h.project_id, entity_id: h.entity_id, operation: 'upsert', updated_at: h.updated_at,
      revision: h.revision, deleted_at: null }
  }
  async function add(event: StructuralEvent) {
    items.push({ event: descriptor(event.header), object: await sealStructuralEvent(amk, event) })
  }
  function header(kind: StructuralHeader['entity_type'], id: string, eventId: string, old?: StructuralHeader): StructuralHeader {
    return { ...base, entity_type: kind, entity_id: id, event_id: eventId, metadata_event_id: metadataId,
      parent_event_ids: old ? [old.event_id] : [], revision: (old?.revision ?? 0) + 1,
      generation: (old?.generation ?? 0) + 1, operation: old ? 'update' : 'create' }
  }
  if (first) {
    const updated: MetadataHeader = { ...base, entity_id: edit.projectId, event_id: metadataId,
      operation: 'update', parent_event_ids: [parent.event_id], revision: parent.revision + 1, generation: parent.generation + 1 }
    items.push({ event: descriptor(updated), object: await sealProjectMetadataEvent(amk,
      { version: Object.hasOwn(metadata, 'cover_reference') ? 2 : 1, header: updated, metadata: { ...metadata, stages_enabled: true }, deleted_at: null }) })
  }
  const stage = { ...(prior?.stage ?? { unit: metadata.unit, status: 'активен', work_method: 'app',
    auto_freeze: false, streak_enabled: true, created_at: edit.updatedAt, completed_at: null }),
    ...edit.options, ...(edit.complete ? { status: 'завершен', completed_at: edit.updatedAt } : {}), name: edit.name.trim(), deadline: edit.deadline, personal_goal: edit.personalGoal, goal: edit.goal, infinite: edit.goal === null }
  await add({ version: 1, header: header('stage', edit.stageId, edit.eventId, prior?.header),
    stage, stage_ids: null, stage_heads: null, deleted_at: null })
  if (edit.create) {
    const stages = structure?.stages ?? []
    const heads = Object.fromEntries(stages.map(value => [value.header.entity_id, [value.header.event_id]]))
    await add({ version: 1, header: header('stage_order', 'stage_order', edit.orderEventId, structure?.order?.header),
      stage: null, stage_ids: [...stages.map(value => value.header.entity_id), edit.stageId],
      stage_heads: { ...heads, [edit.stageId]: [edit.eventId] }, deleted_at: null })
  }
  return { items, metadataId, orderParent: first ? structure?.order?.header.event_id : undefined, parentId: first ? parent.event_id : (edit.create ? structure.order : prior)?.header.event_id ?? invalid() }
}

function orderedStages(view: WebStructure, ids: string[]) {
  const stages = new Map(view.stages.map(stage => [stage.header.entity_id, stage]))
  if (!ids.length || ids.length !== stages.size || new Set(ids).size !== ids.length) invalid()
  return ids.map(id => stages.get(id) ?? invalid())
}

export async function sealWebOrder(amk: AccountMasterKey, deviceId: string, parent: MetadataHeader,
  view: WebStructure, ids: string[]): Promise<V3MetadataPushItem> {
  const old = view.order?.header
  if (!old || old.project_id !== parent.project_id || old.bootstrap_id !== parent.bootstrap_id) invalid()
  const stages = orderedStages(view, ids)
  const header: StructuralHeader = { ...old, device_id: deviceId, event_id: crypto.randomUUID(),
    updated_at: canonicalizeSyncTimestamp(new Date().toISOString()), metadata_event_id: parent.event_id,
    parent_event_ids: [old.event_id], revision: old.revision + 1, generation: old.generation + 1, operation: 'update' }
  const object = await sealStructuralEvent(amk, { version: 1, header, stage: null, stage_ids: ids,
    stage_heads: Object.fromEntries(stages.map(stage => [stage.header.entity_id, [stage.header.event_id]])), deleted_at: null })
  const { event_id, entity_type, project_id, entity_id, updated_at, revision } = header
  return { object, event: { event_id, entity_type, project_id, entity_id, updated_at, revision, operation: 'upsert', deleted_at: null } }
}
