import type { V3Descriptor } from '@/api/encryptedSyncV3'
import type { ReplayAnchor } from './replayRecords'
import { validateBrowserRetainedHistory, type BrowserInboxRecord, type BrowserSyncScope } from './syncDurability'

/** The original Web creator uploaded exactly one event before completing bootstrap. */
export function isOwnMetadataBootstrap(scope: BrowserSyncScope, anchor: ReplayAnchor, event: V3Descriptor): boolean {
  const project = anchor.registry.projects.find(value => value.project_id === event.project_id)
  return event.device_id === scope.deviceId && event.entity_type === 'project_metadata'
    && event.entity_id === event.project_id && event.operation === 'upsert' && event.revision === 1
    && event.deleted_at === null && project?.origin_device_id === scope.deviceId
    && project.state === 'active' && project.initial_event_count === 1
    && project.initial_max_server_sequence === event.server_sequence
}

export function retainedOwnMetadata(scope: BrowserSyncScope, row: Pick<BrowserInboxRecord, 'wire_item' | 'event_id'>,
  out: readonly unknown[], receipts: readonly unknown[]) {
  const reference = JSON.parse(row.wire_item).event as V3Descriptor
  const matches = (value: unknown) => (value as { event_id: string }).event_id === row.event_id
  const evidence = validateBrowserRetainedHistory(scope, reference, out.find(matches), receipts.find(matches), row)
  if (evidence.outbox?.protocol_version === 3 && evidence.receipt?.record_version === 1
    && evidence.inbox?.protocol_version === 3) {
    return { ...evidence, outbox: evidence.outbox, receipt: evidence.receipt, inbox: evidence.inbox }
  }
  return null
}
