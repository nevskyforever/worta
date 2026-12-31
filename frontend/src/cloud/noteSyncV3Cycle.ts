import { canWriteGroup, syncGroup, type SyncGroup } from '@/api/syncCompatibility'
import { reportStage } from './syncActivity'
import type { ContentNoteReader } from './contentNoteReader'
import { syncStageErrorCode } from './syncNetworkFailure'
import { diagnostics } from '@/diagnostics/service'
import { reportFailure } from '@/diagnostics/reports'
import type { AccountObjectReader } from './accountObjectReader'
import { encryptedSyncV2Api, parseV2Capabilities } from '@/api/encryptedSyncV2'
import type { AuthoritativeAccountBinding } from '@/auth/accountBinding'
import { KeyNotProvisionedError, type RuntimeKeyContext } from '@/auth/keyContext'
import { NormalUserAuthRuntime, StaleAuthContextError } from '@/auth/userAuth'
import type { CloudIdentityRepository } from '@/infrastructure/sqlite/cloudIdentityRepository'
import { NoteSyncDeviceAckAdapter } from './noteSyncDeviceAck'
import { sealPendingNoteSyncIntents, type NoteSyncIntentRepository } from './noteSyncIntent'
import type { NoteSyncOrchestratorOptions, NoteSyncMixedInboxResult } from './noteSyncOrchestrator'
import { NoteSyncOrchestrator } from './noteSyncOrchestrator'
import { NoteSyncResolutionUploader } from './noteSyncResolutionUpload'
import { NoteSyncV2Uploader } from './noteSyncV2Upload'
import { ProjectMetadataMigrationRuntime, type MetadataApplyResult, type MetadataAckResult } from './projectMetadataMigrationRuntime'
import type { StageStructuralRuntime } from './stageStructuralRuntime'
import type { CommitInboundPageResult } from '@/infrastructure/sqlite/noteSyncInboxRepository'

export type SyncWorkReader = (
  scope: import('@/infrastructure/sqlite/projectMetadataMigrationRepository').MetadataScope,
  incoming: boolean,
) => Promise<string[]>

export interface NoteSyncV3CycleResult {
  readonly restrictedGroups?: readonly SyncGroup[]
  readonly replay?: 'pending' | 'completed'
  readonly stages: readonly string[]
  readonly noteUploaded: number
  readonly resolutionUploaded: number
  readonly metadataUploaded: number
  /** Counts after a validated upload receipt. Apply/ACK are tracked separately. */
  readonly uploads?: Readonly<Record<string, number>>
  readonly uploadPending?: boolean
  /** Absent on older adapters. False only after a successful scoped inbox read. */
  readonly noteConflictPending?: boolean
  /** A full network page can still span several local apply passes. */
  readonly notePagesPending?: boolean
  readonly gameWork?: boolean
  readonly progressApply?: import("./progressSyncRuntime").ProgressApplyResult
  readonly gameApply?: import("./gameSyncRuntime").GameApplyResult
  readonly queuedResolutions?: number
  readonly accountListed?: number
  readonly deferredUpload?: boolean
  readonly documentApply?: import("./documentSyncRuntime").DocumentApplyResult
  readonly mapApply?: import("./mapSyncRuntime").MapApplyResult
  readonly structuralApply?: MetadataApplyResult
  readonly pulled: readonly CommitInboundPageResult[]
  readonly noteApply?: NoteSyncMixedInboxResult
  readonly metadataApply?: MetadataApplyResult
  readonly ack?: MetadataAckResult
  readonly blocked: readonly string[]
  readonly errors: readonly { stage: string; code: string }[]
  readonly hasRemainingWork: boolean
}

