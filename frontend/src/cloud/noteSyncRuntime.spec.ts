import { ProjectMetadataMigrationRuntime } from './projectMetadataMigrationRuntime'
import { describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/api/client'
import { cloudProjectsApi } from '@/api/cloudProjects'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import type { SyncGroup } from '@/api/syncCompatibility'
import { legalDocumentsApi, type LegalDocumentStatus } from '@/api/legalDocuments'
import { KeyNotProvisionedError } from '@/auth/keyContext'
import { NormalUserAuthRuntime, StaleAuthContextError } from '@/auth/userAuth'
import { CloudIdentityUnavailableError, NoteSyncRuntime, NoteSyncRuntimeDisposedError } from './noteSyncRuntime'
import { NoteSyncTransportRouter } from './noteSyncTransportRouter'
import { DocumentSyncRuntime } from './documentSyncRuntime'
import { ContentNoteRuntime } from './contentNoteRuntime'

const USER = '123e4567-e89b-42d3-a456-426614174099'
const IDENTITY = { local_account_id: 'local-account', device_id: '123e4567-e89b-42d3-a456-426614174001' }
const EMPTY_RESULT = { stages: [], sealed: [], uploaded: 0, pulled: [], applied: [], blocked: [], errors: [], hasRemainingWork: false }
const ROUTED_RESULT = { transport_version: 1 as const, cutover_epoch: 0, cycle: EMPTY_RESULT,
  blocked: [], errors: [], hasRemainingWork: false }
const V2_RESULT = { stages: ['mixed_apply'], sealed: [], ordinaryUploaded: 1, resolutionUploaded: 2,
  pulled: [], mixedApply: { stages: [], v1Pages: [], resolutionPages: [], blocked: [], errors: [], hasRemainingWork: false },
  blocked: [], errors: [], hasRemainingWork: false }
const READY_REGISTRY = { readyForCycle: true, readyForNormalCycle: true, reasons: [], remote: [], local: [], currentCursor: 0 }

function auth(): NormalUserAuthRuntime {
  return new NormalUserAuthRuntime({
    login: vi.fn().mockResolvedValue({ access_token: 'token', refresh_token: 'refresh', access_expires_in: 60 }),
    refresh: vi.fn(), logout: vi.fn().mockResolvedValue(undefined),
    me: vi.fn().mockResolvedValue({ id: USER, username: 'user', email: 'u@example.test', email_verified: true, role: 'user', status: 'active', created_at: 'now' }),
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function harness() {
  const userAuth = auth()
  const compatibility = vi.spyOn(encryptedSyncV3Api, 'compatibility').mockResolvedValue(null)
  const replay = vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'replayPending').mockResolvedValue(false)
  let active = false
  let stale = false
  const lease = {
    localAccountId: IDENTITY.local_account_id, canonicalUserId: USER, authEpoch: 1,
    keyContextId: 'key-context', keyEpoch: 1, isCurrent: vi.fn(() => active && !stale), use: vi.fn(),
  }
  const identity = { provision: vi.fn().mockResolvedValue(IDENTITY), read: vi.fn().mockResolvedValue(IDENTITY) }
  const bindings = { ensureForCurrentUser: vi.fn(async () => ({ context: userAuth.requireContext(), result: 'validated' as const })) }
  const keys = {
    unlockWithPassphrase: vi.fn(async () => { active = true; return { ...lease, authEpoch: userAuth.requireContext().authEpoch } }),
    leaseForAccount: vi.fn(() => active ? { ...lease, authEpoch: userAuth.requireContext().authEpoch } : null),
    lock: vi.fn(async () => { active = false }), dispose: vi.fn(async () => { active = false }),
  }
  const orchestrator = {
    runOnce: vi.fn().mockResolvedValue(EMPTY_RESULT),
    runMixedInboxOnce: vi.fn().mockResolvedValue(EMPTY_RESULT),
  }
  const v2Cycle = { runOnce: vi.fn().mockResolvedValue(V2_RESULT) }
  let mode: 1 | 2 = 1
  const capabilities = { capabilities: vi.fn(async () => ({ supported_transport_version: 2 as const,
    writer_transport_version: mode, cutover_epoch: mode === 1 ? 0 : 1 })) }
  const router = new NoteSyncTransportRouter(userAuth, orchestrator, v2Cycle,
    { uploadOnce: vi.fn() }, { uploadOnce: vi.fn() }, capabilities)
  const bootstrap = {
    reconcile: vi.fn().mockResolvedValue(READY_REGISTRY),
    preflightLocalProject: vi.fn().mockResolvedValue([]),
    runReadyCycle: vi.fn().mockResolvedValue(ROUTED_RESULT),
    bootstrapLocalProject: vi.fn(), importRemoteProject: vi.fn(),
    setPaused: vi.fn().mockResolvedValue(READY_REGISTRY),
  }
  const runtime = new NoteSyncRuntime({
    auth: userAuth, identityRepository: identity, bindings: bindings as never, keys: keys as never,
    orchestrator: orchestrator as never, bootstrap: bootstrap as never,
    router,
  })
  return { runtime, router, userAuth, identity, bindings, keys, orchestrator, v2Cycle, capabilities, compatibility, replay, bootstrap,
    setMode: (value: 1 | 2) => { mode = value }, activate: () => { active = true }, staleKey: () => { stale = true } }
}

describe('headless normal-user Notes sync runtime', () => {
  it('hands off the notification replay only with a current identity and key lease', async () => {
    const h = harness()
    const registry = vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [], current_cursor: 0 })
    const onReplay = vi.fn()
    const read = () => h.runtime.notificationHistory(new AbortController().signal, [], onReplay)
    try {
      await h.runtime.login('user', 'account-password')
      await expect(read()).rejects.toBeInstanceOf(KeyNotProvisionedError)
      h.activate()
      await expect(read()).resolves.toEqual({ unread: [], read: [], unread_count: 0 })
      expect(onReplay).toHaveBeenCalledBefore(registry)
      h.staleKey()
      await expect(read()).rejects.toBeInstanceOf(StaleAuthContextError)
      expect(onReplay).toHaveBeenCalledOnce()
      expect(registry).toHaveBeenCalledOnce()
    } finally { registry.mockRestore() }
  })

  it('sends legal requests under the current identity and rejects a late response from another session', async () => {
    const h = harness()
    const submitted = deferred<LegalDocumentStatus>()
    const response = { documents: [], missing_required_document_ids: [] }
    const status = vi.spyOn(legalDocumentsApi, 'status').mockResolvedValue(response)
    const accept = vi.spyOn(legalDocumentsApi, 'accept').mockReturnValue(submitted.promise)
    try {
      await expect(h.runtime.beginLegalReview('en')).rejects.toThrow()
      expect(status).not.toHaveBeenCalled()
      await h.runtime.login('user', 'account-password')
      await expect(h.runtime.beginLegalReview('en')).resolves.toEqual(response)
      expect(status).toHaveBeenCalledExactlyOnceWith('token', 'en')
      const documents = [{ document_id: 'beta', revision: '1', content_checksum: 'a'.repeat(64), language: 'ru' as const }]
      const confirmation = h.runtime.acceptLegalDocuments('en', documents)
      expect(accept).toHaveBeenCalledExactlyOnceWith('token', 'en', documents)
      await h.runtime.logout()
      submitted.resolve(response)
      await expect(confirmation).rejects.toBeInstanceOf(StaleAuthContextError)
    } finally {
      status.mockRestore()
      accept.mockRestore()
    }
  })

  it('does not provision, unlock, or sync before normal-user login', async () => {
    const h = harness()
    await expect(h.runtime.retry()).rejects.toThrow()
    expect(h.identity.read).not.toHaveBeenCalled()
    expect(h.keys.unlockWithPassphrase).not.toHaveBeenCalled()
    expect(h.orchestrator.runOnce).not.toHaveBeenCalled()
  })

  it('provisions identity from the authenticated canonical user and reuses it on later login', async () => {
    const h = harness()
    await expect(h.runtime.login('user', 'account-password')).resolves.toMatchObject({ identity: IDENTITY, context: { userId: USER } })
    expect(h.identity.provision).toHaveBeenCalledWith(USER)
    expect(h.bindings.ensureForCurrentUser).toHaveBeenCalledWith(IDENTITY.local_account_id)
    await h.runtime.logout(); h.activate()
    const second = await h.runtime.login('user', 'account-password')
    expect(second.identity).toEqual(IDENTITY)
    expect(second.context.userId).toBe(USER)
    expect(h.identity.provision).toHaveBeenCalledTimes(2)
    expect(h.identity.provision).toHaveBeenNthCalledWith(2, USER)
    expect(h.bindings.ensureForCurrentUser).toHaveBeenNthCalledWith(2, IDENTITY.local_account_id)
    expect(h.orchestrator.runOnce).not.toHaveBeenCalled()
  })

  it('requires unlock before registration, upload, pull, or ACK can be reached', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password')
    await expect(h.runtime.retry()).rejects.toBeInstanceOf(KeyNotProvisionedError)
    expect(h.orchestrator.runOnce).not.toHaveBeenCalled()
  })

  it('unlocks and reconciles the account registry without starting upload, pull, or ACK', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password')
    await expect(h.runtime.unlock('e2ee-passphrase')).resolves.toMatchObject({ identity: IDENTITY, registry: READY_REGISTRY })
    expect(h.keys.unlockWithPassphrase).toHaveBeenCalledWith(IDENTITY.local_account_id, 'e2ee-passphrase')
    expect(h.bootstrap.reconcile).toHaveBeenCalledWith({ localAccountId: IDENTITY.local_account_id, deviceId: IDENTITY.device_id })
    expect(h.bootstrap.runReadyCycle).not.toHaveBeenCalled()
    expect(h.orchestrator.runOnce).not.toHaveBeenCalled()
  })

  it('joins concurrent explicit retries for one authenticated key context', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password'); await h.runtime.unlock('passphrase')
    h.bootstrap.runReadyCycle.mockClear()
    const pending = deferred<typeof ROUTED_RESULT>()
    h.bootstrap.runReadyCycle.mockReturnValueOnce(pending.promise)
    const first = h.runtime.retry(); const second = h.runtime.retry()
    await vi.waitFor(() => expect(h.bootstrap.runReadyCycle).toHaveBeenCalledTimes(1))
    pending.resolve(ROUTED_RESULT)
    await expect(Promise.all([first, second])).resolves.toHaveLength(2)
  })

  it('routes mode-one production retry to v1 and preserves its diagnostics', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password'); await h.runtime.unlock('passphrase')
    const result = await h.runtime.retry({ applyLimit: 2, maxApplyPasses: 1 })
    expect(h.orchestrator.runOnce).toHaveBeenCalledWith(IDENTITY.local_account_id, IDENTITY.device_id, { applyLimit: 2, maxApplyPasses: 1 })
    expect(h.orchestrator.runMixedInboxOnce).not.toHaveBeenCalled()
    expect(h.v2Cycle.runOnce).not.toHaveBeenCalled()
    expect(result).toMatchObject({ transport_version: 1, cutover_epoch: 0, cycle: EMPTY_RESULT })
  })

  it('routes mode-two production retry to the full v2 cycle and preserves mixed diagnostics', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password'); await h.runtime.unlock('passphrase')
    h.setMode(2)
    const result = await h.runtime.retry({ applyLimit: 2 })
    expect(h.v2Cycle.runOnce).toHaveBeenCalledWith(IDENTITY.local_account_id, IDENTITY.device_id, { applyLimit: 2 })
    expect(h.orchestrator.runOnce).not.toHaveBeenCalled()
    expect(result).toMatchObject({ transport_version: 2, cutover_epoch: 1,
      cycle: { ordinaryUploaded: 1, resolutionUploaded: 2, mixedApply: V2_RESULT.mixedApply } })
  })

  it('routes ready default retries by current mode while retaining the runtime gate', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password'); await h.runtime.unlock('passphrase')
    h.bootstrap.runReadyCycle.mockImplementation(identity => h.router.runOnce(identity.localAccountId, identity.deviceId))
    await expect(h.runtime.retry()).resolves.toMatchObject({ transport_version: 1, cutover_epoch: 0 })
    h.setMode(2)
    await expect(h.runtime.retry()).resolves.toMatchObject({ transport_version: 2, cutover_epoch: 1 })
    expect(h.bootstrap.runReadyCycle).toHaveBeenCalledTimes(2)
    expect(h.capabilities.capabilities).toHaveBeenCalledTimes(2)
    expect(h.orchestrator.runOnce).toHaveBeenCalledOnce()
    expect(h.v2Cycle.runOnce).toHaveBeenCalledOnce()
  })

  it('does not read capabilities or run either cycle with a stale key lease', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password'); await h.runtime.unlock('passphrase')
    h.staleKey()
    await expect(h.runtime.retry({ applyLimit: 2 })).rejects.toBeInstanceOf(StaleAuthContextError)
    expect(h.capabilities.capabilities).not.toHaveBeenCalled()
    expect(h.orchestrator.runOnce).not.toHaveBeenCalled()
    expect(h.v2Cycle.runOnce).not.toHaveBeenCalled()
  })

  it('keeps project preflight, bootstrap, import and pause behind current auth and key authority', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password')
    await expect(h.runtime.preflightLocalProject('project')).rejects.toBeInstanceOf(KeyNotProvisionedError)
    await expect(h.runtime.recoverExistingProject('project', 'Local')).rejects.toBeInstanceOf(KeyNotProvisionedError)
    await h.runtime.unlock('passphrase')
    const report = vi.fn()
    h.bootstrap.bootstrapLocalProject.mockResolvedValue({ project: {}, registry: READY_REGISTRY, hasRemainingWork: true })
    h.bootstrap.importRemoteProject.mockResolvedValue({ project: {}, registry: READY_REGISTRY, hasRemainingWork: true })

    await h.runtime.preflightLocalProject('project')
    await h.runtime.bootstrapLocalProject('project', report)
    const preview = vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'importSnapshot').mockResolvedValue(null)
    await h.runtime.recoverExistingProject('project', 'Local', report)
    expect(preview).not.toHaveBeenCalled()
    await h.runtime.importRemoteProject('remote', 'Импорт', report)
    preview.mockRestore()
    await h.runtime.setProjectPaused('project', true)

    const identity = { localAccountId: IDENTITY.local_account_id, deviceId: IDENTITY.device_id }
    expect(h.bootstrap.preflightLocalProject).toHaveBeenCalledWith('project')
    expect(h.bootstrap.bootstrapLocalProject).toHaveBeenCalledWith(identity, 'project', report)
    expect(h.bootstrap.importRemoteProject).toHaveBeenCalledWith(identity, 'project', 'Local', report, 'recover_existing')
    expect(h.bootstrap.importRemoteProject).toHaveBeenCalledWith(identity, 'remote', 'Импорт', report, null)
    expect(h.bootstrap.setPaused).toHaveBeenCalledWith(identity, 'project', true)
  })

  it('refuses direct history changes and imports before staging data from an incomplete snapshot', async () => {
    const h = harness()
    const runtime = h.runtime
    await runtime.login('user', 'account-password')
    await expect(runtime.beginMapMigration('p')).rejects.toBeInstanceOf(KeyNotProvisionedError)
    expect(h.compatibility).not.toHaveBeenCalled()
    await runtime.unlock('passphrase')
    const snapshot = vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'importSnapshot')
    const resolve = vi.spyOn(ContentNoteRuntime.prototype, 'resolveConflicts')
    const actions: [SyncGroup, () => Promise<unknown>][] = [
      ['activity', () => runtime.beginGameMigration()],
      ['activity', () => runtime.rebuildGameProjection('account')],
      ['activity', () => runtime.chooseGameHistory({} as never)],
      ['document', () => runtime.compensateGameReward({} as never)],
      ['document', () => runtime.beginProgressMigration('p')],
      ['activity', () => runtime.chooseProgressHistory({} as never)],
      ['document', () => runtime.beginDocumentMigration('p')],
      ['document', () => runtime.chooseDocumentVersion({} as never)],
      ['document', () => runtime.moveDocument('p', 'doc', 'stage', {})],
      ['document', () => runtime.deleteDocument('p', 'doc', {})],
      ['map', () => runtime.beginMapMigration('p')],
      ['note', () => runtime.chooseMapVersion({} as never, true)],
      ['note', () => runtime.beginNoteMigration('p')],
      ['map', () => runtime.resolveNoteConflicts(['p'])],
      ['activity', () => runtime.bootstrapLocalProject('p')],
      ['map', () => runtime.importRemoteProject('p')],
      ['note', () => runtime.recoverExistingProject('p', 'name')],
      ['activity', () => runtime.beginStageMigration('p')],
      ['document', () => runtime.decideStructure('p', {} as never)],
      ['map', () => runtime.beginProjectMetadataMigration('p')],
      ['activity', () => runtime.beginCoverMigration('p')],
      ['note', () => runtime.adoptProjectMetadata('p', 'head', {} as never)],
      ['document', () => runtime.decideProjectMetadata('p', 'edit', null, null, {} as never, [])],
      ['activity', () => runtime.beginCatalogMigration()],
      ['note', () => runtime.decideCatalog({} as never)],
      ['activity', () => runtime.prepareMetadataTransport()],
      ['document', () => runtime.cutoverMetadataTransport()],
    ]
    for (const [group, run] of actions) {
      h.compatibility.mockResolvedValueOnce([group])
      await expect(run()).rejects.toMatchObject({ status: 409, code: 'sync_group_unsupported' })
    }
    expect(h.compatibility).toHaveBeenCalledTimes(actions.length)
    expect(h.bootstrap.bootstrapLocalProject).not.toHaveBeenCalled()
    expect(h.bootstrap.importRemoteProject).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('allows independent actions and legacy servers while local checks and pause stay independent', async () => {
    const h = harness()
    await h.runtime.login('user', 'account-password')
    await h.runtime.unlock('passphrase')
    const move = vi.spyOn(DocumentSyncRuntime.prototype, 'moveDocument').mockResolvedValue()
    await h.runtime.preflightLocalProject('p')
    await h.runtime.setProjectPaused('p', true)
    expect(h.compatibility).not.toHaveBeenCalled()
    h.compatibility.mockResolvedValueOnce(['map']).mockResolvedValueOnce(null)
    const expected = { revision: 1 }
    for (const stage of ['target', null]) {
      await h.runtime.moveDocument('p', 'doc', stage, expected)
      expect(move).toHaveBeenLastCalledWith(IDENTITY.local_account_id, IDENTITY.device_id, 'p', 'doc', stage, expected)
    }
    h.replay.mockResolvedValueOnce(true)
    await expect(h.runtime.moveDocument('p', 'doc', null, expected)).rejects.toMatchObject({ code: 'sync_group_unsupported' })
    h.compatibility.mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    await expect(h.runtime.moveDocument('p', 'doc', null, expected)).rejects.toMatchObject({ code: 'network_error' })
    expect(move).toHaveBeenCalledTimes(2)
  })

  it.each(['account', 'lease'])('rejects late compatibility after a change of %s', async change => {
    const h = harness()
    await h.runtime.login('user', 'account-password')
    await h.runtime.unlock('passphrase')
    const pending = deferred<SyncGroup[]>()
    h.compatibility.mockReturnValueOnce(pending.promise)
    const action = h.runtime.bootstrapLocalProject('p')
    await vi.waitFor(() => expect(h.compatibility).toHaveBeenCalledTimes(1))
    if (change === 'lease') h.staleKey()
    else await h.userAuth.logout()
    pending.resolve([])
    await expect(action).rejects.toBeInstanceOf(StaleAuthContextError)
    expect(h.bootstrap.bootstrapLocalProject).not.toHaveBeenCalled()
  })

  it('rechecks compatibility before adopting metadata after a long import', async () => {
    const h = harness()
    await h.runtime.login('user', 'account-password')
    await h.runtime.unlock('passphrase')
    const local = { name: 'Verified' } as never
    vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'importSnapshot').mockResolvedValue(
      { bootstrapId: 'token', cursor: 15, metadata: local, head: 'head', tips: ['head'] })
    vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'authority').mockResolvedValue(
      { state: 'local_matches_authenticated', head_event_id: 'head', local } as never)
    const adopt = vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'adopt')
    h.compatibility.mockResolvedValueOnce([]).mockResolvedValueOnce(['activity'])
    await expect(h.runtime.importRemoteProject('remote')).rejects.toMatchObject({ code: 'sync_group_unsupported' })
    expect(h.bootstrap.importRemoteProject).toHaveBeenCalledTimes(1)
    expect(adopt).not.toHaveBeenCalled()
  })

  it('checks authenticated history on a fresh profile without importing over local data', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password'); await h.runtime.unlock('passphrase')
    const snapshot = { bootstrapId: 'token', cursor: 15, metadata: { name: 'Updated' } as never, head: 'head', tips: ['head'] }
    const preview = vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'importSnapshot').mockResolvedValue(snapshot)
    const result = { project: {}, registry: READY_REGISTRY, hasRemainingWork: false }
    h.bootstrap.importRemoteProject.mockRejectedValueOnce('local_binding_unproven').mockResolvedValueOnce(result)
    try {
      const report = vi.fn()
      await expect(h.runtime.recoverExistingProject('project', 'Original', report)).resolves.toEqual(result)
      expect(preview).toHaveBeenCalledExactlyOnceWith(IDENTITY.local_account_id, IDENTITY.device_id, 'project')
      expect(h.bootstrap.importRemoteProject).toHaveBeenLastCalledWith(
        { localAccountId: IDENTITY.local_account_id, deviceId: IDENTITY.device_id },
        'project', 'Original', report, { recoverExisting: snapshot })
      h.bootstrap.importRemoteProject.mockRejectedValueOnce('local_binding_unproven').mockRejectedValueOnce('storage_error')
      preview.mockResolvedValueOnce(null)
      await expect(h.runtime.recoverExistingProject('project', 'Original')).rejects.toBe('local_binding_unproven')
      await expect(h.runtime.recoverExistingProject('project', 'Original')).rejects.toBe('storage_error')
      expect(preview).toHaveBeenCalledTimes(2)
      expect(h.bootstrap.importRemoteProject).toHaveBeenCalledTimes(4)
      expect(h.bootstrap.bootstrapLocalProject).not.toHaveBeenCalled()
    } finally { preview.mockRestore() }
  })

  it('waits for the authenticated project name before automatic import, including after a partial registration', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password'); await h.runtime.unlock('passphrase')
    const snapshot = { bootstrapId: 'token', cursor: 15, metadata: { name: 'Verified' } as never, head: 'head', tips: ['head'] }
    const preview = vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'importSnapshot')
      .mockResolvedValueOnce(null).mockResolvedValueOnce({ ...snapshot, metadata: null, head: null }).mockResolvedValueOnce(snapshot)
    const authority = vi.spyOn(ProjectMetadataMigrationRuntime.prototype, 'authority').mockResolvedValue({ state: 'active' } as never)
    try {
      await expect(h.runtime.importRemoteProject('remote')).rejects.toThrow('metadata_import_continuation_required')
      await expect(h.runtime.importRemoteProject('remote')).rejects.toThrow('metadata_import_continuation_required')
      expect(h.bootstrap.importRemoteProject).not.toHaveBeenCalled()
      await h.runtime.importRemoteProject('remote')
      expect(h.bootstrap.importRemoteProject).toHaveBeenCalledExactlyOnceWith(
        { localAccountId: IDENTITY.local_account_id, deviceId: IDENTITY.device_id }, 'remote', 'Verified', undefined, snapshot)
    } finally {
      preview.mockRestore()
      authority.mockRestore()
    }
  })

  it('does not run when passphrase unlock fails or the wrapped key is unprovisioned', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password')
    h.keys.unlockWithPassphrase.mockRejectedValueOnce(new Error('wrong passphrase'))
    await expect(h.runtime.unlock('wrong')).rejects.toThrow('wrong passphrase')
    h.keys.unlockWithPassphrase.mockRejectedValueOnce(new KeyNotProvisionedError())
    await expect(h.runtime.unlock('anything')).rejects.toBeInstanceOf(KeyNotProvisionedError)
    expect(h.bootstrap.runReadyCycle).not.toHaveBeenCalled()
  })

  it('fails closed for missing or malformed durable identity before key use', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password')
    h.identity.read.mockResolvedValueOnce(null)
    await expect(h.runtime.unlock('passphrase')).rejects.toBeInstanceOf(CloudIdentityUnavailableError)
    h.identity.read.mockResolvedValueOnce({ local_account_id: 'local', device_id: 'not-a-uuid' })
    await expect(h.runtime.retry()).rejects.toBeInstanceOf(CloudIdentityUnavailableError)
    h.bindings.ensureForCurrentUser.mockRejectedValueOnce(new Error('immutable binding mismatch'))
    await expect(h.runtime.retry()).rejects.toThrow('immutable binding mismatch')
    expect(h.orchestrator.runOnce).not.toHaveBeenCalled()
  })

  it('rejects stale auth during provisioning and does not unlock or sync it', async () => {
    const h = harness()
    h.identity.provision.mockImplementationOnce(async () => { await h.userAuth.logout(); return IDENTITY })
    await expect(h.runtime.login('user', 'account-password')).rejects.toBeInstanceOf(StaleAuthContextError)
    expect(h.keys.unlockWithPassphrase).not.toHaveBeenCalled()
    expect(h.orchestrator.runOnce).not.toHaveBeenCalled()
  })

  it('blocks retry after key lock or 401 auth invalidation without deleting durable identity', async () => {
    const h = harness(); await h.runtime.login('user', 'account-password'); await h.runtime.unlock('passphrase')
    h.bootstrap.runReadyCycle.mockClear()
    await h.runtime.lock()
    await expect(h.runtime.retry()).rejects.toBeInstanceOf(KeyNotProvisionedError)
    expect(h.bootstrap.runReadyCycle).not.toHaveBeenCalled()

    h.activate(); await h.runtime.logout(); await h.runtime.login('user', 'account-password')
    await expect(h.userAuth.authorized(async () => { throw new ApiError(401, 'expired', 'expired') })).rejects.toBeInstanceOf(ApiError)
    await expect(h.runtime.retry()).rejects.toThrow()
    expect(h.identity.provision).toHaveBeenCalledWith(USER)
  })

  it('disposes key resources once and prevents future session operations', async () => {
    const h = harness(); await h.runtime.dispose(); await h.runtime.dispose()
    expect(h.keys.dispose).toHaveBeenCalledTimes(1)
    await expect(h.runtime.login('user', 'account-password')).rejects.toBeInstanceOf(NoteSyncRuntimeDisposedError)
  })
})
