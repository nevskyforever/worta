import { inspectPendingNote, type PendingNote } from './pendingNote'
import { shallowRef } from 'vue'
import { canWriteGroup, type SyncGroup } from '@/api/syncCompatibility'
import { cachedTransport, clearReadCache } from './verifiedReadCache'
import { BrowserDiagnostics } from '@/diagnostics/browser'
import { Diagnostics } from '@/diagnostics/service'
import { gameEpoch, refusedSnapshot, sameGame, sameWorkspace, uploadReceipt, type GameSnapshot } from './webWriteRecovery'
import { writingDate } from './writingDay'
import { calendarAvailable, nextAutoFreeze } from './autoFreezeWriter'
import { activityThreshold } from '@/core/progress/streakPreferences'
import { isSyncNetworkFailure } from '@/cloud/syncNetworkFailure'
import { readPreferences, writePreferences } from '@/cloud/sharedPreferences'
import { exchangePosition, type WorkPosition } from '@/cloud/workPositionTransport'
import type { DocumentProjection } from './documentRecords'
import type { PreferenceSnapshot } from './webPreferences'
import { catalogEditUnchanged, sealCatalogEdit, type CatalogEdit } from './webCatalog'
import { encryptedCoversApi } from '@/api/encryptedCovers'
import { encryptProjectCover } from '@/cloud/projectCoverCrypto'
import { sha256, createCoverReference, authenticateCoverReference, type ProjectCoverReference } from '@/cloud/projectCoverReference'
import { blobToDataUrl, projectCoverDataUrlToBytes } from '@/components/projects/projectCoverPreparation'
import { planCompletion, planWriting, sealAction, sealCredit } from './writingReward'
import { cloudNotifications, notificationStatus } from '@/cloud/notificationHistory'
import type { GameNotifications } from '@/types/game'
import { browserAuthApi } from '@/api/userAuth'
import { deviceTrust, forgetDevice } from './deviceTrust'
import { ONLINE_EVENT_LIMIT } from './cloudRead'
import { createGameProfile, accountAction, inventoryTrade, missedWritingDay, spendSkill } from './onlineGame'
import { frameGameEvent, type AccountGameEvent } from '@/cloud/gameCodec'
import { encryptAccountObject } from '@/crypto/accountObjectCrypto'
import { transitionGame } from '@/cloud/gameProjectTransition'
import { ApiError, apiRequest } from '@/api/client'
import { canRenameFolder, DraftNotSent, rebaseMaterial, rebaseProject, rebaseStage } from './webDraftRebase'
import { sealWebOrder, sealWebStage } from './webStructure'
import type { StageEdit } from './stageAuthor'
import { sealWebMaterial, type MaterialEdit } from './materialAuthor'
import { noteParent } from './webMaterials'
import { declareWebMaterialFormats, webMaterialAdmission } from './materialAdmission'
import type { BrowserProjectGame } from './gameApply'
import type { AccountGameBase } from '@/cloud/gameCodec'
import type { OnlineProjectGame } from './onlineProgress'
import { presentProgress, type BrowserProgressView, type ProgressSettings } from './progressView'
import type { BrowserProjectMap } from './mapApply'
import type { PortableDocument } from '@/cloud/documentCodec'
import { readReplayStages, type ReplayStageView } from './replayStageView'
import { REPLAY_LIMITS, UnconfirmedNoteEcho, replaySame } from './replayRecords'
import type { ReplayMetadataResult, ReplayStructuralResult, ReplayInitialNoteResult, ReplayOrderedContentResult } from './replayMetadata'
import type { ReplaySourceSeedResult } from './replaySourceSeed'
import { accountCryptoApi, type AccountCryptoTransport, type AccountCryptoProvisioningTransport } from '@/api/accountCrypto'
import { encryptedSyncV2Api } from '@/api/encryptedSyncV2'
import { encryptedSyncV3Api, type V3MetadataPushItem } from '@/api/encryptedSyncV3'
import { prepareProgressAppend, prepareProgressTombstone } from '@/cloud/progressAuthor'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { workspaceProgress, sealWorkspaceProgress, symbolTotal, type ProgressAction } from './workspaceProgress'
import { UNIT_FACTORS } from '@/core/projects/units'
import { decodeBase64Url } from '@/api/base64url'
import { openBrowserCanonicalObject } from './canonicalReaders'
import { progressPreparationInventory } from './progressApply'
import { inspectPreparedProgressEvent, prepareProgressEvent } from './progressPrepare'
import { openBrowserReplayStorage } from './replayStorage'
import type { ProgressFact } from '@/cloud/progressCodec'
import { declareMaterialReaders, declareProgressReader, prepareInitialWebSync } from './initialWebSync'
import { accountStorage, quotaExceeded } from '@/api/cloudStorage'
import { cloudProjectsApi, type CloudProjectsResponse } from '@/api/cloudProjects'
import { canConfirmDocuments, legalDocumentsApi, type LegalDocument, type LegalDocumentConfirmation,
  type LegalDocumentStatus } from '@/api/legalDocuments'
