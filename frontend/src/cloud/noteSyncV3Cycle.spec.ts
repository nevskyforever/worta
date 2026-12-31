import { afterEach, describe, expect, it, vi } from 'vitest'
import { encryptedSyncV2Api } from '@/api/encryptedSyncV2'
import { ApiError } from '@/api/client'
import { NormalUserAuthRuntime } from '@/auth/userAuth'
import { diagnostics } from '@/diagnostics/service'
import { NoteSyncV3Cycle, type SyncWorkReader } from './noteSyncV3Cycle'

const USER = '123e4567-e89b-42d3-a456-426614174099'
const DEVICE = '123e4567-e89b-42d3-a456-426614174003'
const PAGE = { committed_cursor: 1, new_events: 1, replayed_events: 0, has_more: false }

async function setup(structuralEnabled = false, accountEnabled = false, contentEnabled = false, mapEnabled = false, documentEnabled = false, actionsEnabled = false, contentWriters = false, work?: SyncWorkReader) {
  const auth = new NormalUserAuthRuntime({
    login: vi.fn().mockResolvedValue({ access_token: 'token', refresh_token: 'refresh', access_expires_in: 60 }),
    refresh: vi.fn(), logout: vi.fn(), me: vi.fn().mockResolvedValue({ id: USER, username: 'u',
      email: 'u@example.test', email_verified: true, role: 'user', status: 'active', created_at: 'now' }),
  })
  await auth.login('u', 'p')
  const context = auth.requireContext()
  let writerMode = 3
  const calls: string[] = []
  const capabilities = vi.spyOn(encryptedSyncV2Api, 'capabilities').mockImplementation(async () => ({
    supported_transport_version: 2, writer_transport_version: writerMode, cutover_epoch: 1,
  }) as never)
  const bindings = { ensureForCurrentUser: vi.fn(async () => ({ context })) }
  const identity = { read: vi.fn(async () => ({ local_account_id: 'local', device_id: DEVICE })) }
  const keys = { leaseForAccount: vi.fn(() => ({ canonicalUserId: USER, authEpoch: context.authEpoch,
    isCurrent: () => true })) }
  const device = { registerOnce: vi.fn(async () => { calls.push('register') }) }
  const intents = { list: vi.fn(async () => { calls.push('seal_notes'); return [] }),
    recordSealFailure: vi.fn(), commitSealedEvent: vi.fn() }
  const note = { uploadOnce: vi.fn(async () => { calls.push('upload_notes'); return { uploaded: 1 } }) }
  const resolution = { uploadOnce: vi.fn(async () => { calls.push('upload_resolutions'); return { uploaded: 1 } }) }
  const noteApply = { runMixedInboxOnce: vi.fn(async () => { calls.push('apply_notes'); return {
    blocked: [], errors: [], hasRemainingWork: false,
  } }) }
  const idleDecision = () => vi.fn().mockResolvedValue({queued:0,pending:false})
  const metadata = {
    reconcileMetadata: idleDecision(),
    sealOnce: vi.fn(async () => { calls.push('seal_metadata'); return 1 }),
    uploadOnce: vi.fn(async () => { calls.push('upload_metadata'); return 1 }),
    pullOnce: vi.fn(async () => { calls.push('pull'); return PAGE }),
    applyOnce: vi.fn(async () => { calls.push('apply_metadata'); return { applied: 1, conflicts: 0,
      orphans: 0, blocked: [], listed: 1 } }),
    ackOnce: vi.fn(async () => { calls.push('ack'); return { status: 'advanced', cursor: 1 } }),
  }
  const structural = {
    reconcileStructure: idleDecision(),
    sealOnce: vi.fn(async () => { calls.push('seal_structure'); return 0 }),
    uploadOnce: vi.fn(async () => { calls.push('upload_structure'); return 0 }),
    applyOnce: vi.fn(async () => { calls.push('apply_structure'); return { applied: 0, conflicts: 0, orphans: 0, blocked: [], listed: 0 } }),
  }
  const account = { reconcileCatalog: idleDecision(), sealCatalog: vi.fn().mockResolvedValue(0), readOnce: vi.fn(async () => { calls.push('apply_account'); return { blocked: ['account_entity_codec_not_activated'], listed: 1, hasRemainingWork: false } }) }
  const content = { sealNotes: vi.fn().mockResolvedValue(0), readOnce: vi.fn(async () => { calls.push('apply_content'); return { blocked: ['orphan'], listed: 1, hasRemainingWork: true } }) }
  const maps = {
    reconcileMaps: idleDecision(),
    declareSupport: vi.fn(async () => { calls.push('declare_maps') }),
    sealMaps: vi.fn(async () => { calls.push('seal_maps'); return 0 }),
    uploadMaps: vi.fn(async () => { calls.push('upload_maps'); return 0 }),
    readOnce: vi.fn(async () => { calls.push('apply_maps'); return { blocked: [], listed: 1,
      applied: 1, conflicts: 0, hasRemainingWork: false } }),
  }
  const documents={reconcileDocuments:idleDecision(),declareSupport:vi.fn(async()=>{calls.push('declare_documents')}),sealDocuments:vi.fn(async()=>{calls.push('seal_documents');return 0}),uploadDocuments:vi.fn(async()=>{calls.push('upload_documents');return 0}),readOnce:vi.fn(async()=>{calls.push('apply_documents');return {listed:1,applied:0,conflicts:0,blocked:['document_unsupported_extension'],hasRemainingWork:true}})}
  const progress={reconcileProgress:idleDecision(),declareSupport:vi.fn(),beginProgress:vi.fn(),sealProgress:vi.fn().mockResolvedValue(0),uploadProgress:vi.fn().mockResolvedValue(0),readOnce:vi.fn(async()=>{calls.push('apply_progress');return {listed:2,applied:1,conflicts:0,blocked:['progress_parent_unknown'],hasRemainingWork:true}})}
  const game={tryDeclareGameSupport:vi.fn().mockResolvedValue(true),reconcileGame:idleDecision(),beginGame:vi.fn(),sealGame:vi.fn().mockResolvedValue(0),uploadGame:vi.fn().mockResolvedValue(0),readGameOnce:vi.fn(async()=>{calls.push('apply_game');return {listed:2,applied:1,conflicts:0,blocked:['game_source_dependency_unknown'],hasRemainingWork:true}})}
  const cycle = new NoteSyncV3Cycle(auth, bindings as never, identity as never, keys as never,
    device as never, intents as never, note as never, resolution as never, noteApply as never, metadata as never, structuralEnabled ? structural as never : undefined, accountEnabled ? (contentWriters ? account : { readOnce: account.readOnce }) as never : undefined, contentEnabled ? (contentWriters ? content : { readOnce: content.readOnce }) as never : undefined, mapEnabled ? maps as never : undefined, documentEnabled ? documents as never : undefined, actionsEnabled ? progress as never : undefined, actionsEnabled ? game as never : undefined, work)
  return { progress, game, documents, account, content, structural, maps, cycle, calls, capabilities, intents, note, resolution, metadata,
    mode: (value: number) => { writerMode = value } }
}

