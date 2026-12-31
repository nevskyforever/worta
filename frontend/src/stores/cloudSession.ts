import { canWriteGroup, type SyncGroup } from '@/api/syncCompatibility'
import { compatibilityWarning } from '@/content/syncCompatibility'
import { desktopNotifications, sharedNotificationReads, untilAborted } from '@/cloud/desktopNotifications'
import type { WorkPositions } from '@/cloud/workPositions'
import { useNotificationsStore } from '@/stores/notifications'
import { useLocaleStore } from '@/stores/locale'
import { phaseCode, phaseJournal, startCycle, reportStage, syncActivity } from '@/cloud/syncActivity'
import type { CoverAuthorityStatus } from '@/cloud/projectMetadataMigrationRuntime'
import type {ProgressAuthorityView,ProgressDecision} from '@/cloud/progressSyncRuntime'
import type {GameAuthorityView,GameDecision,GameCompensation} from '@/cloud/gameSyncRuntime'
import type {DocumentAuthorityView,DocumentDecision} from '@/cloud/documentSyncRuntime'
import type {MapAuthorityView,MapDecision} from '@/cloud/mapSyncRuntime'
import type { ContentNoteMigrationView } from '@/cloud/contentNoteRuntime'
import type { CatalogDecision,CatalogView } from '@/infrastructure/sqlite/accountCatalogRepository'
import { diagnostics } from '@/diagnostics/service'
import { reporterAtStart, reportFailure } from '@/diagnostics/reports'
import { safeError } from '@/diagnostics/events'
import reportCatalog from '@/diagnostics/reportCatalog.json'
import { presentStatus, technicalCode } from '@/diagnostics/presentation'
import type { StructuralDecision, StructuralView } from '@/infrastructure/sqlite/stageStructuralRepository'
import { MetadataImportContinuationError } from '@/cloud/projectMetadataMigrationRuntime'
import { announceDataChange } from '@/services/dataChanges'
import { onLocalNoteWrite } from '@/services/localNoteWrites'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'

import type { CurrentUserCryptoRecord } from '@/api/accountCrypto'
import { ApiError } from '@/api/client'
import { canConfirmDocuments, confirmationFor, type LegalDocument, type LegalDocumentConfirmation, type LegalDocumentStatus } from '@/api/legalDocuments'
import type { SupportedLanguage } from '@/types/api'
import { projectsApi } from '@/api/projects'
import { loginErrorMessage } from '@/api/userAuth'
import { AuthenticationRequiredError, StaleAuthContextError } from '@/auth/userAuth'
import {
  AccountCryptoAlreadyProvisionedError,
  AccountCryptoProvisioningConflictError,
  PendingAccountCryptoProvisioning,
} from '@/cloud/accountCryptoProvisioning'
import {
  automaticBindingWork,
  CloudProjectBootstrapBlockedError,
  type CloudHistoryProgress,
  type CloudProjectBootstrapProgress,
  type CloudProjectBootstrapReporter,
  type CloudProjectBootstrapStage,
  type CloudRegistryReconciliation,
} from '@/cloud/projectBootstrap'
import { NoteSyncRuntime, type NoteSyncRuntimeUnlockResult } from '@/cloud/noteSyncRuntime'
import { isSyncNetworkFailure } from '@/cloud/syncNetworkFailure'
import type { NoteSyncProductionResult } from '@/cloud/noteSyncTransportRouter'
import type { MetadataAuthorityView, MetadataDecisionKind, MetadataMigrationStatus } from '@/infrastructure/sqlite/projectMetadataMigrationRepository'
import type { ProjectMetadata } from '@/cloud/projectMetadataCodec'
import { canEnableCloudProjectSync } from '@/cloud/capabilities'
import type { CloudProjectBootstrapRecord } from '@/infrastructure/sqlite/cloudProjectBootstrapRepository'
import { currentPlatform } from '@/platform/runtime'
import { desktopCloudEnabled } from '@/platform/desktopCloud'

export type CloudSessionStatus =
  | 'unavailable'
  | 'logged_out'
  | 'legal_required'
  | 'provisioning'
  | 'key_locked'
  | 'ready'
  | 'syncing'
  | 'completed'
  | 'retryable_error'
  | 'blocked'
  | 'remaining_work'

export type CloudProjectUiStatus =
  | 'local_only'
  | 'unsupported'
  | 'import_available'
  | 'registering'
  | 'preparing_initial_notes'
  | 'uploading_initial_notes'
  | 'completing_registration'
  | 'pulling_remote_notes'
  | 'initial_sync_completed'
  | 'remaining_work'
  | 'paused'
  | 'blocked'

export interface CloudProjectView {
  readonly projectId: string
  readonly name: string | null
  readonly origin: 'local' | 'remote'
  readonly status: CloudProjectUiStatus
  readonly connectionAvailable: boolean
  readonly mode: 'upload_existing' | 'import_remote' | null
  readonly reasonCode?: string
  readonly reason: string | null
}

export function canResumeProjectConnection(project: CloudProjectView): boolean {
  return project.origin === 'local' && project.mode !== null && [
    'registering', 'preparing_initial_notes', 'uploading_initial_notes',
    'completing_registration', 'pulling_remote_notes', 'remaining_work',
  ].includes(project.status)
}

interface LocalProjectSummary {
  readonly id: string
  readonly name: string
}

export interface CloudSessionRuntime {
  notificationHistory?(signal: AbortSignal, mark: string[], onReplay?: () => void): Promise<import('@/types/game').GameNotifications>
  gameAuthority?():Promise<GameAuthorityView>
  beginGameMigration?():Promise<GameAuthorityView>
  chooseGameHistory?(decision:GameDecision):Promise<void>
  compensateGameReward?(decision:GameCompensation):Promise<void>
  rebuildGameProjection?(ownerKey:string):Promise<void>
  projectProgressAuthority?(projectId:string):Promise<ProgressAuthorityView>
  beginProgressMigration?(projectId:string):Promise<ProgressAuthorityView>
  chooseProgressHistory?(decision:ProgressDecision):Promise<string>

  restoreDesktop?(): Promise<{ context: { username: string; canAdminister?: boolean } } | null>
  login(username: string, password: string, remember?: boolean): Promise<{ context: { username: string; canAdminister?: boolean } }>
  beginLegalReview(language: SupportedLanguage): Promise<LegalDocumentStatus>
  acceptLegalDocuments(language: SupportedLanguage, documents: LegalDocumentConfirmation[]): Promise<LegalDocumentStatus>
  cryptoRecord(): Promise<CurrentUserCryptoRecord>
  beginCryptoProvisioning(encryptionPassword: string): Promise<PendingAccountCryptoProvisioning>
  submitCryptoProvisioning(pending: PendingAccountCryptoProvisioning): Promise<CurrentUserCryptoRecord>
  reconcileCryptoProvisioning(pending: PendingAccountCryptoProvisioning): Promise<CurrentUserCryptoRecord | null>
  unlock(passphrase: string, trust?: 'save' | 'restore'): Promise<NoteSyncRuntimeUnlockResult>
  syncPreferences?(signal: AbortSignal, choice?: 'local' | 'server'): Promise<boolean>
  loadWorkPosition?: WorkPositions['load']
  syncWorkPositions?(ready: ReadonlySet<string>, signal: AbortSignal): Promise<void>
  storageUsage?(signal: AbortSignal): Promise<import('@/api/cloudStorage').StorageUsage>
  projectCapacity?(): Promise<{ used: number; limit: number }>
  reconcileProjects(): Promise<CloudRegistryReconciliation>
  preflightLocalProject(projectId: string): Promise<Array<{ note_id: string, code: string }>>
  bootstrapLocalProject(projectId: string, report?: CloudProjectBootstrapReporter): Promise<CloudProjectBootstrapProgress>
  recoverExistingProject(projectId: string, localName: string, report?: CloudProjectBootstrapReporter): Promise<CloudProjectBootstrapProgress>
  importRemoteProject(projectId: string, displayName?: string, report?: CloudProjectBootstrapReporter): Promise<CloudProjectBootstrapProgress>
  setProjectPaused(projectId: string, paused: boolean): Promise<CloudRegistryReconciliation>
  retry(): Promise<NoteSyncProductionResult>
  catalogAuthority?():Promise<CatalogView>
  beginCatalogMigration?():Promise<CatalogView>
  decideCatalog?(decision:CatalogDecision):Promise<string>
  projectMapAuthority?(projectId:string):Promise<MapAuthorityView>
  beginMapMigration?(projectId:string):Promise<MapAuthorityView>
  projectDocumentAuthority?(projectId:string):Promise<DocumentAuthorityView>
  beginDocumentMigration?(projectId:string):Promise<DocumentAuthorityView>
  chooseDocumentVersion?(decision:DocumentDecision):Promise<void>
  moveDocument?(projectId:string,id:string,stage:string|null,expected:unknown):Promise<void>
  deleteDocument?(projectId:string,id:string,expected:unknown):Promise<void>
  chooseMapVersion?(decision:MapDecision,keepLocal?:boolean):Promise<void>
  projectNoteAuthority?(projectId:string):Promise<ContentNoteMigrationView>
  beginNoteMigration?(projectId:string):Promise<ContentNoteMigrationView>
  resolveNoteConflicts?(projectIds: readonly string[]): Promise<number | 'pending'>
  projectStructuralAuthority(projectId: string): Promise<StructuralView>
  beginStageMigration(projectId: string): Promise<StructuralView>
  decideStructure(projectId: string, decision: StructuralDecision): Promise<string>
  metadataTransportMode(): Promise<1 | 2 | 3>
  prepareMetadataTransport(): Promise<void>
  declareMetadataReaderReady(): Promise<void>
  cutoverMetadataTransport(): Promise<void>
  projectCoverPreview?(projectId:string,reference:import('@/cloud/projectCoverReference').ProjectCoverReference):Promise<string|null>
  projectCoverAuthority?(projectId:string):Promise<CoverAuthorityStatus>
  beginCoverMigration?(projectId:string):Promise<void>
  projectMetadataAuthority(projectId: string): Promise<MetadataAuthorityView>
  beginProjectMetadataMigration(projectId: string): Promise<MetadataMigrationStatus>
  adoptProjectMetadata(projectId: string, expectedHead: string, expectedLocal: ProjectMetadata): Promise<MetadataAuthorityView>
  decideProjectMetadata(projectId: string, kind: MetadataDecisionKind, selectedEventId: string | null,
    proposed: ProjectMetadata | null, expectedLocal: ProjectMetadata, expectedTips: string[]): Promise<string>
  lock(): Promise<void>
  logout(): Promise<void>
  dispose(): Promise<void>
}

let runtimeFactory: () => CloudSessionRuntime = () => new NoteSyncRuntime()
let projectLoader: () => Promise<LocalProjectSummary[]> = async () => (
  (await projectsApi.list({})).map(project => ({ id: project.id, name: project.name }))
)

/** Test-only injection; production continues to construct the single runtime directly. */
export function configureCloudSessionRuntimeFactoryForTests(factory: (() => CloudSessionRuntime) | null): void {
  runtimeFactory = factory ?? (() => new NoteSyncRuntime())
}

/** Test-only injection for the existing platform project reader. */
export function configureCloudSessionProjectLoaderForTests(loader: (() => Promise<LocalProjectSummary[]>) | null): void {
  projectLoader = loader ?? (async () => (await projectsApi.list({})).map(project => ({ id: project.id, name: project.name })))
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof AccountCryptoProvisioningConflictError) {
    return 'Запись шифрования уже существует и отличается от подготовленной. Перезапись запрещена.'
  }
  if (error instanceof AccountCryptoAlreadyProvisionedError) {
    return 'Для этого аккаунта уже настроено шифрование. Разблокируйте существующий ключ.'
  }
  if (error instanceof CloudProjectBootstrapBlockedError) return safeBootstrapReason(error.code)
  if (error instanceof ApiError && error.status === 0) return 'Не удалось связаться с сервером.'
  if (error instanceof ApiError && error.status === 401) return 'Сеанс аккаунта истёк. Войдите снова.'
  if (error instanceof StaleAuthContextError) return 'Сеанс аккаунта изменился. Войдите снова.'
  return 'Часть изменений ещё не синхронизирована.'
}

function safeBootstrapReason(code: string): string { return presentStatus('error', code).description }
function safeRegistryReason(code: string): string { return presentStatus('error', code).description }

const unverifiedProjectMessage = 'На устройстве есть похожий проект, но связь с облачной версией не подтверждена. Импорт и объединение пока недоступны.'
const initializingProjectMessage = 'Первоначальное подключение удалённого проекта выполняется на другом устройстве.'

function isAuthenticationFailure(error: unknown): boolean {
  return (error instanceof ApiError && error.status === 401) || error instanceof StaleAuthContextError
}

function needsLegalReview(error: unknown): boolean {
  return error instanceof ApiError && error.status === 451 && error.code === 'legal_acceptance_required'
}

function statusForRecord(record: CloudProjectBootstrapRecord): CloudProjectUiStatus {
  if (record.phase === 'prepared') return 'registering'
  if (record.phase === 'registered') return 'preparing_initial_notes'
  if (record.phase === 'captured') return record.mode === 'import_remote' ? 'pulling_remote_notes' : 'uploading_initial_notes'
  if (record.phase === 'completing') return 'completing_registration'
  if (record.phase === 'ready') return 'initial_sync_completed'
  if (record.phase === 'paused') return 'paused'
  return 'blocked'
}

function isSyncConflict(code: string) {
  return ['conflict', 'content_note_local_candidate', 'unresolved_note_conflict', 'game_noncommutative_conflict',
    'game_unsupported_local_mutation', 'map_conflict_requires_resolution', 'document_conflict', 'catalog_conflict',
    'structural_conflict', 'metadata_conflict', 'progress_histories_diverged', 'progress_conflict', 'map_conflict',
    'conflict_preserved', 'unresolved_structural_conflict', 'lineage_conflict', 'catalog_dependency_conflict',
    'game_legacy_local_conflict', 'genesis_conflict', 'local_device_conflict'].includes(technicalCode(code))
}

