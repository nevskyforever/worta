import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cloudProjectsApi, type CloudProjectBootstrapDescriptor } from '@/api/cloudProjects'
import { NormalUserAuthRuntime, StaleAuthContextError } from '@/auth/userAuth'
import { safeError } from '@/diagnostics/events'
import type {
  CloudProjectBootstrapRecord,
  CloudProjectBootstrapRepository,
} from '@/infrastructure/sqlite/cloudProjectBootstrapRepository'
import { MetadataImportContinuationError } from './projectMetadataMigrationRuntime'
import { automaticBindingWork, CloudProjectBootstrapBlockedError, CloudProjectBootstrapCoordinator } from './projectBootstrap'
import { NoteSyncTransportRouter } from './noteSyncTransportRouter'

const USER = '123e4567-e89b-42d3-a456-426614174099'
const PROJECT = '123e4567-e89b-42d3-a456-426614174010'
const DEVICE = '123e4567-e89b-42d3-a456-426614174001'
const TOKEN = '123e4567-e89b-42d3-a456-426614174020'
const IDENTITY = { localAccountId: 'local-account', deviceId: DEVICE }
const V1_CYCLE = { stages: [], sealed: [], uploaded: 0, pulled: [], applied: [], blocked: [], errors: [], hasRemainingWork: false }
const EMPTY_CYCLE = { transport_version: 1 as const, cutover_epoch: 0, cycle: V1_CYCLE,
  blocked: [], errors: [], hasRemainingWork: false }
const V2_CYCLE = { stages: [], sealed: [], ordinaryUploaded: 0, resolutionUploaded: 0, pulled: [],
  blocked: [], errors: [], hasRemainingWork: false }

function auth(): NormalUserAuthRuntime {
  return new NormalUserAuthRuntime({
    login: vi.fn().mockResolvedValue({ access_token: 'token', refresh_token: 'refresh', access_expires_in: 60 }),
    refresh: vi.fn(), logout: vi.fn().mockResolvedValue(undefined),
    me: vi.fn().mockResolvedValue({ id: USER, username: 'user', email: 'u@example.test', email_verified: true, role: 'user', status: 'active', created_at: 'now' }),
  })
}

function descriptor(state: 'legacy' | 'initializing' | 'active' = 'active'): CloudProjectBootstrapDescriptor {
  return {
    project_id: PROJECT, bootstrap_id: state === 'legacy' ? null : TOKEN,
    origin_device_id: state === 'legacy' ? null : DEVICE, state,
    initial_event_count: state === 'active' ? 2 : null,
    initial_max_server_sequence: state === 'active' ? 2 : null,
  }
}

function record(phase: CloudProjectBootstrapRecord['phase'] = 'prepared'): CloudProjectBootstrapRecord {
  return {
    project_id: PROJECT, account_id: IDENTITY.localAccountId, device_id: DEVICE,
    bootstrap_id: TOKEN, mode: 'upload_existing', phase,
    remote_state: phase === 'prepared' ? null : phase === 'ready' ? 'active' : 'initializing',
    initial_event_count: phase === 'prepared' || phase === 'registered' ? 0 : 2,
    initial_local_ordinal_hi: phase === 'prepared' || phase === 'registered' ? 0 : 2,
    remote_high_water: phase === 'prepared' ? null : 0,
    initial_max_server_sequence: phase === 'ready' ? 2 : null, blocked_reason: null,
  }
}

function repository(initial: CloudProjectBootstrapRecord[] = []) {
  let records = [...initial]
  const repo: CloudProjectBootstrapRepository = {
    preflight: vi.fn().mockResolvedValue([]),
    prepare: vi.fn(async () => {
      const value = records[0] ?? record()
      records = [value]
      return value
    }),
    confirmRegistration: vi.fn(async (_scope, remoteState, remoteHighWater) => {
      const current = records[0] ?? record()
      const next = { ...current, phase: current.phase === 'prepared' ? 'registered' as const : current.phase, remote_state: remoteState, remote_high_water: remoteHighWater }
      records = [next]
      return next
    }),
    capture: vi.fn(async () => {
      const next = record('captured'); records = [next]; return next
    }),
    cohort: vi.fn().mockResolvedValue({ event_count: 2, accepted_count: 2, max_server_sequence: 2, complete: true }),
    markCompleting: vi.fn(async () => {
      const next = { ...record('completing'), remote_state: 'initializing' as const }; records = [next]; return next
    }),
    markReady: vi.fn(async () => {
      const next = { ...record('ready'), remote_state: 'active' as const }; records = [next]; return next
    }),
    list: vi.fn(async () => records),
    importRemote: vi.fn(),
    setPaused: vi.fn(async (_scope, paused) => {
      const current = records[0] ?? record('ready')
      const next = { ...current, phase: paused ? 'paused' as const : 'ready' as const }
      records = [next]
      return next
    }),
  }
  return { repo, records: () => records }
}

