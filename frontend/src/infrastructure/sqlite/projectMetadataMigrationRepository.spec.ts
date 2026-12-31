import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }))
import { invoke } from '@tauri-apps/api/core'
import { SQLiteProjectMetadataMigrationRepository } from './projectMetadataMigrationRepository'
const scope = { account_id: 'local', canonical_user_id: 'user', device_id: 'device' }
describe('metadata native authority adapter', () => {
  beforeEach(() => vi.clearAllMocks())
  it('binds replay completion to the current account and scanned cursor', async () => {
    const native = new SQLiteProjectMetadataMigrationRepository()
    vi.mocked(invoke).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await native.replayPending(scope, [], null)).toBe(true)
    expect(await native.replayPending(scope, [], 20)).toBe(false)
    expect(invoke).toHaveBeenNthCalledWith(1, 'sync_compatibility_replay', { scope, blocked: [], completed: null })
    expect(invoke).toHaveBeenNthCalledWith(2, 'sync_compatibility_replay', { scope, blocked: [], completed: 20 })
  })
  it('resumes the scoped selection and commits the exact withheld positions outside the encrypted events', async () => {
    const native = new SQLiteProjectMetadataMigrationRepository()
    const blocked = ['activity', 'note'] as const
    vi.mocked(invoke).mockResolvedValueOnce(7)
    const since = await native.resumeSelection(scope, blocked)
    expect(invoke).toHaveBeenCalledExactlyOnceWith('sync_compatibility_resume', { scope, blocked })
    await native.commitV3Page(scope, since, {
      protocol_version: 3, encrypted_sync_version: 3, next_cursor: 10, has_more: true,
      compatibility: { profile: 1, blocked: [...blocked], deferred: [8, 10], producers: ['6.2.0'] },
      items: [{ event: { event_id: 'event', device_id: 'peer', server_sequence: 9, canonical_user_id: 'user',
        scope: 'account', entity_id: 'folder', entity_type: 'folder', operation: 'upsert', revision: 1,
        updated_at: '2026-10-02T00:00:00Z', deleted_at: null },
        object: { crypto_version: 2, aad_version: 2, nonce: new Uint8Array([1]), ciphertext: new Uint8Array([2]) } }],
    })
    expect(invoke).toHaveBeenLastCalledWith('commit_selective_sync_inbound_page', {
      blocked, deferred: [8, 10], command: { ...scope, expected_cursor: 7, next_cursor: 10, has_more: true,
        items: [{ event_id: 'event', server_sequence: 9, source_device_id: 'peer', canonical_user_id: 'user',
          scope: 'account', entity_id: 'folder', entity_type: 'folder', operation: 'upsert', revision: 1,
          updated_at: '2026-10-02T00:00:00.000000Z', deleted_at: null,
          envelope: { crypto_version: 2, aad_version: 2, nonce: 'AQ', ciphertext: 'Ag' } }] },
    })
  })

  it('keeps wholly deferred pages in the selective scan and returns to regular commits when unblocked', async () => {
    const native = new SQLiteProjectMetadataMigrationRepository()
    const page = { protocol_version: 3, encrypted_sync_version: 3, next_cursor: 6, has_more: false } as const
    await native.commitV3Page(scope, 4, { ...page, items: [], compatibility: { profile: 1, blocked: ['map'], producers: [], deferred: [5, 6] } })
    expect(invoke).toHaveBeenLastCalledWith('commit_selective_sync_inbound_page', {
      blocked: ['map'], deferred: [5, 6], command: { ...scope, expected_cursor: 4, next_cursor: 6, has_more: false, items: [] },
    })
    await native.resumeSelection(scope, [])
    expect(invoke).toHaveBeenLastCalledWith('sync_compatibility_resume', { scope, blocked: [] })
    await native.commitV3Page(scope, 6, { ...page, items: [], compatibility: { profile: 1, blocked: [], producers: [], deferred: [] } })
    expect(invoke).toHaveBeenLastCalledWith('commit_v3_sync_inbound_page', {
      command: { ...scope, expected_cursor: 6, next_cursor: 6, has_more: false, items: [] },
    })
  })

  it('canonicalizes server UTC descriptors without changing opaque encrypted bytes', async () => {
    await new SQLiteProjectMetadataMigrationRepository().commitV3Page(scope, 0, {
      protocol_version: 3, encrypted_sync_version: 3, next_cursor: 1, has_more: false,
      items: [{ event: { event_id: 'event', device_id: 'peer', server_sequence: 1, project_id: 'project', entity_id: 'project',
        entity_type: 'project_metadata', operation: 'upsert', revision: 2, updated_at: '2026-09-29T00:00:00Z', deleted_at: null },
        object: { crypto_version: 1, aad_version: 1, nonce: new Uint8Array([1]), ciphertext: new Uint8Array([2]) } }],
    })
    expect(invoke).toHaveBeenCalledWith('commit_v3_sync_inbound_page', { command: { ...scope,
      expected_cursor: 0, next_cursor: 1, has_more: false, items: [{ event_id: 'event', server_sequence: 1, source_device_id: 'peer',
        project_id: 'project', entity_id: 'project', entity_type: 'project_metadata', operation: 'upsert', revision: 2,
        updated_at: '2026-09-29T00:00:00.000000Z', deleted_at: null,
        envelope: { crypto_version: 1, aad_version: 1, nonce: 'AQ', ciphertext: 'Ag' } }] } })
  })
  it('persists import cursors and verified pages through account-scoped native commands', async () => {
    const native = new SQLiteProjectMetadataMigrationRepository()
    await native.readImport(scope, 'project', 'bootstrap')
    const page = { expected_cursor: 16, next_cursor: 17, has_more: true, page_events: 1, page_identity: 'a'.repeat(64), events: [] }
    await native.commitImportPage(scope, 'project', 'bootstrap', page)
    expect(invoke).toHaveBeenCalledWith('read_project_metadata_import', { scope, projectId: 'project', bootstrapId: 'bootstrap' })
    expect(invoke).toHaveBeenCalledWith('commit_project_metadata_import_page', { scope, projectId: 'project', bootstrapId: 'bootstrap', page })
  })

})

it('preserves account descriptors without synthesizing project identity',async()=>{
  await new SQLiteProjectMetadataMigrationRepository().commitV3Page(scope,0,{protocol_version:3,encrypted_sync_version:3,next_cursor:1,has_more:false,items:[{event:{event_id:'event',device_id:'peer',server_sequence:1,canonical_user_id:'user',scope:'account',entity_id:'folder',entity_type:'folder',operation:'upsert',revision:1,updated_at:'2026-10-02T00:00:00Z',deleted_at:null},object:{crypto_version:2,aad_version:2,nonce:new Uint8Array(24),ciphertext:new Uint8Array(16)}}]})
  const call=vi.mocked(invoke).mock.calls.at(-1)![1] as {command:{items:Array<Record<string,unknown>>}}
  expect(call.command.items[0]).not.toHaveProperty('project_id')
  expect(call.command.items[0]).toMatchObject({scope:'account',canonical_user_id:'user',entity_type:'folder',envelope:{crypto_version:2,aad_version:2}})
})
