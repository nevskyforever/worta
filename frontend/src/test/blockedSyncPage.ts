import { invoke } from '@tauri-apps/api/core'
import { expect, vi } from 'vitest'

import type { DocumentSyncRuntime } from '@/cloud/documentSyncRuntime'
import type { MapSyncRuntime } from '@/cloud/mapSyncRuntime'
import type { ProgressSyncRuntime } from '@/cloud/progressSyncRuntime'
import type { DocumentEvent } from '@/cloud/documentCodec'
import type { MapEvent } from '@/cloud/mapCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { asAccountMasterKey, encryptObjectBytes } from '@/crypto'

/** A corrupt owner's event must not prevent the next owner from being applied. */
export async function expectBlockedPageRecovery(
  runtime: DocumentSyncRuntime | MapSyncRuntime | ProgressSyncRuntime,
  entityType: 'document' | 'map' | 'progress',
  header: (DocumentEvent | MapEvent | ProgressEvent)['header'],
  frame: Uint8Array,
) {
  const sealed = await encryptObjectBytes(asAccountMasterKey(new Uint8Array(32)), {
    userId: header.account_id, projectId: header.project_id, entityId: header.entity_id, entityType,
  }, frame)
  const next = {
    project_id: header.project_id, entity_id: header.entity_id, event_id: header.event_id,
    source_device_id: header.device_id, revision: header.revision, updated_at: header.updated_at,
    server_sequence: 10, nonce: [...sealed.nonce], ciphertext: [...sealed.ciphertext],
  }
  const bad = {
    ...next, project_id: 'P2', event_id: crypto.randomUUID(), server_sequence: 9,
    nonce: Array(24).fill(0), ciphertext: Array(32).fill(0),
  }
  vi.mocked(invoke).mockImplementation(async (_command, args) => {
    const { request } = args as { request: { action: string; after: number } }
    if (request.action === 'received') return request.after === 0 ? [bad] : [next]
    if (request.action === 'apply') return 'applied'
  })

  const result = await runtime.readOnce('a', header.device_id, 1, 2)
  expect(result).toEqual({ blocked: ['decrypt_failed'], hasRemainingWork: true, listed: 2, applied: 1, conflicts: 0 })
  const command = `${entityType}_sync_command`
  expect(vi.mocked(invoke).mock.calls).toEqual([
    [command, expect.objectContaining({ request: { action: 'received', after: 0, limit: 1 } })],
    [command, expect.objectContaining({ request: {
      action: 'block', event_id: bad.event_id, nonce: bad.nonce, ciphertext: bad.ciphertext, code: 'decrypt_failed',
    } })],
    [command, expect.objectContaining({ request: { action: 'received', after: 9, limit: 1 } })],
    [command, expect.objectContaining({ request: {
      action: 'apply', frame: [...frame], nonce: next.nonce, ciphertext: next.ciphertext,
    } })],
  ])
}
