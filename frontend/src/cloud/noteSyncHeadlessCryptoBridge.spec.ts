// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { decodeBase64Url } from '@/api/base64url'
import { exchange, execute, type OpenRequest, type SealRequest } from './noteSyncHeadlessCryptoBridge.testFixture'

function defaultRequest(): SealRequest {
  const timestamp = '2026-09-23T00:00:00.000000Z'
  return {
    action: 'seal',
    canonical_user_id: '123e4567-e89b-42d3-a456-426614174099',
    device_id: '123e4567-e89b-42d3-a456-426614174001',
    event: {
      event_id: '123e4567-e89b-42d3-a456-426614174010',
      project_id: 'project-1',
      entity_id: 'note-1',
      entity_type: 'note',
      operation: 'upsert',
      revision: 1,
      updated_at: timestamp,
      deleted_at: null,
    },
    note: {
      id: 'note-1', project_id: 'project-1', stage_id: null, source_type: 'project',
      source_map_id: null, source_node_id: null, content_format: 'html', title: 'headless title',
      content: '<p>headless private body</p>', checklist: [], color: 'default', pinned: false,
      archived: false, sort_order: 0, tags: [], created_at: timestamp, updated_at: timestamp, metadata: {},
    },
  }
}

describe('C15 test-only headless crypto bridge', () => {
  it('seals an ordinary causal update with the supplied parent', async () => {
    const request = defaultRequest()
    request.event.event_id = '123e4567-e89b-42d3-a456-426614174011'
    request.event.revision = 2
    request.parent_event_id = '123e4567-e89b-42d3-a456-426614174010'
    const sealed = await execute(request)
    const opened = await execute({
      action: 'open', canonical_user_id: request.canonical_user_id,
      amk: sealed.amk as number[], item: {
        event: { ...request.event, device_id: request.device_id, server_sequence: 1 },
        object: (sealed.push as { items: Array<{ object: OpenRequest['item']['object'] }> }).items[0]!.object,
      },
    })
    const decoded = opened.decoded as { mutation: string; header: { parent_event_id: string } }
    expect(decoded.mutation).toBe('update')
    expect(decoded.header.parent_event_id).toBe(request.parent_event_id)
  })

  it('uses production sealing/opening code and emits only an explicit temporary response', async () => {
    const requestPath = process.env.NFPROGRESS_C15_CRYPTO_BRIDGE_REQUEST
    const responsePath = process.env.NFPROGRESS_C15_CRYPTO_BRIDGE_RESPONSE
    if (requestPath === undefined && responsePath === undefined) {
      const sealed = await execute(defaultRequest())
      const push = sealed.push as { items: Array<{ object: { ciphertext: string } }> }
      expect(decodeBase64Url(push.items[0]!.object.ciphertext).byteLength).toBeGreaterThan(16)
      return
    }
    if (requestPath === undefined || responsePath === undefined) throw new Error('Incomplete crypto bridge environment.')
    expect(await exchange(requestPath, responsePath)).toBeDefined()
  })
})
