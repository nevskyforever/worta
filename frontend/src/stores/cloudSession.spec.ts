import { gameApi } from '@/api/game'
import { useNotificationsStore } from './notifications'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/platform/runtime', () => ({ currentPlatform: vi.fn(() => 'tauri') }))
vi.mock('@/platform/desktopCloud', () => ({ desktopCloudEnabled: vi.fn(() => true) }))
const bridge = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Set<(event: { payload: unknown }) => void>() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, listener: (event: { payload: unknown }) => void) => {
    bridge.listeners.add(listener)
    return () => bridge.listeners.delete(listener)
  }),
  emit: vi.fn(async (_name: string, payload: unknown) => {
    for (const listener of bridge.listeners) listener({ payload })
  }),
}))

import type { CurrentUserCryptoRecord } from '@/api/accountCrypto'
import { diagnostics } from '@/diagnostics/service'
import { sanitizeContext } from '@/diagnostics/events'
import * as reports from '@/diagnostics/reports'
import { ApiError } from '@/api/client'
import { confirmationFor, type LegalDocument } from '@/api/legalDocuments'
import { useLocaleStore } from './locale'
import { currentPlatform } from '@/platform/runtime'
import { SQLiteNotesRepository } from '@/infrastructure/sqlite/notesRepository'
import { TauriProgressRepository } from '@/infrastructure/tauri/progressRepository'
import { TauriProjectMetadataRepository } from '@/infrastructure/tauri/projectMetadataRepository'
import { documentsApi } from '@/api/documents'
import { announceDataChange } from '@/services/dataChanges'
import type { PendingAccountCryptoProvisioning } from '@/cloud/accountCryptoProvisioning'
import { AccountCryptoProvisioningConflictError } from '@/cloud/accountCryptoProvisioning'
import { MetadataImportContinuationError } from '@/cloud/projectMetadataMigrationRuntime'
import type { NoteSyncProductionResult } from '@/cloud/noteSyncTransportRouter'
import { CloudProjectBootstrapBlockedError, type CloudProjectBootstrapProgress, type CloudRegistryReconciliation } from '@/cloud/projectBootstrap'
import type { CloudProjectBootstrapRecord } from '@/infrastructure/sqlite/cloudProjectBootstrapRepository'
import {
  configureCloudSessionProjectLoaderForTests,
  configureCloudSessionRuntimeFactoryForTests,
  useCloudSessionStore,
  type CloudSessionRuntime,
} from './cloudSession'

const PROVISIONED: CurrentUserCryptoRecord = {
  provisioned: true,
  password: {
    crypto_version: 1, wrapping_version: 1,
    kdf: { kdf_version: 1, algorithm: 'argon2id13', salt: 'salt', opslimit: 2, memlimit: 67108864 },
    nonce: 'nonce', ciphertext: 'ciphertext',
  },
  recovery: { crypto_version: 1, wrapping_version: 1, nonce: 'recovery-nonce', ciphertext: 'recovery-ciphertext' },
}
const UNPROVISIONED: CurrentUserCryptoRecord = { provisioned: false, password: null, recovery: null }
const V1_CYCLE = {
  stages: [], sealed: [], uploaded: 0, pulled: [], applied: [], blocked: [], errors: [], hasRemainingWork: false,
}
const EMPTY_CYCLE: NoteSyncProductionResult = {
  transport_version: 1, cutover_epoch: 0, cycle: V1_CYCLE,
  hasRemainingWork: false, blocked: [], errors: [],
}
const READY_REGISTRY = { readyForCycle: true, readyForNormalCycle: true, reasons: [], remote: [], local: [], currentCursor: 0 }
const PROJECT = '123e4567-e89b-42d3-a456-426614174010'
const DEVICE = '123e4567-e89b-42d3-a456-426614174001'
const TOKEN = '123e4567-e89b-42d3-a456-426614174020'
const TERMS: LegalDocument = {
  document_id: 'wotra.beta_terms', document_type: 'beta_terms', title: 'Условия', content: 'Текст условий',
  revision: 'beta1', language: 'ru', content_checksum: 'a'.repeat(64), mandatory: true,
  requires_explicit_acceptance: true, accepted: true,
}
const ACCEPTED = { documents: [TERMS], missing_required_document_ids: [] }
const MISSING = { documents: [{ ...TERMS, accepted: false }], missing_required_document_ids: [TERMS.document_id] }

function bootstrapRecord(phase: CloudProjectBootstrapRecord['phase'] = 'ready', mode: CloudProjectBootstrapRecord['mode'] = 'upload_existing'): CloudProjectBootstrapRecord {
  return {
    project_id: PROJECT, account_id: 'local-account', device_id: DEVICE,
    bootstrap_id: TOKEN, mode, phase, remote_state: 'active',
    initial_event_count: 1, initial_local_ordinal_hi: 1, remote_high_water: 1,
    initial_max_server_sequence: 1, blocked_reason: null,
  }
}

function registry(options: Partial<CloudRegistryReconciliation> = {}): CloudRegistryReconciliation {
  return {
    readyForCycle: true, readyForNormalCycle: true, reasons: [], remote: [], local: [], currentCursor: 0,
    ...options,
  }
}

function progress(value: CloudRegistryReconciliation, record = bootstrapRecord()): CloudProjectBootstrapProgress {
  return { project: record, registry: value, cycle: EMPTY_CYCLE, hasRemainingWork: false }
}