/** Mode-3 cycle retains the Note-v2 writer and C17 mixed applier. */
export class NoteSyncV3Cycle {
  constructor(
    private readonly auth: NormalUserAuthRuntime,
    private readonly bindings: AuthoritativeAccountBinding,
    private readonly identity: CloudIdentityRepository,
    private readonly keys: RuntimeKeyContext,
    private readonly device: NoteSyncDeviceAckAdapter,
    private readonly intents: NoteSyncIntentRepository,
    private readonly noteUploader: NoteSyncV2Uploader,
    private readonly resolutionUploader: NoteSyncResolutionUploader,
    private readonly noteApplier: NoteSyncOrchestrator,
    private readonly metadata: ProjectMetadataMigrationRuntime,
    private readonly structural?: StageStructuralRuntime,
    private readonly accountReader?: AccountObjectReader & Partial<Pick<import("./accountCatalogRuntime").AccountCatalogRuntime,"sealCatalog"|"uploadCatalog"|"reconcileCatalog">>,
    private readonly contentNotes?: ContentNoteReader & Partial<Pick<import("./contentNoteRuntime").ContentNoteRuntime,"declareSupport"|"sealNotes"|"uploadNotes">>,
    private readonly maps?: import("./mapSyncRuntime").MapSyncRuntime,
    private readonly documents?: import("./documentSyncRuntime").DocumentSyncRuntime,
    private readonly progress?: import("./progressSyncRuntime").ProgressSyncRuntime,
    private readonly game?: import("./gameSyncRuntime").GameSyncRuntime,
    private readonly workFamilies?: SyncWorkReader,
  ) {}

