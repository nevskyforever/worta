import { canonical } from '@/cloud/projectMetadataCodec'
import { BrowserPersistenceError } from './persistence'
import type { BrowserPrefixInventory } from './provenPrefixRecords'
import { validateBrowserRetainedHistory, type BrowserSyncScope } from './syncDurability'

/** These digests live inside the authenticated projection. Reopening must
 * reproduce them from the exact retained upload, receipt and server echo. */
export async function materialPublication(scope: BrowserSyncScope, inventory: Pick<BrowserPrefixInventory, 'out' | 'receipts' | 'rows'>, wire: string) {
  const descriptor = JSON.parse(wire).event
  if (descriptor.device_id !== scope.deviceId) return {}
  const matches = (value: unknown) => (value as { event_id: string }).event_id === descriptor.event_id
  const proof = validateBrowserRetainedHistory(scope, descriptor, inventory.out.find(matches),
    inventory.receipts.find(matches), inventory.rows.find(matches))
  if (!proof.outbox || !proof.receipt || proof.receipt.record_version !== 1 || proof.inbox?.wire_item !== wire)
    throw new BrowserPersistenceError('conflicting_record')
  const bytes = new TextEncoder().encode(canonical({ out: proof.outbox, receipt: proof.receipt, wire }))
  try {
    return { publication: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))) }
  } finally { bytes.fill(0) }
}