// Waiting for a reader, a parent, an ACK or a user's authentication is normal.
// Report only explicit unresolved conflicts and failed validation/storage.
function terminalBlocker(value: string) {
  const code = technicalCode(value)
  if (isSyncConflict(code)) return reportCatalog.error.includes(code) ? code : 'sync_unresolved_conflict'
  if (code === 'stage_order_membership_mismatch') return
  if (/^(invalid_|unsupported_)|(_invalid|_failed|_unsupported|_mismatch|_storage_error|_scope_collision)$/.test(code)
    || ['map_storage_unavailable', 'history_gap_or_duplicate', 'progress_base_inconsistent', 'map_note_identity_collision'].includes(code))
    return reportCatalog.error.includes(code) ? code : 'sync_unresolved_error'
}

export const useCloudSessionStore = defineStore('cloud-session', () => {
  // Runtime, key material, server bootstrap tokens and pending Recovery Key are
  // lexical-only. Pinia exposes only redacted account/project presentation data.
  let runtime: CloudSessionRuntime | null = null
  const locale = useLocaleStore()
  let pendingLogin: { username: string; canAdminister: boolean; remember: boolean; restoring: boolean } | null = null
  const legalDocuments = shallowRef<readonly LegalDocument[]>([])
  const legalStale = ref(false)
  let pending: PendingAccountCryptoProvisioning | null = null
  let syncFlight: { readonly epoch: number, readonly promise: Promise<void> } | null = null
  let projectFlight: { readonly epoch: number, readonly promise: Promise<void> } | null = null
  let unlockFlight: { readonly epoch: number, readonly promise: Promise<void> } | null = null
  let unlocked = false
  let lifecycleEpoch = 0
  const notificationSyncError = ref(false)
  const notificationReads = sharedNotificationReads()
  // Compare the exact reason. Abort errors can come from different JS realms.
  const supersededRead = new DOMException('Superseded by a read receipt', 'AbortError')
  let notificationSession = new AbortController()
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null
  let recoveringNetwork = false
  let recoveryGeneration = 0
  let pendingConflict: string | undefined
  let pendingCycleFailure: string | undefined
  let pendingPhaseFailure: string | undefined
  let networkAttempts = 0
  let notificationRetry: ReturnType<typeof setTimeout> | undefined
  let notificationRefresh: AbortController | undefined
  let pendingNotificationFailure: string | undefined
  let noteListener: Promise<() => void> | null = null
  // null marks an account-wide change (game or catalog), independent of
  // whichever project happens to be first when the write completes.
  const pendingWrites = new Set<string | null>()
  const rememberedLogin = ref(false)
  const readyNoteProjects = new Set<string>()
  let writeFlight: { readonly epoch: number; more: boolean } | null = null

  const supported = ref(false)
  const status = ref<CloudSessionStatus>('unavailable')
  const canAdminister = ref(false)
  const username = ref<string | null>(null)
  const hasProvisionedKey = ref(false)
  const errorMessage = ref<string | null>(null)
  const errorCode = ref('unknown_error')
  const blockedEventCodes = ref<readonly string[]>([])
  const restrictedGroups = ref<readonly SyncGroup[] | null>(null)
  const formatWarning = computed(() => restrictedGroups.value === null ? null
    : compatibilityWarning(locale.translate, restrictedGroups.value))
  const blockedEvents = ref<readonly string[]>([])
  const hasRemainingWork = ref(false)
  const lastCycleAt = ref<string | null>(null)
  const busy = ref(false)
  const projects = ref<CloudProjectView[]>([])
  const projectCapacity = ref<{ used: number; limit: number } | null>(null)
  const metadataTransportMode = ref<1 | 2 | 3 | null>(null)
  const catalogAuthority=ref<CatalogView|null>(null)
  const structuralAuthority = ref<Record<string, StructuralView>>({})
  const coverAuthority=ref<Record<string,CoverAuthorityStatus>>({})
  const metadataAuthority = ref<Record<string, MetadataAuthorityView>>({})
  const canRunCycle = ref(false)
  type BindingState = 'checking' | 'applying' | 'waiting' | 'initializing' | 'offline'
  const bindingProgress = ref<(CloudHistoryProgress & { state: BindingState }) | null>(null)
  const bindingPending = computed(() => bindingProgress.value !== null)
  // Only for the current automatic recovery. Never retry a rejected registration
  // on every page of another project's import or expose its token in Pinia.
  const unprovenBindings = new Map<string, { token: string, cursor: number }>()
  const projectBindingWarning = computed(() => {
    if (canRunCycle.value || !['blocked', 'retryable_error'].includes(status.value)) return null
    if (bindingPending.value) {
      if (projects.value.some(project => project.reasonCode === 'initializing')) return initializingProjectMessage
      if (bindingProgress.value?.state === 'offline') return 'Нет связи с сервером. Повторим попытку автоматически.'
      return 'Синхронизация продолжится автоматически.'
    }
    if (projects.value.some(project => project.origin === 'local' && project.mode === null
      && project.status === 'blocked' && project.reasonCode === 'missing_local_binding')) return unverifiedProjectMessage
    return null
  })
  const projectBootstrapEnabled = canEnableCloudProjectSync()
  const authenticated = computed(() => username.value !== null)

  const preferenceState = ref<'idle' | 'running' | 'error'>('idle')
  let preferenceFlight: { controller: AbortController; promise: Promise<void> } | undefined
  let preferenceTimer: ReturnType<typeof setTimeout> | undefined
  let preferencesQueued = false
  let preferenceRetries = 0
  let preferenceFailure: string | undefined

  function clearPreferenceRetry() {
    if (preferenceTimer !== undefined) clearTimeout(preferenceTimer)
    preferenceTimer = undefined
    window.removeEventListener('online', resumePreferences)
  }
  function resumePreferences(event?: Event) {
    if (preferenceState.value !== 'error') return
    if (event) preferenceRetries = 0
    clearPreferenceRetry()
    void syncPreferences()
  }
  function cancelPreferences() {
    clearPreferenceRetry()
    preferenceFlight?.controller.abort()
    preferenceFlight = undefined
    preferencesQueued = false
    preferenceRetries = 0
    preferenceFailure = undefined
    preferenceState.value = 'idle'
  }

  // Preferences can be the only synced resource on a new account. Their
  // retry must survive a successful project exchange and stop on account change.
  function syncPreferences(): Promise<void> {
    if (!unlocked || !runtime?.syncPreferences) return Promise.resolve()
    if (preferenceFlight) {
      preferencesQueued = true
      return preferenceFlight.promise
    }
    const controller = new AbortController()
    const { signal } = controller
    const active = runtime
    clearPreferenceRetry()
    preferenceState.value = 'running'
    if (preferenceFailure) diagnostics.record('settings', 'sync_phase', 'retrying', preferenceFailure,
      { target_type: 'phase_preferences', step: preferenceRetries })
    const run = async () => {
      try {
        do {
          preferencesQueued = false
          const changed = await active.syncPreferences!(signal)
          if (signal.aborted) return
          if (changed) {
            diagnostics.record('sync', 'sync_phase', 'apply_result', undefined, { target_type: 'phase_preferences', applied: 1 })
            window.dispatchEvent(new Event('worta-settings-received'))
          }
        } while (preferencesQueued && !signal.aborted)
        preferenceState.value = 'idle'
        if (preferenceFailure) diagnostics.record('settings', 'sync_phase', 'recovered', preferenceFailure, { target_type: 'phase_preferences' })
        preferenceFailure = undefined
        preferenceRetries = 0
      } catch (error) {
        if (signal.aborted) return
        if (needsLegalReview(error)) return setFailure(error)
        preferenceState.value = 'error'
        const retry = isSyncNetworkFailure(error)
        preferenceFailure = diagnostics.failure('settings', 'sync_phase', error, preferenceFailure,
          { target_type: 'phase_preferences', retry }, 'desktop_sync_phase')
        if (retry) {
          window.addEventListener('online', resumePreferences)
          if (preferenceRetries < 3) {
            preferenceRetries++
            preferenceTimer = setTimeout(resumePreferences, 300_000)
          }
        }
      } finally {
        if (preferenceFlight?.controller === controller) preferenceFlight = undefined
      }
    }
    const flight = { controller, promise: Promise.resolve() }
    preferenceFlight = flight
    flight.promise = run()
    return flight.promise
  }

  function resetVisibleSession(): void {
    restrictedGroups.value = null
    cancelPreferences()
    cancelNotifications()
    pendingConflict = undefined
    pendingCycleFailure = undefined
    pendingPhaseFailure = undefined
    pendingLogin = null
    legalDocuments.value = []
    legalStale.value = false
    unlocked = false
    bindingProgress.value = null
    unprovenBindings.clear()
    pendingWrites.clear()
    readyNoteProjects.clear()
    incompleteSync.value = false
    failedPhase.value = ''
    canAdminister.value = false
    rememberedLogin.value = false
    username.value = null
    hasProvisionedKey.value = false
    errorMessage.value = null
    blockedEvents.value = []
    blockedEventCodes.value = []
    hasRemainingWork.value = false
    lastCycleAt.value = null
    projects.value = []
    projectCapacity.value = null
    metadataTransportMode.value = null
    coverAuthority.value = {}
    metadataAuthority.value = {}
    structuralAuthority.value = {}
    progressAuthority.value = {}
    gameAuthority.value = null
    documentAuthority.value = {}
    mapAuthority.value = {}
    noteAuthority.value = {}
    catalogAuthority.value=null
    canRunCycle.value = false
  }

  function clearPending(): void {
    pending?.dispose()
    pending = null
  }

  function sessionRuntime(): CloudSessionRuntime {
    if (!desktopCloudEnabled() || runtime === null) throw new Error('Desktop cloud session is unavailable.')
    return runtime
  }

  function requireRuntime(): CloudSessionRuntime {
    if (!authenticated.value) throw new Error('Cloud account access has not been confirmed.')
    return sessionRuntime()
  }

  function current(epoch: number): boolean {
    return lifecycleEpoch === epoch
  }

  function stopRecovery(): void {
    recoveryGeneration += 1
    networkAttempts = 0
    recoveringNetwork = false
    if (typeof window !== 'undefined') window.removeEventListener('online', resumeOnline)
    if (recoveryTimer !== null) clearTimeout(recoveryTimer)
    recoveryTimer = null
  }

  function resumeOnline(): void {
    if ((recoveryTimer === null && !recoveringNetwork) || !unlocked || !authenticated.value || (!canRunCycle.value && !bindingPending.value)
      || busy.value || syncingAll.value || syncFlight) return
    stopRecovery()
    if (bindingPending.value || incompleteSync.value) void syncAll()
    else void retry(undefined, recoveryGeneration).catch(() => undefined)
  }

  function scheduleRecovery(epoch: number, generation: number, networkFailure = true, newBinding = false): void {
    if (!current(epoch) || generation !== recoveryGeneration || !unlocked || !authenticated.value
      || (!canRunCycle.value && !bindingPending.value)) return
    // A single deferred outbox entry must not delay unrelated new writes.
    recoveringNetwork = networkFailure
    if (bindingProgress.value && networkFailure) bindingProgress.value.state = 'offline'
    if (recoveryTimer !== null) return
    // Native sealed-outbox retries can be deferred for up to five minutes,
    // including across restarts. Do not report a successful recovery before
    // those durable rows become eligible for another upload.
    if (typeof window !== 'undefined') window.addEventListener('online', resumeOnline)
    // After three failed background attempts, wait for a connectivity
    // change or another write. A durable deferred upload has its own deadline.
    if (networkFailure && networkAttempts >= 3) return
    // Let the current exchange finish before starting a newly discovered import.
    // Only stalled work or a remote registration still in progress needs a backoff.
    const delay = newBinding ? 1_000 : bindingPending.value ? 30_000 : 300_000
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      if (!current(epoch) || generation !== recoveryGeneration || !unlocked || !authenticated.value
        || (!canRunCycle.value && !bindingPending.value)) return
      if (recoveringNetwork && !busy.value && !syncingAll.value && !syncFlight) {
        networkAttempts++
        diagnostics.record('sync', 'retry', 'retrying', undefined, { step: networkAttempts })
      }
      if (bindingPending.value || incompleteSync.value) {
        if (busy.value || syncingAll.value || syncFlight) scheduleRecovery(epoch, generation, recoveringNetwork)
        else void syncAll()
      } else void retry(undefined, generation).catch(() => undefined)
    }, delay)
  }

  function setFailure(error: unknown, epoch = lifecycleEpoch, signingIn = false): void {
    if (!current(epoch)) return
    if (needsLegalReview(error) && username.value !== null) {
      const account = { username: username.value, canAdminister: canAdminister.value,
        remember: rememberedLogin.value, restoring: false }
      lifecycleEpoch += 1
      stopRecovery()
      clearPending()
      resetVisibleSession()
      pendingLogin = account
      status.value = 'legal_required'
      void checkLegalAccess()
      return
    }
    errorMessage.value = safeErrorMessage(error)
    errorCode.value = technicalCode(error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown_error')
    hasRemainingWork.value = error instanceof CloudProjectBootstrapBlockedError && !!error.registry
    const loginError = signingIn ? loginErrorMessage(error) : null
    if (loginError || isAuthenticationFailure(error)) {
      lifecycleEpoch += 1
      stopRecovery()
      clearPending()
      resetVisibleSession()
      errorMessage.value = loginError
      busy.value = false
      status.value = 'logged_out'
      return
    }
    if (pendingLogin) return
    if (bindingProgress.value) {
      if (isSyncNetworkFailure(error) || (error instanceof CloudProjectBootstrapBlockedError && error.code === 'network_error'))
        bindingProgress.value.state = 'offline'
      else if (error instanceof CloudProjectBootstrapBlockedError && bindingProgress.value.state !== 'initializing')
        bindingProgress.value.state = 'waiting'
    }
    status.value = error instanceof AccountCryptoProvisioningConflictError
      || error instanceof CloudProjectBootstrapBlockedError ? 'blocked' : 'retryable_error'
  }

  function initialize(): void {
    if (currentPlatform() !== 'tauri' || !desktopCloudEnabled()) {
      supported.value = false
      status.value = 'unavailable'
      return
    }
    supported.value = true
    if (runtime === null) runtime = runtimeFactory()
    if (noteListener === null) {
      noteListener = Promise.resolve().then(() => onLocalNoteWrite(queueLocalWrite, () => queueLocalWrite(null)))
      // Login awaits registration and reports failures through the existing status.
      void noteListener.catch(() => undefined)
    }
    if (status.value === 'unavailable') {
      status.value = 'logged_out'
      if (runtime.restoreDesktop) void login('', '', false, true).catch(() => undefined)
    }
  }

  async function login(accountUsername: string, accountPassword: string, remember = false, restoring = false): Promise<void> {
    const activeRuntime = sessionRuntime()
    const epoch = ++lifecycleEpoch
    stopRecovery()
    clearPending()
    resetVisibleSession()
    status.value = 'logged_out'
    busy.value = true
    try {
      if (noteListener) await noteListener
      if (!current(epoch)) return
      const result = restoring ? await activeRuntime.restoreDesktop!()
        : remember ? await activeRuntime.login(accountUsername, accountPassword, true)
          : await activeRuntime.login(accountUsername, accountPassword)
      if (!result || !current(epoch)) return
      pendingLogin = { username: result.context.username, canAdminister: result.context.canAdminister === true,
        remember: restoring || remember, restoring }
      await checkLegalAccess()
    } catch (error) {
      setFailure(error, epoch, !restoring)
      if (current(epoch) && !authenticated.value) status.value = 'logged_out'
      throw error
    } finally {
      if (current(epoch)) busy.value = false
    }
  }

  // Keep the authenticated transport private until the server confirms the
  // current versions. In particular, a remembered session must not unlock first.
  async function checkLegalAccess(confirmations?: LegalDocumentConfirmation[]): Promise<void> {
    const account = pendingLogin
    if (!account) return
    const epoch = lifecycleEpoch
    const activeRuntime = sessionRuntime()
    const language = locale.language
    busy.value = true
    legalStale.value = false
    errorMessage.value = null
    try {
      let result: LegalDocumentStatus
      try {
        result = confirmations ? await activeRuntime.acceptLegalDocuments(language, confirmations)
          : await activeRuntime.beginLegalReview(language)
      } catch (error) {
        if (!current(epoch)) return
        if (!(error instanceof ApiError && error.code === 'legal_document_version_changed')) throw error
        result = await activeRuntime.beginLegalReview(language)
      }
      if (!current(epoch)) return
      const required = result.documents.filter(document => document.mandatory)
      const missing = new Set(result.missing_required_document_ids)
      if (!Array.isArray(result.missing_required_document_ids) || !canConfirmDocuments(result.documents)
        || required.some(document => document.accepted !== !missing.has(document.document_id))
        || missing.size !== required.filter(document => !document.accepted).length) {
        throw new Error('Invalid legal document status.')
      }
      if (missing.size) {
        legalDocuments.value = [...result.documents]
        legalStale.value = !!confirmations
        status.value = 'legal_required'
        return
      }
      legalDocuments.value = []
      const record = await activeRuntime.cryptoRecord()
      if (!current(epoch)) return
      pendingLogin = null
      canAdminister.value = account.canAdminister
      rememberedLogin.value = account.remember
      username.value = account.username
      hasProvisionedKey.value = record.provisioned
      status.value = record.provisioned ? 'key_locked' : 'provisioning'
      if (account.restoring && record.provisioned) {
        try { await unlock('', 'restore') } catch (error) {
          // A missing or replaced device key leaves the authenticated login intact.
          if (current(epoch) && status.value === 'key_locked'
            && (error === 'session_storage_unavailable' || (error instanceof Error && error.message === 'device_locked'))) {
            errorMessage.value = null
          }
        }
      }
    } catch (error) {
      if (!current(epoch)) return
      if (isAuthenticationFailure(error)) return setFailure(error, epoch)
      // Re-read the server status after an ambiguous POST. Never replay a
      // confirmation or assume that a lost response means it was recorded.
      legalDocuments.value = []
      status.value = 'legal_required'
      errorMessage.value = safeErrorMessage(error)
    } finally {
      if (current(epoch)) busy.value = false
    }
  }

  async function refreshLegalDocuments(): Promise<void> {
    if (!busy.value && status.value === 'legal_required') await checkLegalAccess()
  }

  watch(() => locale.language, refreshLegalDocuments)

  async function acceptLegalDocuments(checked: Record<string, boolean>): Promise<void> {
    if (busy.value || status.value !== 'legal_required') return
    const required = legalDocuments.value.filter(document => document.mandatory)
    if (!required.length || !required.every(document => checked[document.document_id] === true)) return
    await checkLegalAccess(required.map(confirmationFor))
  }

  async function prepareProvisioning(encryptionPassword: string): Promise<Uint8Array> {
    const activeRuntime = requireRuntime()
    if (status.value !== 'provisioning' || pending !== null) throw new Error('Encryption provisioning is not available.')
    const epoch = lifecycleEpoch
    busy.value = true
    errorMessage.value = null
    try {
      const prepared = await activeRuntime.beginCryptoProvisioning(encryptionPassword)
      if (!current(epoch)) {
        prepared.dispose()
        throw new StaleAuthContextError()
      }
      pending = prepared
      return prepared.recoveryKeyForDisplay()
    } catch (error) {
      setFailure(error, epoch)
      if (current(epoch) && !isAuthenticationFailure(error) && pending === null) status.value = 'provisioning'
      throw error
    } finally {
      if (current(epoch)) busy.value = false
    }
  }

  async function submitProvisioning(): Promise<void> {
    const activePending = pending
    if (activePending === null) throw new Error('Encryption provisioning is not available.')
    const epoch = lifecycleEpoch
    busy.value = true
    errorMessage.value = null
    try {
      activePending.confirmRecoveryKeySaved()
      await requireRuntime().submitCryptoProvisioning(activePending)
      if (!current(epoch)) return
      pending = null
      hasProvisionedKey.value = true
      status.value = 'key_locked'
    } catch (error) {
      setFailure(error, epoch)
      if (current(epoch) && !(error instanceof AccountCryptoProvisioningConflictError) && pending === activePending) status.value = 'provisioning'
      throw error
    } finally {
      if (current(epoch)) busy.value = false
    }
  }

  async function reconcileProvisioning(): Promise<boolean> {
    const activePending = pending
    if (activePending === null) return false
    const epoch = lifecycleEpoch
    busy.value = true
    errorMessage.value = null
    try {
      const record = await requireRuntime().reconcileCryptoProvisioning(activePending)
      if (!current(epoch) || record === null) return false
      pending = null
      hasProvisionedKey.value = true
      status.value = 'key_locked'
      return true
    } catch (error) {
      setFailure(error, epoch)
      throw error
    } finally {
      if (current(epoch)) busy.value = false
    }
  }

  function cancelProvisioning(): void {
    clearPending()
    errorMessage.value = null
    if (username.value !== null) status.value = hasProvisionedKey.value ? 'key_locked' : 'provisioning'
  }

  function applyCycle(result: NoteSyncProductionResult, epoch: number, recovery = false): void {
    if (!current(epoch)) return
    // A project may have appeared between the preflight and the final refresh.
    // A successful earlier exchange cannot clear the new registry blocker.
    if (!canRunCycle.value) {
      status.value = 'blocked'
      hasRemainingWork.value = true
      return
    }
    const cycle = result.transport_version === 3 ? result.cycle : undefined
    if (result.errors.some(error => ['sync_format_unsupported', 'sync_profile_changed', 'sync_group_unsupported'].includes(error.code)))
      restrictedGroups.value = []
    else if (!result.errors.length) restrictedGroups.value = cycle?.restrictedGroups ?? null
    const healthy = !!cycle && !result.errors.length && !cycle.errors.length && !cycle.noteApply?.errors.length
    const transfers = Object.values(cycle?.uploads ?? {}).some(count => count > 0)
    // A blocked item should not strand a different, productive resource.
    // Always replace the signal, including when a pass made no progress.
    const material = [cycle?.documentApply, cycle?.mapApply, cycle?.gameApply, cycle?.progressApply]
    const advancing = healthy && (result.hasRemainingWork && (!!cycle.notePagesPending || !!cycle.pulled.at(-1)?.has_more)
      || !!cycle.uploadPending && transfers || material.some(pass =>
      pass?.hasRemainingWork && pass.applied > 0 && !pass.conflicts && !pass.blocked.length))
    // Neither the button nor a background save should repeat an identical
    // exchange just because one item remains ineligible.
    const productive = healthy && result.hasRemainingWork && result.blocked.every(code => code === 'sync_group_unsupported')
      && (cycle.replay === 'completed' || transfers || cycle.pulled.some(page => page.new_events > 0 || page.has_more) || cycle.noteUploaded > 0
        || !!cycle.accountListed || !!cycle.queuedResolutions || cycle.resolutionUploaded > 0 || cycle.metadataUploaded > 0
        || cycle.ack?.status === 'advanced' || cycle.ack?.status === 'stale' || !!cycle.noteApply?.hasRemainingWork
        || [...material, cycle.structuralApply, cycle.metadataApply].some(pass => pass && (pass.applied > 0 || pass.conflicts > 0)))
    const more = advancing || (productive && (!cycle.deferredUpload || !!cycle.pulled.at(-1)?.has_more))
    if (writeFlight?.epoch === epoch) writeFlight.more = more
    if (fullSync?.epoch === epoch) {
      fullSync.more = cycle ? more : result.hasRemainingWork && !result.errors.length && !result.blocked.length
      fullSync.replay = cycle?.replay === 'pending'
    }
    // A standalone recovery has no loop of its own. An echo can release
    // another draft without a new local save, so resume the bounded drain.
    else if (recovery && more && writeFlight?.epoch !== epoch) queueLocalWrite(null)
    blockedEventCodes.value = result.blocked.map(code => technicalCode(code) === 'unknown_error' ? 'blocked' : technicalCode(code))
    blockedEvents.value = result.blocked.map(() => 'Часть изменений ещё не синхронизирована.')
    hasRemainingWork.value = result.hasRemainingWork
    lastCycleAt.value = new Date().toISOString()
    if (incompleteSync.value && !syncingAll.value && !result.blocked.length && !result.errors.length) {
      hasRemainingWork.value = true
      status.value = 'remaining_work'
      return
    }
    if (result.blocked.length > 0) status.value = 'blocked'
    else if (result.errors.length > 0) status.value = 'retryable_error'
    else if (result.hasRemainingWork) status.value = 'remaining_work'
    else status.value = 'completed'
  }

  async function refreshAfterCycle(result: NoteSyncProductionResult, epoch: number) {
    // runReadyCycle verified the registry immediately before this exchange.
    // A background edit with no changes to project membership or names does
    // not need a second registry request, quota lookup and local preflights.
    const cycle = result.transport_version === 3 ? result.cycle : undefined
    const cleanWrite = writeFlight?.epoch === epoch && !syncingAll.value && !result.hasRemainingWork
      && cycle?.ack && !result.blocked.length && !result.errors.length
      && !cycle.accountListed && !cycle.metadataApply?.listed && !cycle.structuralApply?.listed
      && !cycle.metadataUploaded && !cycle.uploads?.upload_catalog && !cycle.uploads?.upload_structure
    if (current(epoch) && !cleanWrite) await refreshProjects()
    if (current(epoch) && result.transport_version === 3) {
      if (result.cycle.accountListed && catalogAuthority.value) await inspectCatalog()
      if (result.cycle.metadataApply?.listed) {
        for (const id of Object.keys(metadataAuthority.value)) {
          if (!current(epoch)) return
          await inspectProjectMetadata(id)
        }
      }
      if (result.cycle.structuralApply?.listed) {
        for (const id of Object.keys(structuralAuthority.value)) {
          if (!current(epoch)) return
          await inspectStructure(id)
        }
      }
      if (!current(epoch)) return
      const gameChanged=(result.cycle.gameApply?.applied??0)+(result.cycle.gameApply?.conflicts??0)
      // Include deferred local mutations, which can block without an inbox
      // event. Older adapters cannot rule them out. Full sync checks owners.
      if (gameAuthority.value && (result.cycle.gameWork !== false || gameChanged || result.errors.length)) {
        if (cleanWrite) gameAuthority.value = null
        else await inspectGame()
      }
      if(gameChanged>0&&current(epoch))announceDataChange('game')
      const progressChanged=(result.cycle.progressApply?.applied??0)+(result.cycle.progressApply?.conflicts??0)
      const documentsChanged=(result.cycle.documentApply?.applied??0)+(result.cycle.documentApply?.conflicts??0)
      const mapsChanged=(result.cycle.mapApply?.applied??0)+(result.cycle.mapApply?.conflicts??0)
      // These snapshots are for explicit inspection and migration. Invalidate
      // after a verified background save instead of rebuilding every project's
      // history. A full exchange reads them before making any migration decision.
      for (const [changed, snapshots, inspect] of [
        [progressChanged, progressAuthority, inspectProgress],
        [documentsChanged, documentAuthority, inspectDocuments],
        [mapsChanged, mapAuthority, inspectMaps],
      ] as const) {
        if (!current(epoch)) return
        if (!changed) continue
        if (cleanWrite) snapshots.value = {}
        else for (const id of Object.keys(snapshots.value)) {
          if (!current(epoch)) return
          await inspect(id)
        }
      }
      if(current(epoch)&&((result.cycle.metadataApply?.applied??0)+(result.cycle.structuralApply?.applied??0)+mapsChanged+documentsChanged+progressChanged)>0)announceDataChange('projects')
    }
  }

  // Run inside the existing sync flight. Calling a public project action here
  // would wait on the very exchange that is trying to restore the bindings.
  async function restoreBindings(registry: CloudRegistryReconciliation, epoch: number): Promise<void> {
    function check() {
      if (!current(epoch) || !unlocked) throw new StaleAuthContextError()
    }
    function pendingBindings() {
      if (!projectBootstrapEnabled) return null
      if (!unprovenBindings.size) return automaticBindingWork(registry)
      // Only scheduling ignores rejected registrations, until new history
      // arrives. Never change the actual registry or the exchange gate.
      const remote = registry.remote.filter(item => {
        const rejected = unprovenBindings.get(item.project_id)
        return !rejected || rejected.token !== item.bootstrap_id || rejected.cursor !== registry.currentCursor
      })
      return automaticBindingWork({ ...registry, remote })
    }
    function blocked(code?: string) {
      if (!code && unprovenBindings.size && automaticBindingWork(registry)?.length && pendingBindings() === null) {
        code = 'local_binding_unproven'
      }
      return new CloudProjectBootstrapBlockedError(code ?? registry.reasons[0]?.split(':', 1)[0] ?? 'cloud_projects_not_connected', registry)
    }
    check()
    const work = pendingBindings()
    if (!registry.readyForNormalCycle && !work?.length) throw blocked()
    await applyRegistry(registry, epoch)
    check()
    if (registry.readyForNormalCycle) return
    if (bindingProgress.value) bindingProgress.value.state = 'checking'
    const runtime = requireRuntime()
    const report: CloudProjectBootstrapReporter = (stage, history) => {
      check()
      if (!bindingPending.value || !history) return
      bindingProgress.value = {
        ...history,
        state: stage === 'pulling_remote_notes' ? 'applying' : 'checking',
      }
    }
    // Bound a pass to its original set. Each import reconciles again, so a
    // newly paused project or changed registration is not replayed blindly.
    const queue = [...(work ?? [])]
    const scanLimit = registry.currentCursor
    const scanned = new Map<string, number>()
    for (const id of queue) {
      check()
      if (!pendingBindings()?.includes(id)) continue
      const token = registry.remote.find(remote => remote.project_id === id)?.bootstrap_id
      if (!token) continue
      const project = projects.value.find(item => item.projectId === id)
      let result: CloudProjectBootstrapProgress
      try {
        result = await diagnostics.run('projects', 'project_import', () => {
          if (!project) throw blocked('local_binding_unproven')
          if (project.origin === 'remote') return runtime.importRemoteProject(id, undefined, report)
          if (!project.name) throw blocked('local_binding_unproven')
          return runtime.recoverExistingProject(id, project.name, report)
        })
      } catch (error) {
        check()
        if (error instanceof MetadataImportContinuationError) {
          // A bounded metadata scan saved another page. Give other projects a
          // turn first. A repeated cursor or missing metadata must not spin.
          if (Number.isSafeInteger(error.cursor) && error.cursor > (scanned.get(id) ?? 0) && error.cursor < scanLimit) {
            scanned.set(id, error.cursor)
            queue.push(id)
          }
          continue
        }
        if (error === 'local_binding_unproven'
          || (error instanceof CloudProjectBootstrapBlockedError && error.code === 'local_binding_unproven')) {
          unprovenBindings.set(id, { token, cursor: registry.currentCursor })
          continue
        }
        throw error
      }
      check()
      registry = result.registry
      announceDataChange('projects')
      if (registry.readyForNormalCycle) break
      // Some transports report network errors inside a bounded cycle instead
      // of throwing. Keep the last confirmed count while waiting to reconnect.
      const failures = result.cycle?.errors
      if (failures?.length && failures.every(item => item.code === 'network_error' || item.code === 'request_timeout'))
        throw blocked('network_error')
    }
    check()
    if (!registry.readyForNormalCycle) throw blocked()
    await applyRegistry(registry, epoch)
    check()
  }

  async function runCycle(operation: () => Promise<NoteSyncProductionResult>, correlation?: string, requiredRecovery?: number): Promise<void> {
    const epoch = lifecycleEpoch
    if (syncFlight?.epoch === epoch) return syncFlight.promise
    if (fullSync?.epoch === epoch) fullSync.more = false
    let recoveryToken = recoveryGeneration
    const previousProject = projectFlight?.epoch === epoch ? projectFlight.promise : null
    startCycle(syncingAll.value)
    if (bindingProgress.value) bindingProgress.value.state = 'checking'
    status.value = 'syncing'
    errorMessage.value = null
    const promise: Promise<void> = Promise.resolve().then(async () => {
      try {
        if (previousProject) await previousProject.catch(() => undefined)
        if (!current(epoch)) return
        if (requiredRecovery !== undefined && (requiredRecovery !== recoveryGeneration
          || !unlocked || !canRunCycle.value)) {
          if (status.value === 'syncing') status.value = canRunCycle.value ? 'ready' : 'blocked'
          return
        }
        async function exchangeWithBindings() {
          if (!canRunCycle.value) {
            await restoreBindings(await requireRuntime().reconcileProjects(), epoch)
          } else {
            try {
              return await operation()
            } catch (error) {
              if (!(error instanceof CloudProjectBootstrapBlockedError && error.registry)) throw error
              await restoreBindings(error.registry, epoch)
            }
          }
          // Re-enter the normal gate once. A concurrent registry change must
          // not start a recursive chain of imports or bypass the regular checks.
          recoveryToken = recoveryGeneration
          return operation()
        }
        let conflict = pendingConflict
        const exchange = () => diagnostics.run('sync', 'sync_cycle', async correlation => {
          if (fullSync?.epoch === epoch && pendingWrites.size && canRunCycle.value) takeConnectedWrites()
          const result = await exchangeWithBindings()
          diagnostics.record('sync', 'sync_cycle', 'sync_result', correlation, { duration_ms: Date.now() - syncActivity.value.started, cycle: syncActivity.value.cycle, count: result.blocked.length, pending: result.errors.length, retry: result.hasRemainingWork }, result.blocked.length || result.errors.length ? 'warning' : 'info')
          if (result.transport_version === 3) {
            diagnostics.record('sync', 'sync_cycle', 'pull_result', correlation, { count: result.cycle.pulled.reduce((sum, page) => sum + page.new_events, 0) })
            const c = result.cycle
            const uploaded = c.uploads ? Object.values(c.uploads).reduce((sum, count) => sum + count, 0)
              : c.noteUploaded + c.resolutionUploaded + c.metadataUploaded
            diagnostics.record('sync', 'sync_cycle', 'upload_result', correlation, { count: uploaded, retry: !!c.uploadPending })
            for (const [family, count] of Object.entries(c.uploads ?? {})) {
              diagnostics.record('sync', 'sync_phase', 'upload_result', correlation, { target_type: 'v3_' + family, count })
            }
            for (const [family, apply] of [['metadata', c.metadataApply], ['structure', c.structuralApply],
              ['game', c.gameApply], ['documents', c.documentApply], ['maps', c.mapApply], ['progress', c.progressApply]] as const) {
              if (apply) diagnostics.record('sync', 'sync_cycle', 'apply_result', correlation, {
                target_type: 'v3_apply_' + family, applied: apply.applied, conflicts: apply.conflicts,
                orphans: 'orphans' in apply ? apply.orphans : 0, pending: apply.blocked.length,
              }, apply.blocked.length || apply.conflicts ? 'warning' : 'info')
            }
            if (result.cycle.ack) diagnostics.record('sync', 'sync_cycle', 'ack_result', correlation, { status: result.cycle.ack.status })
          }
          for (const blocker of result.blocked.slice(0, 8)) {
            diagnostics.record('sync', 'sync_cycle', 'blocker', correlation, { status: 'blocked', error_code: technicalCode(blocker) }, 'warning')
          }
          for (const error of result.errors.slice(0, 8)) diagnostics.record('sync', 'sync_cycle', 'failed', correlation, safeError(error), 'error')
          if (result.blocked.some(code => isSyncConflict(code))) conflict ??= correlation
          return result
        }, correlation, undefined, pass => !pass.blocked.length && !pass.errors.length && !pass.hasRemainingWork)
        let result = await exchange()
        await refreshAfterCycle(result, epoch)
        if (!current(epoch)) return
        // Resolve only after pulling the current history. This also covers
        // conflicts left by older builds and background retries after edits.
        const runtime = requireRuntime()
        let checkNotes = result.transport_version === 3 && result.cycle.noteConflictPending !== false
        let fullNotePage = false
        // Every page of decisions must be delivered and read back before
        // resolving dependent edits. Never decide on a partial or invalid inbox.
        for (let pass = 0; pass < 4 && current(epoch) && unlocked && canRunCycle.value
          && result.transport_version === 3 && !result.errors.length; pass++) {
          let sendDecisions = !!result.cycle.queuedResolutions
          const blockers = result.blocked.map(technicalCode)
          if (result.cycle.replay !== 'pending' && !result.cycle.notePagesPending && canWriteGroup(result.cycle.restrictedGroups ?? [], 'note')
            && (checkNotes || blockers.some(code => code === 'conflict' || code === 'content_note_local_candidate')) && readyNoteProjects.size && runtime.resolveNoteConflicts
            && !result.cycle.noteApply?.errors.length && result.cycle.pulled.at(-1)?.has_more === false
            && blockers.every(code => code === 'sync_group_unsupported' || code === 'conflict' || code === 'content_note_local_candidate'
              || code === 'game_noncommutative_conflict' || code === 'game_unsupported_local_mutation')) {
            const resolved = await diagnostics.run('sync', 'conflict_resolution', async id => {
              const count = await runtime.resolveNoteConflicts!([...readyNoteProjects])
              if (typeof count === 'number' && count) diagnostics.record('sync', 'conflict_resolution', 'apply_result', id,
                { target_type: 'phase_notes', count })
              return count
            }, conflict ?? correlation, undefined, count => count !== 'pending' && count === 0)
            if (!current(epoch)) return
            // One unmergeable note must not strand already queued decisions
            // for other owners, or make an incomplete exchange look successful.
            if (resolved === 'pending') {
              result = { ...result, blocked: [...new Set([...result.blocked, 'conflict'])], hasRemainingWork: true,
                cycle: { ...result.cycle, hasRemainingWork: true } }
            }
            fullNotePage = typeof resolved === 'number' && resolved >= 8
            checkNotes = fullNotePage || resolved === 'pending'
            if (typeof resolved === 'number' && resolved) {
              announceDataChange('projects')
              sendDecisions = true
            }
          }
          if (!sendDecisions || !current(epoch) || !unlocked) break
          conflict = diagnostics.record('sync', 'conflict_resolution', 'retrying', conflict ?? correlation,
            { step: pass + 1 })
          result = await exchange()
          await refreshAfterCycle(result, epoch)
          if (result.transport_version === 3 && result.cycle.noteConflictPending !== undefined)
            checkNotes = result.cycle.noteConflictPending
        }
        if (fullNotePage && checkNotes && result.transport_version === 3)
          result = { ...result, hasRemainingWork: true, cycle: { ...result.cycle, hasRemainingWork: true } }
        // Optional view state is independent of the content transaction and ACK.
        if (result.transport_version === 3 && !result.errors.length && !result.hasRemainingWork
          && current(epoch) && unlocked && readyNoteProjects.size && runtime.syncWorkPositions) {
          await runtime.syncWorkPositions(readyNoteProjects, AbortSignal.timeout(6000)).catch(error => {
            if (current(epoch) && unlocked) diagnostics.failure('sync', 'sync_phase', error, correlation, {}, 'desktop_sync_phase')
          })
        }
        if (!current(epoch) || !unlocked) return
        applyCycle(result, epoch, requiredRecovery === recoveryGeneration)
        pendingConflict = conflict
        const unresolved = result.blocked.find(isSyncConflict)
        if (unresolved) {
          pendingConflict = diagnostics.failure('sync', 'conflict_resolution',
            terminalBlocker(unresolved),
            conflict ?? correlation, { conflicts: result.blocked.length }, 'desktop_sync_cycle')
        } else if (status.value === 'completed' && pendingConflict) {
          diagnostics.record('sync', 'conflict_resolution', 'recovered', pendingConflict)
          pendingConflict = undefined
        }
        const invalid = result.blocked.find(code => !isSyncConflict(code) && terminalBlocker(code))
        if (invalid) {
          pendingCycleFailure = diagnostics.failure('sync', 'sync_cycle', terminalBlocker(invalid),
            pendingCycleFailure ?? correlation, { pending: result.blocked.length }, 'desktop_sync_cycle')
        } else if (pendingCycleFailure && status.value === 'completed') {
          diagnostics.record('sync', 'sync_cycle', 'recovered', pendingCycleFailure)
          pendingCycleFailure = undefined
        }
        if (status.value === 'completed' && networkAttempts) diagnostics.record('sync', 'retry', 'recovered', correlation)
        if (current(epoch) && recoveryToken === recoveryGeneration) {
          if (result.blocked.length === 0 && result.errors.length > 0
            && result.errors.every(error => error.code === 'network_error' || error.code === 'request_timeout')) {
            errorMessage.value = 'Нет связи с сервером. Повторим попытку автоматически.'
            scheduleRecovery(epoch, recoveryToken)
          } else if (result.transport_version === 3 && result.cycle.deferredUpload) {
            // Reconnection can precede a durable note's retry deadline.
            // Keep a fallback wake-up even if all other writes succeeded.
            scheduleRecovery(epoch, recoveryToken, false)
          } else {
            stopRecovery()
          }
        }
      } catch (error) {
        if (current(epoch) && error instanceof CloudProjectBootstrapBlockedError && error.registry) {
          canRunCycle.value = false
          stopRecovery()
          try {
            await applyRegistry(error.registry, epoch, error.code !== 'local_binding_unproven')
          } catch (refreshError) {
            setFailure(refreshError, epoch)
            throw refreshError
          }
        }
        if (current(epoch) && bindingPending.value && !isSyncNetworkFailure(error)
          && !(error instanceof CloudProjectBootstrapBlockedError && error.registry)) {
          bindingProgress.value = null
          unprovenBindings.clear()
          stopRecovery()
        }
        setFailure(error, epoch)
        if (current(epoch) && recoveryToken === recoveryGeneration) {
          if (isSyncNetworkFailure(error)) scheduleRecovery(epoch, recoveryToken)
          else stopRecovery()
        }
        throw error
      } finally {
        if (syncFlight?.promise === promise) { syncFlight = null; reportStage('') }
      }
    })
    syncFlight = { epoch, promise }
    return promise
  }

  function unlock(encryptionPassword: string, trust?: 'save' | 'restore'): Promise<void> {
    if (!authenticated.value || !hasProvisionedKey.value) return Promise.reject(new Error('Cloud key is unavailable.'))
    const epoch = lifecycleEpoch
    if (unlockFlight?.epoch === epoch) return unlockFlight.promise
    if (unlocked) return Promise.resolve()
    busy.value = true
    errorMessage.value = null
    const promise: Promise<void> = (async () => { try {
      const result = await diagnostics.run('encryption', 'unlock', () => trust && rememberedLogin.value
        ? requireRuntime().unlock(encryptionPassword, trust) : requireRuntime().unlock(encryptionPassword))
      if (!current(epoch)) return
      await applyRegistry(result.registry, epoch)
      if (!current(epoch)) return
      unlocked = true
      status.value = result.registry.readyForNormalCycle ? 'ready' : 'blocked'
      if (bindingPending.value && !automaticBindingWork(result.registry)?.length) {
        scheduleRecovery(epoch, recoveryGeneration, false)
        void syncPreferences()
      } else if (bindingPending.value || (result.registry.readyForNormalCycle && result.registry.local.some(project => project.phase === 'ready'))) {
        // Release the unlock form before starting the same exchange as the Sync button.
        busy.value = false
        void syncAll()
      } else void syncPreferences()
    } catch (error) {
      setFailure(error, epoch)
      if (current(epoch) && authenticated.value && hasProvisionedKey.value) {
        status.value = 'key_locked'
        if (errorCode.value === 'decrypt_failed') {
          errorMessage.value = 'Не удалось разблокировать ключ. Проверьте пароль шифрования.'
        }
      }
      throw error
    } })().finally(() => {
      if (unlockFlight?.promise === promise) unlockFlight = null
      if (current(epoch)) busy.value = false
    })
    unlockFlight = { epoch, promise }
    return promise
  }

  async function applyRegistry(registry: CloudRegistryReconciliation, epoch: number, allowRecovery = true): Promise<void> {
    const [localProjects, capacity] = await Promise.all([
      projectLoader(), requireRuntime().projectCapacity?.().catch(() => null),
    ])
    if (!current(epoch)) return
    projectCapacity.value = capacity && Number.isSafeInteger(capacity.limit) && capacity.limit >= 0
      && capacity.used === registry.remote.length ? capacity : null
    const localById = new Map(localProjects.map(project => [project.id, project]))
    const recordById = new Map(registry.local.map(record => [record.project_id, record]))
    const remoteById = new Map(registry.remote.map(project => [project.project_id, project]))
    const next: CloudProjectView[] = []

    for (const project of localProjects) {
      const record = recordById.get(project.id)
      const remote = remoteById.get(project.id)
      if (record) {
        next.push({
          projectId: project.id, name: project.name, origin: 'local',
          status: statusForRecord(record), connectionAvailable: false,
          mode: record.mode, reasonCode: record.blocked_reason ? technicalCode(record.blocked_reason) : undefined, reason: record.blocked_reason === null ? null : safeBootstrapReason(record.blocked_reason),
        })
        continue
      }
      if (remote) {
        next.push({
          projectId: project.id, name: project.name, origin: 'local', status: 'blocked',
          connectionAvailable: false, mode: null,
          reasonCode: registry.reasons.includes(`missing_local_binding:${project.id}`) ? 'missing_local_binding' : undefined,
          reason: unverifiedProjectMessage,
        })
        continue
      }
      let issues: Array<{ note_id: string, code: string }> = []
      try {
        issues = await requireRuntime().preflightLocalProject(project.id)
      } catch (error) {
        if (isAuthenticationFailure(error)) throw error
        issues = [{ note_id: '', code: 'invalid_note_payload' }]
      }
      if (!current(epoch)) return
      next.push({
        projectId: project.id, name: project.name, origin: 'local',
        status: issues.length ? 'unsupported' : 'local_only',
        connectionAvailable: issues.length === 0, mode: null,
        reasonCode: issues.length ? technicalCode(issues[0]!.code) : undefined,
        reason: issues.length ? safeBootstrapReason(issues[0]!.code) : null,
      })
    }

    for (const remote of registry.remote) {
      if (recordById.has(remote.project_id) || localById.has(remote.project_id)) continue
      const importAvailable = remote.state === 'active' && !!remote.bootstrap_id && !!remote.origin_device_id
      next.push({
        projectId: remote.project_id, name: null, origin: 'remote',
        status: importAvailable ? 'import_available' : 'blocked',
        connectionAvailable: importAvailable, mode: 'import_remote',
        reasonCode: importAvailable ? 'missing_local_binding' : remote.state === 'initializing' ? 'initializing' : 'legacy',
        reason: importAvailable ? null : remote.state === 'initializing' ? initializingProjectMessage
          : 'Удалённый проект имеет устаревшее или неизвестное состояние. Безопасный импорт недоступен.',
      })
    }

    // Completing a pending connection must wait for the missing imports.
    projects.value = next.sort((left, right) => Number(right.status === 'import_available') - Number(left.status === 'import_available')
      || (left.name ?? left.projectId).localeCompare(right.name ?? right.projectId))
    readyNoteProjects.clear()
    for (const record of registry.local) if (record.phase === 'ready') readyNoteProjects.add(record.project_id)
    blockedEvents.value = [...new Set(registry.reasons.map(safeRegistryReason))]
    blockedEventCodes.value = [...new Set(registry.reasons.map(technicalCode))]
    const work = allowRecovery && projectBootstrapEnabled ? automaticBindingWork(registry) : null
    const newBinding = canRunCycle.value && !!work?.length
    canRunCycle.value = registry.readyForNormalCycle
    if (!canRunCycle.value || bindingPending.value) stopRecovery()
    bindingProgress.value = work === null ? null : {
      state: next.some(project => project.reasonCode === 'initializing') ? 'initializing' : 'waiting',
      confirmed: bindingProgress.value?.confirmed ?? null,
      total: registry.currentCursor,
    }
    if (!bindingPending.value) unprovenBindings.clear()
    if (!canRunCycle.value) {
      if (bindingPending.value) scheduleRecovery(epoch, recoveryGeneration, false, newBinding)
      if (unlocked && status.value !== 'syncing') status.value = 'blocked'
    }
    hasRemainingWork.value = !registry.readyForNormalCycle
  }

  const registryRequests = ref(0)
  async function refreshProjects(): Promise<void> {
    const epoch = lifecycleEpoch
    registryRequests.value++
    try {
      const registry = await requireRuntime().reconcileProjects()
      if (!current(epoch)) return
      await applyRegistry(registry, epoch)
    } catch (error) {
      setFailure(error, epoch)
      throw error
    } finally {
      registryRequests.value--
    }
  }

  async function prepareProjectConnection(projectId: string): Promise<boolean> {
    if (!projectBootstrapEnabled) return false
    const epoch = lifecycleEpoch
    errorMessage.value = null
    const issues = await requireRuntime().preflightLocalProject(projectId)
    if (!current(epoch)) return false
    if (issues.length) {
      const reason = safeBootstrapReason(issues[0]!.code)
      projects.value = projects.value.map(project => project.projectId === projectId
        ? { ...project, status: 'unsupported', connectionAvailable: false, reason }
        : project)
      return false
    }
    return true
  }

  function setProjectStage(projectId: string, stage: CloudProjectBootstrapStage, epoch: number): void {
    if (!current(epoch)) return
    projects.value = projects.value.map(project => project.projectId === projectId
      ? { ...project, status: stage, connectionAvailable: false, reason: null }
      : project)
  }

  async function runProjectOperation(
    projectId: string,
    operation: (report: CloudProjectBootstrapReporter) => Promise<CloudProjectBootstrapProgress>,
  ): Promise<void> {
    const epoch = lifecycleEpoch
    if (projectFlight?.epoch === epoch) return projectFlight.promise
    const previousSync = syncFlight?.epoch === epoch ? syncFlight.promise : null
    busy.value = true
    errorMessage.value = null
    const report: CloudProjectBootstrapReporter = stage => setProjectStage(projectId, stage, epoch)
    const promise: Promise<void> = Promise.resolve().then(async () => {
      try {
        if (previousSync) await previousSync.catch(() => undefined)
        if (!current(epoch)) return
        const result = await operation(report)
        if (!current(epoch)) return
        await applyRegistry(result.registry, epoch)
        if (!current(epoch)) return
        if (result.cycle) applyCycle(result.cycle, epoch)
        if (result.hasRemainingWork && !['ready', 'paused', 'blocked'].includes(result.project.phase)) {
          setProjectStage(projectId, 'remaining_work', epoch)
        }
      } catch (error) {
        if (error instanceof MetadataImportContinuationError) {
          if (current(epoch)) projects.value = projects.value.map(project => {
            if (project.projectId !== projectId) return project
            const remote = project.origin === 'remote'
            return { ...project, status: remote ? 'import_available' : 'remaining_work', connectionAvailable: remote, reason: null }
          })
          throw error
        }
        setFailure(error, epoch)
        if (current(epoch)) {
          projects.value = projects.value.map(project => project.projectId === projectId
            ? { ...project, status: 'blocked', connectionAvailable: false, reason: safeErrorMessage(error) }
            : project)
        }
        throw error
      } finally {
        if (projectFlight?.promise === promise) projectFlight = null
        if (current(epoch)) busy.value = false
      }
    })
    projectFlight = { epoch, promise }
    return promise
  }

  async function bootstrapProject(projectId: string): Promise<void> {
    if (!projectBootstrapEnabled) throw new CloudProjectBootstrapBlockedError('project_bootstrap_disabled')
    await diagnostics.run('projects', 'project_connect', () => runProjectOperation(projectId, report => requireRuntime().bootstrapLocalProject(projectId, report)))
  }

  async function importProject(projectId: string, displayName: string): Promise<void> {
    if (!projectBootstrapEnabled) throw new CloudProjectBootstrapBlockedError('project_bootstrap_disabled')
    const epoch = lifecycleEpoch
    const wasBlocked = !canRunCycle.value
    await diagnostics.run('projects', 'project_import', correlation => runProjectOperation(projectId, async report => {
      // A continuation is a committed page, not permission to start another
      // project. Only resume this exact import while its cursor advances.
      let cursor = 0
      for (let pass = 0; ; pass++) {
        if (!current(epoch) || !unlocked) throw new StaleAuthContextError()
        try {
          const result = await requireRuntime().importRemoteProject(projectId, displayName.trim(), report)
          if (cursor && current(epoch) && !result.hasRemainingWork && result.project.phase === 'ready')
            diagnostics.record('projects', 'project_import', 'recovered', correlation)
          return result
        } catch (error) {
          if (!(error instanceof MetadataImportContinuationError) || !current(epoch)
            || !Number.isSafeInteger(error.cursor) || error.cursor <= cursor || pass >= 31) throw error
          cursor = error.cursor
          diagnostics.record('projects', 'project_import', 'retrying', correlation, { step: pass + 1 })
        }
      }
    }))
    if (!current(epoch)) return
    announceDataChange('projects')
    // The last confirmed import unblocks all connected projects, including
    // durable local edits made while the account could not exchange events.
    if (wasBlocked && canRunCycle.value && readyNoteProjects.has(projectId)) await syncAll()
  }

  async function resumeProject(projectId: string): Promise<void> {
    const project = projects.value.find(item => item.projectId === projectId)
    if (!project) throw new Error('Cloud project is unavailable.')
    if (project.status === 'paused') {
      return changeProjectPause(projectId, false)
    }
    if (project.mode === 'import_remote') {
      if (!project.name) throw new Error('Imported project name is unavailable.')
      return importProject(projectId, project.name)
    }
    const epoch = lifecycleEpoch
    await bootstrapProject(projectId)
    if (current(epoch) && canRunCycle.value && readyNoteProjects.has(projectId)) await syncAll()
  }

  async function changeProjectPause(projectId: string, paused: boolean): Promise<void> {
    const epoch = lifecycleEpoch
    registryRequests.value++
    if (paused) {
      readyNoteProjects.delete(projectId)
      if (!readyNoteProjects.size) stopRecovery()
    }
    try {
      const registry = await requireRuntime().setProjectPaused(projectId, paused)
      if (current(epoch)) await applyRegistry(registry, epoch)
    } catch (error) {
      // The local change may have committed before reconciliation failed.
      if (current(epoch)) {
        canRunCycle.value = false
        setFailure(error, epoch)
      }
      throw error
    } finally {
      registryRequests.value--
    }
  }

  function pauseProject(projectId: string): Promise<void> {
    return changeProjectPause(projectId, true)
  }

  async function retry(correlation?: string, requiredRecovery?: number): Promise<void> {
    if (!syncingAll.value && !preferenceFlight && !writeFlight) void syncPreferences()
    if (!hasProvisionedKey.value) throw new Error('Encryption provisioning is required before sync.')
    if (!unlocked || !authenticated.value) throw new Error('Cloud session must be unlocked before sync.')
    await diagnostics.run('sync', 'retry', id => runCycle(() => requireRuntime().retry(), id, requiredRecovery),
      correlation, undefined, () => status.value === 'completed')
  }

  function takeConnectedWrites(): boolean {
    const connected = [...pendingWrites].some(id => id === null ? canRunCycle.value : readyNoteProjects.has(id))
    pendingWrites.clear()
    return connected
  }

  function queueLocalWrite(projectId: string | null): void {
    if (!unlocked || !authenticated.value) return
    // An idle recovery will scan the durable outbox. A manual exchange can
    // cancel that timer after it has already scanned, so retain newer signals.
    if (recoveryTimer !== null && recoveringNetwork && syncFlight?.epoch !== lifecycleEpoch && !syncingAll.value) return
    pendingWrites.add(projectId)
    void flushLocalWrites()
  }

  async function flushLocalWrites(): Promise<void> {
    const epoch = lifecycleEpoch
    if (!pendingWrites.size || writeFlight?.epoch === epoch || busy.value || syncingAll.value) return
    const flight = { epoch, more: false }
    writeFlight = flight
    try {
      // Combine same-turn saves without delaying the first upload.
      await Promise.resolve()
      let extraPasses = 0
      while (current(epoch) && unlocked && authenticated.value && !busy.value && !syncingAll.value) {
        // A write may have arrived after the current outbox scan. Consume
        // its signal only when a fresh exchange can actually start.
        if (syncFlight?.epoch === epoch) {
          await syncFlight.promise.catch(() => undefined)
          continue
        }
        if (recoveryTimer !== null && recoveringNetwork) {
          pendingWrites.clear()
          return
        }
        if (!canRunCycle.value) return
        if (takeConnectedWrites()) {
          diagnostics.record('sync', 'sync_phase', 'requested', undefined,
            { target_type: 'v3_scan_outbox', retry: false })
          extraPasses = 0
        }
        else if (!flight.more || ++extraPasses > 13) return
        flight.more = false
        try { await retry() } catch { /* runCycle exposes the safe error state */ }
      }
    } finally {
      if (writeFlight === flight) writeFlight = null
    }
  }

  async function inspectCatalog():Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.catalogAuthority)throw new Error('catalog_runtime_unavailable');const view=await runtime.catalogAuthority();if(current(epoch))catalogAuthority.value=view}
  async function beginCatalog():Promise<void>{await diagnostics.run('migrations','catalog_migration',async correlation=>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.beginCatalogMigration)throw new Error('catalog_runtime_unavailable');await runtime.beginCatalogMigration();if(!current(epoch))return;await retry(correlation);if(!current(epoch))return;await inspectCatalog();announceDataChange('projects')})}
  async function decideCatalog(decision:CatalogDecision):Promise<void>{await diagnostics.run('projects','conflict_resolution',async correlation=>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.decideCatalog)throw new Error('catalog_runtime_unavailable');await runtime.decideCatalog(decision);if(!current(epoch))return;await retry(correlation);if(!current(epoch))return;await inspectCatalog();announceDataChange('projects')})}

  const progressAuthority=ref<Record<string,ProgressAuthorityView>>({})
  const canLoadWorkPosition = (projectId: string) => unlocked && readyNoteProjects.has(projectId)
  const loadWorkPosition: WorkPositions['load'] = async (id, signal) => {
    const epoch = lifecycleEpoch
    if (!unlocked || !runtime?.loadWorkPosition) return null
    const position = await runtime.loadWorkPosition(id, signal)
    return current(epoch) && unlocked ? position : null
  }
  async function storageUsage(signal: AbortSignal) {
    const epoch = lifecycleEpoch
    const runtime = requireRuntime()
    if (!unlocked || !runtime.storageUsage) throw new StaleAuthContextError()
    const usage = await runtime.storageUsage(signal)
    if (!current(epoch) || !unlocked) throw new StaleAuthContextError()
    return usage
  }

  function cancelNotifications() {
    clearTimeout(notificationRetry)
    notificationRetry = undefined
    pendingNotificationFailure = undefined
    notificationSession.abort()
    notificationSession = new AbortController()
    notificationRefresh = undefined
    notificationReads.cancel()
    notificationSyncError.value = false
  }

  // The sync dialog waits at most ten seconds. Once local setup has finished,
  // keep the same read-only replay alive behind it. Each HTTP call is bounded
  // separately and even a stalled replay has an overall deadline.
  async function refreshNotifications(epoch: number, correlation: string,
    report: ReturnType<typeof reporterAtStart>, attempt = 0) {
    if (notificationRefresh || !current(epoch) || !unlocked) return
    clearTimeout(notificationRetry)
    notificationRetry = undefined
    const controller = new AbortController()
    notificationRefresh = controller
    const session = notificationSession.signal
    const signal = AbortSignal.any([controller.signal, session])
    const target_type = phaseCode('Уведомления')
    if (attempt) diagnostics.record('sync', 'sync_phase', 'retrying', correlation, { target_type, step: attempt })
    const began = Date.now()
    let step = 1
    const notifications = useNotificationsStore()
    const read = desktopNotifications((signal, mark) => {
      step = 2
      return notificationHistory(signal, mark)
    }, () => notifications.gameHistory)
    const timeout = () => controller.abort(new ApiError(0, 'request_timeout', ''))
    const deadline = setTimeout(timeout, 120_000)
    let foregroundTimer: ReturnType<typeof setTimeout>
    const foreground = new Promise<void>(resolve => {
      foregroundTimer = setTimeout(() => {
        if (step === 2 && notificationReads.isReplaying()) resolve()
        else timeout()
      }, 10_000)
    })
    const task = untilAborted(signal, read(signal, [], true)).then(history => {
      if (signal.aborted || !current(epoch) || !unlocked) return
      notifications.setGameHistory(history)
      confirmNotifications()
    }).catch(error => {
      if (session.aborted || !current(epoch) || !unlocked || error === supersededRead) return
      if (isAuthenticationFailure(error) || needsLegalReview(error)) {
        setFailure(error, epoch)
        return
      }
      notificationSyncError.value = true
      pendingNotificationFailure ??= correlation
      const moved = error instanceof ApiError && error.status === 409 && error.code === 'recovery_snapshot_changed'
      const retry = attempt < 2 && (moved || isSyncNetworkFailure(error) ||
        error instanceof ApiError && (error.status >= 500 || error.status === 429))
      diagnostics.record('sync', 'sync_phase', 'failed', correlation, {
        target_type, step: attempt || step, duration_ms: Date.now() - began,
        retry, ...safeError(error),
        ...(error instanceof ApiError && { http_status: error.status }),
        ...(error instanceof ApiError && error.status >= 500 && { error_code: 'http_5xx' }),
        ...(moved && { error_code: 'server_changed' }),
      }, 'warning')
      if (!retry) {
        report('desktop_sync_phase', 'sync', 'sync_phase', error)
        return
      }
      // Never replay a receipt or a project exchange. A new read starts from
      // a fresh verified snapshot if the account changed between pages.
      notificationRetry = setTimeout(() => {
        if (!session.aborted && notificationSyncError.value)
          void refreshNotifications(epoch, correlation, report, attempt + 1)
      }, (attempt + 1) * 150_000)
    }).finally(() => {
      clearTimeout(deadline)
      clearTimeout(foregroundTimer)
      if (notificationRefresh === controller) notificationRefresh = undefined
    })
    await Promise.race([task, foreground])
  }

  function confirmNotifications() {
    if (notificationSyncError.value) diagnostics.record('sync', 'sync_phase', 'recovered', pendingNotificationFailure,
      { target_type: phaseCode('Уведомления') })
    pendingNotificationFailure = undefined
    clearTimeout(notificationRetry)
    notificationRetry = undefined
    notificationSyncError.value = false
  }

  function supersedeNotificationReads() {
    notificationRefresh?.abort(supersededRead)
    notificationReads.cancel(supersededRead)
  }

  async function notificationHistory(signal: AbortSignal, mark: string[]) {
    const runtime = requireRuntime()
    const epoch = lifecycleEpoch
    if (!unlocked || !runtime.notificationHistory) throw new StaleAuthContextError()
    const active = AbortSignal.any([signal, notificationSession.signal])
    active.throwIfAborted()
    if (mark.length) supersedeNotificationReads()
    try {
      const history = mark.length
        ? await untilAborted(active, runtime.notificationHistory(active, mark))
        : await notificationReads.read(active, (shared, onReplay) => runtime.notificationHistory!(shared, [], onReplay))
      active.throwIfAborted()
      if (!current(epoch) || !unlocked) throw new StaleAuthContextError()
      // A retry may have started while the receipt was in flight. Its
      // earlier unread snapshot must not overwrite the confirmed receipt.
      if (mark.length) supersedeNotificationReads()
      if (mark.length || !notificationRefresh) confirmNotifications()
      return history
    } catch (error) {
      if (current(epoch) && unlocked && !active.aborted && error !== supersededRead) {
        // The notification center can also discover expired credentials
        // outside a sync. Account and legal gates still apply in both paths.
        if (error instanceof AuthenticationRequiredError) setFailure(new StaleAuthContextError(), epoch)
        else if (isAuthenticationFailure(error) || needsLegalReview(error)) setFailure(error, epoch)
        else notificationSyncError.value = true
      }
      throw error
    }
  }
  const gameAuthority=ref<GameAuthorityView|null>(null)
  async function inspectGame():Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.gameAuthority)throw new Error('game_codec_not_activated');const view=await runtime.gameAuthority();if(current(epoch))gameAuthority.value=view}
  async function beginGame():Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.beginGameMigration)throw new Error('game_codec_not_activated');await runtime.beginGameMigration();if(!current(epoch))return;await retry();if(current(epoch))await inspectGame()}
  async function chooseGameHistory(decision:GameDecision):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.chooseGameHistory)throw new Error('game_codec_not_activated');await runtime.chooseGameHistory(decision);if(!current(epoch))return;await retry();if(current(epoch))await inspectGame()}
  async function compensateGameReward(decision:GameCompensation):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.compensateGameReward)throw new Error('game_codec_not_activated');await runtime.compensateGameReward(decision);if(!current(epoch))return;await retry();if(current(epoch))await inspectGame()}
  async function rebuildGameProjection(ownerKey:string):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.rebuildGameProjection)throw new Error('game_codec_not_activated');await runtime.rebuildGameProjection(ownerKey);if(current(epoch))await inspectGame()}
  async function inspectProgress(projectId:string):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.projectProgressAuthority)throw new Error('progress_runtime_unavailable');const view=await runtime.projectProgressAuthority(projectId);if(current(epoch))progressAuthority.value={...progressAuthority.value,[projectId]:view}}
  async function beginProgress(projectId:string):Promise<void>{await diagnostics.run('migrations','progress_migration',async correlation=>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.beginProgressMigration)throw new Error('progress_runtime_unavailable');await runtime.beginProgressMigration(projectId);if(!current(epoch))return;await retry(correlation);if(current(epoch))await inspectProgress(projectId)})}
  async function chooseProgressHistory(decision:ProgressDecision):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.chooseProgressHistory)throw new Error('progress_runtime_unavailable');await runtime.chooseProgressHistory(decision);if(!current(epoch))return;await retry();if(!current(epoch))return;await inspectProgress(decision.project_id);if(current(epoch))announceDataChange('projects')}
  async function removeSyncedProgress(projectId:string,stageId:string|null,entryId:string,expectedHeads:string[]):Promise<void>{
    const epoch=lifecycleEpoch, runtime=requireRuntime()
    if(!runtime.projectProgressAuthority||!runtime.chooseProgressHistory)throw new Error('progress_runtime_unavailable')
    const before=await runtime.projectProgressAuthority(projectId)
    if(!current(epoch))throw new Error('progress_publication_pending')
    const owner=before.owners.find(value=>value.stage_id===stageId)
    if(!owner||owner.state!=='active'||owner.blocker||owner.tips.length!==1||expectedHeads.length!==1||owner.tips[0]!==expectedHeads[0])throw new Error('progress_expected_head_stale')
    const version=owner.versions.find(value=>value.event_id===owner.tips[0])
    const position=version?.chain.entries.findIndex(value=>value.entry_id===entryId)??-1
    if(!version||position<0)throw new Error('progress_expected_head_stale')
    const eventId=await runtime.chooseProgressHistory({project_id:projectId,stage_id:stageId,expected_tips:[...owner.tips],expected_local:owner.local,selected_event_id:version.event_id,operation:'tombstone',target_entry_id:entryId,rebased_from:version.chain.entries.slice(position+1).map(value=>value.entry_id),corrected_delta:null})
    if(!current(epoch))throw new Error('progress_publication_pending')
    await retry()
    if(!current(epoch))throw new Error('progress_publication_pending')
    const after=await runtime.projectProgressAuthority(projectId)
    if(!current(epoch))throw new Error('progress_publication_pending')
    progressAuthority.value={...progressAuthority.value,[projectId]:after}
    const confirmed=after.owners.find(value=>value.stage_id===stageId)
    if(!confirmed||confirmed.state!=='active'||confirmed.tips.length!==1||confirmed.tips[0]!==eventId||!confirmed.versions.some(value=>value.event_id===eventId&&!value.chain.entries.some(entry=>entry.entry_id===entryId)))throw new Error('progress_publication_pending')
    announceDataChange('projects')
  }
  const documentAuthority=ref<Record<string,DocumentAuthorityView>>({})
  async function inspectDocuments(projectId:string):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.projectDocumentAuthority)throw new Error('document_runtime_unavailable');const view=await runtime.projectDocumentAuthority(projectId);if(current(epoch))documentAuthority.value={...documentAuthority.value,[projectId]:view}}
  async function beginDocuments(projectId:string):Promise<void>{await diagnostics.run('migrations','document_migration',async correlation=>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.beginDocumentMigration)throw new Error('document_runtime_unavailable');await runtime.beginDocumentMigration(projectId);if(!current(epoch))return;await retry(correlation);if(current(epoch))await inspectDocuments(projectId)})}
  async function chooseDocumentVersion(decision:DocumentDecision):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.chooseDocumentVersion)throw new Error('document_runtime_unavailable');await runtime.chooseDocumentVersion(decision);if(!current(epoch))return;await retry();if(!current(epoch))return;await inspectDocuments(decision.project_id);if(current(epoch))announceDataChange('projects')}
  async function moveDocument(projectId:string,id:string,stage:string|null,expected:unknown):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.moveDocument)throw new Error('document_runtime_unavailable');await runtime.moveDocument(projectId,id,stage,expected);if(!current(epoch))return;await retry();if(!current(epoch))return;await inspectDocuments(projectId);if(current(epoch))announceDataChange('projects')}
  async function deleteDocument(projectId:string,id:string,expected:unknown):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.deleteDocument)throw new Error('document_runtime_unavailable');await runtime.deleteDocument(projectId,id,expected);if(!current(epoch))return;await retry();if(!current(epoch))return;await inspectDocuments(projectId);if(current(epoch))announceDataChange('projects')}
  const mapAuthority=ref<Record<string,MapAuthorityView>>({})
  async function inspectMaps(projectId:string):Promise<void>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.projectMapAuthority)throw new Error('map_runtime_unavailable');const view=await runtime.projectMapAuthority(projectId);if(current(epoch))mapAuthority.value={...mapAuthority.value,[projectId]:view}}
  async function beginMaps(projectId:string):Promise<void>{await diagnostics.run('migrations','map_migration',async correlation=>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.beginMapMigration)throw new Error('map_runtime_unavailable');await runtime.beginMapMigration(projectId);if(!current(epoch))return;await retry(correlation);if(current(epoch))await inspectMaps(projectId)})}
  async function chooseMapVersion(decision:MapDecision,keepLocal?:boolean):Promise<void>{await diagnostics.run('sync','map_resolution',async()=>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.chooseMapVersion)throw new Error('map_runtime_unavailable');await runtime.chooseMapVersion(decision,keepLocal);if(!current(epoch))return;await retry();if(!current(epoch))return;await inspectMaps(decision.project_id);if(current(epoch))announceDataChange('projects')})}
  const noteAuthority=ref<Record<string,ContentNoteMigrationView>>({})
  async function inspectNotes(projectId: string): Promise<void> {
    const epoch = lifecycleEpoch
    const runtime = requireRuntime()
    if (!runtime.projectNoteAuthority) throw new Error('content_note_runtime_unavailable')
    const view = await runtime.projectNoteAuthority(projectId)
    if (current(epoch)) noteAuthority.value = { ...noteAuthority.value, [projectId]: view }
  }
  async function beginNotes(projectId:string):Promise<void>{await diagnostics.run('migrations','note_migration',async correlation=>{const epoch=lifecycleEpoch;const runtime=requireRuntime();if(!runtime.beginNoteMigration)throw new Error('content_note_runtime_unavailable');await runtime.beginNoteMigration(projectId);if(!current(epoch))return;await retry(correlation);if(current(epoch))await inspectNotes(projectId)})}

  async function inspectStructure(projectId: string): Promise<void> {
    const epoch = lifecycleEpoch
    const view = await requireRuntime().projectStructuralAuthority(projectId)
    if (current(epoch)) structuralAuthority.value = { ...structuralAuthority.value, [projectId]: view }
  }
  async function beginStructure(projectId: string): Promise<void> {
    await diagnostics.run('migrations', 'stage_migration', async correlation => {
      const epoch = lifecycleEpoch
      await requireRuntime().beginStageMigration(projectId)
      if (!current(epoch)) return
      await retry(correlation)
      if (!current(epoch)) return
      await inspectStructure(projectId)
      announceDataChange('projects')
    })
  }
  async function decideStructure(projectId: string, decision: StructuralDecision): Promise<void> {
    await diagnostics.run('stages', 'conflict_resolution', async correlation => {
      const epoch = lifecycleEpoch
      await requireRuntime().decideStructure(projectId, decision)
      if (!current(epoch)) return
      await retry(correlation)
      if (!current(epoch)) return
      await inspectStructure(projectId)
      announceDataChange('projects')
    })
  }

  async function inspectProjectMetadata(projectId: string): Promise<void> {
    const epoch = lifecycleEpoch
    const activeRuntime = requireRuntime()
    const [mode, authority] = await Promise.all([
      activeRuntime.metadataTransportMode(), activeRuntime.projectMetadataAuthority(projectId),
    ])
    if (!current(epoch)) return
    metadataTransportMode.value = mode
    metadataAuthority.value = { ...metadataAuthority.value, [projectId]: authority }
  }

  async function prepareMetadataTransport(): Promise<void> {
    const epoch = lifecycleEpoch
    await requireRuntime().prepareMetadataTransport()
    if (!current(epoch)) return
    const mode = await requireRuntime().metadataTransportMode()
    if (current(epoch)) metadataTransportMode.value = mode
  }

  async function declareMetadataReaderReady(): Promise<void> {
    await requireRuntime().declareMetadataReaderReady()
  }

  async function cutoverMetadataTransport(): Promise<void> {
    const epoch = lifecycleEpoch
    await requireRuntime().cutoverMetadataTransport()
    if (current(epoch)) metadataTransportMode.value = 3
  }

  /** A normal saved cover starts one bounded cycle; it never captures a legacy source. */
  async function syncSavedCover(projectId: string): Promise<void> {
    if (!supported.value || !hasProvisionedKey.value || !canRunCycle.value
      || projects.value.some(project => project.projectId === projectId && project.status === 'paused')
      || !['ready', 'syncing', 'completed', 'retryable_error', 'blocked', 'remaining_work'].includes(status.value)
      || !runtime?.projectCoverAuthority) return
    const epoch = lifecycleEpoch
    try {
      if (syncFlight?.epoch === epoch) await syncFlight.promise
      if (!current(epoch) || !runtime?.projectCoverAuthority) return
      const view = await runtime.projectCoverAuthority(projectId)
      if (!current(epoch)) return
      coverAuthority.value = { ...coverAuthority.value, [projectId]: view }
      if (view.active && view.pending) await retry()
    } catch (error) {
      // A local save has already committed. Keep network failure in the cloud
      // status while the exact native transfer remains durable for retry.
      setFailure(error, epoch)
    }
  }

  async function coverPreview(projectId:string,reference:import('@/cloud/projectCoverReference').ProjectCoverReference):Promise<string|null>{
    const epoch=lifecycleEpoch,runtime=requireRuntime();if(!runtime.projectCoverPreview)return null
    const result=await runtime.projectCoverPreview(projectId,reference);return current(epoch)?result:null
  }
  async function inspectCover(projectId:string):Promise<void>{
    const epoch=lifecycleEpoch,runtime=requireRuntime()
    if(!runtime.projectCoverAuthority)return
    const view=await runtime.projectCoverAuthority(projectId)
    if(current(epoch))coverAuthority.value={...coverAuthority.value,[projectId]:view}
  }
  async function beginCover(projectId:string):Promise<void>{
    await diagnostics.run('migrations','metadata_migration',async correlation=>{
      const epoch=lifecycleEpoch,runtime=requireRuntime()
      if(!runtime.beginCoverMigration)throw new TypeError('cover_runtime_unavailable')
      await runtime.beginCoverMigration(projectId)
      if(!current(epoch))return
      await inspectCover(projectId);await retry(correlation);await inspectCover(projectId);await inspectProjectMetadata(projectId)
    })
  }

  async function beginMetadataMigration(projectId: string): Promise<void> {
    await diagnostics.run('migrations', 'metadata_migration', async correlation => {
      const epoch = lifecycleEpoch
      await requireRuntime().beginProjectMetadataMigration(projectId)
      if (!current(epoch)) return
      await inspectProjectMetadata(projectId)
      await retry(correlation)
      await inspectProjectMetadata(projectId)
    })
  }

  async function adoptMetadata(projectId: string, expectedHead: string, expectedLocal: ProjectMetadata): Promise<void> {
    const epoch = lifecycleEpoch
    await requireRuntime().adoptProjectMetadata(projectId, expectedHead, expectedLocal)
    if (!current(epoch)) return
    announceDataChange('projects')
    await refreshProjects()
    await inspectProjectMetadata(projectId)
  }

  async function decideMetadata(projectId: string, kind: MetadataDecisionKind, selectedEventId: string | null,
    proposed: ProjectMetadata | null, expectedLocal: ProjectMetadata, expectedTips: string[]): Promise<void> {
    await diagnostics.run('projects', 'conflict_resolution', async correlation => {
      const epoch = lifecycleEpoch
      await requireRuntime().decideProjectMetadata(projectId, kind, selectedEventId, proposed, expectedLocal, expectedTips)
      if (!current(epoch)) return
      announceDataChange('projects')
      await inspectProjectMetadata(projectId)
      await retry(correlation)
      await inspectProjectMetadata(projectId)
    })
  }

  const syncProgress = ref({ phase: '', projectName: '', project: 0, count: 0, step: 0, total: 0 })
  const syncingAll = ref(false)
  // A full sync owns the entire exchange, including the gaps between cycles.
  // Writes made during its final inspection still require a trailing scan.
  watch([busy, syncingAll, canRunCycle], flushLocalWrites)
  interface FullSync { epoch: number; more: boolean; replay?: boolean; promise: Promise<void> }
  let fullSync: FullSync | undefined
  const incompleteSync = ref(false)
  const failedPhase = ref('')

  function syncAll(): Promise<void> {
    // The main screen, settings and automatic unlock may request the same
    // exchange. Every caller must await the final verification and status.
    if (fullSync?.epoch === lifecycleEpoch) return fullSync.promise
    if (busy.value || !unlocked) return Promise.resolve()
    const sync = { epoch: lifecycleEpoch, more: false, promise: Promise.resolve() }
    fullSync = sync
    sync.promise = performFullSync(sync)
    return sync.promise
  }

  async function performFullSync(sync: FullSync): Promise<void> {
    const { epoch } = sync
    const runtime = requireRuntime()
    if (syncFlight?.epoch !== epoch) syncActivity.value = { stage: '', cycle: 0, started: Date.now() }
    const correlation = diagnostics.record('sync', 'sync_phase', 'requested')
    const reportNotificationFailure = reporterAtStart()
    const logPhase = phaseJournal(correlation)
    const started = Date.now()
    const reportedBlockers = new Set<string>()
    function pendingPhase(label: string, project = 0, blockers: readonly string[] = []) {
      if (!current(epoch)) throw new StaleAuthContextError()
      incompleteSync.value = true
      const codes = [...new Set(blockers.map(technicalCode))].slice(0, 8)
      for (const code of codes.length ? codes : [undefined]) {
        const problem = code && terminalBlocker(code)
        if (problem && !reportedBlockers.has(problem) && reportedBlockers.size < 8) {
          reportedBlockers.add(problem)
          pendingPhaseFailure = diagnostics.failure('sync', 'sync_phase', problem, pendingPhaseFailure ?? correlation,
            { target_type: phaseCode(label), project_index: project }, 'desktop_sync_phase')
        }
        diagnostics.record('sync', 'sync_phase', 'blocker', correlation, {
          target_type: phaseCode(label), project_index: project, error_code: code,
          // Distinguish imports, unfinished registrations and local collisions
          // in a support journal without exposing any project identifiers.
          ...(code === 'missing_local_binding' && {
            count: projects.value.filter(p => p.status === 'import_available').length,
            pending: projects.value.filter(p => p.reasonCode === 'initializing').length,
            conflicts: projects.value.filter(p => p.origin === 'local' && p.reasonCode === code).length,
          }),
        }, 'warning')
      }
    }
    function pendingProjects() {
      status.value = 'blocked'
      pendingPhase('Проекты', 0, blockedEventCodes.value)
    }
    let count = 0
    let ids: string[] = []
    function phase(label: string, project = 0, step = 0) {
      if (!current(epoch)) throw new StaleAuthContextError()
      logPhase(label, project, step)
      const projectName = project ? projects.value.find(p => p.projectId === ids[project - 1])?.name ?? '' : ''
      syncProgress.value = { phase: label, projectName, project, count, step, total: count ? count * 7 + (runtime.notificationHistory ? 4 : 3) : 0 }
    }
    phase('Синхронизация')
    syncingAll.value = true
    incompleteSync.value = false
    failedPhase.value = ''
    const selected = () => projects.value.filter(p => p.origin === 'local' && p.status === 'initial_sync_completed')
    function check(id?: string) {
      if (!current(epoch) || !unlocked || (id && !readyNoteProjects.has(id))) throw new StaleAuthContextError()
    }
    let failure: unknown
    async function attempt(action: () => Promise<void>) {
      check()
      try { await action() } catch (error) {
        if (isAuthenticationFailure(error) || error instanceof StaleAuthContextError) throw error
        reportFailure('desktop_sync_phase', 'sync', 'sync_phase', error)
        diagnostics.record('sync', 'sync_phase', 'failed', correlation, {
          target_type: phaseCode(syncProgress.value.phase), project_index: syncProgress.value.project, ...safeError(error),
        }, 'error')
        failedPhase.value ||= syncProgress.value.phase
        failure ??= error
      }
    }
    try {
      await retry()
      check()
      phase('Настройки')
      await (preferenceFlight?.promise ?? syncPreferences())
      check()
      if (preferenceState.value === 'error') pendingPhase('Настройки')
      if (!canRunCycle.value) return pendingProjects()
      // The cycle already handles independently writable groups. Do not start
      // account-wide captures or migrations from a partial snapshot.
      if (restrictedGroups.value !== null || sync.replay) {
        for (let pass = 0; pass < 8 && sync.more && canRunCycle.value; pass++) {
          check()
          sync.more = false
          await retry()
        }
        check()
        if (sync.replay) return pendingPhase('Синхронизация', 0, ['sync_replay_pending'])
        if (restrictedGroups.value !== null) return pendingPhase('Синхронизация', 0, ['sync_group_unsupported'])
      }
      if (!selected().length) return
      phase('Проекты')
      const mode = await runtime.metadataTransportMode()
      check()
      if (mode === 1) await prepareMetadataTransport()
      check()
      await declareMetadataReaderReady()
      check()
      if (mode !== 3) {
        await cutoverMetadataTransport()
        check()
        await retry()
        check()
      }
      ids = selected().filter(p => p.mode !== 'import_remote').map(p => p.projectId)
      count = ids.length
      // Capture independent owners first. A cycle already drains the entire account.
      // Only verified metadata and structure may unlock dependent captures.
      const captured = new Set<string>()
      for (const [index, id] of ids.entries()) await attempt(async () => {
        phase('Параметры проекта', index + 1, index)
        check(id)
        await inspectProjectMetadata(id)
        check(id)
        const state = metadataAuthority.value[id]?.state
        if (state === 'local_legacy_only' || state === 'local_candidate_ready') {
          await runtime.beginProjectMetadataMigration(id)
          captured.add(id)
        }
      })
      if (captured.size) { check(); await retry() }
      const structural = new Set<string>()
      for (const [index, id] of ids.entries()) await attempt(async () => {
        check(id)
        if (captured.has(id)) await inspectProjectMetadata(id)
        check(id)
        const view = metadataAuthority.value[id]
        if (view?.state === 'local_matches_authenticated' && view.head_event_id && view.local) {
          await adoptMetadata(id, view.head_event_id, view.local)
        }
        check(id)
        if (metadataAuthority.value[id]?.state !== 'active') { pendingPhase('Параметры проекта', index + 1); return }
        phase('Этапы', index + 1, count + index)
        await inspectStructure(id)
        check(id)
        if (structuralAuthority.value[id]?.state === 'structural_local') {
          await runtime.beginStageMigration(id)
          structural.add(id)
        } else if (['publication_pending', 'published_self_echo_pending', 'candidate_captured']
          .includes(structuralAuthority.value[id]?.state ?? '')) structural.add(id)
      })
      for (let pass = 0; pass < 12 && structural.size; pass++) {
        check()
        await retry()
        check()
        for (const id of structural) {
          check(id)
          await inspectStructure(id)
          if (!['publication_pending', 'published_self_echo_pending', 'candidate_captured']
            .includes(structuralAuthority.value[id]?.state ?? '')) structural.delete(id)
        }
        if (status.value === 'blocked' || status.value === 'retryable_error') break
      }
      const covers = new Set<string>()
      let pending = false
      for (const [index, id] of ids.entries()) {
        const base = count * 2 + index * 5 - 1
        if (metadataAuthority.value[id]?.state !== 'active' || structuralAuthority.value[id]?.state !== 'active') {
          incompleteSync.value = true
          continue
        }
        await attempt(async () => {
          check(id)
          phase('Обложка', index + 1, base + 1)
          await inspectCover(id)
          check(id)
          const cover = coverAuthority.value[id]
          if (cover?.pending || (cover?.has_local_cover && !cover.active)) {
            covers.add(id)
            if (!cover.pending) await runtime.beginCoverMigration!(id)
            pending = true
          }
        })
        for (const [label, offset, inspect, view, begin] of [
          ['Прогресс', 2, inspectProgress, progressAuthority, runtime.beginProgressMigration],
          ['Тексты', 3, inspectDocuments, documentAuthority, runtime.beginDocumentMigration],
          ['Карты', 4, inspectMaps, mapAuthority, runtime.beginMapMigration],
        ] as const) await attempt(async () => {
          check(id)
          phase(label, index + 1, base + offset)
          await inspect(id)
          check(id)
          if (view.value[id]?.owners.some(owner => owner.state === 'local')) {
            if (!begin) throw new Error('migration_runtime_unavailable')
            const capture: (projectId: string) => Promise<unknown> = begin
            await capture.call(runtime, id)
            pending = true
          }
        })
        await attempt(async () => {
          check(id)
          phase('Заметки', index + 1, base + 5)
          await inspectNotes(id)
          check(id)
          if (noteAuthority.value[id]?.state === 'content_local') { await runtime.beginNoteMigration!(id); pending = true }
        })
      }
      await attempt(async () => {
        phase('Список проектов', 0, count * 7)
        await inspectCatalog()
        check()
        if (catalogAuthority.value?.state === 'catalog_local') { await runtime.beginCatalogMigration!(); pending = true }
      })
      await attempt(async () => {
        phase('Синхронизация игрового прогресса', 0, count * 7 + 1)
        await inspectGame()
        check()
        const owners = gameAuthority.value?.owners ?? []
        const retryLegacy = owners.length > 0 && owners.every(o => o.state === 'blocked'
          && o.blocker === 'game_legacy_extension_unsupported' && o.tips.length === 0)
        if (!owners.length || retryLegacy || owners.some(o => o.state === 'local')) {
          await runtime.beginGameMigration!()
          pending = true
        }
      })
      check()
      phase('Подтверждение', 0, count * 7 + 2)
      // Native cover transfers take at most two projects per cycle. Continue
      // while the queue shrinks, without spinning on an invalid source.
      pending ||= sync.more || (pendingWrites.size > 0 && takeConnectedWrites())
      const verifyAfterExchange = pending || !!failure || incompleteSync.value
      for (let pass = 0; pending && pass < 13; pass++) {
        check()
        await retry()
        check()
        const previous = covers.size
        for (const id of covers) await attempt(async () => {
          check(id)
          await inspectCover(id)
          const cover = coverAuthority.value[id]
          if (cover?.active && !cover.pending) covers.delete(id)
        })
        pending = sync.more
          || (status.value === 'completed' && covers.size > 0 && covers.size < previous)
      }
      // The first inspection already follows the initial pull and any interrupted
      // run. Read again only if another exchange or an incomplete check warrants it.
      if (verifyAfterExchange) {
        for (const id of ids) await attempt(async () => {
          for (const inspect of [inspectCover, inspectProgress, inspectDocuments, inspectMaps, inspectNotes]) {
            check(id)
            await inspect(id)
          }
        })
        await attempt(inspectCatalog)
        await attempt(inspectGame)
      }
      if (runtime.notificationHistory) {
        check()
        phase('Уведомления', 0, count * 7 + 3)
        await refreshNotifications(epoch, correlation, reportNotificationFailure)
      }
      // Saves can arrive during the final inspection, notifications or
      // settings exchange. Only a new save starts this extra budget, but a
      // productive echo can require another pass without a new save event.
      check()
      for (let pass = 0; ; pass++) {
        if (preferenceFlight) {
          await preferenceFlight.promise
          check()
        }
        if (pass >= 4 || !canRunCycle.value || recoveringNetwork) break
        if (!takeConnectedWrites() && (pass === 0 || !sync.more)) break
        if (pass === 0 && runtime.notificationHistory) phase('Подтверждение', 0, count * 7 + 3)
        await retry()
        check()
      }
      if (preferenceState.value === 'error' && !incompleteSync.value) pendingPhase('Настройки')
      if (pendingWrites.size) incompleteSync.value = true
      if (failure) throw failure
      if (catalogAuthority.value?.state !== 'active') pendingPhase('Список проектов')
      if (gameAuthority.value?.blockers?.length || gameAuthority.value?.owners.some(o => o.state !== 'active'))
        pendingPhase('Синхронизация игрового прогресса', 0, gameAuthority.value.blockers)
      for (const [index, id] of ids.entries()) {
        const cover = coverAuthority.value[id]
        const notes = noteAuthority.value[id]
        const emptyNotes = notes?.state === 'candidate_captured' && notes.candidates.length === 0
        const structure = structuralAuthority.value[id]
        if (structure?.state !== 'active') pendingPhase('Этапы', index + 1, structure?.blockers)
        if (!emptyNotes && notes?.state !== 'active')
          pendingPhase('Заметки', index + 1, notes?.candidates?.flatMap(o => o.blocker ? [o.blocker] : []))
        if (cover?.pending || cover?.blockers?.length || (cover?.has_local_cover && !cover.active))
          pendingPhase('Обложка', index + 1, cover.blockers)
        const documents = documentAuthority.value[id]
        if (documents?.blocker || documents?.owners.some(o => o.state !== 'active' || o.blocker))
          pendingPhase('Тексты', index + 1, documents.blocker ? [documents.blocker] : documents.owners.flatMap(o => o.blocker ? [o.blocker] : []))
        const progress = progressAuthority.value[id]?.owners
        if (progress?.some(o => o.state !== 'active' || o.blocker)) {
          pendingPhase('Прогресс', index + 1, progress.flatMap(o => o.blocker ? [o.blocker] : []))
        }
        const maps = mapAuthority.value[id]?.owners
        if (maps?.some(o => o.state !== 'active' || o.blocker))
          pendingPhase('Карты', index + 1, maps.flatMap(o => o.blocker ? [o.blocker] : []))
      }
    } catch (error) {
      if (current(epoch) && unlocked) {
        if (error instanceof CloudProjectBootstrapBlockedError && error.registry) return pendingProjects()
        incompleteSync.value = true
        failedPhase.value ||= syncProgress.value.phase
        if (error !== failure) reportFailure('desktop_sync_phase', 'sync', 'sync_phase', error)
        if (error !== failure) diagnostics.record('sync', 'sync_phase', 'failed', correlation, {
          target_type: phaseCode(failedPhase.value), ...safeError(error),
        }, 'error')
        setFailure(error, epoch)
        if (isSyncNetworkFailure(error)) scheduleRecovery(epoch, recoveryGeneration)
      }
    } finally {
      logPhase()
      const cancelled = !current(epoch) || !unlocked
      if (!cancelled) {
        incompleteSync.value ||= status.value !== 'completed'
        hasRemainingWork.value = incompleteSync.value
        if (incompleteSync.value && status.value === 'completed') status.value = 'remaining_work'
        if (!incompleteSync.value && pendingPhaseFailure) {
          diagnostics.record('sync', 'sync_phase', 'recovered', pendingPhaseFailure)
          pendingPhaseFailure = undefined
        }
      }
      diagnostics.record('sync', 'sync_phase', cancelled ? 'cancelled' : incompleteSync.value ? 'failed' : 'succeeded',
        correlation, { count, cycle: syncActivity.value.cycle, duration_ms: Date.now() - started,
          ...(!cancelled && notificationSyncError.value && { retry: true }) },
        !cancelled && (incompleteSync.value || notificationSyncError.value) ? 'warning' : 'info')
      if (fullSync === sync) {
        fullSync = undefined
        syncProgress.value = { phase: '', projectName: '', project: 0, count: 0, step: 0, total: 0 }
        syncingAll.value = false
      }
    }
  }

  async function lock(): Promise<void> {
    cancelPreferences()
    cancelNotifications()
    const epoch = ++lifecycleEpoch
    stopRecovery()
    unlocked = false
    bindingProgress.value = null
    unprovenBindings.clear()
    pendingWrites.clear()
    readyNoteProjects.clear()
    clearPending()
    try {
      await requireRuntime().lock()
    } finally {
      if (current(epoch)) {
        blockedEvents.value = []
        blockedEventCodes.value = []
        hasRemainingWork.value = false
        errorMessage.value = null
        projects.value = []
        projectCapacity.value = null
        canRunCycle.value = false
        busy.value = false
        if (username.value !== null) status.value = 'key_locked'
      }
    }
  }

  async function logout(): Promise<void> {
    cancelPreferences()
    cancelNotifications()
    const epoch = ++lifecycleEpoch
    stopRecovery()
    unlocked = false
    bindingProgress.value = null
    pendingWrites.clear()
    readyNoteProjects.clear()
    clearPending()
    try {
      await runtime?.logout()
    } finally {
      if (current(epoch)) {
        resetVisibleSession()
        busy.value = false
        status.value = supported.value ? 'logged_out' : 'unavailable'
      }
    }
  }

  async function dispose(): Promise<void> {
    cancelPreferences()
    cancelNotifications()
    ++lifecycleEpoch
    stopRecovery()
    unlocked = false
    bindingProgress.value = null
    pendingWrites.clear()
    readyNoteProjects.clear()
    const listener = noteListener
    noteListener = null
    if (listener) void listener.then(unlisten => unlisten()).catch(() => undefined)
    clearPending()
    syncFlight = null
    projectFlight = null
    const activeRuntime = runtime
    runtime = null
    await activeRuntime?.dispose()
    resetVisibleSession()
    busy.value = false
    status.value = supported.value ? 'logged_out' : 'unavailable'
  }

  return {
    supported, status, username, canAdminister, hasProvisionedKey, errorMessage, errorCode, blockedEvents, blockedEventCodes,
    legalDocuments, legalStale, refreshLegalDocuments, acceptLegalDocuments,
    hasRemainingWork, lastCycleAt, busy, authenticated, projects, canRunCycle, projectBindingWarning, bindingProgress, formatWarning,
    catalogAuthority,inspectCatalog,beginCatalog,decideCatalog,
    coverAuthority,inspectCover,beginCover,coverPreview,syncSavedCover,
    metadataTransportMode, metadataAuthority, structuralAuthority, inspectStructure, beginStructure, decideStructure,
    projectBootstrapEnabled, projectCapacity, registryRequests, preferenceState, syncPreferences, loadWorkPosition, canLoadWorkPosition,
    rememberedLogin, initialize, login, prepareProvisioning, submitProvisioning, reconcileProvisioning,
    cancelProvisioning, unlock, refreshProjects, prepareProjectConnection,
    bootstrapProject, importProject, resumeProject, pauseProject,
    progressAuthority,inspectProgress,beginProgress,chooseProgressHistory,removeSyncedProgress,
    storageUsage, notificationHistory,gameAuthority,inspectGame,beginGame,chooseGameHistory,compensateGameReward,rebuildGameProjection,
    documentAuthority,inspectDocuments,beginDocuments,chooseDocumentVersion,moveDocument,deleteDocument,
    mapAuthority,inspectMaps,beginMaps,chooseMapVersion,
    noteAuthority,inspectNotes,beginNotes,
    syncAll, syncingAll, syncProgress, incompleteSync, notificationSyncError, failedPhase, retry, inspectProjectMetadata, prepareMetadataTransport, declareMetadataReaderReady, cutoverMetadataTransport,
    beginMetadataMigration, adoptMetadata, decideMetadata, lock, logout, dispose,
  }
})