afterEach(() => vi.restoreAllMocks())

describe('mode-3 Note and metadata cycle', () => {
  it('replays a newly supported group before sealing, uploading or automatically merging any local branch', async () => {
    const h = await setup()
    const replayPending = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    Object.assign(h.metadata, { compatibility: vi.fn().mockResolvedValue([]), replayPending })
    h.metadata.applyOnce.mockResolvedValueOnce({ applied: 1, conflicts: 1, orphans: 0, listed: 2, blocked: [] })
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result).toMatchObject({ replay: 'completed', errors: [], hasRemainingWork: true })
    expect(h.calls).not.toContain('seal_notes')
    expect(h.calls).not.toContain('upload_metadata')
    expect(h.calls).not.toContain('upload_resolutions')
    expect(replayPending.mock.calls).toEqual([['local', DEVICE, []], ['local', DEVICE, [], 1]])
    expect(replayPending.mock.invocationCallOrder[1]).toBeGreaterThan(h.metadata.applyOnce.mock.invocationCallOrder[0]!)
    expect(h.metadata.reconcileMetadata.mock.invocationCallOrder[0]).toBeGreaterThan(replayPending.mock.invocationCallOrder[1]!)
  })

  it('stops uploads and reconciliation when the profile changes after the preflight', async () => {
    const h = await setup()
    Object.assign(h.metadata, { compatibility: vi.fn().mockResolvedValue([]) })
    h.note.uploadOnce.mockRejectedValueOnce(new ApiError(409, 'sync_group_unsupported', 'blocked'))
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result.errors).toEqual([{stage:'upload_notes', code:'sync_group_unsupported'}])
    expect(h.resolution.uploadOnce).not.toHaveBeenCalled()
    expect(h.metadata.uploadOnce).not.toHaveBeenCalled()
    expect(h.metadata.ackOnce).not.toHaveBeenCalled()
  })

  it('distinguishes an unfinished inbox of content notes from a conflict on the final page', async () => {
    const h = await setup(false, false, true)
    for (const listed of [8, 2]) {
      h.content.readOnce.mockResolvedValueOnce({ listed, blocked: ['conflict'], hasRemainingWork: true })
      const result = await h.cycle.runOnce('local', DEVICE, { maxApplyPasses: 1 })
      expect(!!result.notePagesPending).toBe(listed === 8)
    }
  })

  it('leaves the replay barrier in place if more pages or unverified parents remain', async () => {
    const h = await setup(false, false, false, false, true)
    const replayPending = vi.fn().mockResolvedValue(true)
    Object.assign(h.metadata, { compatibility: vi.fn().mockResolvedValue([]), replayPending })
    h.metadata.pullOnce.mockResolvedValueOnce({ ...PAGE, has_more: true })
    for (const more of [true, false]) {
      const result = await h.cycle.runOnce('local', DEVICE, { maxPullPages: 1 })
      expect(result.pulled.at(-1)?.has_more).toBe(more)
      expect(result).toMatchObject({ replay: 'pending', hasRemainingWork: true, noteConflictPending: false })
    }
    expect(replayPending).toHaveBeenCalledTimes(2)
    expect(h.metadata.uploadOnce).not.toHaveBeenCalled()
    expect(h.documents.reconcileDocuments).not.toHaveBeenCalled()
    expect(h.metadata.ackOnce).not.toHaveBeenCalled()
  })

  it('keeps independent document sync and conflict resolution active across withheld map and activity pages', async () => {
    const scan = vi.fn().mockResolvedValueOnce([
      'project_metadata', 'stage', 'stage_order', 'note', 'map', 'document', 'progress', 'project_game',
    ]).mockResolvedValueOnce([
      'note', 'map', 'document', 'progress', 'project_game', 'deferred_upload', 'note_conflict', 'map_conflict',
      'document_conflict', 'progress_conflict', 'game_conflict', 'metadata_conflict', 'stage_conflict', 'catalog_conflict',
    ])
    const h = await setup(true, true, true, true, true, true, true, scan)
    const blocked = ['activity', 'map']
    const compatibility = vi.fn().mockResolvedValue(blocked)
    Object.assign(h.metadata, { compatibility })
    h.account.readOnce.mockResolvedValueOnce({ listed: 0, blocked: [], hasRemainingWork: false })
    h.content.readOnce.mockResolvedValueOnce({ listed: 1, blocked: [], hasRemainingWork: false })
    h.documents.readOnce.mockResolvedValueOnce({ listed: 1, applied: 1, conflicts: 0, blocked: [], hasRemainingWork: false })
    h.documents.reconcileDocuments.mockResolvedValueOnce({ queued: 1, pending: true })
    h.metadata.pullOnce.mockResolvedValueOnce({ ...PAGE, new_events: 0, committed_cursor: 4, has_more: true })
      .mockResolvedValueOnce({ ...PAGE, committed_cursor: 6 })
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result).toMatchObject({ restrictedGroups: blocked, blocked: ['sync_group_unsupported'], errors: [],
      noteConflictPending: false, deferredUpload: false, gameWork: false, queuedResolutions: 1, hasRemainingWork: true })
    expect(compatibility).toHaveBeenCalledExactlyOnceWith('local', DEVICE)
    expect(compatibility.mock.invocationCallOrder[0]).toBeLessThan(scan.mock.invocationCallOrder[0]!)
    expect(h.metadata.pullOnce.mock.calls).toEqual([['local', DEVICE, blocked], ['local', DEVICE, blocked]])
    expect(h.content.readOnce).toHaveBeenCalledOnce()
    for (const method of [h.documents.sealDocuments, h.documents.uploadDocuments, h.documents.readOnce,
      h.documents.reconcileDocuments, h.metadata.ackOnce]) expect(method).toHaveBeenCalledOnce()
    expect(h.documents.reconcileDocuments.mock.invocationCallOrder[0]).toBeGreaterThan(h.documents.readOnce.mock.invocationCallOrder[0]!)
    expect(h.documents.reconcileDocuments.mock.invocationCallOrder[0]).toBeLessThan(h.metadata.ackOnce.mock.invocationCallOrder[0]!)
    for (const method of [h.intents.list, h.content.sealNotes, h.note.uploadOnce, h.resolution.uploadOnce,
      h.metadata.sealOnce, h.metadata.uploadOnce, h.metadata.reconcileMetadata, h.account.sealCatalog, h.account.reconcileCatalog,
      h.structural.sealOnce, h.structural.uploadOnce, h.structural.reconcileStructure,
      h.maps.sealMaps, h.maps.uploadMaps, h.maps.readOnce, h.maps.reconcileMaps,
      h.progress.sealProgress, h.progress.uploadProgress, h.progress.readOnce, h.progress.reconcileProgress,
      h.game.sealGame, h.game.uploadGame, h.game.readGameOnce, h.game.reconcileGame]) expect(method).not.toHaveBeenCalled()
  })

  it('holds dependent activity decisions while documents are hidden and rechecks the profile on retry', async () => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
      'game_conflict', 'progress_conflict', 'map_conflict', 'note_conflict',
    ]).mockResolvedValueOnce([]).mockResolvedValueOnce(['game_conflict', 'progress_conflict'])
    const h = await setup(false, false, false, true, true, true, false, scan)
    const compatibility = vi.fn().mockResolvedValueOnce(['document']).mockResolvedValueOnce([])
    Object.assign(h.metadata, { compatibility })
    h.metadata.sealOnce.mockResolvedValue(0)
    h.maps.reconcileMaps.mockResolvedValueOnce({ queued: 1, pending: false })
    expect(await h.cycle.runOnce('local', DEVICE)).toMatchObject({
      noteConflictPending: true, queuedResolutions: 1, blocked: ['sync_group_unsupported'], errors: [],
    })
    expect(h.maps.reconcileMaps).toHaveBeenCalledOnce()
    expect(h.game.reconcileGame).not.toHaveBeenCalled()
    expect(h.progress.reconcileProgress).not.toHaveBeenCalled()
    expect((await h.cycle.runOnce('local', DEVICE)).blocked).toEqual([])
    expect(h.game.reconcileGame).toHaveBeenCalledOnce()
    expect(h.progress.reconcileProgress).toHaveBeenCalledOnce()
    expect(h.metadata.pullOnce.mock.calls).toEqual([['local', DEVICE, ['document']], ['local', DEVICE, []]])
  })

  it('stops before local publication, conflict decisions and ACK when the profile cannot be verified', async () => {
    const scan = vi.fn().mockResolvedValue(['map', 'map_conflict'])
    const h = await setup(false, false, false, true, false, false, false, scan)
    Object.assign(h.metadata, { compatibility: vi.fn().mockRejectedValue(new ApiError(409, 'sync_profile_changed', 'changed')) })
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result).toMatchObject({ errors: [{ stage: 'compatibility', code: 'sync_profile_changed' }], hasRemainingWork: true })
    for (const method of [scan, h.metadata.sealOnce, h.maps.uploadMaps, h.metadata.pullOnce, h.maps.reconcileMaps,
      h.metadata.ackOnce]) expect(method).not.toHaveBeenCalled()
  })

  it('checks the server and ACK on idle retries without running clean project queues', async () => {
    const scan = vi.fn().mockResolvedValue([])
    const h = await setup(true, true, true, true, true, true, true, scan)
    h.metadata.sealOnce.mockResolvedValueOnce(0)
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(h.metadata.uploadOnce).not.toHaveBeenCalled()
    const scope = { account_id: 'local', canonical_user_id: USER, device_id: DEVICE }
    expect(scan.mock.calls).toEqual([[scope, false], [scope, true]])
    expect(result).toMatchObject({ noteConflictPending: false, gameWork: false })
    expect(h.metadata.pullOnce).toHaveBeenCalledOnce()
    expect(h.metadata.ackOnce).toHaveBeenCalledOnce()
    expect(result.stages).toContain('pull_v3')
    expect(result.stages).toContain('ack_v3')
    expect(h.structural.applyOnce).toHaveBeenCalledOnce()
    expect(h.metadata.applyOnce).not.toHaveBeenCalled()
    expect(h.intents.list).not.toHaveBeenCalled()
    expect(h.note.uploadOnce).not.toHaveBeenCalled()
    expect(h.game.sealGame).not.toHaveBeenCalled()
    expect(h.content.readOnce).not.toHaveBeenCalled()
    expect(h.progress.uploadProgress).not.toHaveBeenCalled()
    expect(h.game.tryDeclareGameSupport).toHaveBeenCalledOnce()
    expect(h.progress.declareSupport).not.toHaveBeenCalled()
    expect(h.documents.declareSupport).not.toHaveBeenCalled()
    expect(h.game.reconcileGame).not.toHaveBeenCalled()
    expect(h.documents.readOnce).not.toHaveBeenCalled()
  })

  it('detects existing note and game conflicts in the same two queue scans on an empty pull', async () => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(['note_conflict', 'game_conflict'])
    const h = await setup(false, false, false, false, false, true, false, scan)
    h.metadata.sealOnce.mockResolvedValue(0)
    h.metadata.pullOnce.mockResolvedValue({ ...PAGE, new_events: 0 })
    expect(await h.cycle.runOnce('local', DEVICE)).toMatchObject({ noteConflictPending: true, gameWork: true })
    expect(scan).toHaveBeenCalledTimes(2)
    expect(h.game.reconcileGame).toHaveBeenCalledOnce()
  })

  it('uses independent queues before and after pull, including on the next retry', async () => {
    const scan = vi.fn().mockResolvedValueOnce(['map']).mockResolvedValueOnce(['document'])
      .mockResolvedValueOnce([]) // outbox after applying the first echo
      .mockResolvedValueOnce([]).mockResolvedValueOnce(['note']).mockResolvedValueOnce([])
    const h = await setup(true, true, true, true, true, true, true, scan)
    await h.cycle.runOnce('local', DEVICE)
    expect(h.metadata.uploadOnce).toHaveBeenCalledOnce()
    expect(h.maps.sealMaps).toHaveBeenCalledOnce()
    expect(h.maps.uploadMaps).toHaveBeenCalledOnce()
    expect(h.maps.readOnce).not.toHaveBeenCalled()
    expect(h.documents.uploadDocuments).not.toHaveBeenCalled()
    expect(h.documents.readOnce).toHaveBeenCalledOnce()
    expect(h.metadata.pullOnce.mock.invocationCallOrder[0]).toBeLessThan(scan.mock.invocationCallOrder[1]!)
    await h.cycle.runOnce('local', DEVICE)
    expect(h.maps.uploadMaps).toHaveBeenCalledOnce()
    expect(h.documents.readOnce).toHaveBeenCalledOnce()
    expect(h.content.readOnce).toHaveBeenCalledOnce()
    expect(scan.mock.calls.map(([, incoming]) => incoming)).toEqual([false, true, false, false, true, false])
  })

  it('detects a newer draft released by an echo even after a short upload page', async () => {
    const scan = vi.fn().mockResolvedValueOnce(['map']).mockResolvedValueOnce(['map']).mockResolvedValueOnce(['map'])
    const h = await setup(false, false, false, true, false, false, false, scan)
    h.metadata.sealOnce.mockResolvedValue(0)
    h.maps.uploadMaps.mockResolvedValueOnce(1)
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result).toMatchObject({ uploads: { upload_maps: 1 }, uploadPending: true, hasRemainingWork: true })
    expect(scan.mock.invocationCallOrder[2]).toBeGreaterThan(h.maps.readOnce.mock.invocationCallOrder[0]!)
    expect(h.metadata.ackOnce).toHaveBeenCalledOnce()
  })

  it('does not acknowledge an unreadable inbox as empty', async () => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('database'))
    const h = await setup(true, true, true, true, true, true, true, scan)
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result.errors[0]?.stage).toBe('scan_inbox')
    expect(result.hasRemainingWork).toBe(true)
    expect(h.metadata.ackOnce).not.toHaveBeenCalled()
  })

  it('retains a network failure separately from a capability blocker', async () => {
    const h = await setup()
    h.capabilities.mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    expect((await h.cycle.runOnce('local', DEVICE)).errors).toEqual([{ stage: 'preflight', code: 'network_error' }])
    h.capabilities.mockRejectedValueOnce(new ApiError(503, 'note_readers_not_ready', 'blocked'))
    expect((await h.cycle.runOnce('local', DEVICE)).errors).toEqual([{ stage: 'preflight', code: 'note_readers_not_ready' }])
  })
  it('ends a timed-out upload without making more requests and can retry the cycle', async () => {
    const h = await setup()
    h.metadata.uploadOnce.mockRejectedValueOnce(new ApiError(0, 'request_timeout', 'timeout'))
    const timedOut = await h.cycle.runOnce('local', DEVICE)
    expect(timedOut.errors).toEqual([{ stage: 'upload_metadata', code: 'request_timeout' }])
    expect(timedOut.hasRemainingWork).toBe(true)
    expect(h.metadata.pullOnce).not.toHaveBeenCalled()
    expect(h.metadata.ackOnce).not.toHaveBeenCalled()

    const retried = await h.cycle.runOnce('local', DEVICE)
    expect(retried.errors).toEqual([])
    expect(h.metadata.ackOnce).toHaveBeenCalledOnce()
  })

  it('recovers preserved conflicts after restart even when the pull is empty', async () => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
      'game_conflict', 'document_conflict', 'map_conflict', 'progress_conflict',
      'stage_conflict', 'catalog_conflict', 'metadata_conflict',
    ])
    const h = await setup(true, true, false, true, true, true, true, scan)
    h.account.readOnce.mockResolvedValueOnce({listed:0,blocked:[],hasRemainingWork:false})
    h.metadata.pullOnce.mockResolvedValueOnce({...PAGE, new_events: 0})
    const decisions = [h.game.reconcileGame, h.documents.reconcileDocuments,
      h.maps.reconcileMaps, h.progress.reconcileProgress, h.metadata.reconcileMetadata,
      h.account.reconcileCatalog, h.structural.reconcileStructure]
    for (const method of decisions) method.mockResolvedValueOnce({queued:1,pending:true})
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result).toMatchObject({queuedResolutions:7,hasRemainingWork:true,errors:[],blocked:[]})
    for (const method of decisions) {
      expect(method).toHaveBeenCalledExactlyOnceWith('local', DEVICE)
      expect(method.mock.invocationCallOrder[0]).toBeGreaterThan(h.metadata.pullOnce.mock.invocationCallOrder[0]!)
      expect(method.mock.invocationCallOrder[0]).toBeLessThan(h.metadata.ackOnce.mock.invocationCallOrder[0]!)
    }
    expect(h.game.beginGame).not.toHaveBeenCalled()
  })

  it.each([false, true])('reconciles authenticated folders and stages before dependent order (replay=%s)', async replay => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(['stage_conflict','catalog_conflict'])
    const h = await setup(true, true, false, false, false, false, true, scan)
    if (replay) Object.assign(h.metadata, { compatibility: vi.fn().mockResolvedValue([]),
      replayPending: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false) })
    h.account.readOnce.mockResolvedValueOnce({listed:1,blocked:['catalog_dependency_conflict'],hasRemainingWork:false})
    h.structural.applyOnce.mockResolvedValueOnce({listed:1,applied:0,conflicts:0,orphans:1,blocked:['stage_dependency_missing']} as never)
    h.account.reconcileCatalog.mockResolvedValueOnce({queued:1,pending:true})
    h.structural.reconcileStructure.mockResolvedValueOnce({queued:1,pending:true})
    expect(await h.cycle.runOnce('local', DEVICE)).toMatchObject({
      queuedResolutions:2,hasRemainingWork:true,blocked:['stage_dependency_missing','catalog_dependency_conflict'],
    })
  })

  it('leaves a deferred native upload visible on an empty pull', async () => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(['deferred_upload'])
    const h = await setup(false, false, false, false, false, false, false, scan)
    h.metadata.pullOnce.mockResolvedValueOnce({...PAGE,new_events:0})
    expect(await h.cycle.runOnce('local', DEVICE)).toMatchObject({deferredUpload:true,hasRemainingWork:true})
  })

  it('logs only counts when a competing game action stays in history', async () => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(['game_conflict'])
    const h = await setup(false, false, false, false, false, true, false, scan)
    const record = vi.spyOn(diagnostics, 'record')
    h.game.reconcileGame.mockResolvedValueOnce({queued:1, pending:true, archived:1, event_id:'private'})
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result).toMatchObject({queuedResolutions:1, hasRemainingWork:true, errors:[], blocked:[]})
    expect(record).toHaveBeenCalledWith('sync', 'conflict_resolution', 'apply_result', undefined,
      {target_type:'v3_apply_game', conflicts:0, count:1, pending:1, archived:1}, 'info')
  })

  it('detects a new conflict during apply and keeps unproven local changes pending', async () => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(['project_game'])
    const h = await setup(false, false, false, false, false, true, false, scan)
    h.game.readGameOnce.mockResolvedValueOnce({listed:1,applied:0,conflicts:1,blocked:[],hasRemainingWork:false})
    h.game.reconcileGame.mockResolvedValueOnce({queued:0,pending:true})
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result).toMatchObject({queuedResolutions:0,hasRemainingWork:true,blocked:['game_noncommutative_conflict']})
    expect(h.game.reconcileGame.mock.invocationCallOrder[0]).toBeGreaterThan(h.game.readGameOnce.mock.invocationCallOrder[0]!)
  })

  it('leaves decisions alone while history is incomplete or a reader is blocked', async () => {
    const scan = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(['game_conflict'])
      .mockResolvedValueOnce([]).mockResolvedValueOnce(['project_game','game_conflict'])
    const h = await setup(false, false, false, false, false, true, false, scan)
    h.metadata.pullOnce.mockResolvedValueOnce({...PAGE,has_more:true})
    expect((await h.cycle.runOnce('local', DEVICE, {maxPullPages:1})).hasRemainingWork).toBe(true)
    expect((await h.cycle.runOnce('local', DEVICE)).blocked).toContain('game_source_dependency_unknown')
    expect(h.game.reconcileGame).not.toHaveBeenCalled()
  })

  it('falls back to the progress handshake when game storage is legacy', async () => {
    const h = await setup(false, false, false, false, false, true, false, vi.fn().mockResolvedValue(['game_conflict']))
    h.game.tryDeclareGameSupport.mockResolvedValueOnce(false)
    await h.cycle.runOnce('local', DEVICE)
    expect(h.progress.declareSupport).toHaveBeenCalledOnce()
    expect(h.game.reconcileGame).not.toHaveBeenCalled()
  })

  it('drains 38 game captures with one reader handshake and stops on a short page',async()=>{
    const h=await setup(true,true,true,true,true,true)
    for(const phase of [h.game.sealGame,h.game.uploadGame]){
      for(const size of [8,8,8,8,6])phase.mockResolvedValueOnce(size)
    }
    await h.cycle.runOnce('local',DEVICE)
    expect(h.game.tryDeclareGameSupport).toHaveBeenCalledOnce()
    expect(h.game.sealGame).toHaveBeenCalledTimes(5)
    expect(h.game.uploadGame).toHaveBeenCalledTimes(5)
  })

  it('continues every family through several blockers without migration consent',async()=>{
    const h=await setup(true,true,true,true,true,true)
    for(let pass=0;pass<2;pass++){
      const start=h.calls.length
      const result=await h.cycle.runOnce('local',DEVICE)
      expect(result.blocked).toEqual(expect.arrayContaining(['orphan','document_unsupported_extension','progress_parent_unknown','game_source_dependency_unknown']))
      expect(result.hasRemainingWork).toBe(true)
      const calls=h.calls.slice(start)
      for(const family of ['apply_content','apply_maps','apply_documents','apply_progress','apply_game','ack'])expect(calls).toContain(family)
      expect(h.calls.indexOf('apply_progress')).toBeLessThan(h.calls.indexOf('apply_game'))
    }
    expect(h.progress.beginProgress).not.toHaveBeenCalled();expect(h.game.beginGame).not.toHaveBeenCalled()
  })

  it('runs the framed Note reader after dependencies and before common ACK without a content writer', async () => {
    const h=await setup(true,true,true),r=await h.cycle.runOnce('local',DEVICE)
    expect(h.calls.indexOf('apply_structure')).toBeLessThan(h.calls.indexOf('apply_content'))
    expect(h.calls.indexOf('apply_metadata')).toBeLessThan(h.calls.indexOf('apply_content'))
    expect(h.calls.indexOf('apply_content')).toBeLessThan(h.calls.indexOf('apply_account'))
    expect(h.calls.indexOf('apply_content')).toBeLessThan(h.calls.indexOf('ack'))
    expect(r.blocked).toContain('orphan');expect(r.hasRemainingWork).toBe(true)
    expect(r.stages.filter(s=>s.includes('content'))).toEqual(['apply_content_notes'])
  })
  it('documents apply after dependencies and before contiguous ACK even after lost upload',async()=>{const h=await setup(true,true,true,true,true);h.documents.uploadDocuments.mockRejectedValueOnce(new Error('lost_response'));const r=await h.cycle.runOnce('local',DEVICE);expect(h.calls.indexOf('apply_structure')).toBeLessThan(h.calls.indexOf('apply_documents'));expect(h.calls.indexOf('apply_maps')).toBeLessThan(h.calls.indexOf('apply_documents'));expect(h.calls.indexOf('apply_documents')).toBeLessThan(h.calls.indexOf('ack'));expect(r.documentApply?.blocked).toEqual(['document_unsupported_extension']);expect(r.hasRemainingWork).toBe(true)})
  it('runs one bounded mixed cycle and ACKs only after both appliers', async () => {
    const h = await setup()
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result.stages).toEqual(['preflight', 'register_device', 'seal_notes', 'seal_metadata',
      'upload_notes', 'upload_resolutions', 'upload_metadata', 'pull_v3', 'apply_notes', 'apply_metadata', 'ack_v3'])
    expect(h.calls).toEqual(['register', 'seal_notes', 'seal_metadata', 'upload_notes', 'upload_resolutions',
      'upload_metadata', 'pull', 'apply_notes', 'apply_metadata', 'ack'])
    expect(result).toMatchObject({ noteUploaded: 1, resolutionUploaded: 1, metadataUploaded: 1,
      errors: [], blocked: [], hasRemainingWork: false })
  })

  it('pulls self echo after a lost metadata upload response', async () => {
    const h = await setup()
    h.metadata.uploadOnce.mockRejectedValueOnce(new Error('lost_response'))
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result.errors).toEqual([{ stage: 'upload_metadata', code: 'Error' }])
    expect(h.metadata.pullOnce).toHaveBeenCalledOnce()
    expect(h.metadata.applyOnce).toHaveBeenCalledOnce()
    expect(h.metadata.ackOnce).toHaveBeenCalledOnce()
    expect(result.hasRemainingWork).toBe(true)
  })

  it('stops on mode loss and never publishes with a stale writer authority', async () => {
    const h = await setup()
    h.intents.list.mockImplementationOnce(async () => { h.mode(2); return [] })
    const result = await h.cycle.runOnce('local', DEVICE)
    expect(result.errors[0]?.stage).toBe('seal_metadata')
    expect(h.note.uploadOnce).not.toHaveBeenCalled()
    expect(h.resolution.uploadOnce).not.toHaveBeenCalled()
    expect(h.metadata.uploadOnce).not.toHaveBeenCalled()
  })
})

