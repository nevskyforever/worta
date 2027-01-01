import { writingDate } from './writingDay'
import { prepareProgressAppend, prepareProgressTombstone } from '@/cloud/progressAuthor'
import { frameProgressEvent, type ProgressEvent, type ProgressFact } from '@/cloud/progressCodec'
import { transitionProgress } from '@/cloud/progressTransition'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { normalizeProgressTotal } from '@/core/progress/calculations'
import { convertUnits } from '@/core/projects/calculations'
import { countTextSymbols } from '@/utils/countTextSymbols'
import { UNIT_FACTORS } from '@/core/projects/units'
import { encryptObjectBytes, type AccountMasterKey } from '@/crypto'
import type { V3MetadataPushItem } from '@/api/encryptedSyncV3'
import type { BrowserCloudProjectRead } from './cloudRead'

export type ProgressAction = { total: number; document?: boolean; edited_symbols?: number } | { remove: string }

export function symbolTotal(total: number, unit: ProgressFact['unit']) {
  const symbols = normalizeProgressTotal(total, unit) * UNIT_FACTORS[unit]
  if (!Number.isSafeInteger(Math.round(symbols * 1_000_000))) throw new RangeError('progress_precision_unsupported')
  return symbols.toFixed(6)
}

function invalid(): never { throw new Error('unsupported_progress_history') }

/** Only use a fresh, authenticated projection. Stage creation uses the IDs of
 * the structural prefix that is committed together with its initial balance. */
export function workspaceProgress(read: Pick<BrowserCloudProjectRead, 'projectId' | 'metadata' | 'planHead' | 'structure'
  | 'progress' | 'progressHeads' | 'nativeBootstrap' | 'materials'>, deviceId: string, stageId: string | null,
  action: ProgressAction, eventId: string, balance?: { metadataId: string; stageEventId?: string }, start?: string) {
  const metadata = read.planHead?.header ?? invalid()
  const stage = read.structure?.stages.find(row => row.header.entity_id === stageId)
  const settings = stageId === null || balance && !stage ? read.metadata : stage?.stage
  const chain = read.progress?.find(row => row.stage_id === stageId)
  const parent = read.progressHeads?.find(row => row.header.stage_id === stageId)
  if (!settings || !Object.hasOwn(UNIT_FACTORS, settings.unit) || chain?.migration || chain?.conflicted
    || chain?.event_id !== parent?.header.event_id || (!chain && read.nativeBootstrap && !balance)
    || stageId === null && read.structure?.stages.length
    || !['active', 'активен'].includes(read.metadata.status) || !['active', 'активен'].includes(settings.status)) invalid()
  const unit = settings.unit as ProgressFact['unit']
  const now = new Date()
  const context = { deviceId, eventId, now: canonicalizeSyncTimestamp(now.toISOString()),
    metadataEventId: balance?.metadataId ?? metadata.event_id,
    stageEventIds: stageId === null ? [] : [balance?.stageEventId ?? stage?.header.event_id ?? invalid()] }
  if ('remove' in action) {
    if (!chain || !parent || balance) invalid()
    const index = chain.entries.findIndex(entry => entry.entry_id === action.remove)
    if (index < 0) invalid()
    return prepareProgressTombstone({ ...context, chain, parent }, action.remove, chain.entries.slice(index + 1).map(() => crypto.randomUUID()))
  }
  if (!balance && !['manual', 'по дням'].includes(settings.work_method) && !(action.document && settings.work_method === 'app')) invalid()
  if (action.document) {
    const doc = read.materials?.documents.find(value => value.stage_id === stageId)
    const symbols = countTextSymbols(doc?.content_json)
    // A confirmed empty manuscript may reduce an existing total to zero.
    if (!doc || doc.content_json.type !== 'doc' || action.total !== (unit === 'author_list'
      ? symbols / UNIT_FACTORS.author_list : convertUnits(symbols, 'symbols', unit))) invalid()
  }
  const total = symbolTotal(action.total, unit)
  if (action.edited_symbols !== undefined && (balance || !action.document &&
    total !== (chain?.entries.at(-1)?.new_total ?? chain?.base_total ?? '0.000000'))) invalid()
  const writingDay = writingDate(now, start)
  if (!balance && parent && chain) return prepareProgressAppend({ ...context, parent, chain },
    { entryId: crypto.randomUUID(), unit, totalSymbols: total, writingDay, editedSymbols: action.edited_symbols })
  if (chain?.entries.length || (!balance && Number(total) === 0 && action.edited_symbols === undefined)) invalid()
  const revision = (parent?.header.revision ?? 0) + 1
  const event: ProgressEvent = {
    version: 1, header: { account_id: metadata.account_id, device_id: deviceId, bootstrap_id: metadata.bootstrap_id,
      project_id: read.projectId, stage_id: stageId, entity_id: stageId === null ? 'project' : 'stage:' + stageId,
      event_id: eventId, revision, generation: revision, updated_at: context.now,
      metadata_event_id: context.metadataEventId, stage_event_ids: context.stageEventIds,
      parents: parent ? [parent.header.event_id] : [], operation: parent ? 'adopt_local' : 'genesis' },
    selected_event_id: null, target_entry_id: null, rebased_from: [],
    base_total: balance ? total : '0.000000', migration: { entry_count: balance ? 0 : 1, final_total: total },
    entries: balance ? [] : [{ entry_id: crypto.randomUUID(), new_total: total, delta: total, unit,
      ...(action.edited_symbols === undefined ? {} : { edited_symbols: action.edited_symbols }),
      writing_day: writingDay, occurred_at: context.now, writing_time: null }],
  }
  transitionProgress(event, chain)
  return event
}

export async function sealWorkspaceProgress(amk: AccountMasterKey, progress: ProgressEvent): Promise<V3MetadataPushItem> {
  const h = progress.header
  const frame = await frameProgressEvent(progress)
  try {
    const object = await encryptObjectBytes(amk, { userId: h.account_id, projectId: h.project_id,
      entityType: 'progress', entityId: h.entity_id }, frame)
    return { object, event: { entity_type: 'progress', entity_id: h.entity_id, project_id: h.project_id,
      event_id: h.event_id, operation: 'event', revision: h.revision, updated_at: h.updated_at, deleted_at: null } }
  } finally { frame.fill(0) }
}