function pending(): PendingAccountCryptoProvisioning {
  return {
    recoveryKeyForDisplay: vi.fn(() => new Uint8Array([1, 2, 3])),
    confirmRecoveryKeySaved: vi.fn(),
    dispose: vi.fn(),
  } as unknown as PendingAccountCryptoProvisioning
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function runtime(record: CurrentUserCryptoRecord = PROVISIONED): CloudSessionRuntime {
  const prepared = pending()
  return {
    login: vi.fn().mockResolvedValue({ context: { username: 'normal-user' } }),
    beginLegalReview: vi.fn().mockResolvedValue(ACCEPTED),
    acceptLegalDocuments: vi.fn().mockResolvedValue(ACCEPTED),
    cryptoRecord: vi.fn().mockResolvedValue(record),
    beginCryptoProvisioning: vi.fn().mockResolvedValue(prepared),
    submitCryptoProvisioning: vi.fn().mockResolvedValue(PROVISIONED),
    reconcileCryptoProvisioning: vi.fn().mockResolvedValue(null),
    unlock: vi.fn().mockResolvedValue({ identity: {}, registry: READY_REGISTRY }),
    reconcileProjects: vi.fn().mockResolvedValue(READY_REGISTRY),
    preflightLocalProject: vi.fn().mockResolvedValue([]),
    bootstrapLocalProject: vi.fn(),
    importRemoteProject: vi.fn(), recoverExistingProject: vi.fn(),
    setProjectPaused: vi.fn().mockResolvedValue(READY_REGISTRY),
    projectStructuralAuthority: vi.fn(), beginStageMigration: vi.fn(), decideStructure: vi.fn(),
    metadataTransportMode: vi.fn().mockResolvedValue(3),
    prepareMetadataTransport: vi.fn(), declareMetadataReaderReady: vi.fn(), cutoverMetadataTransport: vi.fn(),
    projectMetadataAuthority: vi.fn(), beginProjectMetadataMigration: vi.fn(),
    adoptProjectMetadata: vi.fn(), decideProjectMetadata: vi.fn(),
    retry: vi.fn().mockResolvedValue(EMPTY_CYCLE),
    lock: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  }
}

describe('desktop cloud session owner', () => {
  beforeEach(() => {
    bridge.listeners.clear()
    bridge.invoke.mockReset()
    setActivePinia(createPinia())
    configureCloudSessionRuntimeFactoryForTests(null)
    configureCloudSessionProjectLoaderForTests(async () => [])
    vi.mocked(currentPlatform).mockReturnValue('tauri')
  })

  afterEach(() => vi.useRealTimers())

  function activeOwners(instance: CloudSessionRuntime) {
    const empty = async () => ({ owners: [] })
    vi.mocked(instance.projectMetadataAuthority).mockResolvedValue({ state: 'active' } as never)
    vi.mocked(instance.projectStructuralAuthority).mockResolvedValue({ state: 'active' } as never)
    Object.assign(instance, {
      projectCoverAuthority: async () => ({ active: true }), projectProgressAuthority: empty,
      projectDocumentAuthority: empty, projectMapAuthority: empty, projectNoteAuthority: async () => ({ state: 'active' }),
      catalogAuthority: async () => ({ state: 'active' }), gameAuthority: async () => ({ owners: [{ state: 'active' }] }),
    })
  }

  it('reports the actual game and progress dependencies even for an active progress owner', async () => {
    const instance = runtime()
    activeOwners(instance)
    const connected = registry({ local: [bootstrapRecord()] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: connected })
    vi.mocked(instance.reconcileProjects).mockResolvedValue(connected)
    Object.assign(instance, {
      projectProgressAuthority: async () => ({ owners: [{ state: 'active', blocker: 'stage_dependency_missing' }] }),
      gameAuthority: async () => ({
        owners: [{ state: 'conflict' }],
        blockers: ['game_unsupported_local_mutation', 'game_noncommutative_conflict:PRIVATE_ID'],
      }),
    })
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Project' }])
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await store.login('user', 'password')
    const record = vi.spyOn(diagnostics, 'record')
    try {
      await store.unlock('key')
      await vi.waitFor(() => expect(store.syncingAll).toBe(false))
      const phases = record.mock.calls.filter(call => call[1] === 'sync_phase' && call[2] === 'blocker').map(call => call[4])
      expect(phases).toEqual(expect.arrayContaining([
        { target_type: 'phase_game', project_index: 0, error_code: 'game_unsupported_local_mutation' },
        { target_type: 'phase_game', project_index: 0, error_code: 'game_noncommutative_conflict' },
        { target_type: 'phase_progress', project_index: 1, error_code: 'stage_dependency_missing' },
      ]))
      const failures = record.mock.calls.filter(call => call[1] === 'sync_phase' && call[2] === 'failed').map(call => call[4])
      expect(failures).toEqual(expect.arrayContaining([
        expect.objectContaining({ error_code: 'game_noncommutative_conflict' }),
        expect.objectContaining({ error_code: 'game_unsupported_local_mutation' }),
      ]))
      expect(failures).not.toContainEqual(expect.objectContaining({ error_code: 'stage_dependency_missing' }))
      expect(JSON.stringify(record.mock.calls)).not.toContain('PRIVATE_ID')
      expect(store.incompleteSync).toBe(true)
    } finally {
      record.mockRestore()
      await store.dispose()
    }
  })

  it.each([
    [401, 'invalid_credentials', 'Неверный логин, адрес электронной почты или пароль.'],
    [403, 'account_blocked', 'Аккаунт заблокирован.'],
  ] as const)('keeps %s %s visible after clearing a rejected desktop session', async (status, code, message) => {
    const instance = runtime()
    vi.mocked(instance.login).mockRejectedValue(new ApiError(status, code, 'Server detail'))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await expect(store.login('writer@example.test', 'password')).rejects.toBeInstanceOf(ApiError)
    expect(store.status).toBe('logged_out')
    expect(store.busy).toBe(false)
    expect(store.errorMessage).toBe(message)
    expect(instance.cryptoRecord).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('defers trusted unlock, admin access and all cloud data until explicit server confirmation', async () => {
    const instance = runtime()
    instance.restoreDesktop = vi.fn().mockResolvedValue({ context: { username: 'writer', canAdminister: true } })
    instance.syncPreferences = vi.fn().mockResolvedValue(false)
    vi.mocked(instance.beginLegalReview).mockResolvedValueOnce(MISSING)
    const submitted = deferred<typeof ACCEPTED>()
    vi.mocked(instance.acceptLegalDocuments).mockReturnValueOnce(submitted.promise)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    useLocaleStore().language = 'de'
    const store = useCloudSessionStore()
    store.initialize()
    await vi.waitFor(() => expect(store.status).toBe('legal_required'))
    expect(instance.beginLegalReview).toHaveBeenCalledExactlyOnceWith('de')
    expect(store.authenticated).toBe(false)
    expect(store.canAdminister).toBe(false)
    await store.syncAll()
    await store.syncPreferences()
    await expect(store.unlock('password')).rejects.toThrow()
    await expect(store.prepareProvisioning('password')).rejects.toThrow()
    await store.acceptLegalDocuments({})
    expect(instance.acceptLegalDocuments).not.toHaveBeenCalled()
    const response = store.acceptLegalDocuments({ [TERMS.document_id]: true })
    expect(instance.acceptLegalDocuments).toHaveBeenCalledExactlyOnceWith('de', [confirmationFor(TERMS)])
    expect(instance.cryptoRecord).not.toHaveBeenCalled()
    expect(instance.unlock).not.toHaveBeenCalled()
    expect(instance.retry).not.toHaveBeenCalled()
    expect(instance.syncPreferences).not.toHaveBeenCalled()
    submitted.resolve(ACCEPTED)
    await response
    expect(instance.unlock).toHaveBeenCalledExactlyOnceWith('', 'restore')
    expect(store.status).toBe('ready')
    expect(store.canAdminister).toBe(true)
    expect(store.legalDocuments).toEqual([])
    await store.dispose()
  })

  it('fails closed on missing status and an ambiguous POST, then rechecks without replaying acceptance', async () => {
    const instance = runtime(UNPROVISIONED)
    vi.mocked(instance.beginLegalReview)
      .mockResolvedValueOnce({ documents: [], missing_required_document_ids: [] })
      .mockResolvedValueOnce({ ...MISSING, missing_required_document_ids: [] })
      .mockResolvedValueOnce(MISSING)
    vi.mocked(instance.acceptLegalDocuments).mockRejectedValueOnce(new ApiError(0, 'network_error', 'private data'))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await store.login('writer', 'password')
    expect(store.status).toBe('legal_required')
    expect(store.legalDocuments).toEqual([])
    await store.refreshLegalDocuments()
    expect(store.status).toBe('legal_required')
    await store.refreshLegalDocuments()
    expect(store.legalDocuments).toEqual(MISSING.documents)
    await store.acceptLegalDocuments({ [TERMS.document_id]: true })
    expect(instance.cryptoRecord).not.toHaveBeenCalled()
    expect(store.status).toBe('legal_required')
    expect(store.errorMessage).not.toContain('private data')
    await store.refreshLegalDocuments()
    expect(store.status).toBe('provisioning')
    expect(instance.acceptLegalDocuments).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('interrupts active sync and rechecks the server if terms change while unlocked', async () => {
    const instance = runtime()
    vi.mocked(instance.beginLegalReview).mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(MISSING)
    vi.mocked(instance.retry).mockRejectedValueOnce(new ApiError(451, 'legal_acceptance_required', 'private'))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await store.login('writer', 'password')
    await store.unlock('key')
    await expect(store.retry()).rejects.toBeInstanceOf(ApiError)
    expect(store.status).toBe('legal_required')
    expect(store.authenticated).toBe(false)
    expect(store.canRunCycle).toBe(false)
    expect(store.legalDocuments).toEqual(MISSING.documents)
    await store.acceptLegalDocuments({ [TERMS.document_id]: true })
    expect(store.status).toBe('key_locked')
    expect(instance.unlock).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('discards late legal confirmations after logout', async () => {
    const instance = runtime()
    vi.mocked(instance.beginLegalReview).mockResolvedValueOnce(MISSING)
    const submitted = deferred<typeof ACCEPTED>()
    vi.mocked(instance.acceptLegalDocuments).mockReturnValueOnce(submitted.promise)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await store.login('writer', 'password')
    const response = store.acceptLegalDocuments({ [TERMS.document_id]: true })
    await store.logout()
    submitted.resolve(ACCEPTED)
    await response
    expect(store.status).toBe('logged_out')
    expect(store.legalDocuments).toEqual([])
    expect(instance.cryptoRecord).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('restores a trusted desktop without a WebView marker and starts the usual exchange', async () => {
    const instance = runtime()
    activeOwners(instance)
    instance.restoreDesktop = vi.fn().mockResolvedValue({context:{username:'writer'}})
    const connected = registry({local:[bootstrapRecord()]})
    vi.mocked(instance.unlock).mockResolvedValue({identity:{} as never,registry:connected})
    vi.mocked(instance.reconcileProjects).mockResolvedValue(connected)
    configureCloudSessionProjectLoaderForTests(async () => [{id:PROJECT,name:'Project'}])
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await vi.waitFor(() => expect(store.status).toBe('completed'))
    expect(instance.unlock).toHaveBeenCalledExactlyOnceWith('', 'restore')
    expect(instance.login).not.toHaveBeenCalled()
    expect(instance.retry).toHaveBeenCalledOnce()
    await store.dispose()
  })

  it('retains the restored account when device unlock is missing', async () => {
    const instance = runtime()
    instance.restoreDesktop = vi.fn().mockResolvedValue({context:{username:'writer'}})
    vi.mocked(instance.unlock).mockRejectedValueOnce(new Error('device_locked'))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await vi.waitFor(() => expect(store.status).toBe('key_locked'))
    expect(store.username).toBe('writer')
    expect(store.errorMessage).toBeNull()
    expect(instance.retry).not.toHaveBeenCalled()
    await store.unlock('secret','save')
    expect(instance.unlock).toHaveBeenLastCalledWith('secret','save')
    await store.dispose()
  })

  it('runs the same full exchange on unlock and manual sync, including capture and confirmation', async () => {
    const instance = runtime()
    activeOwners(instance)
    const connected = registry({ local: [bootstrapRecord()] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: connected })
    vi.mocked(instance.reconcileProjects).mockResolvedValue(connected)
    const maps = vi.fn().mockResolvedValueOnce({ owners: [{ state: 'local' }] }).mockResolvedValue({ owners: [{ state: 'active' }] })
    const capture = vi.fn()
    const settings = vi.fn()
    const game = vi.fn().mockResolvedValue({ owners: [{ state: 'active' }] })
    Object.assign(instance, { projectMapAuthority: maps, beginMapMigration: capture, syncPreferences: settings, gameAuthority: game })
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Project' }, { id: 'local-only', name: 'Local' }])
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await store.login('user', 'password')
    expect(instance.retry).not.toHaveBeenCalled()
    await store.unlock('key')
    expect(store.syncingAll).toBe(true)
    await vi.waitFor(() => expect(store.syncingAll).toBe(false))
    expect(store.status).toBe('completed')
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(capture).toHaveBeenCalledExactlyOnceWith(PROJECT)
    expect(game).toHaveBeenCalled()
    expect(settings).toHaveBeenCalledTimes(1)
    expect(instance.projectMetadataAuthority).toHaveBeenCalledExactlyOnceWith(PROJECT)
    maps.mockClear()
    await store.syncAll()
    expect(maps).toHaveBeenCalledExactlyOnceWith(PROJECT)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    expect(settings).toHaveBeenCalledTimes(2)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    await store.dispose()
  })

  async function noteSetup() {
    const instance = runtime()
    activeOwners(instance)
    const connected = registry({ local: [bootstrapRecord()] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: connected })
    vi.mocked(instance.reconcileProjects).mockResolvedValue(connected)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Project' }, { id: 'local-only', name: 'Local' }])
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize(); await store.login('user', 'password'); await store.unlock('key')
    await vi.waitFor(() => expect(store.syncingAll).toBe(false))
    expect(store.status).toBe('completed')
    vi.mocked(instance.declareMetadataReaderReady).mockClear()
    vi.mocked(instance.retry).mockClear()
    return { instance, store, repository: new SQLiteNotesRepository(), connected }
  }

  type V3Result = Extract<NoteSyncProductionResult, { transport_version: 3 }>
  const noteCycle: V3Result = {
    transport_version: 3, cutover_epoch: 2, blocked: [], errors: [], hasRemainingWork: false,
    cycle: { stages: [], noteUploaded: 0, resolutionUploaded: 0, metadataUploaded: 0,
      pulled: [{ committed_cursor: 1, new_events: 1, replayed_events: 0, has_more: false }],
      blocked: [], errors: [], hasRemainingWork: false },
  }

  const documentEchoWithNewerDraft: V3Result = {
    ...noteCycle, hasRemainingWork: true,
    cycle: { ...noteCycle.cycle, hasRemainingWork: true, uploadPending: true, uploads: { upload_documents: 1 },
      documentApply: { applied: 1, listed: 1, conflicts: 0, blocked: [], hasRemainingWork: false },
      ack: { status: 'advanced', cursor: 1 } },
  }

  it('shares one exchange across a burst without repeating the registry, game history or all note checks', async () => {
    const { instance, store } = await noteSetup()
    const completed: V3Result = { ...noteCycle, cycle: { ...noteCycle.cycle, noteConflictPending: false,
      gameWork: false, uploads: { upload_content_notes: 1 }, ack: { status: 'advanced', cursor: 1 } } }
    vi.mocked(instance.retry).mockResolvedValue(completed)
    vi.mocked(instance.reconcileProjects).mockClear()
    vi.mocked(instance.preflightLocalProject).mockClear()
    instance.resolveNoteConflicts = vi.fn()
    instance.gameAuthority = vi.fn()
    instance.syncPreferences = vi.fn()
    vi.useFakeTimers()
    for (let i = 0; i < 100; ++i) for (const listener of bridge.listeners) listener({ payload: PROJECT })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.status).toBe('completed')
    expect(instance.retry).toHaveBeenCalledOnce()
    expect(instance.reconcileProjects).not.toHaveBeenCalled()
    expect(instance.preflightLocalProject).not.toHaveBeenCalled()
    expect(instance.gameAuthority).not.toHaveBeenCalled()
    expect(instance.resolveNoteConflicts).not.toHaveBeenCalled()
    expect(instance.syncPreferences).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('invalidates inspection snapshots on an acknowledged edit and reloads them once on full sync', async () => {
    const { instance, store } = await noteSetup()
    const applied = { applied: 1, conflicts: 0, listed: 1, blocked: [], hasRemainingWork: false }
    const snapshot = vi.fn().mockResolvedValue({ owners: [] })
    instance.projectDocumentAuthority = instance.projectProgressAuthority = instance.projectMapAuthority = snapshot
    instance.gameAuthority = vi.fn().mockResolvedValue({ owners: [{ state: 'active' }] })
    vi.mocked(instance.retry).mockResolvedValueOnce({
      ...noteCycle, cycle: { ...noteCycle.cycle, gameWork: true, documentApply: applied, progressApply: applied,
        mapApply: applied, gameApply: applied, ack: { status: 'advanced', cursor: 1 } },
    }).mockResolvedValue(noteCycle)
    vi.useFakeTimers()
    for (const listener of bridge.listeners) listener({ payload: PROJECT })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.status).toBe('completed')
    expect(snapshot).not.toHaveBeenCalled()
    expect(instance.gameAuthority).not.toHaveBeenCalled()
    expect(store.documentAuthority).toEqual({})
    expect(store.gameAuthority).toBeNull()
    await store.syncAll()
    expect(snapshot).toHaveBeenCalledTimes(3)
    expect(instance.gameAuthority).toHaveBeenCalledOnce()
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it('handles a fresh note conflict even if the inbox snapshot was taken before it arose', async () => {
    const { instance, store } = await noteSetup()
    instance.resolveNoteConflicts = vi.fn().mockResolvedValue(1)
    const fresh = { ...noteCycle, cycle: { ...noteCycle.cycle, noteConflictPending: false } }
    vi.mocked(instance.retry).mockResolvedValueOnce({ ...fresh, blocked: ['conflict'] }).mockResolvedValue(fresh)
    await store.retry()
    expect(instance.resolveNoteConflicts).toHaveBeenCalledExactlyOnceWith([PROJECT])
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it('distinguishes a failed validation from an ordinary dependency and confirms recovery on the next clean exchange', async () => {
    const { instance, store } = await noteSetup()
    const record = vi.spyOn(diagnostics, 'record')
    try {
      vi.mocked(instance.retry).mockResolvedValueOnce({ ...noteCycle,
        blocked: ['stage_dependency_missing:SECRET', 'invalid_map_payload:PRIVATE'] }).mockResolvedValue(noteCycle)
      await store.retry()
      const failed = record.mock.calls.find(call => call[1] === 'sync_cycle' && call[2] === 'failed')
      expect(failed?.[4]).toMatchObject({ error_code: 'invalid_map_payload' })
      expect(JSON.stringify(record.mock.calls)).not.toMatch(/SECRET|PRIVATE/)
      await store.retry()
      expect(record).toHaveBeenCalledWith('sync', 'sync_cycle', 'recovered', expect.any(String))
    } finally { record.mockRestore(); await store.dispose() }
  })

  it('recovers a waiting note independently of a game conflict, without dropping either blocker', async () => {
    const { instance, store } = await noteSetup()
    instance.resolveNoteConflicts = vi.fn().mockResolvedValueOnce('pending').mockResolvedValue(0)
    const record = vi.spyOn(diagnostics, 'record')
    vi.mocked(instance.retry).mockResolvedValueOnce({ ...noteCycle, blocked: ['game_noncommutative_conflict:PRIVATE', 'content_note_local_candidate'],
      cycle: { ...noteCycle.cycle, noteConflictPending: true } }).mockResolvedValue(noteCycle)
    await store.retry()
    expect(instance.resolveNoteConflicts).toHaveBeenCalledWith([PROJECT])
    expect(store.blockedEvents.length).toBe(3)
    expect(store.status).toBe('blocked')
    expect(record.mock.calls.some(([, op, code]) => op === 'sync_cycle' && code === 'succeeded')).toBe(false)
    expect(record.mock.calls.some(([, op, code]) => op === 'conflict_resolution' && code === 'failed')).toBe(true)
    await store.retry()
    expect(record.mock.calls.some(([, op, code]) => op === 'conflict_resolution' && code === 'recovered')).toBe(true)
    expect(store.status).toBe('completed')
    record.mockRestore()
    await store.dispose()
  })

  it('lets the main screen join an automatic exchange and waits for edits made during the final check', async () => {
    const { instance, store } = await noteSetup()
    const notifications = { unread: [], read: [], unread_count: 0 }
    const reading = deferred<typeof notifications>()
    const trailing = deferred<NoteSyncProductionResult>()
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(notifications)
    instance.notificationHistory = vi.fn().mockReturnValueOnce(reading.promise)
    vi.mocked(instance.retry).mockResolvedValueOnce(noteCycle).mockReturnValueOnce(trailing.promise)
    const automatic = store.syncAll()
    await vi.waitFor(() => expect(instance.notificationHistory).toHaveBeenCalledOnce())
    const finished = vi.fn()
    const manual = store.syncAll().then(finished)
    for (const listener of bridge.listeners) listener({ payload: PROJECT })
    reading.resolve(notifications)
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(2))
    expect(store.syncingAll).toBe(true)
    expect(finished).not.toHaveBeenCalled()
    trailing.resolve(noteCycle)
    await Promise.all([manual, automatic])
    expect(instance.notificationHistory).toHaveBeenCalledOnce()
    expect(finished).toHaveBeenCalledOnce()
    expect(store.status).toBe('completed')
    local.mockRestore()
    await store.dispose()
  })

  it('uploads a draft released by an echo during the final full-sync check without another save', async () => {
    const { instance, store } = await noteSetup()
    const notifications = { unread: [], read: [], unread_count: 0 }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(notifications)
    instance.notificationHistory = vi.fn(async () => {
      for (const listener of bridge.listeners) listener({ payload: PROJECT })
      return notifications
    })
    vi.mocked(instance.retry).mockResolvedValueOnce(noteCycle)
      .mockResolvedValueOnce(documentEchoWithNewerDraft).mockResolvedValueOnce(noteCycle)
    await store.syncAll()
    local.mockRestore()
    expect(instance.retry).toHaveBeenCalledTimes(3)
    expect(store.status).toBe('completed')
    expect(store.incompleteSync).toBe(false)
    await store.dispose()
  })

  it('drains another full page of automatic note decisions without asking for another sync', async () => {
    const { instance, store } = await noteSetup()
    instance.resolveNoteConflicts = vi.fn().mockResolvedValueOnce(8).mockResolvedValueOnce(3)
    vi.mocked(instance.retry).mockResolvedValue(noteCycle)
    await store.retry()
    expect(instance.resolveNoteConflicts).toHaveBeenCalledTimes(2)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it('continues a productive map upload with another blocked family and journals only counts', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    const record = vi.spyOn(diagnostics, 'record')
    const blocked = ['stage_dependency_missing:SECRET']
    vi.mocked(instance.retry).mockResolvedValueOnce({
      ...noteCycle, blocked, hasRemainingWork: true,
      cycle: { ...noteCycle.cycle, blocked, uploads: { upload_maps: 8, upload_game: 3 },
        uploadPending: true, hasRemainingWork: true, pulled: [] },
    }).mockResolvedValueOnce({ ...noteCycle, blocked, hasRemainingWork: true })
    for (const listener of bridge.listeners) listener({ payload: PROJECT })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('blocked')
    const uploads = record.mock.calls.filter(call => call[2] === 'upload_result').map(call => call[4])
    expect(uploads).toContainEqual({ count: 11, retry: true })
    expect(uploads).toContainEqual({ target_type: 'v3_upload_game', count: 3 })
    expect(uploads).toContainEqual({ target_type: 'v3_upload_maps', count: 8 })
    expect(JSON.stringify(record.mock.calls)).not.toContain('SECRET')
    record.mockRestore()
    await store.dispose()
  })

  it('retries offline settings on reconnect without syncing a local-only project, and cancels on lock', async () => {
    const instance = runtime()
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore()
    store.initialize()
    await store.login('account', 'password')
    await store.unlock('key')
    vi.useFakeTimers()
    const offline = new ApiError(0, 'network_error', 'offline')
    instance.syncPreferences = vi.fn().mockRejectedValueOnce(offline).mockResolvedValueOnce(true).mockRejectedValueOnce(offline)
    await store.syncPreferences()
    expect(store.preferenceState).toBe('error')
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(store.preferenceState).toBe('idle')
    expect(instance.syncPreferences).toHaveBeenCalledTimes(2)
    await store.syncPreferences()
    await store.lock()
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.syncPreferences).toHaveBeenCalledTimes(3)
    expect(instance.retry).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('limits automatic preference retries and resumes with a verified sync on reconnection', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    const record = vi.spyOn(diagnostics, 'record')
    try {
      instance.syncPreferences = vi.fn().mockRejectedValue(new ApiError(0, 'network_error', 'offline'))
      await store.syncPreferences()
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
      expect(instance.syncPreferences).toHaveBeenCalledTimes(4)
      expect(store.preferenceState).toBe('error')
      vi.mocked(instance.syncPreferences).mockResolvedValue(true)
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(instance.syncPreferences).toHaveBeenCalledTimes(5)
      expect(store.preferenceState).toBe('idle')
      expect(record.mock.calls.some(([area, , code]) => area === 'settings' && code === 'recovered')).toBe(true)
    } finally { record.mockRestore(); await store.dispose() }
  })

  it('serializes a second settings save and waits until it is confirmed', async () => {
    const { instance, store } = await noteSetup()
    const first = deferred<boolean>()
    const second = deferred<boolean>()
    instance.syncPreferences = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const sent = vi.fn()
    const initial = store.syncPreferences()
    const newer = store.syncPreferences().then(sent)
    expect(instance.syncPreferences).toHaveBeenCalledOnce()
    first.resolve(true)
    await vi.waitFor(() => expect(instance.syncPreferences).toHaveBeenCalledTimes(2))
    expect(sent).not.toHaveBeenCalled()
    second.resolve(true)
    await Promise.all([initial, newer])
    expect(sent).toHaveBeenCalledOnce()
    await store.dispose()
  })

  it('includes edits made while waiting for the last preference save in the full sync', async () => {
    const { instance, store } = await noteSetup()
    const settings = deferred<boolean>()
    const notifications = { unread: [], read: [], unread_count: 0 }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(notifications)
    instance.syncPreferences = vi.fn().mockResolvedValueOnce(false).mockReturnValueOnce(settings.promise)
    instance.notificationHistory = vi.fn(async () => {
      void store.syncPreferences()
      return notifications
    })
    const sync = store.syncAll()
    await vi.waitFor(() => expect(instance.syncPreferences).toHaveBeenCalledTimes(2))
    for (const listener of bridge.listeners) listener({ payload: PROJECT })
    settings.resolve(true)
    await sync
    local.mockRestore()
    expect(store.incompleteSync).toBe(false)
    expect(store.status).toBe('completed')
    expect(instance.retry).toHaveBeenCalledTimes(2)
    await store.dispose()
  })

  function blockedDocumentBatch(applied: number, more = true, blocked: string[] = [], conflicts = 0): V3Result {
    const blockers = ['stage_dependency_missing', ...blocked]
    return {
      ...noteCycle, blocked: blockers, hasRemainingWork: true,
      cycle: {
        ...noteCycle.cycle, blocked: blockers, hasRemainingWork: true,
        documentApply: { applied, listed: applied + blocked.length + conflicts, conflicts, blocked, hasRemainingWork: more },
      },
    }
  }

  it('drains 159 document events despite a blocked stage and keeps that blocker visible', async () => {
    const { instance, store } = await noteSetup()
    const retry = vi.mocked(instance.retry)
    for (let i = 0; i < 9; i++) retry.mockResolvedValueOnce(blockedDocumentBatch(16))
    retry.mockResolvedValueOnce(blockedDocumentBatch(15, false))
    await store.syncAll()
    expect(retry).toHaveBeenCalledTimes(10)
    expect(store.status).toBe('blocked')
    expect(store.blockedEventCodes).toEqual(['stage_dependency_missing'])
    expect(store.incompleteSync).toBe(true)
    await store.dispose()
  })

  it.each([
    ['no document progress', blockedDocumentBatch(0)],
    ['blocked document', blockedDocumentBatch(15, true, ['document_parent_unknown'])],
    ['document conflict', blockedDocumentBatch(15, true, [], 1)],
    ['no document result', { ...noteCycle, blocked: ['stage_dependency_missing'] }],
    ['older transport', { ...EMPTY_CYCLE, blocked: ['stage_dependency_missing'] }],
    ['cycle error', { ...blockedDocumentBatch(16), errors: [{ stage: 'ack_v3', code: 'network_error' }] }],
  ] as const)('stops the document continuation after %s instead of reusing the prior batch', async (_, result) => {
    const { instance, store } = await noteSetup()
    vi.mocked(instance.retry).mockResolvedValueOnce(blockedDocumentBatch(16)).mockResolvedValueOnce(result)
    await store.syncAll()
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('blocked')
    expect(store.incompleteSync).toBe(true)
    await store.dispose()
  })

  it('keeps the existing confirmation budget for a long document queue', async () => {
    const { instance, store } = await noteSetup()
    vi.mocked(instance.retry).mockResolvedValue(blockedDocumentBatch(16))
    await store.syncAll()
    expect(instance.retry).toHaveBeenCalledTimes(1 + 13)
    expect(store.status).toBe('blocked')
    expect(store.incompleteSync).toBe(true)
    await store.dispose()
  })

  it('drops the document continuation if the session closes during an exchange', async () => {
    const { instance, store } = await noteSetup()
    const batch = deferred<NoteSyncProductionResult>()
    vi.mocked(instance.retry).mockReturnValueOnce(batch.promise)
    const full = store.syncAll()
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    await store.logout()
    batch.resolve(blockedDocumentBatch(16))
    await full
    expect(instance.retry).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('logged_out')
    expect(store.syncingAll).toBe(false)
    await store.dispose()
  })

  it('automatically sends preserved note decisions in the same full sync, only for ready projects', async () => {
    const { instance, store } = await noteSetup()
    const resolve = vi.fn().mockResolvedValueOnce(2).mockResolvedValue(0)
    instance.resolveNoteConflicts = resolve
    vi.mocked(instance.retry).mockResolvedValueOnce({ ...noteCycle, cycle: {...noteCycle.cycle, queuedResolutions: 1}, blocked: ['conflict'], hasRemainingWork: true })
      .mockResolvedValue(noteCycle)
    await store.syncAll()
    expect(resolve).toHaveBeenCalledExactlyOnceWith([PROJECT])
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('completed')
    expect(store.incompleteSync).toBe(false)
    await store.dispose()
  })

  it.each(['activity', 'note', 'map'] as const)('handles automatic note decisions with %s deferred', async group => {
    const { instance, store } = await noteSetup()
    instance.resolveNoteConflicts = vi.fn().mockResolvedValue(0)
    const blocked = ['sync_group_unsupported']
    vi.mocked(instance.retry).mockResolvedValue({
      ...noteCycle, blocked, cycle: { ...noteCycle.cycle, blocked, restrictedGroups: [group] },
    })
    await store.syncAll()
    expect(instance.resolveNoteConflicts).toHaveBeenCalledTimes(group === 'activity' ? 1 : 0)
    expect(store.formatWarning).toContain({ activity: 'прогресс и игра', note: 'заметки', map: 'карты' }[group])
    expect(store.status).toBe('blocked')
    expect(store.incompleteSync).toBe(true)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    vi.mocked(instance.retry).mockResolvedValue(noteCycle)
    await store.syncAll()
    expect(store.formatWarning).toBeNull()
    expect(store.status).toBe('completed')
    expect(store.incompleteSync).toBe(false)
    await store.dispose()
  })

  it('keeps reading a multi-page replay despite a retained conflict and resolves only at the end', async () => {
    const { instance, store } = await noteSetup()
    const resolve = vi.fn().mockResolvedValue(0)
    instance.resolveNoteConflicts = resolve
    const blocked = ['conflict']
    const pending: V3Result = { ...noteCycle, blocked, hasRemainingWork: true, cycle: {
      ...noteCycle.cycle, blocked, hasRemainingWork: true, replay: 'pending', notePagesPending: true,
    } }
    vi.mocked(instance.retry).mockResolvedValueOnce(pending).mockResolvedValue(noteCycle)
    await store.syncAll()
    expect(vi.mocked(instance.retry).mock.calls.length).toBeGreaterThan(1)
    expect(resolve).toHaveBeenCalledWith([PROJECT])
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it('does not resolve a preserved conflict while further note branches await local apply', async () => {
    const { instance, store } = await noteSetup()
    instance.resolveNoteConflicts = vi.fn().mockResolvedValue(0)
    vi.mocked(instance.retry).mockResolvedValue({ ...noteCycle, blocked: ['conflict'],
      cycle: { ...noteCycle.cycle, notePagesPending: true, noteConflictPending: true } })
    await store.retry()
    expect(instance.resolveNoteConflicts).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('sends independent decisions once while an ambiguous note remains pending', async () => {
    const { instance, store } = await noteSetup()
    instance.resolveNoteConflicts = vi.fn().mockResolvedValue('pending')
    const waiting = { ...noteCycle, cycle: { ...noteCycle.cycle, noteConflictPending: true } }
    vi.mocked(instance.retry).mockResolvedValueOnce({ ...waiting, cycle: {...waiting.cycle, queuedResolutions: 1} })
      .mockResolvedValue(waiting)
    await store.retry()
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('blocked')
    expect(store.hasRemainingWork).toBe(true)
    await store.dispose()
  })

  it('shares positions only after completing the exchange and keeps content available on older servers', async () => {
    const { instance, store } = await noteSetup()
    instance.syncWorkPositions = vi.fn().mockRejectedValue(new Error('unavailable'))
    vi.mocked(instance.retry).mockResolvedValue(noteCycle)
    expect(store.canLoadWorkPosition(PROJECT)).toBe(true)
    expect(store.canLoadWorkPosition('not-connected')).toBe(false)
    await store.retry()
    expect(instance.syncWorkPositions).toHaveBeenCalledExactlyOnceWith(new Set([PROJECT]), expect.any(AbortSignal))
    expect(store.status).toBe('completed')
    await store.dispose()
    expect(store.canLoadWorkPosition(PROJECT)).toBe(false)
  })

  it('sends dependent decisions after verified echoes without any note conflict', async () => {
    const { instance, store } = await noteSetup()
    const queued = { ...noteCycle, cycle: {...noteCycle.cycle, queuedResolutions: 1}, hasRemainingWork: true }
    vi.mocked(instance.retry).mockResolvedValueOnce(queued).mockResolvedValueOnce(queued).mockResolvedValueOnce(noteCycle)
    await store.retry()
    expect(instance.retry).toHaveBeenCalledTimes(3)
    expect(store.status).toBe('completed')
    vi.mocked(instance.retry).mockResolvedValueOnce(queued).mockRejectedValueOnce(new Error('offline'))
    await expect(store.retry()).rejects.toThrow('offline')
    expect(store.status).toBe('retryable_error')
    await store.dispose()
  })

  it('handles earlier conflicts in background retries and never reports a failed upload as synced', async () => {
    const { instance, store } = await noteSetup()
    const resolve = vi.fn().mockResolvedValue(1)
    instance.resolveNoteConflicts = resolve
    vi.mocked(instance.retry).mockResolvedValueOnce(noteCycle).mockRejectedValueOnce(new Error('failed upload'))
    await expect(store.retry()).rejects.toThrow('failed upload')
    expect(resolve).toHaveBeenCalledExactlyOnceWith([PROJECT])
    expect(store.status).toBe('retryable_error')
    await store.dispose()
  })

  it('waits for complete valid history before comparing versions and for verified publication before success', async () => {
    const { instance, store } = await noteSetup()
    instance.resolveNoteConflicts = vi.fn().mockResolvedValue(0)
    vi.mocked(instance.retry).mockResolvedValueOnce({ ...noteCycle, blocked: ['decrypt_failed'] })
      .mockResolvedValueOnce({ ...noteCycle, cycle: { ...noteCycle.cycle, pulled: [{ ...noteCycle.cycle.pulled[0]!, has_more: true }] } })
    await store.retry()
    await store.retry()
    expect(instance.resolveNoteConflicts).not.toHaveBeenCalled()
    instance.projectNoteAuthority = async () => ({ state:'publication_pending', activated:true, candidates:[] })
    vi.mocked(instance.retry).mockResolvedValue(noteCycle)
    await store.syncAll()
    expect(store.status).toBe('remaining_work')
    expect(store.incompleteSync).toBe(true)
    await store.dispose()
  })

  it('keeps notification failures visible until a verified retry and merges both histories', async () => {
    const { instance, store } = await noteSetup()
    const item = { id: 'native', status: 'new' as const, text: '', tag: null, created_at: null }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue({ unread: [item], read: [], unread_count: 1 })
    const load = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), { code: 'unsupported_history_family' }))
      .mockResolvedValue({ unread: [{ ...item, id: 'remote' }], read: [], unread_count: 1 })
    instance.notificationHistory = load
    await store.syncAll()
    expect(store.status).toBe('completed')
    expect(store.incompleteSync).toBe(false)
    expect(store.failedPhase).toBe('')
    expect(store.notificationSyncError).toBe(true)
    await store.syncAll()
    expect(load).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('completed')
    expect(store.notificationSyncError).toBe(false)
    expect(store.failedPhase).toBe('')
    expect(store.incompleteSync).toBe(false)
    expect(useNotificationsStore().gameHistory.unread.map(i => i.id)).toEqual(['local:native', 'cloud:remote'])
    local.mockRestore()
    await store.dispose()
  })

  it('lets a long notification replay finish once in the background without blocking project sync', async () => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    const publish = vi.spyOn(useNotificationsStore(), 'setGameHistory')
    const log = vi.spyOn(diagnostics, 'record')
    const load = vi.fn(async (signal: AbortSignal, _mark: string[], onReplay?: () => void) => {
      onReplay?.()
      for (let page = 0; page < 6; page++) {
        await new Promise(resolve => setTimeout(resolve, 2_000))
        signal.throwIfAborted()
      }
      return empty
    })
    instance.notificationHistory = load
    vi.useFakeTimers()
    const exchange = store.syncAll()
    await vi.advanceTimersByTimeAsync(10_000)
    await exchange
    expect(store.status).toBe('completed')
    expect(store.syncingAll).toBe(false)
    expect(store.notificationSyncError).toBe(false)
    expect(load.mock.calls[0]![0].aborted).toBe(false)
    expect(publish).not.toHaveBeenCalled()
    // A native reward arrived after the foreground wait. Keep it when the
    // older read completes, without fetching the same cloud pages again.
    const event = { id: 'new', text: 'local', status: 'new' as const, tag: null, created_at: null }
    const latest = { read: [], unread: [event], unread_count: 1 }
    useNotificationsStore().setGameHistory(latest)
    publish.mockClear()
    local.mockResolvedValue(latest)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(publish).toHaveBeenCalledExactlyOnceWith({ ...latest, unread: [{ ...event, id: 'local:new' }] })
    await vi.advanceTimersByTimeAsync(160_000)
    expect(load).toHaveBeenCalledOnce()
    expect(instance.retry).toHaveBeenCalledOnce()
    expect(log.mock.calls.some(([, , code, , data]) => code === 'failed' && sanitizeContext(data).target_type === 'phase_notifications')).toBe(false)
    log.mockRestore()
    local.mockRestore()
    await store.dispose()
  })

  it('recovers after two notification deadlines with one correlation and no duplicate exchange', async () => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    const log = vi.spyOn(diagnostics, 'record')
    const load = vi.fn().mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(empty)
    instance.notificationHistory = load
    vi.useFakeTimers()
    const exchange = store.syncAll()
    await vi.advanceTimersByTimeAsync(10_000)
    await exchange
    expect(store.notificationSyncError).toBe(true)
    await vi.advanceTimersByTimeAsync(150_000 + 10_000)
    expect(load).toHaveBeenCalledTimes(2)
    expect(load.mock.calls[1]![0].aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(load).toHaveBeenCalledTimes(3)
    expect(load.mock.calls.every(([, mark]) => mark.length === 0)).toBe(true)
    expect(store.notificationSyncError).toBe(false)
    expect(instance.retry).toHaveBeenCalledOnce()
    const events = log.mock.calls.filter(([, , , , data]) => sanitizeContext(data).target_type === 'phase_notifications')
    const failures = events.filter(([, , code]) => code === 'failed')
    expect(failures.map(([, , , , data]) => sanitizeContext(data).error_code)).toEqual(['request_timeout', 'request_timeout'])
    const correlation = failures[0]![3]
    expect(correlation).toBeTruthy()
    expect(events.filter(([, , , id]) => id === correlation).map(([, , code]) => code)
      .filter(code => ['failed', 'retrying', 'recovered'].includes(code)))
      .toEqual(['failed', 'retrying', 'failed', 'retrying', 'recovered'])
    log.mockRestore()
    local.mockRestore()
    await store.dispose()
  })

  it('limits stalled background replays and reports only the last timeout', async () => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    const publish = vi.spyOn(useNotificationsStore(), 'setGameHistory')
    const report = vi.fn()
    const consent = vi.spyOn(reports, 'reporterAtStart').mockReturnValue(report)
    const late = deferred<typeof empty>()
    const load = vi.fn((_signal: AbortSignal, _mark: string[], onReplay?: () => void) => {
      onReplay?.()
      return late.promise
    })
    instance.notificationHistory = load
    vi.useFakeTimers()
    const exchange = store.syncAll()
    await vi.advanceTimersByTimeAsync(10_000)
    await exchange
    await vi.advanceTimersByTimeAsync(110_000)
    expect(store.notificationSyncError).toBe(true)
    expect(load.mock.calls[0]![0].aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(150_000 + 120_000 + 300_000 + 119_999)
    expect(load).toHaveBeenCalledTimes(3)
    expect(report).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(report).toHaveBeenCalledExactlyOnceWith('desktop_sync_phase', 'sync', 'sync_phase',
      expect.objectContaining({ name: 'ApiError', code: 'request_timeout', status: 0 }))
    late.resolve(empty)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(load).toHaveBeenCalledTimes(3)
    expect(publish).not.toHaveBeenCalled()
    expect(store.notificationSyncError).toBe(true)
    expect(instance.retry).toHaveBeenCalledOnce()
    consent.mockRestore()
    local.mockRestore()
    await store.dispose()
  })

  it.each(['lock', 'receipt'] as const)('discards a detached replay after a %s without recording a failure', async action => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    const publish = vi.spyOn(useNotificationsStore(), 'setGameHistory')
    const log = vi.spyOn(diagnostics, 'record')
    const late = deferred<typeof empty>()
    const load = vi.fn((_signal: AbortSignal, mark: string[], onReplay?: () => void) => {
      if (mark.length) return Promise.resolve(empty)
      onReplay?.()
      return late.promise
    })
    instance.notificationHistory = load
    vi.useFakeTimers()
    const exchange = store.syncAll()
    await vi.advanceTimersByTimeAsync(10_000)
    await exchange
    const center = store.notificationHistory(new AbortController().signal, [])
    const cancelled = expect(center).rejects.toMatchObject({ name: 'AbortError' })
    if (action === 'lock') await store.lock()
    else await store.notificationHistory(new AbortController().signal, ['item'])
    await cancelled
    expect(load.mock.calls[0]![0].aborted).toBe(true)
    late.resolve(empty)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(load.mock.calls.map(([, mark]) => mark)).toEqual(action === 'lock' ? [[]] : [[], ['item']])
    expect(publish).not.toHaveBeenCalled()
    expect(store.notificationSyncError).toBe(false)
    expect(log).not.toHaveBeenCalledWith('sync', 'sync_phase', 'failed', expect.anything(),
      expect.objectContaining({ target_type: 'phase_notifications' }), expect.anything())
    log.mockRestore()
    local.mockRestore()
    await store.dispose()
  })

  it('discards a retry started during a read receipt when the receipt is confirmed', async () => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    const publish = vi.spyOn(useNotificationsStore(), 'setGameHistory')
    const receipt = deferred<typeof empty>()
    const late = deferred<typeof empty>()
    const load = vi.fn().mockRejectedValueOnce(new ApiError(503, 'api_error', ''))
      .mockReturnValueOnce(receipt.promise).mockReturnValueOnce(late.promise)
    instance.notificationHistory = load
    vi.useFakeTimers()
    await store.syncAll()
    const mark = store.notificationHistory(new AbortController().signal, ['item'])
    await vi.advanceTimersByTimeAsync(150_000)
    expect(load.mock.calls.map(([, ids]) => ids)).toEqual([[], ['item'], []])
    receipt.resolve(empty)
    await mark
    expect(load.mock.calls[2]![0].aborted).toBe(true)
    late.resolve(empty)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(store.notificationSyncError).toBe(false)
    expect(publish).not.toHaveBeenCalled()
    local.mockRestore()
    await store.dispose()
  })

  it.each([[503, 'api_error'], [429, 'recovery_busy'], [409, 'recovery_snapshot_changed']] as const)(
    'replays a transient notification failure (%i) without another project exchange or read receipt', async (status, code) => {
      const { instance, store } = await noteSetup()
      const empty = { unread: [], read: [], unread_count: 0 }
      const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
      instance.notificationHistory = vi.fn().mockRejectedValueOnce(new ApiError(status, code, '')).mockResolvedValue(empty)
      vi.useFakeTimers()
      await store.syncAll()
      expect(store.notificationSyncError).toBe(true)
      await vi.advanceTimersByTimeAsync(150_000)
      expect(instance.notificationHistory).toHaveBeenCalledTimes(2)
      expect(instance.notificationHistory).toHaveBeenLastCalledWith(expect.any(AbortSignal), [], expect.any(Function))
      expect(store.notificationSyncError).toBe(false)
      expect(instance.retry).toHaveBeenCalledOnce()
      local.mockRestore()
      await store.dispose()
    })

  it('records an interrupted notification replay separately, with a redacted status and no new project exchange', async () => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    const log = vi.spyOn(diagnostics, 'record')
    instance.notificationHistory = vi.fn().mockRejectedValueOnce(new ApiError(502, 'PRIVATE_CODE', 'PRIVATE_DETAIL'))
      .mockResolvedValue(empty)
    vi.useFakeTimers()
    await store.syncAll()
    expect(store.status).toBe('completed')
    expect(store.hasRemainingWork).toBe(false)
    expect(store.notificationSyncError).toBe(true)
    expect(log).toHaveBeenCalledWith('sync', 'sync_phase', 'failed', expect.any(String),
      expect.objectContaining({ step: 2, target_type: 'phase_notifications', http_status: 502, retry: true }), 'warning')
    expect(log).toHaveBeenCalledWith('sync', 'sync_phase', 'succeeded', expect.any(String),
      expect.objectContaining({ retry: true }), 'warning')
    expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(instance.notificationHistory).toHaveBeenCalledOnce()
    await store.notificationHistory(new AbortController().signal, [])
    expect(store.notificationSyncError).toBe(false)
    expect(instance.retry).toHaveBeenCalledOnce()
    log.mockRestore()
    local.mockRestore()
    await store.dispose()
  })

  it.each(['local', 'cloud'])('bounds the full %s notification wait even if a command ignores cancellation', async part => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const slow = deferred<typeof empty>()
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    if (part === 'local') local.mockReturnValueOnce(slow.promise)
    const load = vi.fn().mockReturnValue(slow.promise)
    instance.notificationHistory = load
    const publish = vi.spyOn(useNotificationsStore(), 'setGameHistory')
    vi.useFakeTimers()
    const exchange = store.syncAll()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(store.syncingAll).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    await exchange
    expect(store.status).toBe('completed')
    expect(store.notificationSyncError).toBe(true)
    if (part === 'cloud') expect(load.mock.calls[0]![0].aborted).toBe(true)
    slow.resolve(empty)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(publish).not.toHaveBeenCalled()
    expect(load).toHaveBeenCalledTimes(part === 'local' ? 0 : 1)
    expect(instance.retry).toHaveBeenCalledOnce()
    local.mockRestore()
    await store.dispose()
  })

  it('lets the center finish one shared read after the foreground deadline and keeps receipts separate', async () => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const slow = deferred<typeof empty>()
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    const load = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue(empty)
    instance.notificationHistory = load
    vi.useFakeTimers()
    const center = store.notificationHistory(new AbortController().signal, [])
    const exchange = store.syncAll()
    await vi.advanceTimersByTimeAsync(10_000)
    await exchange
    expect(store.notificationSyncError).toBe(true)
    expect(load).toHaveBeenCalledOnce()
    expect(load.mock.calls[0]![0].aborted).toBe(false)
    slow.resolve(empty)
    await center
    expect(store.notificationSyncError).toBe(false)
    await store.notificationHistory(new AbortController().signal, ['item'])
    expect(load).toHaveBeenLastCalledWith(expect.any(AbortSignal), ['item'])
    local.mockRestore()
    await store.dispose()
  })

  it.each(['lock', 'logout', 'dispose'] as const)('cancels the shared notification replay on %s and ignores late data', async action => {
    const { instance, store } = await noteSetup()
    const empty = { unread: [], read: [], unread_count: 0 }
    const slow = deferred<typeof empty>()
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue(empty)
    const load = vi.fn().mockReturnValue(slow.promise)
    instance.notificationHistory = load
    const publish = vi.spyOn(useNotificationsStore(), 'setGameHistory')
    const exchange = store.syncAll()
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    const controller = new AbortController()
    const center = store.notificationHistory(controller.signal, [])
    controller.abort()
    await expect(center).rejects.toMatchObject({ name: 'AbortError' })
    expect(load.mock.calls[0]![0].aborted).toBe(false)
    await store[action]()
    await exchange
    expect(load.mock.calls[0]![0].aborted).toBe(true)
    expect(store.notificationSyncError).toBe(false)
    slow.resolve(empty)
    await Promise.resolve()
    expect(publish).not.toHaveBeenCalled()
    local.mockRestore()
    if (action !== 'dispose') await store.dispose()
  })

  it('keeps project failures primary even when the notification endpoint is unavailable', async () => {
    const { instance, store } = await noteSetup()
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue({ unread: [], read: [], unread_count: 0 })
    instance.projectDocumentAuthority = vi.fn().mockRejectedValue(new Error('document_conflict'))
    instance.notificationHistory = vi.fn().mockRejectedValue(new ApiError(502, 'server_error', ''))
    await store.syncAll()
    expect(store.status).toBe('retryable_error')
    expect(store.incompleteSync).toBe(true)
    expect(store.failedPhase).toBe('Тексты')
    expect(store.notificationSyncError).toBe(true)
    local.mockRestore()
    await store.dispose()
  })

  it('still invalidates an expired session during the notification read', async () => {
    const { instance, store } = await noteSetup()
    const local = vi.spyOn(gameApi, 'notifications').mockResolvedValue({ unread: [], read: [], unread_count: 0 })
    instance.notificationHistory = vi.fn().mockRejectedValue(new ApiError(401, 'invalid_token', ''))
    await store.syncAll()
    expect(store.status).toBe('logged_out')
    expect(store.notificationSyncError).toBe(false)
    local.mockRestore()
    await store.dispose()
  })

  it('cancels a pending receipt on lock even before the notification center unmounts', async () => {
    const { instance, store } = await noteSetup()
    const load = vi.fn().mockReturnValue(new Promise(() => {}))
    instance.notificationHistory = load
    const mark = store.notificationHistory(new AbortController().signal, ['item'])
    const cancelled = expect(mark).rejects.toMatchObject({ name: 'AbortError' })
    await store.lock()
    await cancelled
    expect(load.mock.calls[0]![0].aborted).toBe(true)
    expect(store.notificationSyncError).toBe(false)
    expect(store.status).toBe('key_locked')
    await store.dispose()
  })

  it('enforces renewed legal requirements discovered by a background notification refresh', async () => {
    const { instance, store } = await noteSetup()
    vi.mocked(instance.beginLegalReview).mockResolvedValueOnce(MISSING)
    instance.notificationHistory = vi.fn().mockRejectedValue(new ApiError(451, 'legal_acceptance_required', ''))
    await expect(store.notificationHistory(new AbortController().signal, [])).rejects.toBeInstanceOf(ApiError)
    expect(store.status).toBe('legal_required')
    expect(store.authenticated).toBe(false)
    expect(store.notificationSyncError).toBe(false)
    await store.dispose()
  })

  it('upgrades a notes account before publishing only connected projects', async () => {
    const { instance, store } = await noteSetup()
    vi.mocked(instance.metadataTransportMode).mockResolvedValueOnce(1).mockResolvedValueOnce(2)
    vi.mocked(instance.projectMetadataAuthority)
      .mockResolvedValueOnce({ state: 'local_legacy_only' } as never)
      .mockResolvedValue({ state: 'active' } as never)
    vi.mocked(instance.projectStructuralAuthority).mockResolvedValue({state:'active'} as never)
    const empty = async () => ({ owners: [] })
    Object.assign(instance, {
      projectCoverAuthority: async () => ({active:true}), projectProgressAuthority: empty,
      projectDocumentAuthority: empty, projectMapAuthority: empty,
      projectNoteAuthority: async () => ({state:'active'}), catalogAuthority: async () => ({state:'active'}),
      gameAuthority: async () => ({owners:[{state:'active'}]}),
    })
    await store.syncAll()
    expect(instance.prepareMetadataTransport).toHaveBeenCalledBefore(instance.declareMetadataReaderReady as never)
    expect(instance.declareMetadataReaderReady).toHaveBeenCalledBefore(instance.cutoverMetadataTransport as never)
    expect(instance.beginProjectMetadataMigration).toHaveBeenCalledExactlyOnceWith(PROJECT)
    expect(store.incompleteSync).toBe(false)
    expect(store.status).toBe('completed')
  })

  it('shares one confirmation cycle across independent project captures', async () => {
    const { instance, store } = await noteSetup()
    vi.mocked(instance.metadataTransportMode).mockResolvedValue(3)
    vi.mocked(instance.projectMetadataAuthority).mockResolvedValue({state:'active'} as never)
    vi.mocked(instance.projectStructuralAuthority).mockResolvedValue({state:'active'} as never)
    const authority = () => vi.fn().mockResolvedValueOnce({owners:[{state:'local'}]}).mockResolvedValue({owners:[{state:'active'}]})
    const capture = vi.fn()
    Object.assign(instance, {
      projectCoverAuthority: async () => ({active:true}), projectProgressAuthority: authority(),
      projectDocumentAuthority: authority(), projectMapAuthority: authority(),
      beginProgressMigration: capture, beginDocumentMigration: capture, beginMapMigration: capture,
      projectNoteAuthority: async () => ({state:'candidate_captured', candidates:[]}),
      catalogAuthority: async () => ({state:'active'}), gameAuthority: async () => ({owners:[{state:'active'}]}),
    })
    await store.syncAll()
    expect(capture.mock.calls).toEqual([[PROJECT],[PROJECT],[PROJECT]])
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.incompleteSync).toBe(false)
  })

  it('stops retrying an unchanged cover queue and reports incomplete work', async () => {
    const { instance, store } = await noteSetup()
    vi.mocked(instance.metadataTransportMode).mockResolvedValue(3)
    vi.mocked(instance.projectMetadataAuthority).mockResolvedValue({state:'active'} as never)
    vi.mocked(instance.projectStructuralAuthority).mockResolvedValue({state:'active'} as never)
    const empty = async () => ({ owners: [] })
    Object.assign(instance, {
      projectCoverAuthority: async () => ({active:false, has_local_cover:true, pending:{state:'captured', blocker:'cover_source_invalid'}}),
      projectProgressAuthority: empty, projectDocumentAuthority: empty, projectMapAuthority: empty,
      projectNoteAuthority: async () => ({state:'active'}), catalogAuthority: async () => ({state:'active'}),
      gameAuthority: async () => ({owners:[{state:'active'}]}),
    })
    await store.syncAll()
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.incompleteSync).toBe(true)
    expect(store.status).toBe('remaining_work')
    expect(store.syncingAll).toBe(false)
  })

  it('keeps projects local when the server refuses transport cutover', async () => {
    const { instance, store } = await noteSetup()
    vi.mocked(instance.metadataTransportMode).mockResolvedValue(2)
    vi.mocked(instance.cutoverMetadataTransport).mockRejectedValue(new Error('not_ready'))
    await store.syncAll()
    expect(instance.beginProjectMetadataMigration).not.toHaveBeenCalled()
    expect(store.incompleteSync).toBe(true)
    expect(store.status).not.toBe('completed')
  })

  it('deletes a published progress entry only after its own server echo is applied', async () => {
    const { instance, store } = await noteSetup()
    const before = { owners: [{ entity_id:'project', stage_id:null, state:'active', blocker:null, tips:['head'], local:{chain:'snapshot'}, versions:[{event_id:'head',chain:{base_total:'0.000000',entries:[{entry_id:'first'},{entry_id:'later'}]}}] }] }
    const after = { owners: [{ ...before.owners[0]!, tips:['deleted'], versions:[{event_id:'deleted',chain:{base_total:'0.000000',entries:[{entry_id:'rebased'}]}}] }] }
    instance.projectProgressAuthority = vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(after)
    instance.chooseProgressHistory = vi.fn().mockResolvedValue('deleted')
    await store.removeSyncedProgress(PROJECT,null,'first',['head'])
    expect(instance.chooseProgressHistory).toHaveBeenCalledWith(expect.objectContaining({operation:'tombstone',target_entry_id:'first',rebased_from:['later'],expected_tips:['head']}))
    expect(instance.retry).toHaveBeenCalled()
    vi.mocked(instance.projectProgressAuthority).mockResolvedValue(before as never)
    await expect(store.removeSyncedProgress(PROJECT,null,'first',['head'])).rejects.toThrow('progress_publication_pending')
    await expect(store.removeSyncedProgress(PROJECT,null,'first',['stale'])).rejects.toThrow('progress_expected_head_stale')
  })

  it('preserves a saved Note and retries bounded network failures until recovery', async () => {
    const { instance, store, repository } = await noteSetup()
    vi.useFakeTimers()
    let localText = ''
    bridge.invoke.mockImplementation(async (_command: string, args: { patch: { content: string } }) => {
      localText = args.patch.content
      return { id: 'n', content: localText }
    })
    const offline = new ApiError(0, 'network_error', 'offline')
    vi.mocked(instance.retry).mockRejectedValueOnce(offline).mockRejectedValueOnce(offline).mockResolvedValueOnce(EMPTY_CYCLE)
    await repository.update({ projectId: PROJECT }, 'n', { content: 'saved offline' })
    await vi.advanceTimersByTimeAsync(0)
    expect(localText).toBe('saved offline')
    expect(store.status).toBe('retryable_error')
    expect(store.errorMessage).toBeTruthy()
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(299_999)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(299_999)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    expect(store.status).toBe('completed')
    expect(localText).toBe('saved offline')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    await store.dispose()
  })

  it('bounds unproductive transport retries and resumes when the network returns', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockRejectedValue(new ApiError(0, 'network_error', 'offline'))
    await store.retry().catch(() => undefined)
    await vi.advanceTimersByTimeAsync(6 * 300_000)
    expect(instance.retry).toHaveBeenCalledTimes(4)
    vi.mocked(instance.retry).mockResolvedValue(noteCycle)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(store.status).toBe('completed')
    expect(instance.retry).toHaveBeenCalledTimes(5)
    await store.dispose()
  })

  it('continues a productive document queue after a network recovery without another save', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
      .mockResolvedValueOnce(documentEchoWithNewerDraft).mockResolvedValueOnce(noteCycle)
    for (const listener of bridge.listeners) listener({ payload: PROJECT })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.status).toBe('retryable_error')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it('resumes immediately when the network returns, retaining the deferred note deadline', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    // Nothing else to pull or drain. The deferred note alone keeps work pending.
    const deferredNote: V3Result = {
      ...noteCycle, hasRemainingWork: true,
      cycle: { ...noteCycle.cycle, hasRemainingWork: true, deferredUpload: true,
        pulled: [{ committed_cursor: 1, new_events: 0, replayed_events: 0, has_more: false }] },
    }
    vi.mocked(instance.retry)
      .mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
      .mockResolvedValueOnce(deferredNote)
      .mockResolvedValueOnce(deferredNote)
      .mockResolvedValueOnce(noteCycle)
    await expect(store.retry()).rejects.toBeDefined()
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('remaining_work')
    await vi.advanceTimersByTimeAsync(60_000)
    for (const listener of bridge.listeners) listener({ payload: { accountWrite: true } })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    expect(store.status).toBe('remaining_work')
    await vi.advanceTimersByTimeAsync(240_000)
    expect(instance.retry).toHaveBeenCalledTimes(4)
    expect(store.status).toBe('completed')
    await store.dispose()
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.retry).toHaveBeenCalledTimes(4)
  })

  it('backs off returned network stage failures without parallel cycles or extra attempts on saves', async () => {
    const { instance, store, repository } = await noteSetup()
    vi.useFakeTimers()
    bridge.invoke.mockResolvedValue({ id: 'n', content: 'saved' })
    const networkResult = { ...EMPTY_CYCLE, errors: [{ stage: 'pull', code: 'network_error' }], hasRemainingWork: true }
    const inFlight = deferred<NoteSyncProductionResult>()
    vi.mocked(instance.retry).mockResolvedValueOnce(networkResult).mockReturnValueOnce(inFlight.promise)
    await repository.update({ projectId: PROJECT }, 'n', { content: 'one' })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.status).toBe('retryable_error')
    expect(store.errorMessage).toBeTruthy()
    await repository.update({ projectId: PROJECT }, 'n', { content: 'two' })
    await vi.advanceTimersByTimeAsync(299_999)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    inFlight.resolve(EMPTY_CYCLE)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it.each(['lock', 'logout', 'pause'] as const)('cancels a scheduled recovery on %s', async action => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    await expect(store.retry()).rejects.toBeDefined()
    if (action === 'lock') await store.lock()
    else if (action === 'logout') await store.logout()
    else await store.pauseProject(PROJECT)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('keeps scheduled recovery for the other project and ignores writes to the paused one', async () => {
    const { instance, store, repository } = await noteSetup()
    const other = { ...bootstrapRecord(), project_id: 'other' }
    vi.mocked(instance.reconcileProjects).mockResolvedValueOnce(registry({ local: [bootstrapRecord(), other] }))
    await store.refreshProjects()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    await expect(store.retry()).rejects.toBeDefined()
    const mixed = registry({ local: [bootstrapRecord('paused'), other] })
    vi.mocked(instance.setProjectPaused).mockResolvedValue(mixed)
    vi.mocked(instance.reconcileProjects).mockResolvedValue(mixed)
    await store.pauseProject(PROJECT)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    bridge.invoke.mockResolvedValue({ id: 'n', content: 'saved' })
    await repository.update({ projectId: PROJECT }, 'n', { content: 'local' })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    await repository.update({ projectId: 'other' }, 'n', { content: 'shared' })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    await store.dispose()
  })

  it('cancels a recovery already waiting behind bootstrap when sync is paused', async () => {
    const { instance, store, connected } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    await expect(store.retry()).rejects.toBeDefined()
    const bootstrap = deferred<CloudProjectBootstrapProgress>()
    vi.mocked(instance.bootstrapLocalProject).mockReturnValueOnce(bootstrap.promise)
    const project = store.bootstrapProject(PROJECT)
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.bootstrapLocalProject).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(300_000)
    await store.pauseProject(PROJECT)
    bootstrap.resolve(progress(connected))
    await project
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it.each([
    new ApiError(401, 'invalid_token', 'unauthorized'),
    new ApiError(503, 'note_readers_not_ready', 'blocked'),
    new Error('corrupt data'),
  ])('does not auto-retry authentication, capability or data failures', async error => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockRejectedValueOnce(error)
    await expect(store.retry()).rejects.toBeDefined()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('does not retry a network result mixed with a security blocker', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockResolvedValueOnce({ ...EMPTY_CYCLE, blocked: ['capability_blocked'], errors: [{ stage: 'pull', code: 'network_error' }] })
    await store.retry()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('blocked')
    await store.dispose()
  })

  it.each(['invalid_token', 'malformed_receipt', 'note_readers_not_ready'])('does not retry mixed network and %s stage errors', async code => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockResolvedValueOnce({ ...EMPTY_CYCLE, errors: [{ stage: 'pull', code: 'network_error' }, { stage: 'apply', code }] })
    await store.retry()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('stops after three delayed attempts during a long outage and disconnects on logout', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockRejectedValue(new ApiError(0, 'network_error', 'offline'))
    await expect(store.retry()).rejects.toBeDefined()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(instance.retry).toHaveBeenCalledTimes(4)
    await store.logout()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(instance.retry).toHaveBeenCalledTimes(4)
    await store.dispose()
  })

  it('defers saves made during a failing cycle to the scheduled recovery', async () => {
    const { instance, store, repository } = await noteSetup()
    vi.useFakeTimers()
    bridge.invoke.mockResolvedValue({ id: 'n', content: 'saved' })
    let reject!: (error: Error) => void
    vi.mocked(instance.retry).mockReturnValueOnce(new Promise((_, fail) => { reject = fail })).mockResolvedValueOnce(EMPTY_CYCLE)
    await repository.update({ projectId: PROJECT }, 'n', { content: 'one' })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await repository.update({ projectId: PROJECT }, 'n', { content: 'two' })
    reject(new ApiError(0, 'network_error', 'offline'))
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it('starts a cycle only after a successful local note command; failed and incoming changes do not trigger it', async () => {
    const { instance, store, repository } = await noteSetup()
    const write = deferred<{ id: string, content: string }>()
    bridge.invoke.mockReturnValueOnce(write.promise)
    const saved = repository.update({ projectId: PROJECT }, 'n', { content: 'local text' })
    await Promise.resolve()
    expect(instance.retry).not.toHaveBeenCalled()
    write.resolve({ id: 'n', content: 'local text' })
    expect(await saved).toMatchObject({ content: 'local text' })
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(store.status).toBe('completed'))
    bridge.invoke.mockRejectedValueOnce(new Error('write failed'))
    await expect(repository.update({ projectId: PROJECT }, 'n', { content: 'lost' })).rejects.toThrow('write failed')
    announceDataChange('projects')
    await Promise.resolve(); await Promise.resolve()
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('coalesces writes during a cycle into a trailing cycle and preserves committed text on network failure', async () => {
    const { instance, store, repository } = await noteSetup()
    let text = ''
    bridge.invoke.mockImplementation(async (_command: string, args: { patch: { content: string } }) => {
      text = args.patch.content
      return { id: 'n', content: text }
    })
    const firstCycle = deferred<NoteSyncProductionResult>()
    vi.mocked(instance.retry).mockReturnValueOnce(firstCycle.promise).mockRejectedValueOnce(new ApiError(0, 'offline', 'offline'))
    await repository.update({ projectId: PROJECT }, 'n', { content: 'one' })
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    await Promise.all(['two', 'three', 'four'].map(content => repository.update({ projectId: PROJECT }, 'n', { content })))
    expect(instance.retry).toHaveBeenCalledTimes(1)
    firstCycle.resolve(EMPTY_CYCLE)
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(store.status).toBe('retryable_error'))
    expect(text).toBe('four')
    expect(store.errorMessage).toBeTruthy()
    await store.dispose()
  })

  it('does not schedule a local-only or locked project, and cancels queued saves on logout', async () => {
    const { instance, store, repository } = await noteSetup()
    bridge.invoke.mockResolvedValue({ id: 'n', content: 'saved' })
    await repository.update({ projectId: 'local-only' }, 'n', { content: 'saved' })
    await Promise.resolve(); await Promise.resolve()
    expect(instance.retry).not.toHaveBeenCalled()
    const active = deferred<NoteSyncProductionResult>()
    vi.mocked(instance.retry).mockReturnValueOnce(active.promise)
    const manual = store.retry()
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    await repository.update({ projectId: PROJECT }, 'n', { content: 'saved' })
    await store.logout(); active.resolve(EMPTY_CYCLE); await manual
    await Promise.resolve(); await Promise.resolve()
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await store.login('user', 'password')
    await repository.update({ projectId: PROJECT }, 'n', { content: 'locked' })
    await Promise.resolve(); await Promise.resolve()
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it.each(['bootstrap', 'import'] as const)('runs a committed note save after %s completes', async operation => {
    const { instance, store, repository, connected } = await noteSetup()
    const boot = deferred<CloudProjectBootstrapProgress>()
    const worker = operation === 'bootstrap' ? instance.bootstrapLocalProject : instance.importRemoteProject
    vi.mocked(worker).mockReturnValueOnce(boot.promise)
    bridge.invoke.mockResolvedValue({ id: 'n', content: 'saved' })
    const project = operation === 'bootstrap' ? store.bootstrapProject(PROJECT) : store.importProject(PROJECT, 'Project')
    await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1))
    await repository.update({ projectId: PROJECT }, 'n', { content: 'saved' })
    expect(instance.retry).not.toHaveBeenCalled()
    boot.resolve(progress(connected)); await project
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    await store.dispose()
  })

  it('starts one C21 cycle after unlocking a connected project, and never for local-only projects', async () => {
    const instance = runtime()
    const connected = registry({ local: [bootstrapRecord()] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: connected })
    const cycle = deferred<NoteSyncProductionResult>()
    vi.mocked(instance.retry).mockReturnValue(cycle.promise)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize(); await store.login('user', 'password')
    await Promise.all([store.unlock('key'), store.unlock('key')])
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    await store.unlock('key')
    expect(instance.unlock).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    cycle.resolve(EMPTY_CYCLE)
    await vi.waitFor(() => expect(store.status).toBe('completed'))
    await store.lock()
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: READY_REGISTRY })
    await store.unlock('key')
    expect(instance.retry).toHaveBeenCalledTimes(1)
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('does not start a cycle for a failed unlock or a blocked registry', async () => {
    const instance = runtime()
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize(); await store.login('user', 'password')
    vi.mocked(instance.unlock).mockRejectedValueOnce(new Error('locked'))
    await expect(store.unlock('bad')).rejects.toThrow('locked')
    vi.mocked(instance.unlock).mockResolvedValueOnce({ identity: {} as never, registry: registry({ readyForNormalCycle: false, local: [bootstrapRecord('paused')] }) })
    await store.unlock('key')
    expect(instance.retry).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('does not start a cycle if logout occurs while unlock is pending', async () => {
    const instance = runtime()
    const pendingUnlock = deferred<Awaited<ReturnType<CloudSessionRuntime['unlock']>>>()
    vi.mocked(instance.unlock).mockReturnValue(pendingUnlock.promise)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize(); await store.login('user', 'password')
    const unlocking = store.unlock('key')
    await store.logout()
    pendingUnlock.resolve({ identity: {} as never, registry: registry({ local: [bootstrapRecord()] }) })
    await unlocking
    expect(instance.retry).not.toHaveBeenCalled()
    expect(store.status).toBe('logged_out')
    await store.dispose()
  })

  it('serializes bootstrap and retry in both directions and cancels queued work after logout', async () => {
    const instance = runtime(); const connected = registry({ local: [bootstrapRecord()] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: connected })
    const cycle = deferred<NoteSyncProductionResult>()
    vi.mocked(instance.retry).mockReturnValueOnce(cycle.promise)
    const bootstrap = deferred<CloudProjectBootstrapProgress>()
    vi.mocked(instance.bootstrapLocalProject).mockReturnValue(bootstrap.promise)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize(); await store.login('user', 'password'); await store.unlock('key')
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    const project = store.bootstrapProject(PROJECT)
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    cycle.resolve(EMPTY_CYCLE)
    await vi.waitFor(() => expect(instance.bootstrapLocalProject).toHaveBeenCalledTimes(1))
    const retry = store.retry()
    expect(instance.retry).toHaveBeenCalledTimes(1)
    await store.logout()
    bootstrap.resolve(progress(connected))
    await Promise.all([project, retry])
    expect(instance.retry).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('logged_out')
    await store.dispose()
  })

  it('reports an automatic network failure without leaving the unlock UI busy', async () => {
    const instance = runtime()
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: registry({ local: [bootstrapRecord()] }) })
    vi.mocked(instance.retry).mockRejectedValue(new ApiError(0, 'offline', 'offline'))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize(); await store.login('user', 'password'); await store.unlock('key')
    await vi.waitFor(() => expect(store.status).toBe('retryable_error'))
    expect(store.busy).toBe(false)
    expect(store.errorMessage).toBeTruthy()
    await store.dispose()
  })

  it('runs retry after an active import finishes and drops a queued retry on lock', async () => {
    const instance = runtime()
    const importing = deferred<CloudProjectBootstrapProgress>()
    vi.mocked(instance.importRemoteProject).mockReturnValue(importing.promise)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize(); await store.login('user', 'password'); await store.unlock('key')
    const project = store.importProject(PROJECT, 'Project')
    await vi.waitFor(() => expect(instance.importRemoteProject).toHaveBeenCalledTimes(1))
    const retry = store.retry()
    expect(instance.retry).not.toHaveBeenCalled()
    importing.resolve(progress(registry()))
    await Promise.all([project, retry])
    expect(instance.retry).toHaveBeenCalledTimes(1)
    const nextImport = deferred<CloudProjectBootstrapProgress>()
    vi.mocked(instance.importRemoteProject).mockReturnValue(nextImport.promise)
    const nextProject = store.importProject(PROJECT, 'Project')
    await vi.waitFor(() => expect(instance.importRemoteProject).toHaveBeenCalledTimes(2))
    const queued = store.retry()
    await store.lock()
    nextImport.resolve(progress(registry()))
    await Promise.all([nextProject, queued])
    expect(instance.retry).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('key_locked')
    await expect(store.retry()).rejects.toThrow('Cloud session must be unlocked')
    await store.dispose()
  })

  it('automatically retries only an already activated durable cover after ordinary save', async () => {
    const instance=runtime()
    instance.projectCoverAuthority=vi.fn().mockResolvedValue({metadata_state:'active',active:false,has_local_cover:true,blockers:[],pending:null})
    configureCloudSessionRuntimeFactoryForTests(()=>instance)
    const store=useCloudSessionStore();store.initialize()
    await store.login('normal-user','password');await store.unlock('encryption-password')
    await store.syncSavedCover(PROJECT)
    expect(instance.retry).not.toHaveBeenCalled()
    vi.mocked(instance.projectCoverAuthority).mockResolvedValue({metadata_state:'active',active:true,blockers:[],pending:{state:'uploaded',blocker:null}})
    await store.syncSavedCover(PROJECT)
    expect(instance.retry).toHaveBeenCalledOnce()
    expect(instance.beginProjectMetadataMigration).not.toHaveBeenCalled()
    await store.lock();await store.syncSavedCover(PROJECT)
    expect(instance.retry).toHaveBeenCalledOnce()
  })

  it('does not migrate or reconcile metadata on login, unlock or project listing', async () => {
    const instance = runtime()
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'password'); await store.unlock('encryption-password'); await store.refreshProjects()
    expect(instance.beginProjectMetadataMigration).not.toHaveBeenCalled()
    expect(instance.adoptProjectMetadata).not.toHaveBeenCalled()
    expect(instance.decideProjectMetadata).not.toHaveBeenCalled()
    expect(instance.projectMetadataAuthority).not.toHaveBeenCalled()
  })

  it('does not restore metadata transport state after logout during explicit preparation', async () => {
    const instance = runtime(); const pending = deferred<void>()
    vi.mocked(instance.prepareMetadataTransport).mockReturnValue(pending.promise)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'password'); await store.unlock('encryption-password')
    const preparation = store.prepareMetadataTransport()
    await store.logout(); pending.resolve(); await preparation
    expect(store.metadataTransportMode).toBeNull()
    expect(store.metadataAuthority).toEqual({})
  })

  it('constructs exactly one desktop runtime and exposes no transient key material in Pinia state', () => {
    const instance = runtime()
    const factory = vi.fn(() => instance)
    configureCloudSessionRuntimeFactoryForTests(factory)
    const store = useCloudSessionStore()

    store.initialize(); store.initialize()

    expect(factory).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('logged_out')
    expect(Object.keys(store.$state)).not.toEqual(expect.arrayContaining([
      'runtime', 'pending', 'recoveryKey', 'encryptionPassword', 'accountPassword', 'amk', 'kek',
    ]))
  })

  it('does not construct a cloud runtime outside Tauri', () => {
    vi.mocked(currentPlatform).mockReturnValue('web')
    const factory = vi.fn(() => runtime())
    configureCloudSessionRuntimeFactoryForTests(factory)
    const store = useCloudSessionStore()
    store.initialize()
    expect(factory).not.toHaveBeenCalled()
    expect(store.status).toBe('unavailable')
  })

  it('orders login, Recovery Key confirmation, then immutable provisioning POST', async () => {
    const instance = runtime(UNPROVISIONED)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()

    await store.login('normal-user', 'account-password')
    expect(store.status).toBe('provisioning')
    const display = await store.prepareProvisioning('separate-e2ee-password')
    expect(display).toEqual(new Uint8Array([1, 2, 3]))
    expect(instance.submitCryptoProvisioning).not.toHaveBeenCalled()

    await store.submitProvisioning()
    expect((instance.beginCryptoProvisioning as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!)
      .toBeLessThan((instance.submitCryptoProvisioning as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!)
    expect(store.status).toBe('key_locked')
    expect(store.hasProvisionedKey).toBe(true)
  })

  it('keeps the pending immutable request for a safe lost-response retry and blocks conflicting state', async () => {
    const instance = runtime(UNPROVISIONED)
    const retained = pending()
    ;(instance.beginCryptoProvisioning as ReturnType<typeof vi.fn>).mockResolvedValue(retained)
    ;(instance.submitCryptoProvisioning as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error('network unknown'))
      .mockResolvedValueOnce(PROVISIONED)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.prepareProvisioning('separate-e2ee-password')

    await expect(store.submitProvisioning()).rejects.toThrow('network unknown')
    await store.submitProvisioning()
    expect(instance.beginCryptoProvisioning).toHaveBeenCalledTimes(1)
    expect(instance.submitCryptoProvisioning).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('key_locked')
  })

  it('locks and invalidates the visible session after a 401 without retaining onboarding material', async () => {
    const instance = runtime(UNPROVISIONED)
    const retained = pending()
    ;(instance.beginCryptoProvisioning as ReturnType<typeof vi.fn>).mockResolvedValue(retained)
    ;(instance.submitCryptoProvisioning as ReturnType<typeof vi.fn>).mockRejectedValue(new ApiError(401, 'unauthorized', 'expired'))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.prepareProvisioning('separate-e2ee-password')

    await expect(store.submitProvisioning()).rejects.toBeDefined()
    expect(store.status).toBe('logged_out')
    expect(store.username).toBeNull()
    expect(store.busy).toBe(false)
    expect(retained.dispose).toHaveBeenCalled()
  })

  it('disposes a pending setup on logout or account switch and surfaces immutable conflicts as blocked', async () => {
    const instance = runtime(UNPROVISIONED)
    const retained = pending()
    ;(instance.beginCryptoProvisioning as ReturnType<typeof vi.fn>).mockResolvedValue(retained)
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('first-user', 'account-password')
    await store.prepareProvisioning('separate-e2ee-password')
    await store.login('second-user', 'account-password')
    expect(retained.dispose).toHaveBeenCalled()

    const conflicting = pending()
    ;(instance.beginCryptoProvisioning as ReturnType<typeof vi.fn>).mockResolvedValue(conflicting)
    ;(instance.submitCryptoProvisioning as ReturnType<typeof vi.fn>)
      .mockRejectedValue(new AccountCryptoProvisioningConflictError())
    await store.prepareProvisioning('second-e2ee-password')
    await expect(store.submitProvisioning()).rejects.toBeInstanceOf(AccountCryptoProvisioningConflictError)
    expect(store.status).toBe('blocked')
    await store.logout()
    expect(conflicting.dispose).toHaveBeenCalled()
    expect(store.status).toBe('logged_out')
  })

  it('uses a single flight and reports bounded-cycle status without claiming global sync', async () => {
    const instance = runtime()
    let resolve!: (value: NoteSyncProductionResult) => void
    ;(instance.retry as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(done => { resolve = done }))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.unlock('encryption-password')

    const first = store.retry(); const second = store.retry()
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(1))
    resolve({ ...EMPTY_CYCLE, hasRemainingWork: true })
    await Promise.all([first, second])
    expect(store.status).toBe('remaining_work')
    expect(store.hasRemainingWork).toBe(true)
  })

  it('does not start a cycle on unlock and exposes an unreconciled registry as blocked', async () => {
    const instance = runtime()
    ;(instance.unlock as ReturnType<typeof vi.fn>).mockResolvedValue({
      identity: {}, registry: {
        ...READY_REGISTRY, readyForCycle: false, readyForNormalCycle: false,
        reasons: ['missing_local_binding:remote-project'],
      },
    })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.unlock('separate-e2ee-password')

    expect(instance.retry).not.toHaveBeenCalled()
    expect(store.status).toBe('blocked')
    expect(store.blockedEvents).toEqual(['Некоторые данные проекта ещё не получены. Синхронизация продолжится после их получения.'])
    expect(store.lastCycleAt).toBeNull()
  })

  it('keeps projects local-only until native preflight and a separate explicit confirmation', async () => {
    const instance = runtime()
    const ready = registry({
      remote: [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active', initial_event_count: 1, initial_max_server_sequence: 1 }],
      local: [bootstrapRecord()],
    })
    ;(instance.bootstrapLocalProject as ReturnType<typeof vi.fn>).mockResolvedValue(progress(ready))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Роман' }])
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.unlock('e2ee-password')

    expect(store.projects).toMatchObject([{ projectId: PROJECT, status: 'local_only', connectionAvailable: true }])
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    await expect(store.prepareProjectConnection(PROJECT)).resolves.toBe(true)
    expect(instance.preflightLocalProject).toHaveBeenCalledWith(PROJECT)
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()

    await store.bootstrapProject(PROJECT)
    await vi.waitFor(() => expect(instance.bootstrapLocalProject).toHaveBeenCalledTimes(1))
    expect(store.projects).toMatchObject([{ projectId: PROJECT, status: 'initial_sync_completed' }])
    expect(JSON.stringify(store.$state)).not.toContain(TOKEN)
  })

  it('blocks the whole project before registration when one Note is unsupported', async () => {
    const instance = runtime()
    ;(instance.preflightLocalProject as ReturnType<typeof vi.fn>).mockResolvedValue([
      { note_id: 'note-id', code: 'dependency_not_synced' },
    ])
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Роман' }])
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.unlock('e2ee-password')

    expect(store.projects[0]).toMatchObject({ status: 'unsupported', connectionAvailable: false })
    await expect(store.prepareProjectConnection(PROJECT)).resolves.toBe(false)
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
  })

  it.each(['manual', 'write'])('repairs a new second-device binding during %s sync and retries the interrupted exchange', async trigger => {
    const { instance, store, connected } = await noteSetup()
    const id = 'private-remote-project'
    const remote = { project_id: id, bootstrap_id: 'private-token', origin_device_id: 'other', state: 'active' as const,
      initial_event_count: 0, initial_max_server_sequence: 0 }
    const missing = registry({ ...connected, remote: [remote], readyForCycle: false, readyForNormalCycle: false,
      reasons: [`missing_local_binding:${id}`] })
    const imported = { ...bootstrapRecord('ready', 'import_remote'), project_id: id, bootstrap_id: remote.bootstrap_id }
    const ready = registry({ remote: [remote], local: [...connected.local, imported] })
    vi.mocked(instance.retry).mockRejectedValueOnce(new CloudProjectBootstrapBlockedError('missing_local_binding', missing))
    vi.mocked(instance.reconcileProjects).mockResolvedValue(ready)
    vi.mocked(instance.importRemoteProject).mockImplementation(async () => {
      expect(store.canRunCycle).toBe(false)
      configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Project' }, { id, name: 'New' }])
      return progress(ready, imported)
    })
    if (trigger === 'manual') await Promise.all([store.syncAll(), store.syncAll()])
    else {
      for (const listener of bridge.listeners) listener({ payload: PROJECT })
      await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(2))
    }
    expect(instance.importRemoteProject).toHaveBeenCalledExactlyOnceWith(id, undefined, expect.any(Function))
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    expect(instance.recoverExistingProject).not.toHaveBeenCalled()
    expect(JSON.stringify(store.$state)).not.toContain('private-token')
    expect(store.projectBindingWarning).toBeNull()
    expect(store.incompleteSync).toBe(false)
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it('waits for registration, resumes bounded history and retries after reconnect without manual input', async () => {
    vi.useFakeTimers()
    const instance = runtime()
    activeOwners(instance)
    const remote = { project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'initializing' as const,
      initial_event_count: null, initial_max_server_sequence: null }
    const missing = registry({ remote: [remote], readyForCycle: false, readyForNormalCycle: false,
      reasons: [`missing_local_binding:${PROJECT}`] })
    const active = { ...missing, remote: [{ ...remote, state: 'active' as const, initial_event_count: 0, initial_max_server_sequence: 0 }] }
    const ready = registry({ remote: active.remote, local: [bootstrapRecord('ready', 'import_remote')] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: missing })
    vi.mocked(instance.reconcileProjects).mockResolvedValueOnce(missing).mockResolvedValue(active)
    vi.mocked(instance.importRemoteProject).mockRejectedValueOnce(new MetadataImportContinuationError(16))
      .mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
      .mockImplementationOnce(async () => {
        configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Book' }])
        vi.mocked(instance.reconcileProjects).mockResolvedValue(ready)
        return progress(ready, ready.local[0]!)
      })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('user', 'password')
    await store.unlock('key')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.projectBindingWarning).toContain('на другом устройстве')
    expect(store.projects[0]?.connectionAvailable).toBe(false)
    expect(instance.importRemoteProject).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.projectBindingWarning).toContain('автоматически')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(instance.retry).not.toHaveBeenCalled()
    expect(store.lastCycleAt).toBeNull()
    expect(store.projectBindingWarning).toContain('автоматически')
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.importRemoteProject).toHaveBeenCalledTimes(3)
    expect(instance.retry).toHaveBeenCalledOnce()
    expect(store.status).toBe('completed')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.retry).toHaveBeenCalledOnce()
    await store.dispose()
  })

  it('resumes saved metadata pages immediately and backs off at a repeated cursor without counting it as an ACK', async () => {
    vi.useFakeTimers()
    const instance = runtime()
    const missing = registry({ currentCursor: 538, readyForCycle: false, readyForNormalCycle: false,
      reasons: ['missing_local_binding:' + PROJECT], remote: [{ project_id: PROJECT, bootstrap_id: TOKEN,
        origin_device_id: DEVICE, state: 'active', initial_event_count: 1, initial_max_server_sequence: 1 }] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: missing })
    vi.mocked(instance.reconcileProjects).mockResolvedValue(missing)
    vi.mocked(instance.importRemoteProject).mockRejectedValueOnce(new MetadataImportContinuationError(16))
      .mockRejectedValue(new MetadataImportContinuationError(32))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('user', 'password')
    await store.unlock('key')
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.importRemoteProject).toHaveBeenCalledTimes(3)
    expect(store.bindingProgress).toEqual({ state: 'waiting', confirmed: null, total: 538 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(instance.importRemoteProject).toHaveBeenCalledTimes(3)
    expect(instance.retry).not.toHaveBeenCalled()
    await store.lock()
    expect(store.bindingProgress).toBeNull()
    await store.dispose()
  })

  it('keeps the confirmed count when a history reader returns an offline result', async () => {
    vi.useFakeTimers()
    const instance = runtime()
    const project = bootstrapRecord('captured', 'import_remote')
    const partial = registry({ currentCursor: 538, readyForNormalCycle: false, local: [project],
      remote: [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE,
        state: 'active', initial_event_count: 1, initial_max_server_sequence: 1 }] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: partial })
    vi.mocked(instance.reconcileProjects).mockResolvedValue(partial)
    vi.mocked(instance.recoverExistingProject).mockImplementation(async (_id, _name, report) => {
      report?.('remaining_work', { confirmed: 65, total: 538 })
      return { project, registry: partial, hasRemainingWork: true,
        cycle: { ...EMPTY_CYCLE, errors: [{ stage: 'pull', code: 'request_timeout' }] } }
    })
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Local' }])
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('user', 'password')
    await store.unlock('key')
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.recoverExistingProject).toHaveBeenCalledOnce()
    expect(store.bindingProgress).toEqual({ state: 'offline', confirmed: 65, total: 538 })
    expect(store.canRunCycle).toBe(false)
    await store.logout()
    expect(store.bindingProgress).toBeNull()
    await store.dispose()
  })

  it('schedules missing projects discovered after the pull and stops on lock even after a partial import', async () => {
    const { instance, store, connected } = await noteSetup()
    vi.useFakeTimers()
    const remote = ['first', 'second'].map(id => ({
      project_id: id, bootstrap_id: id, origin_device_id: DEVICE, state: 'active' as const,
      initial_event_count: 0, initial_max_server_sequence: 0,
    }))
    const missing = registry({ ...connected, remote, readyForCycle: false, readyForNormalCycle: false,
      reasons: remote.map(item => `missing_local_binding:${item.project_id}`) })
    const imported = { ...bootstrapRecord('captured', 'import_remote'), bootstrap_id: 'second', project_id: 'second' }
    const partial = { ...missing, local: [...connected.local, imported], reasons: ['missing_local_binding:first'] }
    vi.mocked(instance.reconcileProjects).mockResolvedValue(missing)
    vi.mocked(instance.importRemoteProject).mockRejectedValueOnce(new MetadataImportContinuationError(16))
      .mockResolvedValueOnce({ project: imported, registry: partial, hasRemainingWork: true })
    await store.syncAll()
    expect(instance.importRemoteProject).not.toHaveBeenCalled()
    expect(store.projectBindingWarning).toContain('автоматически')
    expect(store.bindingProgress?.state).toBe('waiting')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(vi.mocked(instance.importRemoteProject).mock.calls).toEqual([
      ['first', undefined, expect.any(Function)], ['second', undefined, expect.any(Function)],
    ])
    expect(store.canRunCycle).toBe(false)
    expect(instance.retry).toHaveBeenCalledOnce()
    await store.lock()
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.importRemoteProject).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('key_locked')
    await store.dispose()
  })

  it('keeps new registry blockers after a successful pull and reports only counts of each missing binding', async () => {
    const { instance, store, connected } = await noteSetup()
    const remote = { bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active' as const,
      initial_event_count: 0, initial_max_server_sequence: 0 }
    const projects = [
      { ...remote, project_id: 'local-only' },
      { ...remote, project_id: 'private-active' },
      { ...remote, project_id: 'private-initializing', state: 'initializing' as const },
    ]
    vi.mocked(instance.reconcileProjects).mockResolvedValueOnce(registry({
      ...connected, readyForCycle: false, readyForNormalCycle: false, remote: projects,
      reasons: projects.map(p => `missing_local_binding:${p.project_id}`),
    }))
    const record = vi.spyOn(diagnostics, 'record')
    try {
      await store.syncAll()
      expect(store.status).toBe('blocked')
      expect(store.canRunCycle).toBe(false)
      expect(store.projectBindingWarning).toContain('на другом устройстве')
      expect(instance.importRemoteProject).not.toHaveBeenCalled()
      expect(instance.declareMetadataReaderReady).not.toHaveBeenCalled()
      expect(record).toHaveBeenCalledWith('sync', 'sync_phase', 'blocker', expect.any(String),
        expect.objectContaining({ error_code: 'missing_local_binding', count: 1, pending: 1, conflicts: 1 }), 'warning')
      expect(JSON.stringify(record.mock.calls)).not.toMatch(/local-only|private-active|private-initializing/)
    } finally {
      record.mockRestore()
      await store.dispose()
    }
  })

  it('drops a failed preflight if the account is locked while local projects load', async () => {
    const { instance, store } = await noteSetup()
    const local = deferred<Array<{ id: string, name: string }>>()
    const load = vi.fn(() => local.promise)
    configureCloudSessionProjectLoaderForTests(load)
    const missing = registry({ readyForCycle: false, readyForNormalCycle: false,
      reasons: [`missing_local_binding:${PROJECT}`], remote: [{ project_id: PROJECT, bootstrap_id: TOKEN,
        origin_device_id: DEVICE, state: 'active', initial_event_count: 1, initial_max_server_sequence: 1 }] })
    vi.mocked(instance.retry).mockRejectedValueOnce(new CloudProjectBootstrapBlockedError('missing_local_binding', missing))
    const full = store.syncAll()
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    await store.lock()
    local.resolve([{ id: PROJECT, name: 'Private' }])
    await full
    expect(store.status).toBe('key_locked')
    expect(store.canRunCycle).toBe(false)
    expect(store.projectBindingWarning).toBeNull()
    expect(store.projects).toEqual([])
    await store.dispose()
  })

  it.each(['import_remote', 'upload_existing'] as const)('resumes a confirmed %s after restart without another connection', async mode => {
    const instance = runtime()
    activeOwners(instance)
    const project = bootstrapRecord(mode === 'import_remote' ? 'captured' : 'completing', mode)
    const ready = bootstrapRecord('ready', mode)
    const remote = [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active' as const,
      initial_event_count: 1, initial_max_server_sequence: 1 }]
    const initial = registry({ readyForNormalCycle: false, local: [project], remote })
    const connected = registry({ local: [ready], remote })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: initial })
    vi.mocked(instance.reconcileProjects).mockResolvedValueOnce(initial).mockResolvedValue(connected)
    vi.mocked(instance.recoverExistingProject).mockResolvedValue(progress(connected, ready))
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Local' }])
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('user', 'password')
    await store.unlock('key')
    await vi.waitFor(() => expect(store.syncingAll).toBe(false))
    expect(instance.recoverExistingProject).toHaveBeenCalledExactlyOnceWith(PROJECT, 'Local', expect.any(Function))
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    expect(instance.importRemoteProject).not.toHaveBeenCalled()
    expect(instance.declareMetadataReaderReady).toHaveBeenCalledOnce()
    expect(store.status).toBe('completed')
    expect(store.projects[0]?.status).toBe('initial_sync_completed')
    await store.dispose()
  })

  it('automatically restores proven local and missing remote copies on unlock, then exchanges all projects', async () => {
    const instance = runtime()
    activeOwners(instance)
    const remote = { project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active' as const,
      initial_event_count: 1, initial_max_server_sequence: 1 }
    const other = { ...remote, project_id: 'new', bootstrap_id: 'new-token' }
    const missing = registry({ readyForCycle: false, readyForNormalCycle: false,
      reasons: [`missing_local_binding:${PROJECT}`, 'missing_local_binding:new'], remote: [remote, other] })
    const captured = bootstrapRecord('completing')
    const partial = { ...missing, reasons: ['missing_local_binding:new'], local: [captured] }
    const imported = { ...bootstrapRecord('ready', 'import_remote'), project_id: 'new', bootstrap_id: other.bootstrap_id }
    const ready = registry({ remote: missing.remote, local: [bootstrapRecord(), imported] })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: missing })
    vi.mocked(instance.reconcileProjects).mockResolvedValueOnce(missing).mockResolvedValue(ready)
    vi.mocked(instance.recoverExistingProject).mockResolvedValue({ project: captured, registry: partial, hasRemainingWork: true })
    const local = [{ id: PROJECT, name: 'Unsent rename' }, { id: 'offline', name: 'Private' }]
    vi.mocked(instance.importRemoteProject).mockImplementation(async () => {
      expect(instance.retry).not.toHaveBeenCalled()
      local.push({ id: 'new', name: 'Authenticated' })
      return progress(ready, imported)
    })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => local)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('user', 'password')
    const changes: string[] = []
    const onChange = (event: Event) => changes.push((event as CustomEvent<string>).detail)
    window.addEventListener('nfprogress:data-changed', onChange)
    await store.unlock('key')
    await vi.waitFor(() => expect(store.syncingAll).toBe(false))
    window.removeEventListener('nfprogress:data-changed', onChange)
    expect(changes).toContain('projects')
    expect(instance.recoverExistingProject).toHaveBeenCalledExactlyOnceWith(PROJECT, 'Unsent rename', expect.any(Function))
    expect(instance.importRemoteProject).toHaveBeenCalledExactlyOnceWith('new', undefined, expect.any(Function))
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    expect(store.projects).toContainEqual(expect.objectContaining({ projectId: 'offline', status: 'local_only' }))
    expect(store.projects).toContainEqual(expect.objectContaining({ projectId: 'new', status: 'initial_sync_completed' }))
    expect(instance.retry).toHaveBeenCalledOnce()
    expect(store.status).toBe('completed')
    await store.dispose()
  })

  it('recovers the other three local projects after an unproven first match and leaves the exchange blocked', async () => {
    vi.useFakeTimers()
    const instance = runtime()
    const local = [1, 2, 3, 4].map(n => ({ id: 'private-id-' + n, name: 'Private book ' + n }))
    const remote = local.map(({ id }) => ({
      project_id: id, bootstrap_id: 'private-token-' + id, origin_device_id: DEVICE, state: 'active' as const,
      initial_event_count: 1, initial_max_server_sequence: 1,
    }))
    let current = registry({ readyForCycle: false, readyForNormalCycle: false, remote,
      reasons: local.map(({ id }) => 'missing_local_binding:' + id) })
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: current })
    vi.mocked(instance.reconcileProjects).mockImplementation(async () => current)
    vi.mocked(instance.recoverExistingProject).mockRejectedValueOnce('local_binding_unproven')
      .mockImplementation(async id => {
        const project = { ...bootstrapRecord('completing'), project_id: id, bootstrap_id: 'private-token-' + id }
        current = { ...current, local: [...current.local, project], reasons: current.reasons.filter(r => r !== 'missing_local_binding:' + id) }
        return { registry: current, project, hasRemainingWork: true }
      })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => local)
    const store = useCloudSessionStore(); store.initialize()
    const record = vi.spyOn(diagnostics, 'record')
    try {
      await store.login('user', 'password')
      await store.unlock('key')
      await vi.advanceTimersByTimeAsync(300_000)
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.mocked(instance.recoverExistingProject).mock.calls).toEqual(local.map(({ id, name }) => [id, name, expect.any(Function)]))
      expect(store.projects.map(project => project.status)).toEqual([
        'blocked', 'completing_registration', 'completing_registration', 'completing_registration',
      ])
      expect(store.errorCode).toBe('local_binding_unproven')
      expect(store.canRunCycle).toBe(false)
      expect(store.projectBindingWarning).toContain('связь с облачной версией')
      expect(instance.retry).not.toHaveBeenCalled()
      expect(instance.importRemoteProject).not.toHaveBeenCalled()
      expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
      expect(record).toHaveBeenCalledWith('projects', 'project_import', 'failed', expect.any(String),
        expect.objectContaining({ error_code: 'local_binding_unproven' }), 'error')
      expect(JSON.stringify(record.mock.calls)).not.toMatch(/private-id|private-token|Private book/)
      expect(JSON.stringify(store.$state)).not.toContain('private-token')
    } finally {
      record.mockRestore()
      await store.dispose()
    }
  })

  it('waits for registration and bounded imports beside an unproven match without looping on it', async () => {
    vi.useFakeTimers()
    const instance = runtime()
    const first = { project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active' as const,
      initial_event_count: 1, initial_max_server_sequence: 1 }
    const second = { ...first, project_id: 'second', bootstrap_id: 'second-token' }
    const missing = registry({ readyForCycle: false, readyForNormalCycle: false,
      reasons: ['missing_local_binding:' + PROJECT, 'missing_local_binding:second'],
      remote: [first, { ...second, state: 'initializing', initial_event_count: null, initial_max_server_sequence: null }] })
    const active = { ...missing, remote: [first, second] }
    const imported = { ...bootstrapRecord('captured', 'import_remote'), project_id: 'second', bootstrap_id: second.bootstrap_id }
    const partial = { ...active, local: [imported], reasons: ['missing_local_binding:' + PROJECT] }
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: missing })
    vi.mocked(instance.reconcileProjects).mockResolvedValueOnce(missing).mockResolvedValue(active)
    vi.mocked(instance.recoverExistingProject).mockRejectedValue(new CloudProjectBootstrapBlockedError('local_binding_unproven'))
    vi.mocked(instance.importRemoteProject).mockRejectedValueOnce(new MetadataImportContinuationError(16))
      .mockResolvedValueOnce({ project: imported, registry: partial, hasRemainingWork: true })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Local' }])
    const store = useCloudSessionStore(); store.initialize()
    await store.login('user', 'password')
    await store.unlock('key')
    await vi.advanceTimersByTimeAsync(0)
    expect(store.projectBindingWarning).toContain('на другом устройстве')
    expect(instance.importRemoteProject).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.projectBindingWarning).toContain('автоматически')
    expect(instance.importRemoteProject).toHaveBeenCalledExactlyOnceWith('second', undefined, expect.any(Function))
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.importRemoteProject).toHaveBeenCalledTimes(2)
    expect(instance.recoverExistingProject).toHaveBeenCalledOnce()
    expect(store.errorCode).toBe('local_binding_unproven')
    expect(store.projectBindingWarning).toContain('связь с облачной версией')
    expect(store.canRunCycle).toBe(false)
    expect(instance.retry).not.toHaveBeenCalled()
    vi.mocked(instance.reconcileProjects).mockResolvedValue(partial)
    await store.syncAll()
    expect(instance.recoverExistingProject).toHaveBeenCalledTimes(2)
    expect(instance.importRemoteProject).toHaveBeenCalledTimes(2)
    expect(instance.retry).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('keeps an unproven same-ID copy blocked without retries, overwrite or a fallback import', async () => {
    vi.useFakeTimers()
    const missing = registry({
      readyForCycle: false, readyForNormalCycle: false, reasons: [`missing_local_binding:${PROJECT}`],
      remote: [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active', initial_event_count: 1, initial_max_server_sequence: 1 }],
    })
    const instance = runtime()
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: missing })
    vi.mocked(instance.reconcileProjects).mockResolvedValue(missing)
    vi.mocked(instance.recoverExistingProject).mockRejectedValue('local_binding_unproven')
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Другой локальный проект' }])
    const store = useCloudSessionStore(); store.initialize()
    await store.login('user', 'password')
    await store.unlock('key')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.recoverExistingProject).toHaveBeenCalledOnce()
    expect(store.projects[0]).toMatchObject({ status: 'blocked', connectionAvailable: false })
    expect(store.projectBindingWarning).toContain('связь с облачной версией')
    expect(instance.importRemoteProject).not.toHaveBeenCalled()
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    expect(instance.retry).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('lets authenticated metadata import proceed without an invented local name', async () => {
    const instance = runtime()
    ;(instance.importRemoteProject as ReturnType<typeof vi.fn>).mockResolvedValue(progress(READY_REGISTRY))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.unlock('e2ee-password')
    await store.importProject(PROJECT, '')
    expect(instance.importRemoteProject).toHaveBeenCalledWith(PROJECT, '', expect.any(Function))
  })

  it('keeps one project flight and ignores its stale completion after logout', async () => {
    const instance = runtime()
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Роман' }])
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.unlock('e2ee-password')
    const pendingBootstrap = deferred<CloudProjectBootstrapProgress>()
    ;(instance.bootstrapLocalProject as ReturnType<typeof vi.fn>).mockReturnValue(pendingBootstrap.promise)

    const first = store.bootstrapProject(PROJECT)
    const second = store.bootstrapProject(PROJECT)
    await vi.waitFor(() => expect(instance.bootstrapLocalProject).toHaveBeenCalledTimes(1))
    await store.logout()
    pendingBootstrap.resolve(progress(registry()))
    await Promise.all([first, second])
    expect(store.status).toBe('logged_out')
    expect(store.projects).toEqual([])
  })

  it('does not let an old bootstrap callback overwrite a newly logged-in account', async () => {
    const instance = runtime()
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Роман' }])
    const store = useCloudSessionStore(); store.initialize()
    await store.login('first-user', 'account-password')
    await store.unlock('e2ee-password')
    const pendingBootstrap = deferred<CloudProjectBootstrapProgress>()
    ;(instance.bootstrapLocalProject as ReturnType<typeof vi.fn>).mockReturnValue(pendingBootstrap.promise)

    const oldOperation = store.bootstrapProject(PROJECT)
    await store.login('second-user', 'account-password')
    pendingBootstrap.resolve(progress(registry()))
    await oldOperation

    expect(store.username).toBe('normal-user')
    expect(store.status).toBe('key_locked')
    expect(store.projects).toEqual([])
  })

  it('locks stale bootstrap callbacks and invalidates project UI on a 401', async () => {
    const instance = runtime()
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Роман' }])
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.unlock('e2ee-password')
    const pendingBootstrap = deferred<CloudProjectBootstrapProgress>()
    ;(instance.bootstrapLocalProject as ReturnType<typeof vi.fn>).mockReturnValueOnce(pendingBootstrap.promise)
    const staleOperation = store.bootstrapProject(PROJECT)
    await vi.waitFor(() => expect(instance.bootstrapLocalProject).toHaveBeenCalledTimes(1))
    await store.lock()
    pendingBootstrap.resolve(progress(registry()))
    await staleOperation
    expect(store.status).toBe('key_locked')
    expect(store.projects).toEqual([])

    await store.unlock('e2ee-password')
    ;(instance.bootstrapLocalProject as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ApiError(401, 'unauthorized', 'sensitive server detail'),
    )
    await expect(store.bootstrapProject(PROJECT)).rejects.toBeInstanceOf(ApiError)
    expect(store.status).toBe('logged_out')
    expect(store.username).toBeNull()
    expect(store.errorMessage).toBeNull()
    expect(store.busy).toBe(false)
  })

  it('surfaces paused projects and resumes without deleting durable state', async () => {
    const paused = bootstrapRecord('paused')
    const pausedRegistry = registry({
      readyForCycle: false, readyForNormalCycle: false, reasons: [`paused:${PROJECT}`],
      remote: [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active', initial_event_count: 1, initial_max_server_sequence: 1 }],
      local: [paused],
    })
    const instance = runtime()
    ;(instance.unlock as ReturnType<typeof vi.fn>).mockResolvedValue({ identity: {}, registry: pausedRegistry })
    ;(instance.setProjectPaused as ReturnType<typeof vi.fn>).mockResolvedValue(registry({ remote: pausedRegistry.remote, local: [bootstrapRecord()] }))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Роман' }])
    const store = useCloudSessionStore(); store.initialize()
    await store.login('normal-user', 'account-password')
    await store.unlock('e2ee-password')
    expect(store.projects[0]?.status).toBe('paused')
    await store.resumeProject(PROJECT)
    expect(instance.setProjectPaused).toHaveBeenCalledWith(PROJECT, false)
    expect(store.projects[0]?.status).toBe('initial_sync_completed')
  })
  it('records a bounded safe V3 cycle including apply, blocker and ACK using one correlation', async () => {
    const instance=runtime();configureCloudSessionRuntimeFactoryForTests(()=>instance)
    const cycle: NoteSyncProductionResult={transport_version:3,cutover_epoch:1,hasRemainingWork:true,blocked:['stage_dependency_missing:SECRET_ENTITY_ID'],errors:[],cycle:{
      stages:[],noteUploaded:2,resolutionUploaded:0,metadataUploaded:1,
      pulled:[{committed_cursor:7,new_events:3,replayed_events:0,has_more:false}],
      metadataApply:{applied:1,conflicts:0,orphans:0,blocked:[],listed:1},structuralApply:{applied:0,conflicts:1,orphans:1,blocked:['SECRET_ENTITY_ID'],listed:2},
      ack:{status:'no_progress',cursor:4},blocked:[],errors:[],hasRemainingWork:true,
    }}
    vi.mocked(instance.retry).mockResolvedValue(cycle)
    const store=useCloudSessionStore();store.initialize();await store.login('private-user','SECRET_PASSWORD');await store.unlock('SECRET_AMK')
    const record=vi.spyOn(diagnostics,'record');await store.retry()
    const calls=record.mock.calls;const cycleCalls=calls.filter(c=>c[1]==='sync_cycle')
    expect(cycleCalls.map(c=>c[2])).toEqual(['requested','started','sync_result','pull_result','upload_result','apply_result','apply_result','ack_result','blocker'])
    const id=cycleCalls[1]![3];expect(cycleCalls.slice(1).every(c=>c[3]===id)).toBe(true)
    expect(cycleCalls.find(c=>c[2]==='ack_result')?.[4]).toEqual({status:'no_progress'})
    expect(cycleCalls.find(c=>c[2]==='blocker')?.[4]).toEqual({status:'blocked',error_code:'stage_dependency_missing'})
    expect(JSON.stringify(calls)).not.toContain('SECRET');expect(JSON.stringify(calls)).not.toContain('private-user');expect(store.status).toBe('blocked');record.mockRestore()
  })

  it('uploads successful game changes immediately, without starting cycles for previews or rejected purchases', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    const item = { category: 'Парфюм', item_id: 'First Dance', count: 1 }
    bridge.invoke.mockResolvedValueOnce({ ok: true, result: { total: 14 } })
      .mockResolvedValueOnce({ ok: true, result: null })
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({ ok: true, result: { amount: 14 } })
    await gameApi.previewBankProduct({ product_type: 'deposit', amount: 12, days: 7, allow_interest_withdrawal: false })
    await gameApi.processBankEvents()
    await expect(gameApi.buyItem(item)).rejects.toThrow('unavailable')
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).not.toHaveBeenCalled()
    await gameApi.buyItem(item)
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledOnce()
    await gameApi.processBankEvents()
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    await store.dispose()
  })

  it('coalesces game, document and progress writes after the final full-sync inspection', async () => {
    const { instance, store } = await noteSetup()
    const pending = deferred<Awaited<ReturnType<NonNullable<CloudSessionRuntime['gameAuthority']>>>>()
    instance.gameAuthority = vi.fn().mockReturnValueOnce(pending.promise)
    const sync = store.syncAll()
    await vi.waitFor(() => expect(instance.gameAuthority).toHaveBeenCalledOnce())
    bridge.invoke.mockResolvedValue({ ok: true })
    await gameApi.buyItem({ category: 'Парфюм', item_id: 'First Dance', count: 1 })
    await documentsApi.recordProgress({ projectId: PROJECT }, { type: 'doc' })
    await new TauriProgressRepository().add({ kind: 'manual', projectId: PROJECT, newTotal: 50 })
    expect(instance.retry).toHaveBeenCalledOnce()
    pending.resolve({ owners: [], rewards: [], blockers: [] })
    await sync
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(2))
    expect(store.syncingAll).toBe(false)
    await store.dispose()
  })

  it('keeps an account change when a different project becomes the only active one during a cycle', async () => {
    const { instance, store } = await noteSetup()
    const other = { ...bootstrapRecord(), project_id: 'other' }
    vi.mocked(instance.reconcileProjects).mockResolvedValue(registry({ local: [bootstrapRecord('paused'), other] }))
    const active = deferred<NoteSyncProductionResult>()
    vi.mocked(instance.retry).mockReturnValueOnce(active.promise)
    const sync = store.retry()
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledOnce())
    bridge.invoke.mockResolvedValue({ ok: true })
    await gameApi.buyItem({ category: 'Парфюм', item_id: 'First Dance', count: 1 })
    active.resolve(EMPTY_CYCLE)
    await sync
    await vi.waitFor(() => expect(instance.retry).toHaveBeenCalledTimes(2))
    await store.dispose()
  })

  it('stops a manual exchange on an idle queue with remaining work without claiming success', async () => {
    const { instance, store } = await noteSetup()
    vi.mocked(instance.retry).mockResolvedValue({
      ...noteCycle, hasRemainingWork: true,
      cycle: { ...noteCycle.cycle, hasRemainingWork: true, pulled: [], ack: { status: 'no_progress', cursor: 0 } },
    })
    await store.syncAll()
    expect(instance.retry).toHaveBeenCalledOnce()
    expect(store.status).toBe('remaining_work')
    expect(store.incompleteSync).toBe(true)
    await store.dispose()
  })

  it('continues a productive background exchange and stops on a stalled or blocked queue', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    const more = { ...noteCycle, hasRemainingWork: true, cycle: { ...noteCycle.cycle, hasRemainingWork: true } }
    vi.mocked(instance.retry).mockResolvedValueOnce(more)
      .mockResolvedValueOnce({ ...more, cycle: { ...more.cycle, pulled: [] } })
      .mockResolvedValueOnce({ ...more, blocked: ['stage_dependency_missing'] })
    bridge.invoke.mockResolvedValue({})
    await new TauriProjectMetadataRepository().updateMetadata(PROJECT, { name: 'Updated' })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(store.status).toBe('remaining_work')
    await new TauriProgressRepository().add({ kind: 'manual', projectId: PROJECT, newTotal: 42 })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    expect(store.status).toBe('blocked')
    await store.dispose()
  })

  it('keeps writes made during a manual retry that supersedes a recovery timer', async () => {
    const { instance, store, repository } = await noteSetup()
    vi.useFakeTimers()
    const manual = deferred<NoteSyncProductionResult>()
    vi.mocked(instance.retry).mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
      .mockReturnValueOnce(manual.promise).mockResolvedValue(EMPTY_CYCLE)
    await expect(store.retry()).rejects.toBeDefined()
    bridge.invoke.mockResolvedValue({ id: 'n', content: 'saved' })
    await repository.update({ projectId: PROJECT }, 'n', { content: 'before' })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledOnce()
    const retry = store.retry()
    await vi.advanceTimersByTimeAsync(0)
    await repository.update({ projectId: PROJECT }, 'n', { content: 'during' })
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    manual.resolve(EMPTY_CYCLE)
    await retry
    await vi.advanceTimersByTimeAsync(0)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.retry).toHaveBeenCalledTimes(3)
    await store.dispose()
  })

  it('backs off a timed-out upload and cancels recovery on lock', async () => {
    const { instance, store } = await noteSetup()
    vi.useFakeTimers()
    vi.mocked(instance.retry).mockResolvedValue({ ...EMPTY_CYCLE, errors: [{ stage: 'upload_game', code: 'request_timeout' }] })
    await store.retry()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    await store.lock()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(instance.retry).toHaveBeenCalledTimes(2)
    await store.dispose()
  })

})
