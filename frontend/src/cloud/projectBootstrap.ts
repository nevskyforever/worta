import { cloudProjectsApi, type CloudProjectBootstrapDescriptor } from '@/api/cloudProjects'
import { NormalUserAuthRuntime, StaleAuthContextError, type AuthContextSnapshot } from '@/auth/userAuth'
import type { CloudProjectBootstrapRecord, CloudProjectBootstrapRepository, CloudProjectBootstrapScope } from '@/infrastructure/sqlite/cloudProjectBootstrapRepository'
import { MetadataImportContinuationError, type MetadataImportSnapshot } from './projectMetadataMigrationRuntime'
import type { NoteSyncProductionResult } from './noteSyncTransportRouter'
import { isSyncCursor } from './syncProtocol'

export class CloudProjectBootstrapBlockedError extends Error {
  readonly name = 'CloudProjectBootstrapBlockedError'
  // Reuse the exact failed preflight without serializing IDs or bootstrap tokens.
  readonly #registry?: CloudRegistryReconciliation
  constructor(readonly code: string, registry?: CloudRegistryReconciliation) {
    super(code)
    this.#registry = registry
  }
  get registry() { return this.#registry }
}

export interface CloudRegistryReconciliation {
  readonly readyForCycle: boolean
  readonly readyForNormalCycle: boolean
  readonly reasons: readonly string[]
  readonly remote: readonly CloudProjectBootstrapDescriptor[]
  readonly local: readonly CloudProjectBootstrapRecord[]
  readonly currentCursor: number
}

/** Null means no automatic work. An empty list waits for another device to finish registration. */
export function automaticBindingWork(registry: CloudRegistryReconciliation): string[] | null {
  if (registry.readyForNormalCycle || registry.reasons.some(reason =>
    !reason.startsWith('missing_local_binding:') && !reason.startsWith('paused:'))) return null
  const missing = registry.remote.filter(remote => remote.bootstrap_id && remote.origin_device_id
    && registry.reasons.includes(`missing_local_binding:${remote.project_id}`)
    && !registry.local.some(local => local.project_id === remote.project_id))
  if (missing.length) return missing.filter(remote => remote.state === 'active').map(remote => remote.project_id)

  // A previous attempt may have committed the binding before the shared
  // account pull reached its ACK. One continuation covers all such records.
  if (!registry.readyForCycle) return null
  const pending = registry.local.find(local =>
    ((local.mode === 'import_remote' && local.phase === 'captured' && local.remote_state === 'active')
      || (local.mode === 'upload_existing' && local.phase === 'completing'))
    && registry.remote.some(remote => remote.project_id === local.project_id && remote.state === 'active'
      && remote.bootstrap_id === local.bootstrap_id && remote.origin_device_id))
  return pending ? [pending.project_id] : null
}

export interface CloudProjectBootstrapProgress {
  readonly project: CloudProjectBootstrapRecord
  readonly registry: CloudRegistryReconciliation
  readonly cycle?: NoteSyncProductionResult
  readonly hasRemainingWork: boolean
}

export type CloudProjectBootstrapStage =
  | 'registering'
  | 'preparing_initial_notes'
  | 'uploading_initial_notes'
  | 'completing_registration'
  | 'pulling_remote_notes'
  | 'initial_sync_completed'
  | 'remaining_work'

export interface CloudHistoryProgress {
  confirmed: number | null
  total: number | null
}

export type CloudProjectBootstrapReporter = (stage: CloudProjectBootstrapStage, history?: CloudHistoryProgress) => void

interface BootstrapIdentity {
  readonly localAccountId: string
  readonly deviceId: string
}

type ImportSource = MetadataImportSnapshot | 'recover_existing' | { recoverExisting: MetadataImportSnapshot } | null

function isRecovery(source?: ImportSource) {
  return source === 'recover_existing' || (source != null && 'recoverExisting' in source)
}

interface BootstrapWorkers {
  assertUnlocked(context: AuthContextSnapshot, identity: BootstrapIdentity): void
  registerDevice(localAccountId: string, deviceId: string): Promise<unknown>
  sealOnce(): Promise<unknown>
  uploadOnce(localAccountId: string): Promise<unknown>
  readConfirmed?(identity: BootstrapIdentity, canonicalUserId: string): Promise<number>
  runOnce(localAccountId: string, deviceId: string): Promise<NoteSyncProductionResult>
}

const MAX_BOOTSTRAP_UPLOAD_PASSES = 8
// A gap can hold the common ACK in place while other pages are committed.
// Bound speculative retries even when a faulty reader keeps reporting work.
const MAX_PASSES_WITHOUT_CURSOR_CHANGE = 12

function advancedInbox(result: NoteSyncProductionResult): boolean {
  if (result.cycle.pulled.some(page => page.new_events > 0)) return true
  const notes = result.transport_version === 1 ? result.cycle.applied
    : result.transport_version === 2 ? result.cycle.mixedApply?.v1Pages : result.cycle.noteApply?.v1Pages
  if (notes?.some(page => page.results.some(item => item.status === 'applied' || item.status === 'self_echo_applied'))) return true
  if (result.transport_version !== 3) return false
  const cycle = result.cycle
  return !!cycle.queuedResolutions || Object.values(cycle.uploads ?? {}).some(count => count > 0)
    || [cycle.metadataApply, cycle.structuralApply, cycle.documentApply, cycle.mapApply, cycle.progressApply, cycle.gameApply]
      .some(pass => pass && (pass.applied > 0 || pass.conflicts > 0))
}

function scope(record: CloudProjectBootstrapRecord): CloudProjectBootstrapScope {
  return {
    project_id: record.project_id, account_id: record.account_id,
    device_id: record.device_id, bootstrap_id: record.bootstrap_id,
  }
}

export class CloudProjectBootstrapCoordinator {
  private flight: { readonly key: string, readonly promise: Promise<CloudProjectBootstrapProgress> } | null = null