import { AuthoritativeAccountBinding } from '@/auth/accountBinding'
import { KeyNotProvisionedError, RuntimeKeyContext, type AuthoritativeKeyContextLease } from '@/auth/keyContext'
import { NormalUserAuthRuntime, StaleAuthContextError, type AuthContextSnapshot } from '@/auth/userAuth'
import { currentPlatform } from '@/platform/runtime'
import type { SupportedLanguage } from '@/types/api'
import { BrowserPersistenceError, openBrowserPersistence } from './persistence'
import type { BrowserLocalAuthorityRuntime } from './localAuthority'
import type { NativeLocalProject, NativeLegacyNote } from './localAuthorityRecords'
import type { BrowserLocalStagesRuntime } from './localStages'
import type { BrowserLocalDocumentsRuntime } from './localDocuments'
import type { BrowserSyncScope } from './syncDurability'
import { createCloudProjectMetadata, projectPlan, type CloudProjectPlan } from './cloudProjectMetadataCreate'
import { canonical, sealProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { readBrowserCatalog, readBrowserCloudProject, BrowserCloudReadError, FolderRevisionConflict, RecoverySnapshotMoved, type BrowserCloudProjectRead, type EmptyCatalogRead } from './cloudRead'
import { generateAccountMasterKey, generateRecoveryKey } from '@/crypto/keys'
import { wrapAmkWithPassphrase, wrapAmkWithRecoveryKey } from '@/crypto/wrapping'
import { encodeBase64Url } from '@/api/base64url'
import { stageCloudProjectMetadata, type CloudProjectCreateScope } from './cloudProjectCreate'
import { withReceivedBrowserAccountHistory, receiveBrowserAccountHistory, type BrowserAccountReceiveResult } from './replayReceiver'

type BrowserStorage = Awaited<ReturnType<typeof openBrowserPersistence>>
type BrowserIdentity = { readonly local_account_id: string; readonly device_id: string }

// Align with the server's UTC five-minute windows, independently of local time zones.
function activityInterval() { return Math.floor(Date.now() / 300_000) }

export interface BrowserLocalNoteRepository {
  /** Account/device scope derived from the authenticated, unlocked Web session. */
  readonly scope: BrowserSyncScope
  /** Existing C21 encrypted local source. It has no cloud transport or Note writer. */
  readonly source: Pick<BrowserLocalAuthorityRuntime, 'listProjects' | 'readSnapshot' | 'withDecryptedSnapshot' | 'assertSnapshot' | 'initializeProject' | 'createProject' | 'createNote' | 'updateNote' | 'tombstoneNote' | 'replaceProject' | 'deleteProject'>
  readonly stages: Pick<BrowserLocalStagesRuntime, 'list' | 'create' | 'rename' | 'remove' | 'reorder'>
  readonly documents: Pick<BrowserLocalDocumentsRuntime, 'read' | 'open' | 'save'>
}

export interface BrowserAccountSessionOptions {
  readonly auth?: NormalUserAuthRuntime
  readonly cryptoTransport?: AccountCryptoTransport
  readonly openStorage?: typeof openBrowserPersistence
  readonly legalTransport?: typeof legalDocumentsApi
}

// Structure and catalog changes require the complete account. Material
// and activity writes use the same dependency rules as Desktop.
function requireHistory(view: { readonly blockedGroups?: readonly SyncGroup[] }, ...groups: SyncGroup[]) {
  const blocked = view.blockedGroups
  if (blocked?.length && (!groups.length || groups.some(group => !canWriteGroup(blocked, group))))
    throw new BrowserCloudReadError('sync_group_unsupported')
}

type HistoryRead = BrowserCloudProjectRead | EmptyCatalogRead | Map<string, BrowserCloudProjectRead | BrowserCloudReadError>
function completeHistory(read: HistoryRead): boolean {
  return read instanceof Map
    ? [...read.values()].every(row => !(row instanceof BrowserCloudReadError) && !row.blockedGroups?.length)
    : !read.blockedGroups?.length
}

/** Test-Web account/key composition. It owns no Note transport or reader authority. */
export class BrowserCloudAccountSession {
  private journal = new Diagnostics(new BrowserDiagnostics())
  get diagnostics() { return this.journal }
  private readonly unavailable = shallowRef<readonly SyncGroup[]>([])
  private availabilityCursor = -1
  get blockedGroups() { return this.unavailable.value }

  // This indicator belongs to the current session. A write must additionally
  // verify the fresh account snapshot, even if the UI currently shows no limits.
  private observeHistory(read: BrowserCloudProjectRead | EmptyCatalogRead, id: string) {
    if (read.cursor < this.availabilityCursor) return
    this.availabilityCursor = read.cursor
    const groups = read.blockedGroups ?? []
    if (!replaySame(this.blockedGroups, groups)) this.unavailable.value = groups
    if (groups.length) this.journal.record('sync', 'load', 'blocker', id, { pending: groups.length }, 'warning')
  }

  private readonly auth: NormalUserAuthRuntime
  private readonly cryptoTransport: AccountCryptoTransport
  private readonly openStorage: typeof openBrowserPersistence
  private readonly legalTransport: typeof legalDocumentsApi
  private readonly unsubscribe: () => void
  private storage: BrowserStorage | null = null
  private bindings: AuthoritativeAccountBinding | null = null
  private keys: RuntimeKeyContext | null = null
  private identity: BrowserIdentity | null = null
  private controller: AbortController | null = null
  private opening: Promise<void> | null = null
  private generation = 0
  private formatDeclarationGeneration?: number
  private everUnlocked = false
  private disposed = false
  private legalStatus: LegalDocumentStatus | null = null
  private activity: { legal: LegalDocumentStatus; controller: AbortController } | null = null
  private rejectedActivityStatus: LegalDocumentStatus | null = null
  private lastActivity: { interval: number; at: number } | null = null
  private readonly revocations = new EventTarget()
  private remembered = false
  private closeTab() { return this.remembered ? this.auth.detach() : this.auth.logout() }
  private readonly onPageHide = () => { void this.closeTab().catch(() => undefined) }

  constructor(options: BrowserAccountSessionOptions = {}) {
    this.auth = options.auth ?? new NormalUserAuthRuntime()
    this.cryptoTransport = options.cryptoTransport ?? accountCryptoApi
    this.openStorage = options.openStorage ?? openBrowserPersistence
    this.legalTransport = options.legalTransport ?? legalDocumentsApi
    this.unsubscribe = this.auth.onInvalidated(() => this.revoke(true))
    if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide)
  }

  get status(): 'logged_out' | 'legal_required' | 'authenticated' | 'unlocked' | 'locked' {
    if (this.auth.state !== 'authenticated') return 'logged_out'
    if (this.legalStatus?.missing_required_document_ids.length) return 'legal_required'
    if (this.identity && this.keys?.leaseForAccount(this.identity.local_account_id)?.isCurrent()) return 'unlocked'
    return this.everUnlocked ? 'locked' : 'authenticated'
  }

  get currentIdentity(): BrowserIdentity | null {
    return this.auth.state === 'authenticated' && this.identity ? { ...this.identity } : null
  }

  get canAdminister(): boolean {
    return this.auth.state === 'authenticated' && this.auth.requireContext().canAdminister === true
  }

  get username(): string | null {
    return this.auth.state === 'authenticated' ? this.auth.requireContext().username : null
  }

  get legalDocuments(): readonly LegalDocument[] {
    return this.status === 'legal_required' ? [...(this.legalStatus?.documents ?? [])] : []
  }

  onRevoked(listener: () => void): () => void {
    this.revocations.addEventListener('revoked', listener)
    return () => this.revocations.removeEventListener('revoked', listener)
  }

  async storageUsage(signal: AbortSignal) {
    this.assertWebRuntime()
    if (this.status !== 'unlocked') throw new StaleAuthContextError()
    const generation = this.generation
    const { value } = await this.auth.authorized(token => accountStorage(token, signal))
    if (this.disposed || generation !== this.generation || this.status !== 'unlocked') throw new StaleAuthContextError()
    return value
  }

  /** Fetches server-owned IDs only; local developer projects are never a fallback. */
  async listCloudProjects(signal?: AbortSignal): Promise<CloudProjectsResponse> {
    this.assertWebRuntime()
    if (this.status === 'logged_out' || this.status === 'legal_required') throw new StaleAuthContextError()
    const { value, context } = await this.journal.run('projects', 'load', () =>
      this.auth.authorized(token => cloudProjectsApi.list(token, signal)), undefined, 'web_catalog')
    if (!this.auth.isCurrent(context)) throw new StaleAuthContextError()
    if (!value || !Array.isArray(value.cloud_project_ids) || !Number.isSafeInteger(value.cloud_project_count)
      || !Number.isSafeInteger(value.max_cloud_projects) || value.cloud_project_count !== value.cloud_project_ids.length
      || value.cloud_project_count < 0 || value.max_cloud_projects < 0
      || value.cloud_project_ids.some(id => typeof id !== 'string' || !id.trim() || new TextEncoder().encode(id).length > 512)
      || new Set(value.cloud_project_ids).size !== value.cloud_project_ids.length) {
      throw new Error('cloud_project_catalog_response_invalid')
    }
    return { cloud_project_ids: [...value.cloud_project_ids], cloud_project_count: value.cloud_project_count,
      max_cloud_projects: value.max_cloud_projects }
  }

  /** Server read only. The result belongs to this active key/auth session. */
  async readProjectCover(projectId: string, reference: ProjectCoverReference, signal: AbortSignal): Promise<string> {
    const operation = this.unlockedSync(signal)
    return operation.lease.use(async amk => {
      const raw = await cachedTransport(amk, ['cover', operation.scope.canonicalUserId, projectId, reference.blob_id], operation.signal, async () => {
        const data = await operation.request(token => encryptedCoversApi.download(token, projectId, reference.blob_id))
        return JSON.stringify([encodeBase64Url(data.nonce), encodeBase64Url(data.ciphertext)])
      })
      operation.check()
      const [nonce, ciphertext] = JSON.parse(raw)
      const envelope = { crypto_version: 1 as const, aad_version: 1 as const,
        nonce: decodeBase64Url(nonce), ciphertext: decodeBase64Url(ciphertext) }
      const jpeg = await authenticateCoverReference(amk, {
        userId: operation.scope.canonicalUserId, projectId, blobId: reference.blob_id,
      }, reference, envelope)
      try {
        const url = await blobToDataUrl(new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }))
        operation.check()
        return url
      } finally { jpeg.fill(0) }
    })
  }

  // Start over at the registry once. Never mix pages from two snapshots or
  // retry an upload just because its confirmation read raced another writer.
  private async readStable<T extends HistoryRead>(signal: AbortSignal, id: string, read: () => Promise<T>): Promise<T> {
    try { return await read() }
    catch (error) {
      if (signal.aborted) throw error
      const offline = isSyncNetworkFailure(error) || error instanceof BrowserCloudReadError && error.code === 'connection_failed'
      if (!offline && !(error instanceof RecoverySnapshotMoved)) throw error
      this.journal.record('sync', 'retry', 'retrying', id)
      if (offline) await new Promise(resolve => setTimeout(resolve, 750))
      signal.throwIfAborted()
      const verified = await read()
      signal.throwIfAborted()
      if (completeHistory(verified))
        this.journal.record('sync', 'retry', 'recovered', id)
      return verified
    }
  }

  async readCatalogProjects(projectIds: readonly string[], signal: AbortSignal,
    delivery: 'recovery' | 'cached-recovery' = 'cached-recovery') {
    const operation = this.unlockedSync(signal)
    const ids = [...projectIds]
    return this.journal.run('sync', 'load', async id => {
      const views = await this.readStable(operation.signal, id, () => readBrowserCatalog({
        auth: this.auth, lease: operation.lease, deviceId: operation.scope.deviceId,
        projectIds: ids, signal: operation.signal, cacheTransport: delivery === 'cached-recovery',
        current: () => { operation.check(); return true },
      }))
      operation.check()
      const errors = [...views.values()].filter(row => row instanceof BrowserCloudReadError)
      for (const view of views.values()) {
        if (!(view instanceof BrowserCloudReadError)) { this.observeHistory(view, id); break }
      }
      for (const error of new Map(errors.map(row => [row.code, row])).values()) {
        if (error.code !== 'project_not_authorized' && error.code !== 'project_bootstrap_not_active')
          this.journal.failure('sync', 'load', error, id, {}, 'web_catalog')
      }
      return views
    }, undefined, 'web_catalog', completeHistory)
  }

  async readCloudProject(projectId: string, signal: AbortSignal, delivery?: 'recovery' | 'cached-recovery', stageBalance = false,
    proposedName?: { name: string; exceptId?: string }): Promise<BrowserCloudProjectRead> {
    this.assertWebRuntime()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const lease = identity && this.keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !this.controller) throw new BrowserCloudReadError('key_locked')
    const active = AbortSignal.any([signal, this.controller.signal])
    return this.journal.run('sync', 'load', async id => {
      const read = await this.readStable(active, id, () => readBrowserCloudProject({ auth: this.auth, lease, deviceId: identity.device_id, projectId, stageBalance, proposedName,
        delivery: delivery === 'cached-recovery' ? 'recovery' : delivery, cacheTransport: delivery === 'cached-recovery',
        signal: active,
        current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context) }))
      active.throwIfAborted()
      if (delivery) this.observeHistory(read, id)
      return read
    }, undefined, 'web_project_read', completeHistory)
  }

  /** Explicit ciphertext receipt only; no owner apply, project opening or background work. */
  async receiveCloudAccountHistory(signal: AbortSignal): Promise<BrowserAccountReceiveResult> {
    this.assertWebRuntime()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const lease = identity && this.keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !this.controller) throw new BrowserCloudReadError('key_locked')
    return receiveBrowserAccountHistory({ auth: this.auth, lease,
      scope: { accountId: identity.local_account_id, deviceId: identity.device_id, canonicalUserId: context.userId },
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context) })
  }

  /** Online, bounded read-only recovery. No writer capability or ACK is granted. */
  async readRecoveryProject(projectId: string, signal: AbortSignal): Promise<{ cursor: number; project: NativeLocalProject; notes: NativeLegacyNote[]; stages: ReplayStageView[]; documents: PortableDocument[]; documentEvents?: Record<string, string>; maps: BrowserProjectMap[]; progress: BrowserProgressView[]; accountGame: AccountGameBase | null; games: OnlineProjectGame[] }> {
    this.assertWebRuntime()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const keys = this.keys, bindings = this.bindings, lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !keys || !bindings || !this.controller) throw new BrowserCloudReadError('key_locked')
    const scope = { accountId: identity.local_account_id, deviceId: identity.device_id, canonicalUserId: context.userId }
    const recovery = withReceivedBrowserAccountHistory({ auth: this.auth, lease, scope, delivery: 'recovery',
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context),
    }, async storage => {
      await storage.importRecoveryProject(projectId, this.auth, bindings, keys, 'recovery')
      for (let i = 0; i <= REPLAY_LIMITS.events; i++) {
        const result = await storage.recoverV10(this.auth, bindings, keys, 'recovery')
        if (result.blocker && result.blocker.kind !== 'budget_exhausted') {
          const blocked = (await storage.read()).rows.find(row => row.server_sequence === result.blocker!.sequence)
          if (blocked && JSON.parse(blocked.wire_item).event.entity_type === 'document') throw new BrowserCloudReadError('document_recovery_unavailable')
          throw new BrowserCloudReadError('unsupported_history')
        }
        if (!result.more) break
        if (i === REPLAY_LIMITS.events) throw new BrowserCloudReadError('history_limit')
      }
      const snapshot = await storage.read()
      if (!snapshot.manifest || snapshot.manifest.applied_cursor !== snapshot.manifest.receive_cursor)
        throw new BrowserCloudReadError('unsupported_history')
      const local = storage.contentAuthorOwner(this.auth, bindings, keys).local
      const source = await local.readSnapshot(scope, projectId)
      const current = () => !this.disposed && this.generation === generation && this.auth.isCurrent(context) && lease.isCurrent()
      const stages = await lease.use(amk => readReplayStages(scope, snapshot, projectId, amk, current))
      const progressChains = (await storage.authenticateProgress(this.auth, bindings, keys)).filter(value => value.project_id === projectId)
      if (progressChains.some(chain => chain.migration || chain.conflicted)) throw new BrowserCloudReadError('unsupported_history')
      const gameOwners = await storage.authenticateGames(this.auth,bindings,keys)
      const accountGame = gameOwners.find(value=>value.event.header.scope==='account')?.state as AccountGameBase | undefined
      const games = gameOwners.filter(value => value.event.header.scope === 'project' && value.event.header.project_id === projectId) as (BrowserProjectGame & OnlineProjectGame)[]
      const maps = (await storage.authenticateMaps(this.auth, bindings, keys)).filter(map => map.project_id === projectId)
      const documents = (await storage.authenticateDocuments(this.auth, bindings, keys)).filter(document => document.project_id === projectId)
      const documentEvents = Object.fromEntries((snapshot.documents?.projections as DocumentProjection[] ?? [])
        .filter(row => row.project_id === projectId && documents.some(doc => doc.id === row.entity_id))
        .map(row => [row.entity_id, row.head_event_id]))
      const result = await local.withDecryptedSnapshot(scope, source.token, async value => ({
        documentEvents,
        cursor: snapshot.manifest!.receive_cursor,
        progress: progressChains.filter(chain => chain.stage_id !== null || !stages.length || stages.every(stage => progressChains.some(progress => progress.stage_id === stage.id))).map(chain => {
          const settings = chain.stage_id === null ? value.project : stages.find(stage => stage.id === chain.stage_id)?.settings
          if (!settings) throw new BrowserCloudReadError('unsupported_history')
          // Native Progress projection uses Stage totals for a staged project.
          // Do not invent totals for Stages whose Progress has not been imported.
          const day = new Date().toLocaleDateString('en-CA')
          const total = chain.stage_id === null && stages.length ? stages.reduce((sum, stage) => {
            const progress = progressChains.find(progress => progress.stage_id === stage.id)!
            return sum + presentProgress(progress, stage.settings!, day).total
          }, 0) : undefined
          return presentProgress(chain, settings as unknown as ProgressSettings, day, total)
        }),
        project: structuredClone(value.project), notes: value.notes.filter(note => note.state === 'live').map(note => structuredClone(note.note)), stages, documents, maps, games, accountGame: accountGame ? structuredClone(accountGame) : null,
      }))
      if (games.some(value => value.event.header.stage_id !== null && !stages.some(stage=>stage.id===value.event.header.stage_id))) throw new BrowserCloudReadError('unsupported_history')
      if (maps.some(map => map.stage_id !== null && !stages.some(stage => stage.id === map.stage_id))) throw new BrowserCloudReadError('unsupported_history')
      if (result.notes.some(note => note.stage_id !== null && !stages.some(stage => stage.id === note.stage_id))
        || result.documents.some(document => document.stage_id !== null && !stages.some(stage => stage.id === document.stage_id))) throw new BrowserCloudReadError('unsupported_history')
      if (!current() || !replaySame(snapshot, await storage.read())) throw new BrowserCloudReadError('unsupported_history')
      return result
    })
    // A missing self echo is handled by the pending-note recovery path.
    return this.journal.observe('web_project_read', 'sync', 'load', recovery,
      cause => !signal.aborted && !(cause instanceof UnconfirmedNoteEcho))
  }

  async projectPauses(signal: AbortSignal) {
    const op = this.unlockedSync(signal)
    return this.journal.observe('web_settings', 'settings', 'load',
      op.request(token => encryptedSyncV3Api.projectPauses(token, op.scope.deviceId, op.signal)))
  }

  async changeProjectPause(id: string, paused: boolean, signal: AbortSignal) {
    const op = this.unlockedSync(signal)
    return this.journal.run('settings', 'save', async () => {
      const missing = await uploadReceipt(op.request(token =>
        encryptedSyncV3Api.setProjectPaused(token, op.scope.deviceId, id, paused, op.signal)))
      op.check()
      const ids = await this.projectPauses(op.signal)
      op.check()
      if (ids.includes(id) !== paused) throw missing ?? new BrowserCloudReadError('server_changed')
      return ids
    }, undefined, 'web_settings')
  }

  async loadWorkPosition(eventId: string, signal: AbortSignal) {
    return this.journal.observe('web_workspace', 'sync', 'load', exchangePosition(this.unlockedSync(signal), eventId))
  }

  async saveWorkPosition(eventId: string, position: WorkPosition) {
    await this.journal.observe('web_workspace', 'sync', 'save',
      exchangePosition(this.unlockedSync(AbortSignal.timeout(6000)), eventId, position))
  }

  async preferences(signal:AbortSignal): Promise<PreferenceSnapshot> {
    return this.journal.observe('web_settings', 'settings', 'load',
      readPreferences({...this.unlockedSync(signal), changed: () => new BrowserCloudReadError('server_changed')}))
  }

  async savePreferences(prior:PreferenceSnapshot, patch:PreferenceSnapshot['values'], signal:AbortSignal) {
    const op = { ...this.unlockedSync(signal), changed: () => new BrowserCloudReadError('server_changed') }
    // Keep retries tied to the submitted draft and this exact account lease.
    const base = { revision: prior.revision, values: { ...prior.values } }
    const journal = this.journal
    return journal.observe('web_settings', 'settings', 'save',
      writePreferences(op, base, { ...patch }, 2).catch(error => {
        if (!op.signal.aborted && error instanceof ApiError && error.status === 409 && error.code === 'preferences_changed')
          journal.failure('settings', 'conflict_resolution', 'sync_unresolved_conflict', undefined,
            { conflicts: 1 }, 'web_settings', error)
        throw error
      }))
  }

  private unlockedSync(signal?: AbortSignal) {
    this.assertWebRuntime()
    const identity = this.identity, storage = this.storage, bindings = this.bindings
    const lease = identity && this.keys?.leaseForAccount(identity.local_account_id)
    const controller = this.controller
    if (this.status !== 'unlocked' || !identity || !lease || !storage || !bindings || !controller) {
      throw new BrowserCloudReadError('key_locked')
    }
    const context = this.auth.requireContext()
    const operationSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const scope = { canonicalUserId: context.userId, accountId: identity.local_account_id, deviceId: identity.device_id }
    const check = () => {
      if (operationSignal.aborted || !lease.isCurrent() || !this.auth.isCurrent(context)) throw new StaleAuthContextError()
    }
    const request = async <T>(send: (token: string) => Promise<T>): Promise<T> => {
      const result = await this.auth.authorized(token => { check(); return send(token) })
      check()
      return result.value
    }
    check()
    return { scope, lease, check, request, signal: operationSignal, storage, bindings }
  }

  async gameWriteReady(signal: AbortSignal) {
    return this.journal.observe('web_game', 'game', 'load', this.probeGameReader(signal))
  }

  private async probeGameReader(signal: AbortSignal, version?: Parameters<typeof encryptedSyncV3Api.gameReaderGate>[1]) {
    const { request, scope } = this.unlockedSync(signal)
    if (!canWriteGroup(this.blockedGroups, 'activity')) return false
    const check = () => request(token => version === undefined
      ? encryptedSyncV3Api.gameReaderGate(token) : encryptedSyncV3Api.gameReaderGate(token, version))
    if ((await check()).ready) return true
    if (!await this.progressWriteReady(signal)) return false
    if (version === undefined) {
      const { unframeGameEvent } = await import('@/cloud/gameCodec')
      const probe = createGameProfile(scope.canonicalUserId, scope.deviceId)
      transitionGame(await unframeGameEvent(frameGameEvent(probe), 'account'))
    }
    await request(token => encryptedSyncV3Api.gameReaderCapabilities(token, scope.deviceId))
    return (await check()).ready
  }

  // Session-only retry proof. A successful rebase changes the actual payload,
  // so comparing a retried original draft directly to the new head is incorrect.
  private mergedReceipt?: { cursor: number; digest: string }

  // The synchronous refresh listener can consume the just-verified feed.
  // Never send plaintext with the DOM event or retain it for another refresh.
  private progressFeed?: BrowserCloudProjectRead['notifications']

  get aggregateActivityAvailable(): boolean {
    const legal = this.legalStatus
    return legal?.activity_mode === 'aggregate_v2' && legal !== this.rejectedActivityStatus
      && Array.isArray(legal.missing_required_document_ids) && !legal.missing_required_document_ids.length
      && this.status === 'unlocked' && canConfirmDocuments(legal.documents)
      && legal.documents.every(item => !item.mandatory || item.accepted === true)
      && legal.documents.some(item => item.document_id === 'wotra.privacy_policy'
        && item.document_type === 'privacy_policy' && !item.mandatory && item.requires_explicit_acceptance === false)
  }

  startActivity(): AbortSignal | undefined {
    this.stopActivity()
    if (!this.legalStatus || !this.aggregateActivityAvailable || document.visibilityState !== 'visible') return
    this.activity = { legal: this.legalStatus, controller: new AbortController() }
    return this.activity.controller.signal
  }

  stopActivity(): void {
    const previous = this.activity
    this.activity = null
    previous?.controller.abort()
  }

  async recordActivity(signal: AbortSignal): Promise<void> {
    const active = this.activity
    if (!active || active.controller.signal !== signal || signal.aborted) return
    const interval = activityInterval()
    const now = performance.now()
    if (this.lastActivity?.interval === interval && now - this.lastActivity.at < 60_000) return
    const current = () => this.activity === active && active.legal === this.legalStatus
      && this.aggregateActivityAvailable && document.visibilityState === 'visible'
    if (!current()) return
    // A real interaction in a new interval counts even seconds after the last.
    const attempt = { interval, at: now }
    this.lastActivity = attempt
    try {
      await this.auth.authorized(async token => {
        // Never carry an old interaction into a later interval after token renewal.
        if (!current() || this.lastActivity !== attempt || activityInterval() !== interval) return
        attempt.at = performance.now()
        await apiRequest<void>('/api/v1/account/activity/aggregate', {
          headers: { Authorization: 'Bearer ' + token }, method: 'POST', credentials: 'omit', signal, body: {},
        })
      })
    } catch (error) {
      if (this.activity === active && error instanceof ApiError && error.status >= 400 && error.status < 500) {
        this.rejectedActivityStatus = active.legal
        this.stopActivity()
      }
      throw error
    }
  }

  async notifications(signal: AbortSignal, mark: string[] = []): Promise<GameNotifications> {
    const operation = this.unlockedSync(signal)
    const feed = !mark.length && this.progressFeed ? notificationStatus(operation, this.progressFeed, [])
      : cloudNotifications(operation, async (id, active, delivery) => {
        const view = await this.readCloudProject(id, active, mark.length ? delivery : 'cached-recovery')
        if (view.blockedGroups?.includes('activity')) throw new BrowserCloudReadError('sync_group_unsupported')
        return view
      }, mark)
    return this.journal.observe('web_workspace', 'sync', mark.length ? 'update' : 'load', feed)
  }

  private async readGameSource(projectId: string | null, signal: AbortSignal) {
    const current = projectId === null ? await this.readEmptyCatalog(signal) : await this.readCloudProject(projectId, signal, 'recovery')
    requireHistory(current, 'activity')
    return current
  }

  // A refused cursor can be retried against the same game head, never
  // against a changed balance, inventory, account or cutover epoch.
  private saveGame(projectId: string | null, cursor: number, signal: AbortSignal, baseline: GameSnapshot | undefined,
    prepare: (read: GameSnapshot, op: ReturnType<BrowserCloudAccountSession['unlockedSync']>) => Promise<AccountGameEvent | undefined>,
    purpose: 'game' | 'streaks' = 'game') {
    return this.journal.run('game', 'save', () => this.saveDraft(signal, async report => {
      const op = this.unlockedSync(signal)
      const current = await this.readGameSource(projectId, op.signal)
      if (baseline) requireHistory(baseline, 'activity')
      const compatible = baseline ? sameGame(baseline, current, cursor) : current.cursor === cursor
      if (current.cursor !== cursor || !compatible) report()
      if (!compatible) throw new DraftNotSent()
      baseline ??= current
      if (gameEpoch(current) === undefined || current.cursor >= ONLINE_EVENT_LIMIT) throw new BrowserCloudReadError('server_changed')
      const { values } = await this.preferences(op.signal)
      if (purpose === 'streaks') {
        if (values.streak_mode !== 'activity' || values.global_streak === false || current.projectId === null
          || current.nativeBootstrap || current.game || current.games?.length) throw new BrowserCloudReadError('server_changed')
      } else if (values.game_mode === false) throw new BrowserCloudReadError('server_changed')
      const event = await prepare(current, op)
      if (purpose === 'streaks' && event?.action.kind !== 'genesis') throw new BrowserCloudReadError('server_changed')
      return event ? this.commitAccountGame(current, event, op.signal) : current
    }), undefined, 'web_game')
  }

  // Tracking requires a verified account head even when game rewards are off.
  // Create it only on an explicit request. A concurrent profile wins the CAS.
  startStreakTracking(baseline: BrowserCloudProjectRead, signal: AbortSignal) {
    let genesis: AccountGameEvent | undefined
    return this.saveGame(baseline.projectId, baseline.cursor, signal, baseline, async (_, { scope, signal }) => {
      if (!await this.gameWriteReady(signal) || !await this.gameActionWriteReady(signal, 24))
        throw new BrowserCloudReadError('unsupported_history')
      return genesis ??= createGameProfile(scope.canonicalUserId, scope.deviceId)
    }, 'streaks')
  }

  async tradeGame(projectId: string | null, cursor: number, index: number, trade: 'buy' | 'sell' | 'use' | 'start',
    signal: AbortSignal, quantity = 1, baseline?: GameSnapshot) {
    let event: AccountGameEvent | undefined
    return this.saveGame(projectId, cursor, signal, baseline, async (current, { scope, request }) => {
      if ((trade === 'start') === !!current.game) throw new BrowserCloudReadError('server_changed')
      event ??= trade === 'start' ? createGameProfile(scope.canonicalUserId, scope.deviceId)
        : inventoryTrade(current.game!, scope.deviceId, index, trade, quantity)
      const version = event.version === 17 || event.version === 16 || event.version === 15 || event.version === 4 ? event.version : undefined
      if (!(await request(token => encryptedSyncV3Api.gameReaderGate(token, version))).ready)
        throw new BrowserCloudReadError('server_changed')
      return event
    })
  }

  async gameActionWriteReady(signal: AbortSignal, version: 3 | 4 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 19 | 22 | 23 | 24 = 3) {
    return this.journal.observe('web_game', 'game', 'load', this.probeGameReader(signal, version),
      error => !signal.aborted && !(error instanceof Error && error.message === 'web_game_parameters_invalid'))
  }

  async performGameAction(projectId: string | null, cursor: number, action: {skill: string} | 'creative_surge' | import('@/cloud/gameAwards').AwardAction | import('@/cloud/gameQuests').QuestAction | import('@/cloud/gameBank').BankRequest | {kind:'weekly';key:string} | import('@/cloud/gameCodec').SessionRequest | import('@/cloud/gameCodec').SpecialtyRequest | import('@/cloud/gameCodec').DailyRequest | import('@/cloud/gameCodec').CreativeRequest, signal: AbortSignal, baseline?: GameSnapshot) {
    // Keep the original result, event id and time on a refused snapshot.
    // A retry must never reroll an item or a creative event.
    let event: AccountGameEvent | undefined
    return this.saveGame(projectId, cursor, signal, baseline, async (current, { scope, request }) => {
      let version: 3|6|7|8|9|10|11|12|13|14|19 = action === 'creative_surge' ? 6 : 'skill' in action ? 3 : action.kind==='creative' ? 14 : action.kind==='daily' || action.kind==='challenge_focus' ? 13 : action.kind==='specialization' ? 12 : action.kind.startsWith('session_') ? 11 : action.kind === 'weekly' ? 10 : action.kind === 'bank' ? 9 : action.kind === 'quest' ? 8 : 7
      const savings=current.game?.state.legacy?.savings
      if(version===9 && savings && !savings.closed) version=19
      if (!current.game || !(await request(token => encryptedSyncV3Api.gameReaderGate(token, version))).ready)
        throw new BrowserCloudReadError('server_changed')
      if (typeof action === 'object' && 'operation' in action && action.operation === 'process') {
        const deposit = savings && !savings.closed ? {opened:savings.open[0],days:savings.open[2]} : current.game.state.bank?.deposit
        if (!deposit || Date.now() < Date.parse(deposit.opened) + deposit.days*86400000) return
      }
      return event ??= action === 'creative_surge' ? accountAction(current.game, scope.deviceId)
        : 'skill' in action ? spendSkill(current.game, scope.deviceId, action.skill)
        : accountAction(current.game, scope.deviceId, action)
    })
  }

  async refreshGameDay(projectId: string | null, cursor: number, signal: AbortSignal) {
    return this.journal.run('game', 'save', () => this.saveDraft(signal,
      () => this.updateCalendar(projectId, cursor, signal)), undefined, 'web_game')
  }

  private async updateCalendar(projectId: string | null, cursor: number, signal: AbortSignal) {
    const { request, scope, signal: active, check } = this.unlockedSync(signal)
    let current = await this.readGameSource(projectId, active)
    if (!current.game || (current.projectId !== null && !current.planHead) || current.cursor < cursor || current.cursor >= ONLINE_EVENT_LIMIT
      || !(await request(token => encryptedSyncV3Api.gameReaderGate(token))).ready)
      throw new BrowserCloudReadError('server_changed')
    const settings = await this.preferences(active)
    if (settings.values.global_streak === false) return current
    const gameMode = settings.values.game_mode !== false
    const today = writingDate(new Date(), settings.values.start_day_time)
    let calendarReady = false
    // Each step changes the parent, balance and possibly several owners.
    // Always use the verified server response to decide the following step.
    while (current.game && !active.aborted) {
      if (!calendarAvailable(current)) return current
      const event = await nextAutoFreeze(current, scope.deviceId, today, gameMode, settings.values)
        ?? (gameMode ? await missedWritingDay(current.game, scope.deviceId, today) : undefined)
      if (!event) break
      if (current.cursor >= ONLINE_EVENT_LIMIT) throw new BrowserCloudReadError('server_changed')
      if (event.version === 22 && !calendarReady) {
        calendarReady = await this.gameActionWriteReady(active, 22).catch(() => false)
        // Older devices cannot read this action yet. Preserve the verified
        // view and do not replace a covered day with a loss.
        if (!calendarReady) { check(); return current }
      }
      current = await this.commitAccountGame(current, event, active)
      if (event.version === 2) break
    }
    return current
  }

  private async commitAccountGame(current: BrowserCloudProjectRead | EmptyCatalogRead, event: AccountGameEvent, signal: AbortSignal) {
    // Only the native writer can attest to progress in a local project.
    if (event.version === 25) throw new BrowserCloudReadError('unsupported_history_family')
    if (current.game?.resolutionPending) throw new BrowserCloudReadError('server_changed')
    const { request, scope, lease, signal: active, check } = this.unlockedSync(signal)
    const { projectId, cursor } = current
    const expected = transitionGame(event, current.game?.state)
    const h = event.header
    const frame = frameGameEvent(event)
    try {
      const object = await lease.use(key => encryptAccountObject(key, { userId: h.account_id, scope: 'account',
        entityType: 'account_game', entityId: h.entity_id }, frame))
      check()
      const missing = await uploadReceipt(request(token => encryptedSyncV3Api.tradeGame(token, scope.deviceId, { object, event: {
        canonical_user_id: h.account_id, event_id: h.event_id, entity_type: 'account_game', entity_id: h.entity_id,
        updated_at: h.updated_at, scope: 'account', revision: h.revision, operation: 'upsert', deleted_at: null,
      } }, cursor, current.projectId === null ? current.catalogEpoch : current.planHead!.epoch, h.parents[0] ?? null, active, event.version === 3 || event.version === 4 || event.version === 6 || event.version === 7 || event.version === 8 || event.version === 9 || event.version === 10 || event.version === 11 || event.version === 12 || event.version === 13 || event.version === 14 || event.version === 19 || event.version === 17 || event.version === 16 || event.version === 15 || event.version === 22 ? event.version : undefined)))
      check()
      const verified = await this.readGameSource(projectId, active)
      check()
      if (verified.cursor < cursor + 1 || gameEpoch(current) !== gameEpoch(verified) || verified.game?.resolutionPending
        || !replaySame(verified.game?.head, h) || !replaySame(verified.game?.state, expected))
        throw missing ?? new BrowserCloudReadError('server_changed')
      return verified
    } finally { frame.fill(0) }
  }

  async readEmptyCatalog(signal: AbortSignal) {
    const operation = this.unlockedSync(signal)
    return this.journal.run('sync', 'load', async id => {
      const read = await this.readStable(operation.signal, id, () => readBrowserCloudProject({
        auth: this.auth, lease: operation.lease, deviceId: operation.scope.deviceId,
        projectId: null, delivery: 'recovery', signal: operation.signal,
        current: () => { operation.check(); return true } }))
      operation.check()
      this.observeHistory(read, id)
      return read
    }, undefined, 'web_catalog', completeHistory)
  }

  // Only an explicit refusal of the pinned snapshot proves that the write was
  // not committed. Never replay a timeout, lost response or validation error.
  private async saveDraft<T>(signal: AbortSignal, send: (onConflict: () => void) => Promise<T>): Promise<T> {
    const original = this.unlockedSync(signal)
    const journal = this.journal
    let correlation: string | undefined
    const onConflict = () => {
      correlation ??= journal.record('sync', 'conflict_resolution', 'started', undefined, { conflicts: 1 })
    }
    try {
      const result = await send(onConflict).catch(async error => {
        if (!refusedSnapshot(error)) throw error
        original.check()
        onConflict()
        journal.record('sync', 'retry', 'retrying', correlation, { http_status: 409 })
        const result = await send(onConflict)
        original.check()
        journal.record('sync', 'retry', 'recovered', correlation)
        return result
      })
      original.check()
      if (correlation) journal.record('sync', 'conflict_resolution', 'succeeded', correlation)
      return result
    } catch (error) {
      if (correlation && !original.signal.aborted) {
        const conflict = refusedSnapshot(error) || error instanceof DraftNotSent || error instanceof FolderRevisionConflict
        journal.failure('sync', 'conflict_resolution', conflict ? 'sync_unresolved_conflict' : error,
          correlation, { conflicts: 1 }, 'web_workspace', error)
      }
      throw error
    }
  }

  async changeCatalog(source: BrowserCloudProjectRead | EmptyCatalogRead, edit: CatalogEdit, signal: AbortSignal) {
    const editedAt = new Date().toISOString()
    edit = 'ids' in edit ? { ...edit, ids: [...edit.ids] } : { ...edit }
    return this.journal.observe('web_catalog_write', 'projects', 'update',
      this.saveDraft(signal, report => this.commitCatalog(source, edit, signal, editedAt, report)))
  }

  private async commitCatalog(source: BrowserCloudProjectRead | EmptyCatalogRead, edit: CatalogEdit, signal: AbortSignal,
    editedAt: string, report: () => void) {
    const { projectId } = source
    const operation = this.unlockedSync(signal)
    const current = projectId === null ? await this.readEmptyCatalog(operation.signal) : await this.readCloudProject(projectId, operation.signal, 'recovery')
    requireHistory(current)
    requireHistory(source)
    const {catalog, catalogEpoch, cursor} = current
    if (!catalog || !source.catalog || catalogEpoch === undefined || source.catalogEpoch !== catalogEpoch
      || cursor < source.cursor || !current.linearAccount || !source.linearAccount)
      throw new BrowserCloudReadError('server_changed')
    if (cursor > source.cursor) {
      // A folder rename carries no project references. An unrelated metadata
      // revision is harmless as long as every project is still the same owner.
      if (!replaySame(source.catalog.projects, catalog.projects)) {
        report()
        const entries = Object.entries(source.catalog.projects)
        if (edit.kind !== 'folder' || edit.name === null || entries.length !== Object.keys(catalog.projects).length
          || entries.some(([id, prior]) => prior.bootstrap_id !== catalog.projects[id]?.bootstrap_id)) throw new DraftNotSent()
      }
      if (!catalogEditUnchanged(source.catalog, catalog, edit) && !replaySame([...source.catalog.heads], [...catalog.heads])) {
        report()
        if (edit.kind !== 'folder' || edit.name === null || !canRenameFolder(source.catalog, catalog, edit.id, editedAt))
          throw new FolderRevisionConflict(current)
      }
    }
    const {items, pending} = await operation.lease.use(amk => sealCatalogEdit(amk, operation.scope.canonicalUserId,
      operation.scope.deviceId, catalog, edit))
    let missing: ApiError | undefined
    try {
      if (cursor + items.length > ONLINE_EVENT_LIMIT) throw new BrowserCloudReadError('history_limit')
      missing = await uploadReceipt(operation.request(token => encryptedSyncV3Api.pushCatalog(token, operation.scope.deviceId, items,
        cursor, catalogEpoch, operation.signal)))
    } finally {
      for (const {object} of items) { object.nonce.fill(0); object.ciphertext.fill(0) }
    }
    operation.check()
    const verified = projectId === null ? await this.readEmptyCatalog(operation.signal) : await this.readCloudProject(projectId, operation.signal, 'recovery')
    operation.check()
    if (!verified.catalog || verified.catalogEpoch !== catalogEpoch || verified.cursor < cursor + items.length || pending.some(event =>
      !replaySame(verified.catalog!.heads.get(event.header.entity_type + ':' + event.header.entity_id), event)))
      throw missing ?? new BrowserCloudReadError('server_changed')
    return verified
  }

  async reorderWebStages(projectId: string, cursor: number, ids: string[], signal: AbortSignal, baseline?: BrowserCloudProjectRead) {
    const order = [...ids]
    return this.journal.run('stages', 'reorder', () => this.saveDraft(signal, async report => {
      const current = await this.readCloudProject(projectId, signal, 'recovery')
      requireHistory(current)
      if (baseline) requireHistory(baseline)
      const compatible = baseline ? sameWorkspace(baseline, current, cursor) : current.cursor === cursor
      if (current.cursor !== cursor || !compatible) report()
      if (!compatible) throw new DraftNotSent()
      baseline ??= current
      return this.commitOrder(current, order, signal)
    }), undefined, 'web_stage')
  }

  private async commitOrder(current: BrowserCloudProjectRead, ids: string[], signal: AbortSignal) {
    const operation = this.unlockedSync(signal)
    const { projectId, planHead, structure, cursor } = current
    if (!planHead || !structure?.order || cursor >= ONLINE_EVENT_LIMIT
      || !(await this.materialCapabilities(operation.signal)).stage) throw new BrowserCloudReadError('server_changed')
    const item = await operation.lease.use(amk => sealWebOrder(amk, operation.scope.deviceId, planHead.header, structure, ids))
    let missing: ApiError | undefined
    try {
      missing = await uploadReceipt(operation.request(token => encryptedSyncV3Api.pushWorkspace(token, operation.scope.deviceId, [item],
        { cursor, epoch: planHead.epoch, parentId: structure.order!.header.event_id }, operation.signal)))
    } finally {
      item.object.nonce.fill(0)
      item.object.ciphertext.fill(0)
    }
    operation.check()
    const verified = await this.readCloudProject(projectId, operation.signal, 'recovery')
    operation.check()
    if (verified.cursor < cursor + 1 || verified.planHead?.epoch !== planHead.epoch
      || verified.structure?.order?.header.event_id !== item.event.event_id
      || verified.structure.order.header.device_id !== operation.scope.deviceId
      || !replaySame(verified.structure.order.stage_ids, ids)) throw missing ?? new BrowserCloudReadError('server_changed')
    return verified
  }

  async saveWebStage(edit: StageEdit, signal: AbortSignal, baseline?: BrowserCloudProjectRead) {
    const draft = structuredClone(edit)
    return this.journal.observe('web_stage', 'stages', edit.create ? 'create' : 'update',
      !baseline || edit.complete ? this.commitWebStage(draft, signal)
        : this.saveDraft(signal, report => this.commitWebStage(draft, signal, baseline, report)))
  }

  private async commitWebStage(edit: StageEdit, signal: AbortSignal, baseline?: BrowserCloudProjectRead, report?: () => void) {
    const operation = this.unlockedSync(signal)
    const current = await this.readCloudProject(edit.projectId, operation.signal, 'recovery', !!edit.balance)
    requireHistory(current)
    if (baseline) requireHistory(baseline)
    const matches = (read: BrowserCloudProjectRead) => {
      const row = read.structure?.stages.find(value => value.header.entity_id === edit.stageId)
      if (edit.balance && !read.progressHeads?.some(head => head.header.event_id === edit.balance!.eventId
        && head.header.stage_id === edit.stageId && !head.entries.length
        && head.base_total === symbolTotal(edit.balance!.total, read.metadata.unit as ProgressFact['unit']))) return false
      return row?.header.event_id === edit.eventId && row.header.device_id === operation.scope.deviceId
        && (!edit.complete || row.stage?.status === 'завершен')
        && row.stage?.name === edit.name.trim() && row.stage.goal === edit.goal && row.stage.deadline === edit.deadline
        && (!edit.options || (row.stage.work_method === edit.options.work_method
          && row.stage.streak_enabled === edit.options.streak_enabled && row.stage.auto_freeze === edit.options.auto_freeze))
        && row.stage.personal_goal === edit.personalGoal && (!edit.create || read.structure?.order?.header.event_id === edit.orderEventId)
    }
    if (matches(current)) return current
    if (baseline && current.cursor > edit.cursor) {
      report?.()
      edit = rebaseStage(baseline, current, edit)
    }
    if (!current.planHead || current.nativeBootstrap && !current.structure || current.cursor !== edit.cursor || !(await this.materialCapabilities(operation.signal)).stage)
      throw new BrowserCloudReadError('server_changed')
    const { header, epoch } = current.planHead
    const { items, parentId, orderParent, metadataId } = await operation.lease.use(amk => sealWebStage(amk, operation.scope.deviceId,
      header, current.metadata, current.structure, edit))
    let missing: ApiError | undefined
    try {
      let progressParent: string | null | undefined
      if (edit.balance) {
        if (!await this.progressWriteReady(operation.signal)) throw new BrowserCloudReadError('unsupported_history')
        const event = workspaceProgress(current, operation.scope.deviceId, edit.stageId,
          { total: edit.balance.total }, edit.balance.eventId, { metadataId, stageEventId: edit.eventId })
        progressParent = event.header.parents[0] ?? null
        items.push(await operation.lease.use(amk => sealWorkspaceProgress(amk, event)))
      }
      if (edit.complete && !edit.create && items.length === 1) {
        const verified = await this.completeWithReward(current, items[0]!, epoch, parentId, signal)
        if (verified) {
          if (!matches(verified)) throw new BrowserCloudReadError('server_changed')
          return verified
        }
      }
      if (edit.cursor + items.length > ONLINE_EVENT_LIMIT) throw new BrowserCloudReadError('history_limit')
      missing = await uploadReceipt(operation.request(token => encryptedSyncV3Api.pushWorkspace(token, operation.scope.deviceId, items,
        { cursor: edit.cursor, epoch, parentId, orderParent, progressParent,
          cover: items[0]?.event.entity_type === 'project_metadata' && Object.hasOwn(current.metadata, 'cover_reference') }, operation.signal)))
    } finally {
      for (const {object} of items) { object.nonce.fill(0); object.ciphertext.fill(0) }
    }
    operation.check()
    const verified = await this.readCloudProject(edit.projectId, operation.signal, 'recovery', !!edit.balance)
    operation.check()
    if (verified.cursor < edit.cursor + items.length || verified.planHead?.epoch !== epoch || !matches(verified))
      throw missing ?? new BrowserCloudReadError('server_changed')
    return verified
  }

  private async prepareWebCover(projectId: string, url: string, signal: AbortSignal) {
    const { scope, lease, request, check } = this.unlockedSync(signal)
    const identity = { userId: scope.canonicalUserId, projectId, blobId: crypto.randomUUID() }
    const jpeg = await projectCoverDataUrlToBytes(url)
    try {
      return await lease.use(async amk => {
        const envelope = await encryptProjectCover(amk, identity, jpeg)
        try {
          const ref = await createCoverReference(amk, identity, jpeg, envelope)
          const response = await request(token => encryptedCoversApi.upload(token, projectId, identity.blobId, envelope))
          if (response.project_id !== projectId || response.blob_id !== identity.blobId
            || response.kind !== 'project_cover' || response.size_bytes !== envelope.ciphertext.length)
            throw new BrowserCloudReadError('server_changed')
          const downloaded = await request(token => encryptedCoversApi.download(token, projectId, identity.blobId))
          const verified = await authenticateCoverReference(amk, identity, ref, downloaded)
          verified.fill(0)
          check()
          return ref
        } finally { envelope.ciphertext.fill(0); envelope.nonce.fill(0) }
      })
    } finally { jpeg.fill(0) }
  }

  private async completeWithReward(current: BrowserCloudProjectRead, item: V3MetadataPushItem, epoch: number,
    parentId: string | null, signal: AbortSignal, cover = false) {
    if (!current.game || !parentId) return
    const settings = (await this.preferences(signal)).values
    if (settings.game_mode === false) return
    const operation = this.unlockedSync(signal)
    const plan = await planCompletion(current, operation.scope.deviceId, item.event, settings.global_streak !== false)
    if (!plan) return
    const cursor = current.cursor + plan.actions.length + 2
    const version = plan.credit.version === 23 ? 23 : undefined
    if (cursor > ONLINE_EVENT_LIMIT || !await this.gameWriteReady(operation.signal)
      || (version && !await this.gameActionWriteReady(operation.signal, version)))
      throw new BrowserCloudReadError('unsupported_history')
    const actions: V3MetadataPushItem[] = []
    let credit: Awaited<ReturnType<typeof sealCredit>> | undefined
    let missing: ApiError | undefined
    try {
      for (const action of plan.actions) actions.push(await operation.lease.use(amk => sealAction(amk, action)))
      credit = await operation.lease.use(amk => sealCredit(amk, plan.credit))
      const credits = [credit]
      missing = await uploadReceipt(operation.request(token => encryptedSyncV3Api.pushReward(token, operation.scope.deviceId, [item],
        actions, credits, current.cursor, epoch, plan.progressParent, plan.parent, operation.signal, { parentId, cover }, version)))
    } finally {
      for (const row of [...actions, credit]) {
        row?.object.nonce.fill(0)
        row?.object.ciphertext.fill(0)
      }
    }
    operation.check()
    const verified = await this.readCloudProject(current.projectId, operation.signal, 'recovery')
    operation.check()
    if (verified.cursor < cursor || verified.planHead?.epoch !== epoch || verified.game?.resolutionPending
      || !replaySame(verified.game?.head, plan.credit.header)
      || !replaySame(verified.game?.state, plan.state)
      || !verified.games?.some(row => !row.resolutionPending && replaySame(row.event, plan.actions.at(-1)) && row.state.completion_claimed))
      throw missing ?? new BrowserCloudReadError('server_changed')
    return verified
  }

  async changeProjectStatus(read: BrowserCloudProjectRead, status: 'в архиве' | 'активен' | 'завершен', signal: AbortSignal) {
    const { name, unit, goal, deadline, personal_goal } = read.metadata
    if (name === 'Общий проект' || read.metadata.status === 'завершен' || !(await this.materialCapabilities(signal)).stage)
      throw new BrowserCloudReadError('unsupported_history')
    return this.updateWebProject(read.projectId, read.cursor, crypto.randomUUID(), name,
      { unit: unit as CloudProjectPlan['unit'], goal, deadline, personal_goal }, signal, status)
  }

  async updateWebProject(projectId: string, cursor: number, eventId: string, name: string,
    plan: CloudProjectPlan, signal: AbortSignal, status?: 'в архиве' | 'активен' | 'завершен', cover?: string | null,
    balance?: { total: number; eventId: string }, baseline?: BrowserCloudProjectRead) {
    const editedAt = canonicalizeSyncTimestamp(new Date().toISOString())
    let coverUpload: Promise<ProjectCoverReference> | undefined
    const prepareCover = (url: string, active: AbortSignal) => coverUpload ??= this.prepareWebCover(projectId, url, active)
    const send = (report?: () => void) => this.commitWebProject(projectId, cursor, eventId, name, plan, signal,
      status, cover, balance, editedAt, prepareCover, baseline, report)
    return this.journal.observe('web_project_write', 'projects', 'update', baseline && !status ? this.saveDraft(signal, send) : send())
  }

  private async commitWebProject(projectId: string, cursor: number, eventId: string, name: string,
    plan: CloudProjectPlan, signal: AbortSignal, status: 'в архиве' | 'активен' | 'завершен' | undefined, cover: string | null | undefined,
    balance: { total: number; eventId: string } | undefined, editedAt: string,
    prepareCover: (url: string, active: AbortSignal) => Promise<ProjectCoverReference>, baseline?: BrowserCloudProjectRead,
    report?: () => void) {
    const operation = this.unlockedSync(signal)
    const current = await this.readCloudProject(projectId, operation.signal, 'recovery', !!balance, status ? undefined : { name, exceptId: projectId })
    requireHistory(current)
    if (baseline) requireHistory(baseline)
    if (!status && baseline?.cursor === cursor && baseline.projectId === projectId && current.cursor > cursor
      && current.planHead?.header.event_id !== eventId) {
      report?.()
      const merged = rebaseProject(baseline, current, name, plan, editedAt)
      name = merged.name
      plan = merged.plan
      cursor = current.cursor
    }
    const expectedCursor = cursor + (balance ? 2 : 1)
    if (balance && (status || current.nativeBootstrap || current.nativeMetadataHead || !current.planHead))
      throw new BrowserCloudReadError('unsupported_history')
    const head = current.nativeMetadataHead ?? current.planHead
    const parent = head?.header
    if (current.nativeBootstrap && !current.nativeMetadataHead) throw new BrowserCloudReadError('unsupported_history')
    if (current.nativeMetadataHead && !current.planHead) {
      const recovered = await this.readRecoveryProject(projectId, operation.signal)
      if (recovered.cursor !== current.cursor) throw new BrowserCloudReadError('server_changed')
    }
    const settings = projectPlan(plan)
    const metadata = { ...current.metadata, ...settings, ...(status ? { status } : {}), infinite: settings.goal === null, name: name.trim() }
    if (!parent || !head || !metadata.name || new TextEncoder().encode(metadata.name).length > 512)
      throw new BrowserCloudReadError('unsupported_history')
    if (cover !== undefined) {
      if (current.cursor >= expectedCursor && parent.event_id === eventId) {
        const ref = current.metadata.cover_reference
        if ((ref ? await this.readProjectCover(projectId, ref, signal) : null) !== cover)
          throw new BrowserCloudReadError('server_changed')
      } else {
        if (current.cursor !== cursor) throw new BrowserCloudReadError('server_changed')
        metadata.cover_reference = cover ? await prepareCover(cover, operation.signal) : null
      }
    }
    const withCover = Object.hasOwn(metadata, 'cover_reference')
    if (withCover && !(await operation.request(token => encryptedSyncV3Api.coverReaderGate(token))).ready) {
      if (!metadata.cover_reference) throw new BrowserCloudReadError('unsupported_history')
      await this.readProjectCover(projectId, metadata.cover_reference, signal)
      await operation.request(token => encryptedSyncV3Api.coverReaderCapabilities(token, operation.scope.deviceId))
      if (!(await operation.request(token => encryptedSyncV3Api.coverReaderGate(token))).ready)
        throw new BrowserCloudReadError('unsupported_history')
    }
    const matches = (read: BrowserCloudProjectRead) => (read.nativeMetadataHead ?? read.planHead)?.header.event_id === eventId && (read.nativeMetadataHead ?? read.planHead)?.header.device_id === operation.scope.deviceId
      && canonical(read.metadata) === canonical(metadata)
      && (!balance || read.progressHeads?.some(row => row.header.stage_id === null
        && row.header.event_id === balance.eventId && row.header.metadata_event_id === eventId
        && row.header.device_id === operation.scope.deviceId && !row.entries.length
        && row.base_total === symbolTotal(balance.total, plan.unit)))
    if (current.cursor >= expectedCursor && matches(current)) return current
    if (expectedCursor > ONLINE_EVENT_LIMIT) throw new BrowserCloudReadError('history_limit')
    if (current.cursor !== cursor) throw new BrowserCloudReadError('server_changed')
    const gate = await this.materialCapabilities(operation.signal)
    if (!gate.stage) throw new BrowserCloudReadError('unsupported_history')
    const header = { ...parent, operation: 'update' as const, event_id: eventId,
      parent_event_ids: [parent.event_id], revision: parent.revision + 1, generation: parent.generation + 1,
      device_id: operation.scope.deviceId, updated_at: editedAt }
    const object = await operation.lease.use(amk => sealProjectMetadataEvent(amk, { version: withCover ? 2 : 1, header, metadata, deleted_at: null }))
    const items: V3MetadataPushItem[] = []
    let missing: ApiError | undefined
    try {
      const pin = { cursor, epoch: head.epoch, parentId: parent.event_id, cover: withCover }
      const item: V3MetadataPushItem = {
        event: { entity_id: projectId, entity_type: 'project_metadata', project_id: projectId, event_id: eventId,
          operation: 'upsert', revision: header.revision, updated_at: header.updated_at, deleted_at: null }, object,
      }
      items.push(item)
      let progressParent: string | null | undefined
      if (balance) {
        if (!await this.progressWriteReady(operation.signal)) throw new BrowserCloudReadError('unsupported_history')
        const event = workspaceProgress({ ...current, metadata }, operation.scope.deviceId, null,
          { total: balance.total }, balance.eventId, { metadataId: eventId })
        progressParent = event.header.parents[0] ?? null
        items.push(await operation.lease.use(amk => sealWorkspaceProgress(amk, event)))
      }
      if (status === 'завершен' && !current.structure?.stages.length) {
        const verified = await this.completeWithReward(current, item, head.epoch, parent.event_id, signal, withCover)
        if (verified) {
          if (!matches(verified)) throw new BrowserCloudReadError('server_changed')
          return verified
        }
      }
      missing = await uploadReceipt(operation.request(token =>
        encryptedSyncV3Api.pushWorkspace(token, operation.scope.deviceId, items, { ...pin, progressParent }, operation.signal)))
    } finally {
      for (const { object } of items) { object.nonce.fill(0); object.ciphertext.fill(0) }
    }
    operation.check()
    const verified = await this.readCloudProject(projectId, operation.signal, 'recovery', !!balance)
    operation.check()
    if (verified.cursor < expectedCursor || (verified.nativeMetadataHead ?? verified.planHead)?.epoch !== head.epoch || !matches(verified))
      throw missing ?? new BrowserCloudReadError('server_changed')
    return verified
  }

  async materialCapabilities(signal: AbortSignal) {
    const gate = await this.journal.observe('web_material', 'sync', 'load', this.probeMaterialReaders(signal))
    const blocked = this.blockedGroups
    if (!blocked.length) return gate
    return { stage: false, note: gate.note && canWriteGroup(blocked, 'note'),
      document: gate.document && canWriteGroup(blocked, 'document'),
      map: gate.map && canWriteGroup(blocked, 'map') }
  }

  private async probeMaterialReaders(signal: AbortSignal) {
    const operation = this.unlockedSync(signal)
    const check = () => operation.request(token => encryptedSyncV3Api.materialCapabilities(token, operation.signal))
    let gate = await check()
    if (!gate.stage) return gate
    try {
      if (!gate.document || !gate.map) {
        await declareMaterialReaders(operation.scope, operation.request)
        gate = await check()
      }
      if (gate.document && this.formatDeclarationGeneration !== this.generation) {
        await declareWebMaterialFormats(operation.scope.deviceId, operation.request, operation.signal)
        operation.check()
        this.formatDeclarationGeneration = this.generation
      }
      return gate
    } catch (error) {
      operation.check()
      if (error instanceof ApiError && error.code === 'sync_device_not_registered') return gate
      throw error
    }
  }

  async saveStage(edit: StageEdit, signal: AbortSignal) {
    return this.journal.observe('web_stage', 'stages', edit.create ? 'create' : 'update',
      this.commitRecoveryStage(edit, signal))
  }

  private async commitRecoveryStage(edit: StageEdit, signal: AbortSignal) {
    requireHistory(this)
    const operation = this.unlockedSync(signal), keys = this.keys!
    edit = structuredClone(edit)
    if (edit.balance) {
      const before = await this.readRecoveryProject(edit.projectId, operation.signal)
      if (before.cursor !== edit.cursor || !before.stages.length) throw new BrowserCloudReadError('server_changed')
      const committed = await this.saveWebStage(edit, operation.signal)
      const after = await this.readRecoveryProject(edit.projectId, operation.signal)
      operation.check()
      if (after.cursor !== committed.cursor || !after.progress.some(chain =>
        chain.stage_id === edit.stageId && chain.event_id === edit.balance!.eventId))
        throw new BrowserCloudReadError('server_changed')
      return after
    }
    const current = () => { try { operation.check(); return true } catch { return false } }
    const storage = await openBrowserReplayStorage(operation.scope, operation.signal, current)
    try { await storage.publishStage(this.auth, keys, edit) } finally { await storage.close() }
    const result = await this.readRecoveryProject(edit.projectId, operation.signal)
    const verified = await openBrowserReplayStorage(operation.scope, operation.signal, current)
    try {
      const snapshot = await verified.read()
      const expected = edit.create ? [edit.eventId, edit.orderEventId] : [edit.eventId]
      if (result.cursor !== snapshot.manifest?.applied_cursor || expected.some((id, index) => {
        const row = snapshot.rows.find(value => value.event_id === id)
        return !row || row.state !== (index ? 'stage_order_proven' : 'stage_proven')
          || row.server_sequence !== edit.cursor + index + 1 || JSON.parse(row.wire_item).event.device_id !== operation.scope.deviceId
      })) throw new BrowserCloudReadError('unsupported_history')
    } finally { await verified.close() }
    const stage = result.stages.find(value => value.id === edit.stageId)
    if (!current() || stage?.name !== edit.name.trim() || stage.settings?.goal !== edit.goal
      || (edit.options && (stage.portable?.work_method !== edit.options.work_method
        || stage.portable.streak_enabled !== edit.options.streak_enabled || stage.portable.auto_freeze !== edit.options.auto_freeze))
      || stage.portable?.deadline !== edit.deadline || stage.portable.personal_goal !== edit.personalGoal
      || result.cursor !== edit.cursor + (edit.create ? 2 : 1)) throw new BrowserCloudReadError('unsupported_history')
    return result
  }

  async saveWebMaterial(first: MaterialEdit, signal: AbortSignal, extra: Extract<MaterialEdit, {kind: 'map' | 'note'}>[] = [],
    baseline?: BrowserCloudProjectRead) {
    first = structuredClone(first)
    extra = structuredClone(extra)
    return this.journal.run(first.kind === 'document' ? 'documents' : first.kind === 'note' ? 'notes' : 'maps',
      first.kind === 'map' ? 'map_writer' : first.kind === 'document' ? 'document_writer' : 'save',
      () => this.saveDraft(signal, report => this.commitMaterials(first, signal, extra, report, baseline)), undefined, 'web_material')
  }

  private async commitMaterials(first: MaterialEdit, signal: AbortSignal, extra: Extract<MaterialEdit, {kind: 'map' | 'note'}>[],
    report: () => void, baseline?: BrowserCloudProjectRead) {
    const operation = this.unlockedSync(signal)
    const edits = structuredClone([first, ...extra])
    const { projectId } = edits[0]!
    let cursor = first.cursor
    const reorder = edits.length > 1 && edits.some(edit => edit.kind === 'note')
    if (edits.length > 1 && (edits.length > 100 ||
        new Set(edits.map(edit => edit.kind === 'note' ? 'note:' + edit.noteId : 'map:' + edit.stageId)).size !== edits.length ||
        edits.some(edit => edit.projectId !== projectId || edit.cursor !== cursor || edit.kind === 'document'
          || edit.kind === 'note' && (edit.create || edit.remove || edit.sortOrder === undefined))))
      throw new BrowserCloudReadError('server_changed')
    const current = await this.readCloudProject(projectId, operation.signal, 'recovery')
    const groups = edits.map(edit => edit.kind)
    requireHistory(current, ...groups)
    if (baseline) requireHistory(baseline, ...groups)
    // Another device may already have appended an unrelated event. Verify
    // the exact contiguous batch and its live owners, not the account tail.
    const confirmed = (read: BrowserCloudProjectRead, base = cursor) => base >= cursor && read.cursor >= base + edits.length && edits.every((edit, index) => {
      const view = read.materials
      const head = view?.heads.find(row => row.event_id === edit.eventId)
      if (!view || !head || head.project_id !== projectId || head.device_id !== operation.scope.deviceId || head.entity_type !== edit.kind
        || head.server_sequence !== base + index + 1) return false
      if (edit.kind === 'document') {
        const doc = view.documents.find(value => value.id === head.entity_id)
        return doc?.stage_id === edit.stageId && doc.title === edit.title && replaySame(doc.content_json, edit.content)
      }
      if (edit.kind === 'map') return view.maps.some(value => value.event_id === head.event_id
        && value.stage_id === edit.stageId && replaySame(value.data, edit.data)
        && (!edit.annotations || replaySame(value.annotations, edit.annotations)))
      const note = view.notes.find(value => value.id === head.entity_id)
      if (edit.remove) return head.entity_id === edit.noteId && !note
      return note?.stage_id === edit.stageId
        && (edit.color === undefined || edit.color === note.color)
        && (edit.archived === undefined || edit.archived === note.archived)
        && (edit.sortOrder === undefined || edit.sortOrder === note.sort_order)
        && note.id === edit.noteId && note.title === edit.title
        && note.content === edit.content && note.pinned === edit.pinned && replaySame(note.tags, edit.tags)
        && replaySame(note.checklist, edit.checklist)
    })
    operation.check()
    const echo = current.materials?.heads.find(row => row.event_id === first.eventId)
    if (echo && confirmed(current, echo.server_sequence - 1)) return current
    const receipt = async (read: BrowserCloudProjectRead, request: MaterialEdit[]) => {
      const view = read.materials!
      const snapshots = request.map(edit => {
        const head = view.heads.find(row => row.event_id === edit.eventId)
        const owner = edit.kind === 'document' ? view.documents.find(d => d.id === head?.entity_id)
          : edit.kind === 'map' ? view.maps.find(m => m.event_id === edit.eventId)
            : view.notes.find(n => n.id === edit.noteId)
        return [head, owner]
      })
      const bytes = new TextEncoder().encode(JSON.stringify([operation.scope, read.planHead?.epoch, request, snapshots]))
      try { return await sha256(bytes) } finally { bytes.fill(0) }
    }
    const last = this.mergedReceipt
    if (last && last.cursor <= current.cursor && current.materials && await receipt(current, edits) === last.digest) {
      operation.check()
      return current
    }
    if (current.cursor > cursor) report()
    if (current.materials?.heads.some(head => edits.some(edit => edit.eventId === head.event_id))) throw new DraftNotSent()
    let original: MaterialEdit[] | undefined
    // The cursor covers the entire account. Re-pin independent changes.
    // A competing edit must pass additional owner and freshness checks.
    if (current.cursor > cursor && baseline?.materials && current.materials && sameWorkspace(baseline, current, cursor)
      && replaySame(baseline.progressHeads, current.progressHeads)) {
      const heads = baseline.materials.heads
      const fresh = current.materials.heads
      const reconcile = (edit: MaterialEdit) => {
        report()
        original ??= structuredClone(edits)
        rebaseMaterial(baseline.materials!, current.materials!, edit)
      }
      let unchanged = replaySame(heads, fresh)
      if (!unchanged && baseline.materials.maps && current.materials.maps && edits.every(edit => edit.kind === 'map')) {
        const owners = new Set(edits.map(edit => edit.stageId))
        const before = baseline.materials.maps
        const after = current.materials.maps
        const changed = after.filter(map => !before.some(row => row.event_id === map.event_id))
        // A combined editor may include untouched stages. Do not silently
        // approve writes against a newer stage the editor has not displayed.
        if (changed.length && changed.every(map => owners.has(map.stage_id))
          && before.every(map => after.some(row => row.stage_id === map.stage_id))) {
          for (const map of changed) reconcile(edits.find(edit => edit.stageId === map.stage_id)!)
          unchanged = true
        } else unchanged = replaySame(heads.filter(row => row.entity_type === 'map'), fresh.filter(row => row.entity_type === 'map'))
      }
      if (!unchanged && edits.length === 1 && first.kind === 'document') {
        const previous = baseline.materials.documents.find(doc => doc.stage_id === first.stageId)
        const remote = current.materials.documents.find(doc => doc.stage_id === first.stageId)
        // Never reassign a draft across a move, delete or replacement.
        if (!previous && !remote) unchanged = true
        if (remote && previous && previous.id === remote.id) {
          const target = (row: typeof heads[number]) => row.entity_type === 'document' && row.entity_id === remote.id
          const before = heads.find(target), after = fresh.find(target)
          if (after && before) {
            if (!replaySame(before, after)) reconcile(edits[0]!)
            unchanged = true
          }
        }
      }
      if (!unchanged && edits.length === 1 && first.kind === 'note') {
        const old = noteParent(baseline.materials, first.noteId), next = noteParent(current.materials, first.noteId)
        const remote = current.materials.notes.find(note => note.id === first.noteId)
        if (first.create) {
          unchanged = !old && !next && !remote && !current.materials.maps.some(map =>
            Object.values(map.annotations).some(row => (row as { note_id: string }).note_id === first.noteId))
        } else if (remote?.stage_id === first.stageId && remote.source_type === 'project' && old && next) {
          if (!replaySame(old, next)) reconcile(edits[0]!)
          unchanged = true
        }
      }
      if (unchanged) {
        cursor = current.cursor
        for (const edit of edits) edit.cursor = cursor
      }
    }
    if (current.cursor !== cursor) throw new DraftNotSent()
    const capabilities = await this.materialCapabilities(operation.signal)
    if (!current.planHead || cursor + edits.length > ONLINE_EVENT_LIMIT
      || edits.some(edit => !capabilities[edit.kind])) throw new BrowserCloudReadError('server_changed')
    let missingReceipt: ApiError | undefined
    const batch: Awaited<ReturnType<typeof sealWebMaterial>>[] = []
    const admit = webMaterialAdmission(operation.scope.deviceId, operation.request, operation.signal)
    const noteIds = new Set(edits.flatMap(edit => edit.kind === 'note' ? [edit.noteId] : []))
    try {
      for (const edit of edits) {
        if (edit.kind === 'map' && edits.length > 1) {
          if (!edit.annotations || current.structure?.stages.some(stage =>
            stage.header.entity_id === edit.stageId && stage.stage?.status === 'завершен'))
            throw new BrowserCloudReadError('server_changed')
          for (const value of Object.values(edit.annotations)) {
            const id = (value as { note_id: string }).note_id
            if (noteIds.has(id)) throw new BrowserCloudReadError('server_changed')
            noteIds.add(id)
          }
        }
        batch.push(await operation.lease.use(amk => sealWebMaterial(operation.scope, current, edit, amk, admit)))
      }
      const retainedNoteIndices = batch.flatMap((row, i) => row.retainedNote ? [i] : [])
      const pin = { cursor, epoch: current.planHead.epoch,
        ...(retainedNoteIndices.length && { retainedNoteIndices }),
        parentId: batch.length === 1 ? batch[0]!.parentId : null,
        noteParents: reorder ? batch.map(row => row.parentId) : undefined,
        mapParents: !reorder && batch.length > 1 ? batch.map(row => row.parentId) : undefined }
      missingReceipt = await uploadReceipt(operation.request(token => encryptedSyncV3Api.pushWorkspace(token, operation.scope.deviceId,
        batch.map(row => row.item), pin, operation.signal)))
    } finally {
      for (const {item} of batch) { item.object.nonce.fill(0); item.object.ciphertext.fill(0) }
    }
    operation.check()
    const verified = await this.readCloudProject(projectId, operation.signal, 'recovery')
    operation.check()
    requireHistory(verified, ...groups)
    if (verified.planHead?.epoch !== current.planHead.epoch || !confirmed(verified)) throw missingReceipt ?? new BrowserCloudReadError('server_changed')
    if (original) {
      const digest = await receipt(verified, original)
      operation.check()
      this.mergedReceipt = { cursor: verified.cursor, digest }
    }
    return verified
  }

  async readPendingNote(projectId: string, cursor: number, signal: AbortSignal) {
    const op = this.unlockedSync(signal)
    const storage = await openBrowserReplayStorage(op.scope, op.signal, () => op.lease.isCurrent())
    try {
      const snapshot = await storage.read()
      if (snapshot.manifest?.applied_cursor !== cursor) throw new BrowserPersistenceError('stale_cursor')
      const pending = await op.lease.use(amk => inspectPendingNote(op.scope, snapshot, projectId, amk))
      op.check()
      return pending
    } finally { await storage.close() }
  }

  async readCompetingNote(projectId: string, signal: AbortSignal, abandon?: PendingNote) {
    const op = this.unlockedSync(signal), keys = this.keys!
    return withReceivedBrowserAccountHistory({ auth: this.auth, lease: op.lease, scope: op.scope, delivery: 'recovery',
      signal: op.signal, current: () => op.lease.isCurrent() }, async (storage, snapshot) => {
      const pending = await op.lease.use(amk => inspectPendingNote(op.scope, snapshot, projectId, amk, true))
      op.check()
      if (abandon) {
        if (!pending || !replaySame(abandon, pending)) throw new BrowserPersistenceError('stale_authority')
        await storage.abandonNote(this.auth, keys, pending)
      }
      return pending
    })
  }

  async resolvePendingNote(expected: PendingNote, action: 'retry' | 'abandon', signal: AbortSignal) {
    requireHistory(this)
    const op = this.unlockedSync(signal), keys = this.keys!
    expected = structuredClone(expected)
    if (action === 'retry' && !expected.unchanged) throw new BrowserPersistenceError('stale_authority')
    if (expected.competingEventId) {
      if (action !== 'abandon') throw new BrowserPersistenceError('stale_authority')
      await this.readCompetingNote(expected.edit.projectId, op.signal, expected)
      op.check()
      return this.readRecoveryProject(expected.edit.projectId, op.signal)
    }
    // An earlier request may have committed even though the response never arrived.
    const latest = await this.readRecoveryProject(expected.edit.projectId, op.signal).catch(error => {
      if (action !== 'retry' || !(error instanceof UnconfirmedNoteEcho)
        || error.eventId !== expected.edit.eventId || error.projectId !== expected.edit.projectId
        || error.cursor !== expected.edit.cursor) throw error
      return null
    })
    op.check()
    const pending = await this.readPendingNote(expected.edit.projectId, latest?.cursor ?? expected.edit.cursor, op.signal)
    op.check()
    if (!pending || !replaySame(pending, expected)) throw new BrowserPersistenceError('stale_authority')
    if (action === 'retry') return this.saveMaterial(pending.edit, op.signal, [], true)
    if (!latest) throw new BrowserPersistenceError('stale_authority')
    const storage = await openBrowserReplayStorage(op.scope, op.signal, () => op.lease.isCurrent())
    try { await storage.abandonNote(this.auth, keys, pending) } finally { await storage.close() }
    op.check()
    return latest
  }

  async saveMaterial(edit: MaterialEdit, signal: AbortSignal, extra: MaterialEdit[] = [], retryOnly = false) {
    return this.journal.observe('web_material', edit.kind === 'note' ? 'notes' : edit.kind === 'map' ? 'maps' : 'documents',
      edit.kind === 'map' ? 'map_writer' : edit.kind === 'document' ? 'document_writer' : 'save',
      this.commitRecoveryMaterial(edit, signal, extra, retryOnly))
  }

  private async commitRecoveryMaterial(edit: MaterialEdit, signal: AbortSignal, extra: MaterialEdit[], retryOnly: boolean) {
    requireHistory(this)
    const operation = this.unlockedSync(signal), keys = this.keys!
    edit = structuredClone(edit)
    extra = structuredClone(extra)
    const edits = [edit, ...extra]
    const noteIds = new Set<string>()
    if (extra.length) {
      for (const change of edits) {
        if (change.kind !== 'map' || !change.annotations) throw new BrowserCloudReadError('unsupported_history')
        for (const value of Object.values(change.annotations)) {
          const id = (value as { note_id: string }).note_id
          if (!id || noteIds.has(id)) throw new BrowserCloudReadError('server_changed')
          noteIds.add(id)
        }
      }
    }
    const current = () => { try { operation.check(); return true } catch { return false } }
    const storage = await openBrowserReplayStorage(operation.scope, operation.signal, current)
    try {
      if (retryOnly) await storage.publishMaterial(this.auth, keys, edit, extra, true)
      else await storage.publishMaterial(this.auth, keys, edit, extra)
    } finally { await storage.close() }
    const result = await this.readRecoveryProject(edit.projectId, operation.signal)
    const verified = await openBrowserReplayStorage(operation.scope, operation.signal, current)
    try {
      const snapshot = await verified.read()
      for (const [index, edit] of edits.entries()) {
        const row = snapshot.rows.find(value => value.event_id === edit.eventId)
        if (!current() || !row || row.state !== (edit.kind === 'note' ? 'content_note_proven' : edit.kind + '_proven') || row.server_sequence !== edit.cursor + index + 1
          || result.cursor !== snapshot.manifest?.applied_cursor || JSON.parse(row.wire_item).event.device_id !== operation.scope.deviceId)
          throw new BrowserCloudReadError('unsupported_history')
        if (edit.kind === 'map' && !result.maps.some(map => map.event_id === edit.eventId && map.stage_id === edit.stageId
          && replaySame(map.data, edit.data) && (!edit.annotations || replaySame(map.annotations, edit.annotations))))
          throw new BrowserCloudReadError('server_changed')
      }
    } finally { await verified.close() }
    return result
  }

  async progressWriteReady(signal: AbortSignal): Promise<boolean> {
    return this.journal.observe('web_progress', 'sync', 'load', this.probeProgressReader(signal))
  }

  private async probeProgressReader(signal: AbortSignal) {
    const operation = this.unlockedSync(signal)
    if (!canWriteGroup(this.blockedGroups, 'activity')) return false
    const check = () => operation.request(token => encryptedSyncV3Api.webProgressWriteReady(token, operation.signal))
    if (await check()) return true
    await declareProgressReader(operation.scope, operation.request)
    return check()
  }

  async saveWebProgress(projectId: string, stageId: string | null, cursor: number, parentId: string | null,
    action: ProgressAction, signal: AbortSignal, baseline?: BrowserCloudProjectRead) {
    const draft = structuredClone(action)
    return this.journal.run('projects', 'progress_writer', () => this.saveDraft(signal, async report => {
      const operation = this.unlockedSync(signal)
      // Only read-only requests may overlap. Declare a missing reader only
      // after verifying the project, cursor and progress parent.
      const [current, ready, preferences] = await Promise.all([
        this.readCloudProject(projectId, operation.signal, 'recovery'),
        operation.request(token => encryptedSyncV3Api.webProgressWriteReady(token, operation.signal)),
        'remove' in draft ? undefined : this.preferences(operation.signal),
      ])
      operation.check()
      requireHistory(current, 'activity')
      if (baseline) requireHistory(baseline, 'activity')
      const progressId = (read: BrowserCloudProjectRead) => read.progress?.find(chain => chain.stage_id === stageId)?.event_id ?? null
      if (baseline || current.cursor !== cursor || progressId(current) !== parentId) {
        if (!baseline || !sameWorkspace(baseline, current, cursor)
          || progressId(current) !== parentId || progressId(baseline) !== parentId) {
          report()
          throw new DraftNotSent()
        }
        if (current.cursor !== cursor) report()
        if ('document' in draft && draft.document) {
          const document = (read: BrowserCloudProjectRead) => read.materials?.documents.find(doc => doc.stage_id === stageId)
          if (!document(baseline) || !replaySame(document(baseline), document(current))) throw new DraftNotSent()
        }
      }
      baseline ??= current
      if (!current.planHead || (!ready && !await this.progressWriteReady(operation.signal)))
        throw new BrowserCloudReadError('server_changed')
      return this.commitProgress(current, stageId, parentId, draft, operation, preferences?.values)
    }), undefined, 'web_progress')
  }

  private async commitProgress(current: BrowserCloudProjectRead, stageId: string | null, parentId: string | null,
    action: ProgressAction, operation: ReturnType<BrowserCloudAccountSession['unlockedSync']>, settings?: PreferenceSnapshot['values']) {
    const { projectId, cursor } = current
    const head = current.planHead!
    if (cursor >= ONLINE_EVENT_LIMIT) throw new BrowserCloudReadError('history_limit')
    const event = workspaceProgress(current, operation.scope.deviceId, stageId, action, crypto.randomUUID(),
      undefined, settings?.start_day_time)
    const threshold = event.entries[0] && activityThreshold(settings, event.entries[0].writing_day)
    const plan = await planWriting(current, event, settings?.global_streak !== false, threshold, settings?.game_mode !== false)
    const count = plan ? plan.facts.length + plan.actions.length + plan.credits.length : 1
    if (cursor + count > ONLINE_EVENT_LIMIT) throw new BrowserCloudReadError('history_limit')
    const activityProgress = event.entries.some(fact => fact.edited_symbols !== undefined)
    const version = activityProgress || plan?.credits.some(credit => credit.version === 24) ? 24
      : plan?.credits.some(credit => credit.version === 23) ? 23 : undefined
    if ((plan && !await this.gameWriteReady(operation.signal)) || (version && !await this.gameActionWriteReady(operation.signal, version)))
      throw new BrowserCloudReadError('unsupported_history')
    const sealed = await operation.lease.use(async amk => ({
      facts: await Promise.all((plan?.facts ?? [event]).map(item => sealWorkspaceProgress(amk, item))),
      actions: await Promise.all((plan?.actions ?? []).map(item => sealAction(amk, item))),
      credits: await Promise.all((plan?.credits ?? []).map(item => sealCredit(amk, item))),
    }))
    let missing: ApiError | undefined
    try {
      missing = await uploadReceipt(operation.request(token => plan
        ? encryptedSyncV3Api.pushReward(token, operation.scope.deviceId, sealed.facts, sealed.actions, sealed.credits,
          cursor, head.epoch, parentId, plan.parent, operation.signal, undefined, version)
        : encryptedSyncV3Api.pushWorkspace(token, operation.scope.deviceId, sealed.facts,
          { cursor, epoch: head.epoch, parentId: null, progressParent: parentId, ...(activityProgress ? { activityProgress } : {}) },
          operation.signal).then(() => undefined)))
    } finally {
      for (const item of [...sealed.facts, ...sealed.actions, ...sealed.credits]) {
        item?.object.nonce.fill(0)
        item?.object.ciphertext.fill(0)
      }
    }
    operation.check()
    const verified = await this.readCloudProject(projectId, operation.signal, 'recovery')
    operation.check()
    if (verified.cursor < cursor + count || verified.planHead?.epoch !== head.epoch
      || !replaySame(verified.progressHeads?.find(row => row.header.stage_id === stageId), plan?.facts.at(-1) ?? event)
      || plan && (verified.game?.resolutionPending || !replaySame(verified.game?.head, plan.credits.at(-1)!.header)
        || !replaySame(verified.game?.state, plan.state)))
      throw missing ?? new BrowserCloudReadError('server_changed')
    if (typeof window !== 'undefined') {
      this.progressFeed = verified.notifications
      try { window.dispatchEvent(new Event('worta-notifications')) }
      finally { this.progressFeed = undefined }
    }
    return verified
  }

  /** Compose the same append/tombstone event as Desktop from verified current history. */
  async saveProgress(projectId: string, stageId: string | null, parentId: string,
    action: ProgressAction, signal: AbortSignal) {
    return this.journal.observe('web_progress', 'projects', 'progress_writer',
      this.commitRecoveryProgress(projectId, stageId, parentId, action, signal))
  }

  private async commitRecoveryProgress(projectId: string, stageId: string | null, parentId: string,
    action: ProgressAction, signal: AbortSignal) {
    requireHistory(this)
    const operation = this.unlockedSync(signal), keys = this.keys!
    const current = () => { try { operation.check(); return true } catch { return false } }
    action = structuredClone(action)
    const replay = await openBrowserReplayStorage(operation.scope, operation.signal, current)
    let pending: string | null
    try {
      pending = await replay.retryProgress(this.auth, keys, event => {
        const header = event.header
        if (header.project_id !== projectId || header.stage_id !== stageId || event.selected_event_id !== parentId) return false
        if ('remove' in action) return header.operation === 'tombstone' && event.target_entry_id === action.remove
        const entry = event.entries[0]
        return header.operation === 'append' && !!entry && entry.new_total === symbolTotal(action.total, entry.unit)
          && entry.edited_symbols === action.edited_symbols
      })
    } finally { await replay.close() }
    const eventId = pending ?? await withReceivedBrowserAccountHistory({
      auth: this.auth, lease: operation.lease, scope: operation.scope, delivery: 'recovery', signal: operation.signal, current,
    }, async (storage, snapshot) => {
      if (snapshot.manifest?.applied_cursor !== snapshot.manifest?.receive_cursor)
        throw new BrowserCloudReadError('unsupported_history')
      const row = snapshot.rows.find(value => value.event_id === parentId && value.state === 'progress_proven')
      if (!row) throw new BrowserCloudReadError('unsupported_history')
      const start = 'remove' in action ? undefined : (await this.preferences(operation.signal)).values.start_day_time
      const event = await operation.lease.use(async amk => {
        const inventory = progressPreparationInventory(snapshot)
        const prepared = await prepareProgressEvent(operation.scope, row, inventory, amk, current)
        const { event: parent, projection: chain } = inspectPreparedProgressEvent(prepared, operation.scope, inventory)
        if (parent.header.project_id !== projectId || parent.header.stage_id !== stageId)
          throw new BrowserCloudReadError('unsupported_history')
        const metadata = snapshot.owners.find(value => value.owner_kind === 'project_metadata' && value.owner_id === projectId)
        const stage = stageId === null ? undefined : snapshot.owners.find(value =>
          value.owner_kind === 'stage' && value.project_id === projectId && value.stage_id === stageId)
        const metadataEventId = metadata?.tip_event_ids[0], stageEventId = stage?.tip_event_ids[0]
        if (!metadataEventId || metadata.tip_event_ids.length !== 1 || (stageId !== null && (!stageEventId || stage?.tip_event_ids.length !== 1)))
          throw new BrowserCloudReadError('unsupported_history')
        const stages = await readReplayStages(operation.scope, snapshot, projectId, amk, current)
        if (stageId === null ? stages.length > 0 : !stages.some(value => value.id === stageId))
          throw new BrowserCloudReadError('unsupported_history')
        const settingsId = stageEventId ?? metadataEventId
        const settingsRow = snapshot.rows.find(value => value.event_id === settingsId)
        if (!settingsRow) throw new BrowserCloudReadError('unsupported_history')
        const wire = JSON.parse(settingsRow.wire_item)
        const nonce = decodeBase64Url(wire.object.nonce), ciphertext = decodeBase64Url(wire.object.ciphertext)
        const settings = await (async () => {
          try {
            const decoded = await openBrowserCanonicalObject(amk, { accountId: operation.scope.canonicalUserId,
              projectId, entityType: wire.event.entity_type, entityId: wire.event.entity_id, eventId: settingsId },
            { ...wire.object, nonce, ciphertext }) as { stage?: ProgressSettings & {work_method: string; status: string}; metadata?: ProgressSettings & {work_method: string; status: string} }
            return stageId === null ? decoded.metadata : decoded.stage
          } finally { nonce.fill(0); ciphertext.fill(0) }
        })()
        if (!settings || settings.work_method !== 'manual' && !(settings.work_method === 'app' && ('remove' in action || action.document)) || !['active', 'активен'].includes(settings.status)
          || !Object.hasOwn(UNIT_FACTORS, settings.unit)) throw new BrowserCloudReadError('unsupported_history')
        const now = new Date()
        const context = { parent, chain, metadataEventId, stageEventIds: stageEventId ? [stageEventId] : [],
          now: canonicalizeSyncTimestamp(now.toISOString()), eventId: crypto.randomUUID(), deviceId: operation.scope.deviceId }
        if ('remove' in action) {
          const index = chain.entries.findIndex(entry => entry.entry_id === action.remove)
          if (index < 0) throw new BrowserCloudReadError('unsupported_history')
          return prepareProgressTombstone(context, action.remove, chain.entries.slice(index + 1).map(() => crypto.randomUUID()))
        }
        const unit: ProgressFact['unit'] = settings.unit
        const writingDay = writingDate(now, start)
        const totalSymbols = symbolTotal(action.total, unit)
        if (action.edited_symbols !== undefined && !action.document && totalSymbols !== (chain.entries.at(-1)?.new_total ?? chain.base_total))
          throw new BrowserCloudReadError('unsupported_history')
        return prepareProgressAppend(context, { entryId: crypto.randomUUID(), unit, totalSymbols,
          writingDay, editedSymbols: action.edited_symbols })
      })
      if (event.entries.some(entry => entry.edited_symbols !== undefined) && !await this.gameActionWriteReady(operation.signal, 24))
        throw new BrowserCloudReadError('unsupported_history')
      return storage.publishProgress(this.auth, keys, snapshot, event)
    })
    const updated = await this.readRecoveryProject(projectId, operation.signal)
    if (!updated.progress.some(value => value.event_id === eventId)) throw new BrowserCloudReadError('unsupported_history')
    return updated
  }

  async cloudSyncMode(signal?: AbortSignal): Promise<1 | 2 | 3> {
    const operation = this.unlockedSync(signal)
    return (await operation.request(token => encryptedSyncV2Api.capabilities(token, operation.signal))).writer_transport_version
  }

  /** Explicit setup for an unused account, with no other registered devices. */
  async setupInitialCloudSync(signal?: AbortSignal): Promise<void> {
    const operation = this.unlockedSync(signal)
    const register = async () => {
      operation.check()
      const result = await operation.storage.device.bind(this.auth, operation.bindings).registerOnce(operation.scope, true)
      operation.check()
      return result
    }
    await prepareInitialWebSync(operation.scope, operation.lease, operation.request, register, operation.signal)
    operation.check()
  }

  /** Create a new encrypted cloud project through the production sync v3 writer. */
  // The pending encrypted request is scoped to the unlocked tab. A lost
  // response can be reconciled without allocating another project or reader.
  private pendingCreate?: {
    retryable: boolean
    opening?: { event: ReturnType<typeof workspaceProgress>; sealed: Awaited<ReturnType<typeof sealWorkspaceProgress>> }
    value: Awaited<ReturnType<typeof createCloudProjectMetadata>>; cursor: number; epoch: number; coverEvent: string; total: number; cover?: string | null
  }

  private clearPendingCreate() {
    this.pendingCreate?.value.object.nonce.fill(0)
    this.pendingCreate?.value.object.ciphertext.fill(0)
    this.pendingCreate?.opening?.sealed.object.nonce.fill(0)
    this.pendingCreate?.opening?.sealed.object.ciphertext.fill(0)
    this.pendingCreate = undefined
  }

  private async createOnlineProject(name: string, signal?: AbortSignal, plan?: CloudProjectPlan, total = 0, cover?: string | null) {
    const operation = this.unlockedSync(signal)
    const {scope, request, check} = operation
    const gate = await this.materialCapabilities(operation.signal)
    if (!gate.stage || !gate.document || !gate.note || !gate.map) return null
    if (total && !await this.progressWriteReady(operation.signal)) throw new BrowserCloudReadError('unsupported_history')
    const settings = projectPlan(plan)
    const previous = this.pendingCreate
    if (previous) {
      if (!previous.retryable) throw new BrowserPersistenceError('writer_busy')
      const metadata = previous.value.event.metadata
      // Only an unchanged retry may reuse a sealed request. A changed form must
      // check the entire server catalog again, including a possibly committed
      // project whose response was lost. The cursor pin protects concurrent saves.
      if (previous.total !== total || previous.cover !== cover || !metadata || metadata.name !== name.trim()
        || Object.entries(settings).some(([key, value]) => metadata[key as keyof typeof settings] !== value))
        this.clearPendingCreate()
    }
    if (!this.pendingCreate) {
      const registry = await request(token => cloudProjectsApi.listBootstraps(token, operation.signal))
      const mode = await request(token => encryptedSyncV2Api.capabilities(token, operation.signal))
      if (mode.writer_transport_version !== 3 || registry.current_cursor + 1 + Number(!!total) + Number(!!cover) > ONLINE_EVENT_LIMIT) throw new BrowserCloudReadError('history_limit')
      // Check the whole account before adding a new lineage. Never enroll a
      // metadata-only browser into an already qualified set of Desktop readers.
      if (registry.projects.length) {
        const anchor = registry.projects.find(row => row.initial_event_count === 1) ?? registry.projects[0]!
        const read = await this.readCloudProject(anchor.project_id, operation.signal, 'recovery', false, { name })
        requireHistory(read)
        if ((!read.linearAccount && !read.planHead) || read.cursor !== registry.current_cursor) throw new BrowserCloudReadError('unsupported_history')
      } else if (registry.current_cursor) {
        const read = await this.readEmptyCatalog(operation.signal)
        requireHistory(read)
        if (read.cursor !== registry.current_cursor || read.catalogEpoch !== mode.cutover_epoch) throw new BrowserCloudReadError('server_changed')
      }
      const value = await operation.lease.use(amk => createCloudProjectMetadata({ ...scope, accountId: scope.canonicalUserId }, name, amk, plan, true))
      check()
      let opening
      if (total) {
        const {header, metadata} = value.event
        if (!metadata) throw new BrowserCloudReadError('unsupported_history')
        const event = workspaceProgress({projectId: header.project_id, metadata, planHead: { header, epoch: mode.cutover_epoch }},
          scope.deviceId, null, {total}, crypto.randomUUID(), {metadataId: header.event_id})
        opening = {event, sealed: await operation.lease.use(amk => sealWorkspaceProgress(amk, event))}
        check()
      }
      if (this.pendingCreate) throw new BrowserPersistenceError('writer_busy')
      this.pendingCreate = { retryable: false, value, opening, total, cover, coverEvent: crypto.randomUUID(), cursor: registry.current_cursor, epoch: mode.cutover_epoch }
    }
    const pending = this.pendingCreate
    pending.retryable = false
    const {event, object} = pending.value, h = event.header
    const projectId = h.project_id
    try {
      const pin = {cursor: pending.cursor, epoch: pending.epoch, parentId: null, bootstrapId: h.bootstrap_id,
        progressParent: pending.opening ? null : undefined }
      const missing = await uploadReceipt(request(token => encryptedSyncV3Api.pushWorkspace(token, scope.deviceId, [{object, event: {
        event_id: h.event_id, entity_id: projectId, entity_type: 'project_metadata', operation: 'upsert',
        project_id: projectId, revision: 1, updated_at: h.updated_at, deleted_at: null,
      }}, ...(pending.opening ? [pending.opening.sealed] : [])], pin, operation.signal)))
      check()
      const read = await this.readCloudProject(projectId, operation.signal, 'recovery').catch(error => {
        if (missing && error instanceof BrowserCloudReadError && error.code === 'project_not_authorized') throw missing
        throw error
      })
      check()
      let cursor = pending.cursor + 1
      const head = read.planHead?.header
      const hasCover = !!cover && head?.event_id === pending.coverEvent && head.bootstrap_id === h.bootstrap_id
        && head.device_id === h.device_id && replaySame(head.parent_event_ids, [h.event_id])
      if (read.planHead?.epoch !== pending.epoch || !hasCover
        && (!replaySame(read.metadata, event.metadata) || !replaySame(head, h)))
        throw missing ?? new BrowserCloudReadError('server_changed')
      if (pending.opening) {
        const existing = read.progressHeads?.find(row => row.header.stage_id === null)
        if (!existing || !replaySame(existing, pending.opening.event)) throw missing ?? new BrowserCloudReadError('server_changed')
        cursor++
      }
      if (read.cursor < cursor) throw missing ?? new BrowserCloudReadError('server_changed')
      if (cover) {
        try {
          await this.updateWebProject(projectId, cursor, pending.coverEvent, name, settings, operation.signal, undefined, cover)
        } catch (error) {
          // Project creation (including opening progress) was committed and
          // verified above. A rejected cover is a separate, later write.
          check()
          if (!quotaExceeded(error) || read.cursor !== cursor || read.planHead?.header.event_id !== h.event_id) throw error
          this.clearPendingCreate()
          return { projectId, serverSequence: cursor, coverRejected: 'cloud_storage_quota_exceeded' as const }
        }
        cursor++
      }
      check()
      this.clearPendingCreate()
      return { projectId, serverSequence: cursor }
    } catch (error) {
      pending.retryable = true
      if (this.pendingCreate === pending && error instanceof ApiError && error.status === 409
        && ['workspace_snapshot_changed','cloud_project_limit_reached','cloud_storage_quota_exceeded'].includes(error.code)) this.clearPendingCreate()
      throw error
    }
  }

  async createCloudProject(name: string, signal?: AbortSignal, plan?: CloudProjectPlan, total = 0, cover?: string | null): Promise<{
    projectId: string; serverSequence: number; coverRejected?: 'cloud_storage_quota_exceeded'
  }> {
    this.assertWebRuntime()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const keys = this.keys, bindings = this.bindings, lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !keys || !bindings || !this.storage || !this.controller) {
      throw new BrowserCloudReadError('key_locked')
    }
    const scope: CloudProjectCreateScope = {
      accountId: identity.local_account_id,
      canonicalUserId: context.userId,
      deviceId: identity.device_id,
    }
    const current = () => !this.disposed && this.generation === generation && this.auth.isCurrent(context)
    if (!current()) throw new BrowserCloudReadError('key_locked')
    requireHistory(this)
    if (!Number.isFinite(total) || total < 0)
      throw new BrowserCloudReadError('unsupported_history')
    const online = await this.journal.observe('web_project_write', 'projects', 'create', this.createOnlineProject(name, signal, plan, total, cover))
    if (online) return online
    if (total || cover) throw new BrowserCloudReadError('unsupported_history')
    if (this.pendingCreate) throw new BrowserPersistenceError('writer_busy')
    return stageCloudProjectMetadata(scope, name, {
      auth: this.auth, bindings, keys,
      storage: this.storage,
    }, signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal, plan)
  }

  /** Bounded peer Metadata only. Fresh server reconciliation is mandatory on every call. */
  async applyCloudAccountMetadata(signal: AbortSignal): Promise<ReplayMetadataResult> {
    this.assertWeb()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const keys = this.keys, bindings = this.bindings, lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !keys || !bindings || !this.controller) throw new BrowserCloudReadError('key_locked')
    return withReceivedBrowserAccountHistory({ auth: this.auth, lease,
      scope: { accountId: identity.local_account_id, deviceId: identity.device_id, canonicalUserId: context.userId },
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context)
    }, storage => storage.applyMetadata(this.auth, bindings, keys))
  }

  /** Bounded account-wide Metadata/Stage/StageOrder composition. Fresh server reconciliation is mandatory on every call. */
  async applyCloudAccountStructure(signal: AbortSignal): Promise<ReplayStructuralResult> {
    this.assertWeb()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const keys = this.keys, bindings = this.bindings, lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !keys || !bindings || !this.controller) throw new BrowserCloudReadError('key_locked')
    return withReceivedBrowserAccountHistory({ auth: this.auth, lease,
      scope: { accountId: identity.local_account_id, deviceId: identity.device_id, canonicalUserId: context.userId },
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context)
    }, storage => storage.applyStructure(this.auth, bindings, keys))
  }

  /** Initial server Legacy Note cohort plus existing structural owners; still no project opening. */
  async applyCloudInitialNotes(signal: AbortSignal): Promise<ReplayInitialNoteResult> {
    this.assertWeb()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const keys = this.keys, bindings = this.bindings, lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !keys || !bindings || !this.controller) throw new BrowserCloudReadError('key_locked')
    return withReceivedBrowserAccountHistory({ auth: this.auth, lease,
      scope: { accountId: identity.local_account_id, deviceId: identity.device_id, canonicalUserId: context.userId },
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context)
    }, storage => storage.applyInitialNotes(this.auth, bindings, keys))
  }

  /** One bounded terminal peer Content update through the ordinary protected receiver. */
  async applyCloudOrderedContentUpdate(signal: AbortSignal): Promise<ReplayOrderedContentResult> {
    this.assertWeb()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const keys = this.keys, bindings = this.bindings, lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !keys || !bindings || !this.controller) throw new BrowserCloudReadError('key_locked')
    return withReceivedBrowserAccountHistory({ auth: this.auth, lease,
      scope: { accountId: identity.local_account_id, deviceId: identity.device_id, canonicalUserId: context.userId },
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context)
    }, storage => storage.applyOrderedContentUpdate(this.auth, bindings, keys))
  }

  /** Private cache-only Note source preparation. It never applies Notes or opens a project. */
  async seedCloudNoteSource(projectId: string, signal: AbortSignal): Promise<ReplaySourceSeedResult> {
    this.assertWeb()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const keys = this.keys, bindings = this.bindings, lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !keys || !bindings || !this.controller) throw new BrowserCloudReadError('key_locked')
    return withReceivedBrowserAccountHistory({ auth: this.auth, lease,
      scope: { accountId: identity.local_account_id, deviceId: identity.device_id, canonicalUserId: context.userId },
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context)
    }, storage => storage.seedNoteSource(projectId, this.auth, bindings, keys))
  }

  /** Explicit user action: identity registration only, never reader readiness. */
  async registerCloudReadDevice(): Promise<void> {
    this.assertWeb()
    const context = this.auth.requireContext(), identity = this.identity
    if (this.status !== 'unlocked' || !identity || !this.storage || !this.bindings) throw new BrowserCloudReadError('key_locked')
    await this.storage.device.bind(this.auth, this.bindings).registerOnce({ canonicalUserId: context.userId,
      accountId: identity.local_account_id, deviceId: identity.device_id })
  }

  /** Production Web runtime gate: platform Web only. Used by supported read/auth flows. */
  private assertWebRuntime(): void {
    if (this.disposed || currentPlatform() !== 'web') {
      throw new BrowserPersistenceError('unavailable')
    }
  }

  /** Development-only gate for unprepared replay/apply operations. */
  private assertWebDev(): void {
    this.assertWebRuntime()
    if (!import.meta.env.DEV) {
      throw new BrowserPersistenceError('unavailable')
    }
  }

  private assertWeb(): void {
    this.assertWebDev()
  }

  private async revoke(clearIdentity: boolean): Promise<void> {
    this.clearPendingCreate()
    this.journal = new Diagnostics(new BrowserDiagnostics())
    this.generation += 1
    this.controller?.abort()
    this.controller = null
    const keys = this.keys, storage = this.storage
    this.keys = null
    this.availabilityCursor = -1
    this.unavailable.value = []
    this.mergedReceipt = undefined
    this.bindings = null
    this.storage = null
    if (clearIdentity) {
      this.identity = null
      this.everUnlocked = false
      this.legalStatus = null
      this.rejectedActivityStatus = null
      this.lastActivity = null
    }
    this.stopActivity()
    this.revocations.dispatchEvent(new Event('revoked'))
    await Promise.all([keys?.dispose(), storage?.close()])
  }

  private async openFor(context: AuthContextSnapshot): Promise<void> {
    if (this.storage) return
    if (this.opening) {
      await this.opening
      if (!this.auth.isCurrent(context)) throw new StaleAuthContextError()
      return
    }
    const opening = this.openFreshFor(context)
    this.opening = opening
    try { await opening } finally { if (this.opening === opening) this.opening = null }
  }

  private async openFreshFor(context: AuthContextSnapshot): Promise<void> {
    const generation = this.generation
    const controller = new AbortController()
    this.controller = controller
    let storage: BrowserStorage | null = null
    try {
      storage = await this.openStorage(context.userId, controller.signal)
      const identity = await storage.read(context.userId)
      if (!identity || !this.auth.isCurrent(context) || this.generation !== generation || controller.signal.aborted) {
        throw new StaleAuthContextError()
      }
      if (this.identity && (this.identity.local_account_id !== identity.local_account_id || this.identity.device_id !== identity.device_id)) {
        throw new BrowserPersistenceError('account_mismatch')
      }
      const bindings = new AuthoritativeAccountBinding(this.auth, storage)
      this.storage = storage
      this.bindings = bindings
      this.identity = { local_account_id: identity.local_account_id, device_id: identity.device_id }
      this.keys = new RuntimeKeyContext(this.auth, bindings, this.cryptoTransport)
    } catch (error) {
      await storage?.close()
      if (this.controller === controller) this.controller = null
      throw error
    }
  }

  private async finishLogin(context: AuthContextSnapshot): Promise<BrowserIdentity> {
    const record = await this.auth.authorized(token => this.cryptoTransport.get(token))
    if (!record.value.provisioned) throw new KeyNotProvisionedError()
    await this.openFor(context)
    if (!this.identity || !this.auth.isCurrent(context)) throw new StaleAuthContextError()
    return { ...this.identity }
  }

  async restore(language: SupportedLanguage) {
    this.assertWebRuntime()
    this.remembered = true
    return this.authorizeLogin(await this.auth.loginBrowser(), language)
  }

  async login(username: string, password: string, language: SupportedLanguage = 'ru', remember = false): Promise<BrowserIdentity | null> {
    this.assertWebRuntime()
    this.remembered = remember
    const context = remember ? await this.auth.loginBrowser({ username, password }) : await this.auth.login(username, password)
    if (remember) localStorage.setItem('worta.remember', '1')
    else if (typeof localStorage !== 'undefined' && localStorage.getItem('worta.remember')) {
      localStorage.removeItem('worta.remember')
      await browserAuthApi.forget()
    }
    return this.authorizeLogin(context, language)
  }

  private async authorizeLogin(context: AuthContextSnapshot, language: SupportedLanguage) {
    try {
      const legal = await this.auth.authorized(token => this.legalTransport.status(token, language))
      this.legalStatus = legal.value
      if (legal.value.missing_required_document_ids.length) return null
      return await this.openIdentity(context)
    } catch (error) {
      if (!(error instanceof KeyNotProvisionedError) && this.auth.isCurrent(context)) {
        await this.auth.logout().catch(() => undefined)
      }
      throw error
    }
  }

  async acceptLegalDocuments(language: SupportedLanguage,
    documents: LegalDocumentConfirmation[]): Promise<BrowserIdentity> {
    this.assertWebRuntime()
    const context = this.auth.requireContext()
    let result
    try {
      result = await this.auth.authorized(token => this.legalTransport.accept(token, language, documents))
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'legal_document_version_changed') {
        const refreshed = await this.auth.authorized(token => this.legalTransport.status(token, language))
        this.legalStatus = refreshed.value
      }
      throw error
    }
    this.legalStatus = result.value
    if (result.value.missing_required_document_ids.length) throw new Error('Legal acceptance remains incomplete.')
    return await this.openIdentity(context)
  }

  private async openIdentity(context: AuthContextSnapshot) {
    const identity = await this.finishLogin(context)
    if (typeof localStorage !== 'undefined' && localStorage.getItem('worta.trust') === '1') {
      try { await this.unlock('', 'restore') }
      catch (error) {
        if (!this.auth.isCurrent(context)) throw error
        // Missing or expired device keys fall back to manual unlock.
      }
    }
    return identity
  }

  async unlock(passphrase: string, trust?: 'save' | 'restore'): Promise<AuthoritativeKeyContextLease> {
    this.assertWebRuntime()
    const context = this.auth.requireContext()
    await this.openFor(context)
    const keys = this.keys, identity = this.identity, generation = this.generation
    if (!keys || !identity) throw new BrowserPersistenceError('closed')
    const lease = await keys.unlockWithPassphrase(identity.local_account_id, passphrase,
      trust ? deviceTrust(trust === 'restore') : undefined)
    if (!this.auth.isCurrent(context) || generation !== this.generation || !lease.isCurrent()) {
      await keys.lock()
      throw new StaleAuthContextError()
    }
    if (trust === 'save') localStorage.setItem('worta.trust', '1')
    this.everUnlocked = true
    return lease
  }

  async provision(passphrase: string): Promise<{ identity: BrowserIdentity; recoveryKey: string }> {
    this.assertWebRuntime()
    const context = this.auth.requireContext()
    const amk = await generateAccountMasterKey()
    const recovery = await generateRecoveryKey()
    let passwordRecord, recoveryRecord
    try {
      passwordRecord = await wrapAmkWithPassphrase(amk, passphrase)
      recoveryRecord = await wrapAmkWithRecoveryKey(amk, recovery)
    } finally {
      // Best-effort cleanup of key material from memory is handled by sodium in wrappers.
    }
    const request = {
      password: {
        crypto_version: passwordRecord.crypto_version,
        wrapping_version: passwordRecord.wrapping_version,
        kdf: {
          kdf_version: passwordRecord.kdf.kdf_version,
          algorithm: passwordRecord.kdf.algorithm,
          salt: encodeBase64Url(passwordRecord.kdf.salt),
          opslimit: passwordRecord.kdf.opslimit,
          memlimit: passwordRecord.kdf.memlimit,
        },
        nonce: encodeBase64Url(passwordRecord.nonce),
        ciphertext: encodeBase64Url(passwordRecord.ciphertext),
      },
      recovery: {
        crypto_version: recoveryRecord.crypto_version,
        wrapping_version: recoveryRecord.wrapping_version,
        nonce: encodeBase64Url(recoveryRecord.nonce),
        ciphertext: encodeBase64Url(recoveryRecord.ciphertext),
      },
    }
    const provisioning = this.cryptoTransport as AccountCryptoProvisioningTransport
    await this.auth.authorized(token => provisioning.provision(token, request))
    const identity = await this.finishLogin(context)
    return { identity, recoveryKey: encodeBase64Url(recovery) }
  }

  /** Internal local-only composition. The returned source becomes unusable on lock/logout. */
  localNoteRepository(): BrowserLocalNoteRepository {
    this.assertWeb()
    const context = this.auth.requireContext(), identity = this.identity
    const storage = this.storage, bindings = this.bindings, keys = this.keys
    const lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (!identity || !storage || !bindings || !keys || !lease?.isCurrent()) throw new BrowserPersistenceError('closed')
    const scope = Object.freeze({ canonicalUserId: context.userId, accountId: identity.local_account_id, deviceId: identity.device_id })
    const source = storage.localSource.bind(this.auth, bindings, keys)
    const stages = storage.localStages.bind(this.auth, bindings, keys, source)
    return Object.freeze({ scope, source, stages, documents: storage.localDocuments.bind(this.auth, bindings, keys, source, stages) })
  }

  async lock(): Promise<void> {
    await this.revoke(false)
    await this.clearTrust()
    if (this.auth.state === 'authenticated') this.everUnlocked = true
  }

  async logout(): Promise<void> {
    const remember = this.remembered
    this.remembered = false
    if (typeof localStorage !== 'undefined') localStorage.removeItem('worta.remember')
    await Promise.all([clearReadCache(), this.auth.logout(), this.clearTrust(), remember && browserAuthApi.forget()])
  }

  private async clearTrust() {
    if (typeof localStorage === 'undefined' || !localStorage.getItem('worta.trust')) return
    localStorage.removeItem('worta.trust')
    await forgetDevice()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide)
    try { await this.closeTab() } finally { this.unsubscribe(); await this.revoke(true) }
  }
}