  async runOnce(accountId: string, deviceId: string, options: NoteSyncOrchestratorOptions = {}): Promise<NoteSyncV3CycleResult> {
    const limits = { sealLimit: 8, applyLimit: 8, maxPullPages: 4, maxApplyPasses: 4, ...options }
    if (!Number.isSafeInteger(limits.sealLimit) || limits.sealLimit < 1 || limits.sealLimit > 32
      || !Number.isSafeInteger(limits.applyLimit) || limits.applyLimit < 1 || limits.applyLimit > 32
      || !Number.isSafeInteger(limits.maxPullPages) || limits.maxPullPages < 1 || limits.maxPullPages > 8
      || !Number.isSafeInteger(limits.maxApplyPasses) || limits.maxApplyPasses < 1 || limits.maxApplyPasses > 8) throw new RangeError('invalid_v3_cycle_limits')
    const context = this.auth.requireContext()
    const lease = this.keys.leaseForAccount(accountId)
    if (!lease) throw new KeyNotProvisionedError()
    if (!lease.isCurrent() || lease.canonicalUserId !== context.userId || lease.authEpoch !== context.authEpoch) throw new StaleAuthContextError()
    const stages: string[] = [], pulled: CommitInboundPageResult[] = [], blocked: string[] = []
    const errors: Array<{ stage: string; code: string }> = []
    let noteUploaded = 0, resolutionUploaded = 0, metadataUploaded = 0, hasRemainingWork = false
    let progressApply: import("./progressSyncRuntime").ProgressApplyResult | undefined
    let gameApply: import("./gameSyncRuntime").GameApplyResult | undefined
    const uploads: Record<string, number> = {}
    let uploadPending = false
    let noteConflictPending: boolean | undefined, gameWork: boolean | undefined
    let gameAvailable=false
    let deferredUpload = false
    let queuedResolutions = 0
    let account: Awaited<ReturnType<AccountObjectReader['readOnce']>> | undefined
    let documentApply: import("./documentSyncRuntime").DocumentApplyResult | undefined
    let mapApply: import("./mapSyncRuntime").MapApplyResult | undefined
    let structuralApply: MetadataApplyResult | undefined
    let notePagesPending = false
    let abort = false
    const plan: { groups: readonly SyncGroup[] | null; replay: boolean } = { groups: null, replay: false }
    let replayCompleted = false
    let noteApply: NoteSyncMixedInboxResult | undefined, metadataApply: MetadataApplyResult | undefined, ack: MetadataAckResult | undefined
    const result = (): NoteSyncV3CycleResult => ({ stages, noteUploaded, resolutionUploaded, metadataUploaded, uploads, uploadPending,
      ...(plan.replay ? { replay: replayCompleted ? 'completed' as const : 'pending' as const } : {}),
      noteConflictPending, ...(notePagesPending ? { notePagesPending } : {}), gameWork, ...(plan.groups?.length ? { restrictedGroups: plan.groups } : {}),
      pulled, noteApply, metadataApply, structuralApply, mapApply, documentApply, progressApply, gameApply, queuedResolutions, accountListed: account?.listed, deferredUpload, ack, blocked, errors, hasRemainingWork })
    const stage = async (name: string, action: () => Promise<void>): Promise<boolean> => {
      if (abort) return false
      stages.push(name)
      reportStage(name)
      const started = Date.now()
      const timer = setTimeout(() => diagnostics.record('sync', 'sync_phase', 'started', undefined,
        { target_type: 'v3_' + name, duration_ms: Date.now() - started }), 5000)
      try { await action(); return true }
      catch (error) {
        const code = syncStageErrorCode(error)
        reportFailure('v3_' + name, 'sync', 'sync_phase', error)
        diagnostics.record('sync', 'sync_phase', 'failed', undefined,
          { target_type: 'v3_' + name, error_code: code, duration_ms: Date.now() - started }, 'error')
        errors.push({ stage: name, code })
        hasRemainingWork = true
        abort ||= code === 'request_timeout' || error instanceof StaleAuthContextError
          || ['sync_transport_mode_incompatible', 'sync_profile_changed', 'sync_group_unsupported', 'sync_format_unsupported'].includes(code)
        return false
      } finally {
        clearTimeout(timer)
      }
    }
    const mode = async (): Promise<void> => {
      if (!this.auth.isCurrent(context) || !lease.isCurrent()) throw new StaleAuthContextError()
      const response = await this.auth.authorized(token => encryptedSyncV2Api.capabilities(token))
      if (!this.auth.isCurrent(context) || response.context.userId !== context.userId || response.context.authEpoch !== context.authEpoch
        || parseV2Capabilities(response.value).writer_transport_version !== 3) throw new StaleAuthContextError()
    }
    if (!await stage('preflight', async () => {
      const binding = await this.bindings.ensureForCurrentUser(accountId)
      const identity = await this.identity.read(context.userId)
      if (!identity || identity.local_account_id !== accountId || identity.device_id !== deviceId
        || binding.context.userId !== context.userId || binding.context.authEpoch !== context.authEpoch) throw new StaleAuthContextError()
      await mode()
    })) return result()
    if (!await stage('register_device', async () => { await this.device.registerOnce(accountId, deviceId) })) return result()
    // The game declaration includes progress, which in turn registers the
    // note, map and document readers. Fall back to the individual handshakes
    // on legacy installations or failure. Never cache readiness across cycles.
    if (this.game) await stage('declare_game_readers', async () => {
      gameAvailable = await this.game!.tryDeclareGameSupport(accountId, deviceId)
    })
    let declared = gameAvailable
    if (!declared && this.progress) declared = await stage('declare_progress_readers', async () => {
      await this.progress!.declareSupport(accountId, deviceId)
    })
    if (!declared) {
      if (this.contentNotes?.declareSupport) await stage('declare_note_readers', () => this.contentNotes!.declareSupport!(accountId, deviceId))
      if (this.documents) await stage('declare_document_readers', async () => { await this.documents!.declareSupport(accountId, deviceId) })
      if (this.maps) await stage('declare_map_readers', async () => { await this.maps!.declareSupport(accountId, deviceId) })
    }
    // Keep independently writable materials moving. Never publish structural
    // deletions, dependent game actions or conflict decisions over withheld data.
    if (this.metadata.compatibility && !await stage('compatibility', async () => {
      plan.groups = await this.metadata.compatibility(accountId, deviceId)
      plan.replay = await this.metadata.replayPending?.(accountId, deviceId, plan.groups) ?? false
      if (!this.auth.isCurrent(context) || !lease.isCurrent()) throw new StaleAuthContextError()
    })) return result()
    const restricted = plan.groups ?? []
    if (restricted.length) blocked.push('sync_group_unsupported')
    const writable = (type: string) => (!plan.replay || replayCompleted) && canWriteGroup(restricted, type)
    const readable = (type: string) => {
      const group = syncGroup(type.replace(/_conflict$/, ''))
      return !group || !restricted.includes(group)
    }
    // Each snapshot belongs to this cycle only. An absent adapter uses the
    // original full scan. Never use an empty pull as proof of an empty inbox.
    const scope = { account_id: accountId, device_id: deviceId, canonical_user_id: context.userId }
    const work = async (incoming: boolean) => {
      const types = await this.workFamilies?.(scope, incoming)
      if (!this.auth.isCurrent(context) || !lease.isCurrent()) throw new StaleAuthContextError()
      return (type: string) => (incoming ? readable(type) : writable(type)) && (!types || types.includes(type))
    }
    let send: (type: string) => boolean = writable
    if (this.workFamilies && !await stage('scan_outbox', async () => { send = await work(false) })) return result()
    // Catalog reconciliation and cover reader registration also run without an outbox event.
    if (send('note') && !await stage('seal_notes', async () => {
      await mode()
      const pass = await sealPendingNoteSyncIntents(this.intents, this.keys, { limit: limits.sealLimit })
      hasRemainingWork ||= pass.listed === limits.sealLimit || pass.results.some(item => item.status.includes('failure') || item.status === 'blocked_skipped')
    })) return result()
    // Preparing a pending cover can enqueue metadata after the snapshot.
    let uploadMetadata = writable('project_metadata')
    if (uploadMetadata) await stage('seal_metadata', async () => {
      await mode()
      const count = await this.metadata.sealOnce(accountId, deviceId)
      uploadMetadata = count > 0 || send('project_metadata')
      hasRemainingWork ||= count === 8
    })
    if ((send('stage') || send('stage_order')) && this.structural) await stage('seal_structure', async () => { await mode(); const count = await this.structural!.sealOnce(accountId, deviceId); hasRemainingWork ||= count === 8 })
    if (writable('catalog') && this.accountReader?.sealCatalog) await stage('seal_catalog', async () => {
      await mode()
      const count = await this.accountReader!.sealCatalog!(accountId, deviceId)
      hasRemainingWork ||= count === 8
    })
    if (send('note') && this.contentNotes?.sealNotes) await stage('seal_content_notes', async () => {
      const count = await this.contentNotes!.sealNotes!(accountId, deviceId)
      hasRemainingWork ||= count === 8
    })
    if (send('progress') && this.progress) await stage('seal_progress',async()=>{const count=await this.progress!.sealProgress(accountId,deviceId);hasRemainingWork ||= count===8})
    // Bound a pass, but don't repeat every other reader handshake for each eight stages.
    const drainGame = async (processPage:()=>Promise<number>) => {
      for(let page=0;page<5;page++) if(await processPage()<8) return
      hasRemainingWork=true
    }
    if (send('project_game') && gameAvailable)await stage('seal_game',()=>drainGame(()=>this.game!.sealGame(accountId,deviceId)))
    if (send('document') && this.documents) await stage('seal_documents',async()=>{const count=await this.documents!.sealDocuments(accountId,deviceId);hasRemainingWork ||= count===8})
    if (send('map') && this.maps) await stage('seal_maps',async()=>{const count=await this.maps!.sealMaps(accountId,deviceId);hasRemainingWork ||= count===8})
    if (abort) return result()
    // A lost upload response must not prevent the self echo from being pulled.
    const upload = (name: string, sendPage: () => Promise<number>, limit = 8) =>
      stage(name, async () => {
        const count = await sendPage()
        if (count > 0) uploads[name] = count
        if (count >= limit) uploadPending = hasRemainingWork = true
      })
    if (send('note')) await upload('upload_notes', async () => {
      await mode()
      noteUploaded = (await this.noteUploader.uploadOnce(accountId)).uploaded
      return noteUploaded
    }, 100)
    if (send('note')) await upload('upload_resolutions', async () => {
      await mode()
      resolutionUploaded = (await this.resolutionUploader.uploadOnce(accountId)).uploaded
      return resolutionUploaded
    }, 100)
    if (uploadMetadata) await upload('upload_metadata', async () => {
      await mode()
      metadataUploaded = await this.metadata.uploadOnce(accountId, deviceId)
      return metadataUploaded
    })
    if ((send('stage') || send('stage_order')) && this.structural) await upload('upload_structure', async () => {
      await mode()
      return this.structural!.uploadOnce(accountId, deviceId)
    })
    if (writable('catalog') && this.accountReader?.uploadCatalog) await upload('upload_catalog', async () => {
      await mode()
      return this.accountReader!.uploadCatalog!(accountId, deviceId)
    })
    if (send('note') && this.contentNotes?.uploadNotes)
      await upload('upload_content_notes', () => this.contentNotes!.uploadNotes!(accountId, deviceId))
    if (send('progress') && this.progress)
      await upload('upload_progress', () => this.progress!.uploadProgress(accountId, deviceId))
    if (send('project_game') && gameAvailable) await upload('upload_game', async () => {
      let total = 0
      await drainGame(async () => {
        const count = await this.game!.uploadGame(accountId, deviceId)
        total += count
        return count
      })
      return total
    }, 40)
    if (send('document') && this.documents)
      await upload('upload_documents', () => this.documents!.uploadDocuments(accountId, deviceId))
    if (send('map') && this.maps)
      await upload('upload_maps', () => this.maps!.uploadMaps(accountId, deviceId))
    if (abort) return result()
    for (let page = 0; page < limits.maxPullPages; page += 1) {
      if (!await stage('pull_v3', async () => { await mode(); pulled.push(await this.metadata.pullOnce(accountId, deviceId, plan.groups)) })) return result()
      if (!pulled.at(-1)!.has_more) break
      if (pulled.length > 1 && pulled.at(-1)!.committed_cursor <= pulled[pulled.length - 2]!.committed_cursor) { hasRemainingWork = true; break }
    }
    if (pulled.length === limits.maxPullPages && pulled.at(-1)?.has_more) hasRemainingWork = true
    let receive: (type: string) => boolean = readable
    if (this.workFamilies && !await stage('scan_inbox', async () => { receive = await work(true) })) return result()
    if (this.workFamilies) {
      noteConflictPending = receive('note_conflict')
      gameWork = send('project_game') || receive('project_game') || receive('game_conflict')
    }
    if (!canWriteGroup(restricted, 'note')) noteConflictPending = false
    deferredUpload = writable('note') && !!this.workFamilies && receive('deferred_upload')
    hasRemainingWork ||= deferredUpload
    if (receive('note') && !await stage('apply_notes', async () => {
      await mode()
      noteApply = await this.noteApplier.runMixedInboxOnce(accountId, deviceId, { applyLimit: limits.applyLimit, maxApplyPasses: limits.maxApplyPasses })
      notePagesPending = noteApply.v1Pages?.at(-1)?.listed === limits.applyLimit
        || noteApply.resolutionPages?.at(-1)?.listed === limits.applyLimit || noteApply.orphanRetry?.reachedEnd === false
      blocked.push(...noteApply.blocked)
      hasRemainingWork ||= noteApply.hasRemainingWork
    })) return result()
    if (receive('project_metadata') && !await stage('apply_metadata', async () => {
      await mode()
      metadataApply = await this.metadata.applyOnce(accountId, deviceId, limits.maxApplyPasses)
      blocked.push(...metadataApply.blocked)
      hasRemainingWork ||= metadataApply.blocked.length > 0 || metadataApply.orphans > 0 || metadataApply.listed === 8 * limits.maxApplyPasses
    })) return result()
    // Structural retry advances frozen order intents even on an empty pull.
    if (this.structural && !await stage('apply_structure', async () => {
      await mode(); structuralApply = await this.structural!.applyOnce(accountId, deviceId, limits.maxApplyPasses)
      blocked.push(...structuralApply.blocked)
      hasRemainingWork ||= structuralApply.blocked.length > 0 || structuralApply.orphans > 0 || structuralApply.listed === 8 * limits.maxApplyPasses
      // Frozen migration order can become ready during apply; leave a visible continuation.
      hasRemainingWork ||= structuralApply.applied > 0
    })) return result()
    if (receive('note') && this.contentNotes && !await stage('apply_content_notes', async () => {
      await mode()
      const pass = await this.contentNotes!.readOnce(accountId, deviceId, limits.applyLimit, limits.maxApplyPasses)
      blocked.push(...pass.blocked)
      hasRemainingWork ||= pass.hasRemainingWork
      notePagesPending ||= pass.hasRemainingWork && (!pass.blocked.length || pass.listed === limits.applyLimit * limits.maxApplyPasses)
    })) return result()
    if (this.accountReader && !await stage('apply_account', async () => {
      account = await this.accountReader!.readOnce(accountId, deviceId, limits.applyLimit, limits.maxApplyPasses)
      blocked.push(...account.blocked)
      hasRemainingWork ||= account.hasRemainingWork || account.blocked.length > 0
    })) return result()
    if (receive('map') && this.maps && !await stage('apply_maps',async()=>{mapApply=await this.maps!.readOnce(accountId,deviceId,limits.applyLimit,limits.maxApplyPasses);blocked.push(...mapApply.blocked);hasRemainingWork ||= mapApply.hasRemainingWork}))return result()
    if (receive('document') && this.documents && !await stage('apply_documents',async()=>{await mode();documentApply=await this.documents!.readOnce(accountId,deviceId,limits.applyLimit,limits.maxApplyPasses);blocked.push(...documentApply.blocked);hasRemainingWork ||= documentApply.hasRemainingWork}))return result()
    if (receive('progress') && this.progress && !await stage('apply_progress',async()=>{await mode();progressApply=await this.progress!.readOnce(accountId,deviceId,limits.applyLimit,limits.maxApplyPasses);blocked.push(...progressApply.blocked);hasRemainingWork ||= progressApply.hasRemainingWork}))return result()
    if (receive('project_game') && gameAvailable&&!await stage('apply_game',async()=>{await mode();gameApply=await this.game!.readGameOnce(accountId,deviceId,limits.applyLimit,limits.maxApplyPasses);blocked.push(...gameApply.blocked);hasRemainingWork ||= gameApply.hasRemainingWork}))return result()
    // A prior release deferred whole groups. Finish reading and applying the
    // newly available branches before deciding conflicts or sending old drafts.
    // Keep the durable replay barrier on failure or a page budget boundary.
    if (plan.replay) {
      const last = pulled.at(-1)
      // A verified conflict may itself be the reason an order or local
      // candidate is waiting. It still needs the ordinary resolver below.
      const awaitingDecision = ['conflict', 'content_note_local_candidate', 'catalog_dependency_conflict', 'stage_dependency_missing']
      const incomplete = hasRemainingWork && (!blocked.some(code => awaitingDecision.includes(code))
        || notePagesPending
        || !!metadataApply?.orphans || metadataApply?.listed === 8 * limits.maxApplyPasses
        || structuralApply?.listed === 8 * limits.maxApplyPasses || account?.hasMorePages
        || [mapApply, documentApply, progressApply, gameApply].some(pass => pass?.hasRemainingWork))
      if (!last || last.has_more || errors.length || noteApply?.errors.length || incomplete
        || blocked.some(code => code !== 'sync_group_unsupported' && !awaitingDecision.includes(code))) {
        noteConflictPending = false
        hasRemainingWork = true
        return result()
      }
      if (!await stage('finish_replay', async () => {
        if (!this.auth.isCurrent(context) || !lease.isCurrent()) throw new StaleAuthContextError()
        await this.metadata.replayPending(accountId, deviceId, plan.groups, last.committed_cursor)
        replayCompleted = true
        hasRemainingWork = true
      })) return result()
    }
    // Include old conflicts even on an empty pull. Never pick a winner from a
    // partial history or treat a locally queued decision as a confirmed sync.
    const reconcile = async (
      family: string, name: string,
      applied: { conflicts: number; hasRemainingWork: boolean; blocked: readonly string[] } | undefined,
      decide: () => Promise<{ queued: number; pending: boolean; archived?: number }>,
    ) => {
      if (!writable(family)) return
      if (!applied?.conflicts && !(this.workFamilies && receive(family + '_conflict'))) return
      if (pulled.at(-1)?.has_more !== false || errors.length || applied?.hasRemainingWork || applied?.blocked.length) {
        hasRemainingWork = true
        return
      }
      await stage(name, async () => {
        await mode()
        const decision = await decide()
        diagnostics.record('sync', 'conflict_resolution', 'apply_result', undefined, {
          target_type: 'v3_' + name, conflicts: applied?.conflicts ?? 0, count: decision.queued,
          pending: Number(decision.pending),
          ...(decision.archived ? { archived: decision.archived } : {}),
        }, decision.pending && !decision.queued ? 'warning' : 'info')
        queuedResolutions += decision.queued
        hasRemainingWork ||= decision.pending || decision.queued > 0
        if (decision.pending && !decision.queued) {
          blocked.push(family === 'game' ? 'game_noncommutative_conflict' : 'conflict')
        }
      })
    }
    const metadataStatus = (pass: MetadataApplyResult | undefined) => pass && ({
      ...pass, hasRemainingWork: pass.orphans > 0 || pass.listed === 8 * limits.maxApplyPasses,
    })
    await reconcile('metadata', 'apply_metadata', metadataStatus(metadataApply),
      () => this.metadata.reconcileMetadata(accountId, deviceId))
    // A dependent order can wait for the folder or stage being reconciled.
    // Keep diagnostics and ACK holes intact. The native transaction excludes
    // every owner with unprocessed dependencies or an incomplete inbox.
    if (this.structural) await reconcile('stage', 'apply_structure', structuralApply && {
      conflicts: structuralApply.conflicts,
      hasRemainingWork: structuralApply.listed === 8 * limits.maxApplyPasses,
      blocked: structuralApply.blocked.filter(code => code !== 'stage_dependency_missing'),
    }, () => this.structural!.reconcileStructure(accountId, deviceId))
    if (this.accountReader?.reconcileCatalog) await reconcile('catalog', 'apply_account', account && {
      conflicts: account.conflicts ?? 0, hasRemainingWork: account.hasMorePages ?? account.hasRemainingWork,
      blocked: account.blocked.filter(code => code !== 'catalog_dependency_conflict'),
    }, () => this.accountReader!.reconcileCatalog!(accountId, deviceId))
    if (this.maps) await reconcile('map', 'apply_maps', mapApply, () => this.maps!.reconcileMaps(accountId, deviceId))
    if (this.documents) await reconcile('document', 'apply_documents', documentApply, () => this.documents!.reconcileDocuments(accountId, deviceId))
    if (this.progress) await reconcile('progress', 'apply_progress', progressApply, () => this.progress!.reconcileProgress(accountId, deviceId))
    if (gameAvailable) await reconcile('game', 'apply_game', gameApply, () => this.game!.reconcileGame(accountId, deviceId))
    // Applying an echo can release a newer draft, and wire limits can make
    // a successful upload shorter than a page. Recheck only productive passes.
    if (this.workFamilies && !errors.length && !uploadPending && !queuedResolutions
      && (Object.keys(uploads).length || documentApply?.applied || mapApply?.applied || progressApply?.applied || gameApply?.applied)) {
      if (!await stage('scan_outbox', async () => {
        const remaining = await work(false)
        uploadPending = ['document', 'map', 'stage', 'stage_order', 'project_game', 'project_metadata', 'progress']
          .some(remaining) || (!deferredUpload && remaining('note'))
        hasRemainingWork ||= uploadPending
      })) return result()
    }
    await stage('ack_v3', async () => { await mode(); ack = await this.metadata.ackOnce(accountId, deviceId); hasRemainingWork ||= ack.status === 'stale'; diagnostics.record('sync','sync_cycle','ack_result',undefined,{status:ack.status,pending:blocked.length}) })
    return result()
  }
}