function workers() {
  return {
    assertUnlocked: vi.fn(), registerDevice: vi.fn().mockResolvedValue(undefined),
    sealOnce: vi.fn().mockResolvedValue(undefined), uploadOnce: vi.fn().mockResolvedValue(undefined),
    runOnce: vi.fn().mockResolvedValue(EMPTY_CYCLE),
  }
}

function routedWorkers(session: NormalUserAuthRuntime) {
  let mode: 1 | 2 = 1
  const v1 = { runOnce: vi.fn().mockResolvedValue(V1_CYCLE) }
  const v2 = { runOnce: vi.fn().mockResolvedValue(V2_CYCLE) }
  const v1Upload = { uploadOnce: vi.fn().mockResolvedValue(undefined) }
  const v2Upload = { uploadOnce: vi.fn().mockResolvedValue(undefined) }
  const capabilities = { capabilities: vi.fn(async () => ({ supported_transport_version: 2 as const,
    writer_transport_version: mode, cutover_epoch: mode === 1 ? 0 : 1 })) }
  const router = new NoteSyncTransportRouter(session, v1, v2, v1Upload, v2Upload, capabilities)
  return {
    assertUnlocked: vi.fn(), registerDevice: vi.fn().mockResolvedValue(undefined),
    sealOnce: vi.fn().mockResolvedValue(undefined),
    uploadOnce: (accountId: string) => router.uploadOnce(accountId),
    runOnce: (accountId: string, deviceId: string) => router.runOnce(accountId, deviceId),
    v1, v2, v1Upload, v2Upload, capabilities,
    setMode: (value: 1 | 2) => { mode = value },
  }
}