  constructor(
    private readonly auth: NormalUserAuthRuntime,
    private readonly repository: CloudProjectBootstrapRepository,
    private readonly workers: BootstrapWorkers,
  ) {}

  preflightLocalProject(projectId: string): Promise<Array<{ note_id: string, code: string }>> {
    return this.repository.preflight(projectId)
  }

  async reconcile(identity: BootstrapIdentity): Promise<CloudRegistryReconciliation> {
    const context = this.auth.requireContext()
    const [remoteResult, local] = await Promise.all([
      this.auth.authorized(token => cloudProjectsApi.listBootstraps(token)),
      this.repository.list(identity.localAccountId),
    ])
    this.assertCurrent(context)
    if (remoteResult.context.userId !== context.userId) throw new StaleAuthContextError()
    const localByProject = new Map(local.map(item => [item.project_id, item]))
    const remoteByProject = new Map(remoteResult.value.projects.map(item => [item.project_id, item]))
    const reasons: string[] = []
    for (const project of remoteResult.value.projects) {
      const match = localByProject.get(project.project_id)
      if (project.state === 'legacy' || !project.bootstrap_id || !project.origin_device_id) {
        reasons.push(`legacy:${project.project_id}`)
      } else if (!match) {
        reasons.push(`missing_local_binding:${project.project_id}`)
      } else if (match.bootstrap_id !== project.bootstrap_id || match.account_id !== identity.localAccountId) {
        reasons.push(`lineage_conflict:${project.project_id}`)
      } else if (match.device_id !== identity.deviceId) {
        reasons.push(`local_device_conflict:${project.project_id}`)
      } else if (match.phase === 'paused' && match.remote_state !== 'active') {
        reasons.push(`binding_not_ready:${project.project_id}`)
      } else if (match.phase === 'blocked') {
        reasons.push(`${match.phase}:${project.project_id}`)
      } else if (project.state !== 'active') {
        reasons.push(`initializing:${project.project_id}`)
      } else if (!['captured', 'completing', 'ready', 'paused'].includes(match.phase)) {
        reasons.push(`binding_not_ready:${project.project_id}`)
      }
    }
    for (const project of local) {
      if (!remoteByProject.has(project.project_id)) reasons.push(`missing_remote_registration:${project.project_id}`)
    }
    // Paused bindings still have verified lineage. SQLite keeps their inbound
    // events pending and excludes their work before each bounded page.
    if (local.length && local.every(project => project.phase === 'paused')) {
      for (const project of local) reasons.push(`paused:${project.project_id}`)
    }
    const cycleReasons = reasons.filter(reason => !reason.startsWith('initializing:'))
    const allRemoteActive = remoteResult.value.projects.every(project => project.state === 'active')
    const readyForCycle = cycleReasons.length === 0 && allRemoteActive
    return {
      readyForCycle,
      readyForNormalCycle: readyForCycle && local.every(project => project.phase === 'ready' || project.phase === 'paused'),
      reasons: [...new Set(reasons)], remote: remoteResult.value.projects, local,
      currentCursor: remoteResult.value.current_cursor,
    }
  }