it('mode-3 production dispatch applies structural arrivals before contiguous ACK and pulls after a lost structural upload', async () => {
  const h = await setup(true)
  h.structural.uploadOnce.mockRejectedValueOnce(new Error('lost response'))
  const result = await h.cycle.runOnce('local', DEVICE)
  expect(h.calls.indexOf('apply_structure')).toBeGreaterThan(h.calls.indexOf('apply_metadata'))
  expect(h.calls.indexOf('ack')).toBeGreaterThan(h.calls.indexOf('apply_structure'))
  expect(h.metadata.pullOnce).toHaveBeenCalledOnce(); expect(h.structural.applyOnce).toHaveBeenCalledOnce()
  expect(result.errors).toEqual([{ stage: 'upload_structure', code: 'Error' }])
})

it('seals structural, catalog and content-note intents even when another writer has remaining work', async () => {
  const h = await setup(true, true, true, false, false, false, true)
  h.metadata.sealOnce.mockResolvedValueOnce(8)
  const result = await h.cycle.runOnce('local', DEVICE)
  expect(result.hasRemainingWork).toBe(true)
  expect(h.structural.sealOnce).toHaveBeenCalledOnce()
  expect(h.account.sealCatalog).toHaveBeenCalledOnce()
  expect(h.content.sealNotes).toHaveBeenCalledOnce()
})