describe('safe cloud project bootstrap coordinator', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('blocks account-wide pull and ACK until every remote project has a matching active local lineage', async () => {
    const session = auth(); await session.login('user', 'password')
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor('active')], current_cursor: 2 })
    const { repo } = repository([])
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)

    const reconciled = await coordinator.reconcile(IDENTITY)
    expect(reconciled).toMatchObject({ readyForCycle: false, readyForNormalCycle: false })
    expect(reconciled.reasons).toContain(`missing_local_binding:${PROJECT}`)
    const cycle = coordinator.runReadyCycle(IDENTITY)
    await expect(cycle).rejects.toBeInstanceOf(CloudProjectBootstrapBlockedError)
    const error = await cycle.catch((error: CloudProjectBootstrapBlockedError) => error)
    expect(error).toMatchObject({ registry: reconciled })
    expect(JSON.stringify(error)).not.toContain(PROJECT)
    expect(JSON.stringify(error)).not.toContain(TOKEN)
    expect(await cycle.catch(safeError)).toEqual({
      error_class: 'CloudProjectBootstrapBlockedError', error_code: 'missing_local_binding',
    })
    expect(work.runOnce).not.toHaveBeenCalled()
  })

  it('requires a current active descriptor and native history proof for existing local data', async () => {
    const session = auth(); await session.login('user', 'password')
    const list = vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor()], current_cursor: 4 })
    const { repo } = repository()
    vi.mocked(repo.importRemote).mockRejectedValue('local_binding_unproven')
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    const recover = () => coordinator.importRemoteProject(IDENTITY, PROJECT, 'Local', undefined, 'recover_existing')
    list.mockResolvedValueOnce({ projects: [{ ...descriptor(), initial_event_count: null }], current_cursor: 4 })
    await expect(recover()).rejects.toMatchObject({ code: 'local_binding_unproven' })
    expect(repo.importRemote).not.toHaveBeenCalled()
    await expect(recover()).rejects.toBe('local_binding_unproven')
    expect(repo.importRemote).toHaveBeenCalledExactlyOnceWith(PROJECT, 'Local', IDENTITY.localAccountId, DEVICE,
      TOKEN, 4, undefined, { origin_device_id: DEVICE, initial_event_count: 2, initial_max_server_sequence: 2 })
    expect(repo.prepare).not.toHaveBeenCalled()
    expect(work.runOnce).not.toHaveBeenCalled()
  })

  it('binds a recovered copy to the exact complete snapshot of an active peer', async () => {
    const session = auth(); await session.login('user', 'password')
    const remote = { ...descriptor(), origin_device_id: '123e4567-e89b-42d3-a456-426614174002' }
    const list = vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [remote], current_cursor: 4 })
    const { repo } = repository()
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    const snapshot = { bootstrapId: TOKEN, head: 'head', tips: ['head'], cursor: 4, metadata: { name: 'Updated' } as never }
    const recover = (changes = {}) => coordinator.importRemoteProject(IDENTITY, PROJECT, 'Original', undefined,
      { recoverExisting: { ...snapshot, ...changes } })
    await expect(recover({ cursor: 3 })).rejects.toBeInstanceOf(MetadataImportContinuationError)
    await expect(recover({ bootstrapId: 'other' })).rejects.toMatchObject({ code: 'metadata_import_lineage' })
    for (const changes of [{ cursor: 5 }, { cursor: undefined }, { tips: ['head', 'branch'] }, { metadata: null }]) {
      await expect(recover(changes)).rejects.toMatchObject({ code: 'local_binding_unproven' })
    }
    list.mockResolvedValueOnce({ projects: [descriptor()], current_cursor: 4 })
    await expect(recover()).rejects.toMatchObject({ code: 'local_binding_unproven' })
    expect(repo.importRemote).not.toHaveBeenCalled()
    vi.mocked(repo.importRemote).mockResolvedValue({ ...record('captured'), mode: 'import_remote', remote_state: 'active' })
    await recover()
    expect(repo.importRemote).toHaveBeenCalledExactlyOnceWith(PROJECT, 'Original', IDENTITY.localAccountId, DEVICE,
      TOKEN, 4, snapshot.metadata, { origin_device_id: remote.origin_device_id, initial_event_count: 2, initial_max_server_sequence: 2 })
    expect(work.runOnce).not.toHaveBeenCalled()
  })

  it('finishes a lost registration response only for the matching accepted cohort, without another upload', async () => {
    const session = auth(); await session.login('user', 'password')
    const list = vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor()], current_cursor: 4 })
    const pending = { ...record('completing'), initial_max_server_sequence: 2 }
    const { repo } = repository([pending])
    vi.mocked(repo.importRemote).mockResolvedValue(pending)
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    expect(automaticBindingWork(await coordinator.reconcile(IDENTITY))).toEqual([PROJECT])
    const recover = () => coordinator.importRemoteProject(IDENTITY, PROJECT, 'Local', undefined, 'recover_existing')
    list.mockResolvedValueOnce({ projects: [{ ...descriptor(), initial_event_count: 1 }], current_cursor: 4 })
    await expect(recover()).rejects.toMatchObject({ code: 'local_binding_unproven' })
    expect(repo.confirmRegistration).not.toHaveBeenCalled()
    expect(work.runOnce).not.toHaveBeenCalled()
    await expect(recover()).resolves.toMatchObject({ registry: { readyForNormalCycle: true } })
    expect(repo.confirmRegistration).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bootstrap_id: TOKEN }), 'active', 4)
    expect(repo.markReady).toHaveBeenCalledAfter(work.runOnce)
    expect(work.uploadOnce).not.toHaveBeenCalled()
  })

  it('checks for a lock after fetching the descriptor and before touching local data', async () => {
    const session = auth(); await session.login('user', 'password')
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor()], current_cursor: 4 })
    const { repo } = repository()
    const work = { ...workers(), assertUnlocked() { throw new StaleAuthContextError() } }
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    await expect(coordinator.importRemoteProject(IDENTITY, PROJECT, 'Local', undefined, 'recover_existing'))
      .rejects.toBeInstanceOf(StaleAuthContextError)
    expect(repo.importRemote).not.toHaveBeenCalled()
    expect(work.runOnce).not.toHaveBeenCalled()
  })

  it('never restores over foreign lineage, legacy registrations or a pause', async () => {
    const session = auth(); await session.login('user', 'password')
    const list = vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor()], current_cursor: 4 })
    for (const local of [{ ...record('ready'), bootstrap_id: 'other' }, { ...record('ready'), device_id: 'foreign' },
      { ...record('paused'), remote_state: 'active' as const }, record('blocked')]) {
      const coordinator = new CloudProjectBootstrapCoordinator(session, repository([local]).repo, workers())
      expect(automaticBindingWork(await coordinator.reconcile(IDENTITY))).toBeNull()
    }
    list.mockResolvedValue({ projects: [descriptor('legacy')], current_cursor: 4 })
    const coordinator = new CloudProjectBootstrapCoordinator(session, repository().repo, workers())
    expect(automaticBindingWork(await coordinator.reconcile(IDENTITY))).toBeNull()
  })

  it('finishes every confirmed import after the shared pull, leaving paused projects and ACK gaps alone', async () => {
    const session = auth(); await session.login('user', 'password')
    const second = { ...descriptor(), project_id: 'second', bootstrap_id: 'token-2' }
    const paused = { ...descriptor(), project_id: 'paused', bootstrap_id: 'token-3' }
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({
      projects: [descriptor(), second, paused], current_cursor: 4,
    })
    const { repo, records } = repository([
      { ...record('ready'), project_id: paused.project_id, bootstrap_id: paused.bootstrap_id, phase: 'paused' },
    ])
    vi.mocked(repo.importRemote).mockImplementation(async (id, _name, _account, _device, bootstrap_id) => {
      const current = records().find(row => row.project_id === id)
      if (current) return current
      const row = { ...record('captured'), mode: 'import_remote' as const, remote_state: 'active' as const,
        project_id: id, bootstrap_id, remote_high_water: 4 }
      records().push(row)
      return row
    })
    let acknowledged = false
    vi.mocked(repo.markReady).mockImplementation(async scope => {
      const row = records().find(row => row.bootstrap_id === scope.bootstrap_id)!
      if (!acknowledged) throw new Error('ACK pending')
      row.phase = 'ready'
      return row
    })
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    const first = await coordinator.importRemoteProject(IDENTITY, PROJECT, 'First')
    expect(first.hasRemainingWork).toBe(true)
    expect(work.runOnce).not.toHaveBeenCalled()
    expect(repo.markReady).not.toHaveBeenCalled()

    const pending = await coordinator.importRemoteProject(IDENTITY, second.project_id, 'Second')
    expect(pending.registry.readyForNormalCycle).toBe(false)
    expect(pending.hasRemainingWork).toBe(true)
    expect(work.runOnce).toHaveBeenCalledOnce()
    expect(repo.markReady).toHaveBeenCalledAfter(work.runOnce)
    expect(records().map(row => row.phase)).toEqual(['paused', 'captured', 'captured'])

    acknowledged = true
    const resumed = await coordinator.importRemoteProject(IDENTITY, second.project_id, 'Second')
    expect(resumed.registry.readyForNormalCycle).toBe(true)
    expect(resumed.hasRemainingWork).toBe(false)
    expect(records().map(row => row.phase)).toEqual(['paused', 'ready', 'ready'])
    expect(work.runOnce).toHaveBeenCalledTimes(2)
    expect(repo.markReady).not.toHaveBeenCalledWith(expect.objectContaining({ project_id: 'paused' }))
    expect(repo.prepare).not.toHaveBeenCalled()
  })

  it('refuses import when an active descriptor lacks its origin device', async () => {
    const session = auth(); await session.login('user', 'password')
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({
      projects: [{ ...descriptor(), origin_device_id: null }], current_cursor: 0,
    })
    const { repo } = repository()
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    await expect(coordinator.importRemoteProject(IDENTITY, PROJECT, 'Remote')).rejects.toMatchObject({ code: 'remote_project_not_active' })
    expect(repo.importRemote).not.toHaveBeenCalled()
    expect(work.runOnce).not.toHaveBeenCalled()
  })

  async function historyRecovery() {
    const session = auth(); await session.login('user', 'password')
    const list = vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({
      projects: [descriptor()], current_cursor: 538,
    })
    const pending = { ...record('captured'), mode: 'import_remote' as const, remote_state: 'active' as const,
      remote_high_water: 535 }
    const { repo } = repository([pending])
    vi.mocked(repo.importRemote).mockResolvedValue(pending)
    const work = { ...workers(), readConfirmed: vi.fn().mockResolvedValue(65) }
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    const report = vi.fn()
    const start = () => coordinator.importRemoteProject(IDENTITY, PROJECT, 'Remote', report)
    return { start, repo, work, list, report }
  }

  function documentPage(cursor: number, waitingThrough?: number) {
    const blocked = waitingThrough ? ['waiting'] : []
    const cycle = { stages: [], noteUploaded: 0, resolutionUploaded: 0, metadataUploaded: 0,
      pulled: [{ new_events: 0, replayed_events: 0, committed_cursor: 538, has_more: false }],
      ack: { status: cursor === 65 ? 'no_progress' : 'advanced', cursor },
      documentApply: { applied: 0, conflicts: 0, listed: 32, blocked, hasRemainingWork: !!waitingThrough, waitingThrough },
      blocked, errors: [], hasRemainingWork: !!waitingThrough }
    return { transport_version: 3, cutover_epoch: 2, cycle, blocked, errors: [], hasRemainingWork: !!waitingThrough }
  }

  it('continues a large history immediately while independent pages advance, reporting only durable confirmations', async () => {
    const { start, repo, work, report } = await historyRecovery()
    for (const cursor of [192, 230, 268, 322, 360, 405]) {
      work.runOnce.mockResolvedValueOnce(documentPage(65, cursor))
      vi.mocked(repo.markReady).mockRejectedValueOnce(new Error('ACK pending'))
    }
    work.runOnce.mockResolvedValueOnce(documentPage(158)).mockResolvedValueOnce(documentPage(538))
    vi.mocked(repo.markReady).mockRejectedValueOnce(new Error('ACK pending'))
    vi.useFakeTimers()
    try {
      const result = await start()
      expect(result.registry.readyForNormalCycle).toBe(true)
      expect(work.readConfirmed).toHaveBeenCalledExactlyOnceWith(IDENTITY, USER)
      expect(repo.importRemote).toHaveBeenCalledOnce()
      expect(repo.markReady).toHaveBeenCalledTimes(8)
      expect(work.runOnce).toHaveBeenCalledTimes(8)
      expect(report.mock.calls.map(([, history]) => history.confirmed)).toEqual([65, 65, 65, 65, 65, 65, 65, 158, 538])
      expect(report.mock.calls.every(([, history]) => history.total === 538)).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('stops on the same waiting page and does not acknowledge the pull position', async () => {
    const { start, repo, work, report } = await historyRecovery()
    vi.mocked(repo.markReady).mockRejectedValue(new Error('ACK pending'))
    work.runOnce.mockResolvedValue(documentPage(65, 300))
    expect((await start()).registry.readyForNormalCycle).toBe(false)
    expect(work.runOnce).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenLastCalledWith('remaining_work', { confirmed: 65, total: 538 })
  })

  it('lets a received stage release earlier document versions before the ACK advances', async () => {
    const { start, repo, work, report } = await historyRecovery()
    vi.mocked(repo.markReady).mockRejectedValueOnce(new Error('ACK pending'))
    const page = documentPage(65)
    work.runOnce.mockResolvedValueOnce({ ...page, cycle: { ...page.cycle,
      structuralApply: { applied: 1, conflicts: 0, listed: 1, orphans: 0, blocked: [] } } })
      .mockResolvedValueOnce(documentPage(538))
    expect((await start()).registry.readyForNormalCycle).toBe(true)
    expect(work.runOnce).toHaveBeenCalledTimes(2)
    expect(report.mock.calls.map(([, history]) => history.confirmed)).toEqual([65, 65, 538])
  })

  it('bounds duplicate work that never changes a cursor and requires native readiness even at the total', async () => {
    const { start, repo, work } = await historyRecovery()
    vi.mocked(repo.markReady).mockRejectedValue(new Error('ACK pending'))
    const repeated = documentPage(65)
    repeated.cycle.documentApply.conflicts = 1
    work.runOnce.mockResolvedValue(repeated)
    expect((await start()).registry.readyForNormalCycle).toBe(false)
    expect(work.runOnce).toHaveBeenCalledTimes(12)
    work.runOnce.mockClear().mockResolvedValue(documentPage(538))
    expect((await start()).registry.readyForNormalCycle).toBe(false)
    expect(work.runOnce).toHaveBeenCalledOnce()
  })

  it('never promotes a stale ACK candidate or spins on an error', async () => {
    const { start, repo, work, report } = await historyRecovery()
    vi.mocked(repo.markReady).mockRejectedValue(new Error('ACK pending'))
    const stale = documentPage(535, 300)
    stale.cycle.ack.status = 'stale'
    work.runOnce.mockResolvedValueOnce(stale)
    await start()
    expect(work.runOnce).toHaveBeenCalledOnce()
    expect(report).toHaveBeenLastCalledWith('remaining_work', { confirmed: 65, total: 538 })
    work.runOnce.mockResolvedValueOnce({ ...documentPage(65, 301), errors: [{ stage: 'pull', code: 'network_error' }] })
    await start()
    expect(work.runOnce).toHaveBeenCalledTimes(2)
  })

  it('rechecks the registry before continuing, even after a productive page', async () => {
    const { start, repo, work, list } = await historyRecovery()
    vi.mocked(repo.markReady).mockRejectedValue(new Error('ACK pending'))
    work.runOnce.mockImplementationOnce(async () => {
      list.mockResolvedValue({ projects: [descriptor('initializing')], current_cursor: 538 })
      return documentPage(158)
    })
    expect((await start()).registry.readyForCycle).toBe(false)
    expect(work.runOnce).toHaveBeenCalledOnce()
  })

  it('does not finish a pending import in a session that ended during pull', async () => {
    const session = auth(); await session.login('user', 'password')
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor()], current_cursor: 2 })
    const pending = { ...record('captured'), mode: 'import_remote' as const, remote_state: 'active' as const }
    const { repo } = repository([pending])
    vi.mocked(repo.importRemote).mockResolvedValue(pending)
    const work = workers()
    work.runOnce.mockImplementationOnce(async () => { await session.logout(); return EMPTY_CYCLE })
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    await expect(coordinator.importRemoteProject(IDENTITY, PROJECT, 'Remote')).rejects.toBeInstanceOf(StaleAuthContextError)
    expect(repo.markReady).not.toHaveBeenCalled()
  })

  it('orders registration, atomic capture, durable cohort proof, completion, reconciliation, then the normal cycle', async () => {
    const session = auth(); await session.login('user', 'password')
    let serverState: 'initializing' | 'active' = 'initializing'
    vi.spyOn(cloudProjectsApi, 'registerBootstrap').mockImplementation(async () => ({ project: descriptor(serverState), current_cursor: 0 }))
    vi.spyOn(cloudProjectsApi, 'completeBootstrap').mockImplementation(async () => {
      serverState = 'active'; return { project: descriptor('active'), current_cursor: 2 }
    })
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockImplementation(async () => ({ projects: [descriptor(serverState)], current_cursor: serverState === 'active' ? 2 : 0 }))
    const { repo } = repository()
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)

    const stages: string[] = []
    const result = await coordinator.bootstrapLocalProject(IDENTITY, PROJECT, stage => stages.push(stage))

    expect(repo.preflight).toHaveBeenCalledBefore(repo.prepare as ReturnType<typeof vi.fn>)
    expect(work.registerDevice).toHaveBeenCalledBefore(cloudProjectsApi.registerBootstrap as ReturnType<typeof vi.fn>)
    expect(repo.capture).toHaveBeenCalledBefore(repo.markCompleting as ReturnType<typeof vi.fn>)
    expect(repo.markCompleting).toHaveBeenCalledBefore(cloudProjectsApi.completeBootstrap as ReturnType<typeof vi.fn>)
    expect(work.runOnce).toHaveBeenCalledAfter(cloudProjectsApi.completeBootstrap as ReturnType<typeof vi.fn>)
    expect(repo.markReady).toHaveBeenCalledAfter(work.runOnce)
    expect(result).toMatchObject({ project: { phase: 'ready' }, hasRemainingWork: false })
    expect(stages).toEqual([
      'registering', 'preparing_initial_notes', 'completing_registration',
      'pulling_remote_notes', 'initial_sync_completed',
    ])
  })

  it('does not register when native preflight finds one unsupported Note', async () => {
    const session = auth(); await session.login('user', 'password')
    const register = vi.spyOn(cloudProjectsApi, 'registerBootstrap')
    const { repo } = repository()
    vi.mocked(repo.preflight).mockResolvedValue([{ note_id: 'note', code: 'unsupported_content_format' }])
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)

    await expect(coordinator.bootstrapLocalProject(IDENTITY, PROJECT)).rejects.toMatchObject({ code: 'unsupported_content_format' })
    expect(register).not.toHaveBeenCalled()
    expect(work.runOnce).not.toHaveBeenCalled()
  })

  it('rejects stale auth after registration without capture, completion, pull, or ACK', async () => {
    const session = auth(); await session.login('user', 'password')
    vi.spyOn(cloudProjectsApi, 'registerBootstrap').mockImplementation(async () => {
      await session.logout()
      return { project: descriptor('initializing'), current_cursor: 0 }
    })
    const { repo } = repository()
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)

    await expect(coordinator.bootstrapLocalProject(IDENTITY, PROJECT)).rejects.toBeInstanceOf(StaleAuthContextError)
    expect(repo.capture).not.toHaveBeenCalled()
    expect(work.runOnce).not.toHaveBeenCalled()
  })

  it('replays the same durable token after a lost registration response', async () => {
    const session = auth(); await session.login('user', 'password')
    const register = vi.spyOn(cloudProjectsApi, 'registerBootstrap')
      .mockRejectedValueOnce(new TypeError('network response lost'))
      .mockResolvedValueOnce({ project: descriptor('initializing'), current_cursor: 0 })
    vi.spyOn(cloudProjectsApi, 'completeBootstrap').mockResolvedValue({ project: descriptor('active'), current_cursor: 2 })
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor('active')], current_cursor: 2 })
    const { repo } = repository()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, workers())

    await expect(coordinator.bootstrapLocalProject(IDENTITY, PROJECT)).rejects.toThrow('network response lost')
    await expect(coordinator.bootstrapLocalProject(IDENTITY, PROJECT)).resolves.toMatchObject({ project: { bootstrap_id: TOKEN } })
    expect(register).toHaveBeenCalledTimes(2)
    expect(register.mock.calls[0]![2]).toEqual(register.mock.calls[1]![2])
    expect(repo.prepare).toHaveBeenCalledTimes(2)
  })

  it('keeps partial upload durable and resumes with the same bootstrap lineage', async () => {
    const session = auth(); await session.login('user', 'password')
    let serverState: 'initializing' | 'active' = 'initializing'
    vi.spyOn(cloudProjectsApi, 'registerBootstrap').mockImplementation(async () => ({ project: descriptor(serverState), current_cursor: 0 }))
    vi.spyOn(cloudProjectsApi, 'completeBootstrap').mockImplementation(async () => {
      serverState = 'active'
      return { project: descriptor('active'), current_cursor: 2 }
    })
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockImplementation(async () => ({
      projects: [descriptor(serverState)], current_cursor: serverState === 'active' ? 2 : 0,
    }))
    const { repo } = repository()
    let cohortComplete = false
    vi.mocked(repo.cohort).mockImplementation(async () => cohortComplete
      ? { event_count: 2, accepted_count: 2, max_server_sequence: 2, complete: true }
      : { event_count: 2, accepted_count: 1, max_server_sequence: 1, complete: false })
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)

    const first = await coordinator.bootstrapLocalProject(IDENTITY, PROJECT)
    expect(first.project.bootstrap_id).toBe(TOKEN)
    expect(first.hasRemainingWork).toBe(true)
    expect(work.uploadOnce).toHaveBeenCalledTimes(8)
    expect(cloudProjectsApi.completeBootstrap).not.toHaveBeenCalled()

    cohortComplete = true
    const second = await coordinator.bootstrapLocalProject(IDENTITY, PROJECT)
    expect(second.project.bootstrap_id).toBe(TOKEN)
    expect(repo.prepare).toHaveBeenCalledTimes(2)
    expect(repo.capture).toHaveBeenCalledTimes(2)
    expect(cloudProjectsApi.completeBootstrap).toHaveBeenCalledTimes(1)
  })

  it('runs active projects beside a paused binding without relaxing lineage checks', async () => {
    const session = auth(); await session.login('user', 'password')
    const second = { ...descriptor(), project_id: 'other', bootstrap_id: '123e4567-e89b-42d3-a456-426614174021' }
    const list = vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({
      projects: [descriptor(), second], current_cursor: 4,
    })
    const { repo } = repository([
      { ...record('ready'), phase: 'paused' },
      { ...record('ready'), project_id: second.project_id, bootstrap_id: second.bootstrap_id },
    ])
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    expect(await coordinator.reconcile(IDENTITY)).toMatchObject({
      readyForCycle: true, readyForNormalCycle: true, reasons: [],
    })
    await coordinator.runReadyCycle(IDENTITY)
    expect(work.runOnce).toHaveBeenCalledTimes(1)
    list.mockResolvedValue({ projects: [{ ...descriptor(), bootstrap_id: USER }, second], current_cursor: 4 })
    await expect(coordinator.runReadyCycle(IDENTITY)).rejects.toBeInstanceOf(CloudProjectBootstrapBlockedError)
    expect(work.runOnce).toHaveBeenCalledTimes(1)
  })

  it('exposes read-only native preflight and durable pause/resume without starting a cycle', async () => {
    const session = auth(); await session.login('user', 'password')
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor('active')], current_cursor: 2 })
    const { repo } = repository([record('ready')])
    const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)

    await expect(coordinator.preflightLocalProject(PROJECT)).resolves.toEqual([])
    const paused = await coordinator.setPaused(IDENTITY, PROJECT, true)
    expect(repo.setPaused).toHaveBeenCalledWith(expect.objectContaining({ project_id: PROJECT, bootstrap_id: TOKEN }), true)
    expect(paused.readyForNormalCycle).toBe(false)
    expect(paused.reasons).toContain(`paused:${PROJECT}`)
    await coordinator.setPaused(IDENTITY, PROJECT, false)
    expect(work.runOnce).not.toHaveBeenCalled()
  })

  it.each([1, 2] as const)('routes initial bootstrap upload and ready cycle through mode %i', async mode => {
    const session = auth(); await session.login('user', 'password')
    let serverState: 'initializing' | 'active' = 'initializing'
    vi.spyOn(cloudProjectsApi, 'registerBootstrap').mockImplementation(async () => ({ project: descriptor(serverState), current_cursor: 0 }))
    vi.spyOn(cloudProjectsApi, 'completeBootstrap').mockImplementation(async () => {
      serverState = 'active'; return { project: descriptor('active'), current_cursor: 2 }
    })
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockImplementation(async () => ({
      projects: [descriptor(serverState)], current_cursor: serverState === 'active' ? 2 : 0,
    }))
    const { repo } = repository()
    vi.mocked(repo.cohort)
      .mockResolvedValueOnce({ event_count: 2, accepted_count: 1, max_server_sequence: 1, complete: false })
      .mockResolvedValue({ event_count: 2, accepted_count: 2, max_server_sequence: 2, complete: true })
    const work = routedWorkers(session)
    // Sealing does not select transport. The upload reads the current server mode.
    work.sealOnce.mockImplementation(async () => { work.setMode(mode) })
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    const result = await coordinator.bootstrapLocalProject(IDENTITY, PROJECT)
    expect(work.registerDevice).toHaveBeenCalledWith(IDENTITY.localAccountId, DEVICE)
    expect(work.sealOnce).toHaveBeenCalledOnce()
    expect(work.capabilities.capabilities).toHaveBeenCalledTimes(2)
    expect(result.cycle).toMatchObject({ transport_version: mode, cutover_epoch: mode === 1 ? 0 : 1 })
    expect(work.v1Upload.uploadOnce).toHaveBeenCalledTimes(mode === 1 ? 1 : 0)
    expect(work.v2Upload.uploadOnce).toHaveBeenCalledTimes(mode === 2 ? 1 : 0)
    expect(work.v1.runOnce).toHaveBeenCalledTimes(mode === 1 ? 1 : 0)
    expect(work.v2.runOnce).toHaveBeenCalledTimes(mode === 2 ? 1 : 0)
    await coordinator.runReadyCycle(IDENTITY)
    expect(work.capabilities.capabilities).toHaveBeenCalledTimes(3)
  })

  it.each([1, 2] as const)('routes remote-project import cycle through mode %i', async mode => {
    const session = auth(); await session.login('user', 'password')
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor('active')], current_cursor: 2 })
    const { repo } = repository([record('ready')])
    vi.mocked(repo.importRemote).mockResolvedValue(record('ready'))
    const work = routedWorkers(session); work.setMode(mode)
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    const result = await coordinator.importRemoteProject(IDENTITY, PROJECT, 'Remote')
    expect(result.cycle?.transport_version).toBe(mode)
    expect(work.v1.runOnce).toHaveBeenCalledTimes(mode === 1 ? 1 : 0)
    expect(work.v2.runOnce).toHaveBeenCalledTimes(mode === 2 ? 1 : 0)
    expect(work.v1Upload.uploadOnce).not.toHaveBeenCalled()
    expect(work.v2Upload.uploadOnce).not.toHaveBeenCalled()
  })
  it('continues reconstruction if account history advances before shell creation', async () => {
    const session = auth(); await session.login('user', 'password')
    vi.spyOn(cloudProjectsApi, 'listBootstraps').mockResolvedValue({ projects: [descriptor('active')], current_cursor: 18 })
    const { repo } = repository(); const work = workers()
    const coordinator = new CloudProjectBootstrapCoordinator(session, repo, work)
    await expect(coordinator.importRemoteProject(IDENTITY, PROJECT, '', undefined,
      { bootstrapId: TOKEN, metadata: null, head: null, tips: [], cursor: 16 })).rejects.toBeInstanceOf(MetadataImportContinuationError)
    expect(repo.importRemote).not.toHaveBeenCalled(); expect(work.runOnce).not.toHaveBeenCalled()
  })

})