  async bootstrapLocalProject(
    identity: BootstrapIdentity,
    projectId: string,
    report?: CloudProjectBootstrapReporter,
  ): Promise<CloudProjectBootstrapProgress> {
    return this.runSingleFlight(
      `upload:${identity.localAccountId}:${identity.deviceId}:${projectId}`,
      () => this.bootstrapLocalProjectOnce(identity, projectId, report),
    )
  }

  async importRemoteProject(
    identity: BootstrapIdentity,
    projectId: string,
    displayName: string,
    report?: CloudProjectBootstrapReporter,
    source?: ImportSource,
  ): Promise<CloudProjectBootstrapProgress> {
    return this.runSingleFlight(
      `${isRecovery(source) ? 'recover' : 'import'}:${identity.localAccountId}:${identity.deviceId}:${projectId}`,
      () => this.importRemoteProjectOnce(identity, projectId, displayName, report, source),
    )
  }

  async setPaused(identity: BootstrapIdentity, projectId: string, paused: boolean): Promise<CloudRegistryReconciliation> {
    const context = this.auth.requireContext()
    const records = await this.repository.list(identity.localAccountId)
    this.assertCurrent(context)
    const project = records.find(item => item.project_id === projectId)
    if (!project || project.device_id !== identity.deviceId) {
      throw new CloudProjectBootstrapBlockedError('local_project_lineage_not_found')
    }
    await this.repository.setPaused(scope(project), paused)
    this.assertCurrent(context)
    return this.reconcile(identity)
  }

  async runReadyCycle(identity: BootstrapIdentity): Promise<NoteSyncProductionResult> {
    const registry = await this.reconcile(identity)
    if (!registry.readyForNormalCycle) {
      // Keep project IDs in the registry. Only the reason code belongs in diagnostics.
      const code = registry.reasons[0]?.split(':', 1)[0] ?? 'cloud_projects_not_connected'
      throw new CloudProjectBootstrapBlockedError(code, registry)
    }
    return this.workers.runOnce(identity.localAccountId, identity.deviceId)
  }

  private async bootstrapLocalProjectOnce(
    identity: BootstrapIdentity,
    projectId: string,
    report?: CloudProjectBootstrapReporter,
  ): Promise<CloudProjectBootstrapProgress> {
    const context = this.auth.requireContext()
    const issues = await this.repository.preflight(projectId)
    this.assertCurrent(context)
    if (issues.length) throw new CloudProjectBootstrapBlockedError(issues[0]!.code)
    let project = await this.repository.prepare(projectId, identity.localAccountId, identity.deviceId, 'upload_existing')
    this.assertCurrent(context)
    report?.('registering')
    await this.workers.registerDevice(identity.localAccountId, identity.deviceId)
    this.assertCurrent(context)
    const registration = await this.auth.authorized(token => cloudProjectsApi.registerBootstrap(token, projectId, {
      bootstrap_id: project.bootstrap_id, device_id: identity.deviceId,
    }))
    this.assertCurrent(context)
    project = await this.repository.confirmRegistration(
      scope(project), registration.value.project.state === 'active' ? 'active' : 'initializing',
      registration.value.current_cursor,
    )
    if (registration.value.project.state === 'initializing') {
      report?.('preparing_initial_notes')
      project = await this.repository.capture(scope(project))
    }

    for (let pass = 0; pass < MAX_BOOTSTRAP_UPLOAD_PASSES; pass += 1) {
      const cohort = await this.repository.cohort(scope(project))
      if (cohort.complete) break
      this.assertCurrent(context)
      report?.('uploading_initial_notes')
      await this.workers.sealOnce()
      this.assertCurrent(context)
      await this.workers.uploadOnce(identity.localAccountId)
    }
    const cohort = await this.repository.cohort(scope(project))
    if (!cohort.complete) {
      report?.('remaining_work')
      return { project, registry: await this.reconcile(identity), hasRemainingWork: true }
    }
    project = await this.repository.markCompleting(scope(project))
    report?.('completing_registration')
    const completion = await this.auth.authorized(token => cloudProjectsApi.completeBootstrap(token, projectId, {
      bootstrap_id: project.bootstrap_id, device_id: identity.deviceId,
      initial_event_count: cohort.event_count,
      initial_max_server_sequence: cohort.max_server_sequence,
    }))
    this.assertCurrent(context)
    project = await this.repository.confirmRegistration(scope(project), 'active', completion.value.current_cursor)
    return this.finishBootstrap(context, identity, project, report)
  }