it('runs the account reader before shared ACK and preserves its typed blocker',async()=>{
  const h=await setup(false,true)
  h.metadata.ackOnce.mockImplementationOnce(async()=>{ expect(h.calls.at(-1)).toBe('apply_account'); return {status:'no_progress',cursor:0} })
  const result=await h.cycle.runOnce('local',DEVICE)
  expect(result.blocked).toContain('account_entity_codec_not_activated')
  expect(result.hasRemainingWork).toBe(true)
  expect(result.ack).toEqual({status:'no_progress',cursor:0})
})


it('applies maps after dependencies and before ACK, reports changes, and pulls after lost upload', async () => {
  const h = await setup(true, true, true, true)
  h.maps.uploadMaps.mockRejectedValueOnce(new Error('lost response'))
  const result = await h.cycle.runOnce('local', DEVICE)
  expect(h.maps.declareSupport).toHaveBeenCalledOnce()
  expect(h.calls.indexOf('apply_maps')).toBeGreaterThan(h.calls.indexOf('apply_metadata'))
  expect(h.calls.indexOf('apply_maps')).toBeGreaterThan(h.calls.indexOf('apply_structure'))
  expect(h.calls.indexOf('apply_maps')).toBeGreaterThan(h.calls.indexOf('apply_content'))
  expect(h.calls.indexOf('apply_maps')).toBeLessThan(h.calls.indexOf('ack'))
  expect(h.metadata.pullOnce).toHaveBeenCalledOnce()
  expect(result.mapApply).toMatchObject({ applied: 1, conflicts: 0, listed: 1 })
  expect(result.errors).toEqual([{ stage: 'upload_maps', code: 'Error' }])
})