  private async importRemoteProjectOnce(
    identity: BootstrapIdentity,
    projectId: string,
    displayName: string,
    report?: CloudProjectBootstrapReporter,
    source?: ImportSource,
  ): Promise<CloudProjectBootstrapProgress> {
    const context = this.auth.requireContext()
    const remote = await this.auth.authorized(token => cloudProjectsApi.listBootstraps(token))
    this.assertCurrent(context)
    const descriptor = remote.value.projects.find(project => project.project_id === projectId)
    if (!descriptor || descriptor.state !== 'active' || !descriptor.bootstrap_id || !descriptor.origin_device_id) {
      throw new CloudProjectBootstrapBlockedError('remote_project_not_active')
    }
    const metadataImport = !source || source === 'recover_existing' ? null
      : 'recoverExisting' in source ? source.recoverExisting : source
    if (metadataImport?.cursor !== undefined && remote.value.current_cursor > metadataImport.cursor) throw new MetadataImportContinuationError(metadataImport.cursor)
    if (metadataImport && metadataImport.bootstrapId !== descriptor.bootstrap_id) throw new CloudProjectBootstrapBlockedError('metadata_import_lineage')
    // Existing local data must never fall back to creating an imported shell.
    // SQLite must check the retained authenticated history against the local
    // project in the same transaction that installs the binding.
    let recovery
    if (isRecovery(source)) {
      if (metadataImport && (!metadataImport.metadata || !metadataImport.head
        || metadataImport.tips.length !== 1 || metadataImport.tips[0] !== metadataImport.head
        || metadataImport.cursor !== remote.value.current_cursor || descriptor.origin_device_id === identity.deviceId)) {
        throw new CloudProjectBootstrapBlockedError('local_binding_unproven')
      }
      const { initial_event_count: count, initial_max_server_sequence: sequence } = descriptor
      if (count === null || sequence === null || !Number.isSafeInteger(count)
        || !Number.isSafeInteger(sequence) || count < 0 || sequence < count || sequence > remote.value.current_cursor) {
        throw new CloudProjectBootstrapBlockedError('local_binding_unproven')
      }
      recovery = { origin_device_id: descriptor.origin_device_id, initial_event_count: count, initial_max_server_sequence: sequence }
    }
    this.workers.assertUnlocked(context, identity)
    let project = await this.repository.importRemote(
      projectId, displayName, identity.localAccountId, identity.deviceId,
      descriptor.bootstrap_id, remote.value.current_cursor, metadataImport?.metadata ?? undefined, recovery,
    )
    // A lost completion response can leave the originating device waiting
    // even though the server already accepted exactly its frozen cohort.
    if (recovery && project.mode === 'upload_existing' && project.phase === 'completing' && project.remote_state !== 'active') {
      this.assertCurrent(context)
      this.workers.assertUnlocked(context, identity)
      if (identity.deviceId !== recovery.origin_device_id || project.initial_event_count !== recovery.initial_event_count
        || project.initial_max_server_sequence !== recovery.initial_max_server_sequence) {
        throw new CloudProjectBootstrapBlockedError('local_binding_unproven')
      }
      project = await this.repository.confirmRegistration(scope(project), 'active', remote.value.current_cursor)
    }
    return this.finishBootstrap(context, identity, project, report)
  }

  private async finishBootstrap(
    context: AuthContextSnapshot,
    identity: BootstrapIdentity,
    project: CloudProjectBootstrapRecord,
    report?: CloudProjectBootstrapReporter,
  ): Promise<CloudProjectBootstrapProgress> {
    this.assertCurrent(context)
    let registry = await this.reconcile(identity)
    this.assertCurrent(context)
    if (!registry.readyForCycle) {
      report?.('remaining_work')
      return { project, registry, hasRemainingWork: true }
    }
    this.workers.assertUnlocked(context, identity)
    const initial = await this.workers.readConfirmed?.(identity, context.userId)
    let confirmed = initial !== undefined && isSyncCursor(initial) ? initial : null
    let waitingThrough = 0
    let passesWithoutCursorChange = 0
    // Don't chase writes arriving on another device forever. Only markReady
    // can confirm a binding, even when the displayed account cursor is reached.
    const target = registry.currentCursor
    let result: NoteSyncProductionResult
    do {
      this.assertCurrent(context)
      this.workers.assertUnlocked(context, identity)
      report?.('pulling_remote_notes', { confirmed, total: registry.currentCursor })
      result = await this.workers.runOnce(identity.localAccountId, identity.deviceId)
      this.assertCurrent(context)
      await this.confirmBindings(context, identity, registry)
      registry = await this.reconcile(identity)
      this.assertCurrent(context)
      this.workers.assertUnlocked(context, identity)

      const { ack } = result.cycle
      const previous = confirmed
      if (ack && (ack.status === 'stale' || !isSyncCursor(ack.cursor) || ack.cursor < (previous ?? 0))) break
      if (ack) confirmed = ack.cursor
      if (registry.readyForNormalCycle || !registry.readyForCycle || !automaticBindingWork(registry)?.length
        || result.errors.length || result.cycle.errors.length || (confirmed !== null && confirmed >= target)) break

      const advanced = confirmed !== null && (previous === null ? ack?.status === 'advanced' : confirmed > previous)
      const v3 = result.transport_version === 3 ? result.cycle : undefined
      if (v3?.noteApply?.errors.length) break
      // Reaching new pages can unblock the first document even if the ACK
      // hasn't moved. Re-reading the same waiting rows is not progress.
      const scanned = Math.min(v3?.documentApply?.waitingThrough ?? 0, target)
      if (advanced || scanned > waitingThrough) passesWithoutCursorChange = 0
      else if (++passesWithoutCursorChange >= MAX_PASSES_WITHOUT_CURSOR_CHANGE || !advancedInbox(result)) break
      waitingThrough = Math.max(waitingThrough, scanned)
    } while (true)
    const current = registry.local.find(item => item.project_id === project.project_id) ?? project
    const hasRemainingWork = current.phase !== 'ready' || !registry.readyForNormalCycle || result.hasRemainingWork
    report?.(hasRemainingWork ? 'remaining_work' : 'initial_sync_completed', { confirmed, total: registry.currentCursor })
    return { project: current, registry, cycle: result, hasRemainingWork }
  }

  private async confirmBindings(
    context: AuthContextSnapshot,
    identity: BootstrapIdentity,
    registry: CloudRegistryReconciliation,
  ): Promise<void> {
    // Earlier confirmed projects had to wait for the last binding. The same
    // account pull covers them, but SQLite must verify each durable ACK separately.
    for (const record of registry.local) {
      if (record.remote_state !== 'active') continue
      const imported = record.mode === 'import_remote' && record.phase === 'captured'
      const uploaded = record.mode === 'upload_existing' && record.phase === 'completing'
      if (!imported && !uploaded) continue
      this.assertCurrent(context)
      this.workers.assertUnlocked(context, identity)
      try {
        await this.repository.markReady(scope(record))
      } catch {
        // A bounded pull can stop short of this project's required cursor.
        // Keep its durable phase and re-read it below before claiming success.
      }
    }
    this.assertCurrent(context)
  }

  private async runSingleFlight(
    key: string,
    operation: () => Promise<CloudProjectBootstrapProgress>,
  ): Promise<CloudProjectBootstrapProgress> {
    if (this.flight?.key === key) return this.flight.promise
    if (this.flight) throw new CloudProjectBootstrapBlockedError('bootstrap_operation_in_progress')
    const promise = operation()
    this.flight = { key, promise }
    try {
      return await promise
    } finally {
      if (this.flight?.promise === promise) this.flight = null
    }
  }

  private assertCurrent(context: AuthContextSnapshot): void {
    if (!this.auth.isCurrent(context)) throw new StaleAuthContextError()
  }
}
