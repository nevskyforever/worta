import { ApiError } from '@/api/client'
import { sealStructuralEvent, type StructuralEvent } from '@/cloud/stageCodec'
import { validateStageHead } from './stageRecords'
import { validateStageOrderHead } from './stageOrderRecords'
import { immutableWireIdentity } from './syncDurability'
import type { TiptapDocument } from '@/types/documents'
import { canonical, sealProjectMetadataEvent, type ProjectMetadata, type ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { authenticateDocumentTips, documentPreparationInventory, documentsFromTips } from './documentApply'
import { verifyDocumentDependencies } from './documentPrepare'
import { newCloudDocumentId } from './documentOutbound'
import type { DocumentEvent } from '@/cloud/documentCodec'
import type { BrowserProjectGame } from './gameApply'
import type { AccountGameBase, ProjectGameEvent } from '@/cloud/gameCodec'
import type { GameShopCommand } from '@/cloud/gameShop'
import type { ProjectGameState } from '@/cloud/gameProjectTransition'
import { presentProgress, type BrowserProgressView, type ProgressSettings } from './progressView'
import type { BrowserProjectMap } from './mapApply'
import type { PortableDocument } from '@/cloud/documentCodec'
import { readReplayStages, type ReplayStageView } from './replayStageView'
import { replaySame } from './replayRecords'
import type { ReplayMetadataResult, ReplayStructuralResult, ReplayInitialNoteResult, ReplayOrderedContentResult } from './replayMetadata'
import type { ReplaySourceSeedResult } from './replaySourceSeed'
import { accountCryptoApi, type AccountCryptoTransport, type AccountCryptoProvisioningTransport } from '@/api/accountCrypto'
import { encryptedSyncV2Api } from '@/api/encryptedSyncV2'
import { encodeV3MetadataPush, encryptedSyncV3Api, isAccountItem, parseV3Pull, type V3MetadataPushItem, type WebStagePin } from '@/api/encryptedSyncV3'
import { prepareProgressAppend, prepareProgressTombstone } from '@/cloud/progressAuthor'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { normalizeProgressTotal } from '@/core/progress/calculations'
import { UNIT_FACTORS } from '@/core/projects/units'
import { decodeBase64Url } from '@/api/base64url'
import { openBrowserCanonicalObject } from './canonicalReaders'
import { progressPreparationInventory } from './progressApply'
import { inspectPreparedProgressEvent, prepareProgressEvent } from './progressPrepare'
import { openBrowserReplayStorage } from './replayStorage'
import type { ProgressFact } from '@/cloud/progressCodec'
import { prepareInitialWebSync } from './initialWebSync'
import { cloudProjectsApi, type CloudProjectsResponse } from '@/api/cloudProjects'
import { legalDocumentsApi, type LegalDocument, type LegalDocumentConfirmation,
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
import { readBrowserCloudProject, BrowserCloudReadError, type BrowserCloudProjectRead } from './cloudRead'
import { generateAccountMasterKey, generateRecoveryKey } from '@/crypto/keys'
import { wrapAmkWithPassphrase, wrapAmkWithRecoveryKey } from '@/crypto/wrapping'
import { encodeBase64Url } from '@/api/base64url'
import { createCloudProjectMetadata } from './cloudProjectMetadataCreate'
import { legacyPendingCloudProjectId, stageCloudProjectMetadata } from './cloudProjectCreate'
import { withReceivedBrowserAccountHistory, receiveBrowserAccountHistory, type BrowserAccountReceiveResult } from './replayReceiver'

type BrowserStorage = Awaited<ReturnType<typeof openBrowserPersistence>>
type BrowserIdentity = { readonly local_account_id: string; readonly device_id: string }

export interface BrowserLocalNoteRepository {
  /** Account/device scope derived from the authenticated, unlocked Web session. */
  readonly scope: BrowserSyncScope
  /** Existing C21 encrypted local source. It has no cloud transport or Note writer. */
  readonly source: Pick<BrowserLocalAuthorityRuntime, 'listProjects' | 'readSnapshot' | 'withDecryptedSnapshot' | 'assertSnapshot' | 'initializeProject' | 'createProject' | 'createNote' | 'updateNote' | 'tombstoneNote' | 'replaceProject' | 'deleteProject'>
  readonly stages: Pick<BrowserLocalStagesRuntime, 'list' | 'create' | 'rename' | 'remove' | 'reorder'>
  readonly documents: Pick<BrowserLocalDocumentsRuntime, 'read' | 'open' | 'save'>
}

interface PendingStageCreate {
  projectId: string
  input: string
  stageId: string
  rawBody: string
  eventIds: string[]
  pin: WebStagePin
}

export interface BrowserAccountSessionOptions {
  readonly auth?: NormalUserAuthRuntime
  readonly cryptoTransport?: AccountCryptoTransport
  readonly openStorage?: typeof openBrowserPersistence
  readonly legalTransport?: typeof legalDocumentsApi
}

/** Test-Web account/key composition. It owns no Note transport or reader authority. */
export class BrowserCloudAccountSession {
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
  private everUnlocked = false
  private disposed = false
  private legalStatus: LegalDocumentStatus | null = null
  private readonly revocations = new EventTarget()
  private pendingStage: PendingStageCreate | null = null
  private stageCreating = false
  private pendingProjectCreate: Awaited<ReturnType<typeof createCloudProjectMetadata>> | null = null
  private projectCreateInFlight = false
  private readonly onPageHide = () => { void this.logout().catch(() => undefined) }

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

  /** Fetches server-owned IDs only; local developer projects are never a fallback. */
  async listCloudProjects(signal?: AbortSignal): Promise<CloudProjectsResponse> {
    this.assertWebRuntime()
    if (this.status === 'logged_out' || this.status === 'legal_required') throw new StaleAuthContextError()
    const { value, context } = await this.auth.authorized(token => cloudProjectsApi.list(token, signal))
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
  async readCloudProject(projectId: string, signal: AbortSignal, delivery?: 'recovery', metadataOnly = false): Promise<BrowserCloudProjectRead> {
    this.assertWebRuntime()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const lease = identity && this.keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !this.controller) throw new BrowserCloudReadError('key_locked')
    return readBrowserCloudProject({ auth: this.auth, lease, deviceId: identity.device_id, projectId, delivery, metadataOnly,
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context) })
  }

  async changeCloudProject(projectId: string, expectedHead: string,
    patch: Pick<ProjectMetadata, 'name' | 'goal' | 'infinite' | 'deadline'>, signal: AbortSignal) {
    const operation = this.unlockedSync(signal)
    const snapshot = await this.readCloudProject(projectId, operation.signal, 'recovery', true)
    const parent = snapshot.metadataHead, epoch = snapshot.cutoverEpoch
    if (!parent || parent.event_id !== expectedHead || epoch === undefined)
      throw new BrowserCloudReadError('project_changed')
    // The scoped online sender has no ordinary device or reader permissions.
    const deviceId = crypto.randomUUID()
    const now = canonicalizeSyncTimestamp(new Date().toISOString())
    const metadata = { ...snapshot.metadata, ...patch, name: patch.name.trim() }
    const event: ProjectMetadataEvent = {
      version: Object.hasOwn(metadata, 'cover_reference') ? 2 : 1, metadata, deleted_at: null,
      header: { ...parent, device_id: deviceId, event_id: crypto.randomUUID(), operation: 'update',
        parent_event_ids: [parent.event_id], revision: parent.revision + 1, generation: parent.generation + 1, updated_at: now },
    }
    const envelope = await operation.lease.use(amk => sealProjectMetadataEvent(amk, event))
    try {
      await this.submitWebMetadata(operation, event, envelope, { cursor: snapshot.cursor, epoch, parent: expectedHead })
      return metadata
    } finally { envelope.nonce.fill(0); envelope.ciphertext.fill(0) }
  }

  private async submitWebMetadata(operation: ReturnType<BrowserCloudAccountSession['unlockedSync']>,
    event: ProjectMetadataEvent, envelope: Awaited<ReturnType<typeof sealProjectMetadataEvent>>,
    pin: { cursor: number; epoch: number } & ({ parent: string } | { bootstrap: string })) {
    const h = event.header
    const item = {
      event: { event_id: h.event_id, project_id: h.project_id, entity_id: h.project_id, entity_type: 'project_metadata' as const,
        operation: event.metadata ? 'upsert' as const : 'delete' as const, revision: h.revision, updated_at: h.updated_at, deleted_at: event.deleted_at },
      object: envelope,
    }
    const receipt = await operation.request(token => encryptedSyncV3Api.pushWebMetadata(token, h.device_id, item, pin, operation.signal))
    const seq = receipt.results[0]!.server_sequence
    if ((!receipt.results[0]!.duplicate && seq !== pin.cursor + 1) || seq > receipt.current_cursor)
      throw new BrowserCloudReadError('project_changed')
    const registry = await operation.request(token => cloudProjectsApi.listBootstraps(token, operation.signal))
    const lineage = registry.projects.find(project => project.project_id === h.project_id)
    if (!lineage || lineage.bootstrap_id !== h.bootstrap_id || lineage.state !== 'active' || registry.current_cursor < seq
      || ('bootstrap' in pin && (lineage.origin_device_id !== h.device_id || lineage.initial_max_server_sequence !== seq
          || lineage.initial_event_count !== 1))) throw new BrowserCloudReadError('project_changed')
    const raw = await operation.request(token => encryptedSyncV3Api.recoveryRaw(token, seq - 1, 1, registry.current_cursor, pin.epoch, operation.signal))
    const page = parseV3Pull(JSON.parse(raw), seq - 1, 1)
    try {
      const echoed = page.items[0]
      if (!echoed || isAccountItem(echoed) || echoed.event.entity_type !== 'project_metadata') throw new BrowserCloudReadError('project_changed')
      const { device_id, server_sequence, ...descriptor } = echoed.event
      if (device_id !== h.device_id || server_sequence !== seq || encodeV3MetadataPush(h.device_id, [item]) !==
        encodeV3MetadataPush(h.device_id, [{ event: { ...descriptor, updated_at: canonicalizeSyncTimestamp(descriptor.updated_at),
          deleted_at: descriptor.deleted_at && canonicalizeSyncTimestamp(descriptor.deleted_at) }, object: echoed.object }]))
        throw new BrowserCloudReadError('project_changed')
      return seq
    } finally {
      for (const value of page.items) { value.object.nonce.fill(0); value.object.ciphertext.fill(0) }
    }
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
  async readRecoveryProject(projectId: string, signal: AbortSignal, requiredDocumentEventId?: string, confirmedGameEventId?: string): Promise<{ project: NativeLocalProject; notes: NativeLegacyNote[]; stages: ReplayStageView[]; documents: PortableDocument[]; documentHeads?: Record<string, string>; documentConflicts?: DocumentEvent[][]; maps: BrowserProjectMap[]; progress: BrowserProgressView[]; accountGame: AccountGameBase | null; accountGameHead?: string; games: {event:ProjectGameEvent;state:ProjectGameState;history:ProjectGameEvent[]}[] }> {
    this.assertWebRuntime()
    const identity = this.identity, context = this.auth.requireContext(), generation = this.generation
    const keys = this.keys, bindings = this.bindings, persistence = this.storage, lease = identity && keys?.leaseForAccount(identity.local_account_id)
    if (this.status !== 'unlocked' || !identity || !lease || !keys || !bindings || !persistence || !this.controller) throw new BrowserCloudReadError('key_locked')
    const scope = { accountId: identity.local_account_id, deviceId: identity.device_id, canonicalUserId: context.userId }
    return withReceivedBrowserAccountHistory({ auth: this.auth, lease, scope, delivery: 'recovery',
      signal: AbortSignal.any([signal, this.controller.signal]),
      current: () => !this.disposed && this.generation === generation && this.auth.isCurrent(context),
    }, async (storage, received) => {
      await storage.retainOwnMetadataBootstraps(received, persistence, keys)
      const dependentProjects = new Set(received.rows.flatMap(row => {
        const event = JSON.parse(row.wire_item).event
        return ['project_metadata', 'note', 'stage', 'stage_order', 'document', 'map', 'progress', 'project_game'].includes(event.entity_type)
          ? [event.project_id as string] : []
      }))
      for (const id of dependentProjects) {
        if (id !== projectId && !received.bindings.some(binding => binding.project_id === id))
          await storage.importRecoveryProject(id, this.auth, bindings, keys, 'recovery')
      }
      await storage.importRecoveryProject(projectId, this.auth, bindings, keys, 'recovery')
      for (let i = 0; i <= 200; i++) {
        const result = await storage.recoverV10(this.auth, bindings, keys, 'recovery')
        if (result.blocker && result.blocker.kind !== 'budget_exhausted') {
          const blocked = (await storage.read()).rows.find(row => row.server_sequence === result.blocker!.sequence)
          if (blocked && JSON.parse(blocked.wire_item).event.entity_type === 'document') throw new BrowserCloudReadError('document_recovery_unavailable')
          throw new BrowserCloudReadError('unsupported_history')
        }
        if (!result.more) break
        if (i === 200) throw new BrowserCloudReadError('history_limit')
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
      const accountGameOwner = gameOwners.find(value=>value.event.header.scope==='account')
      if (confirmedGameEventId && !accountGameOwner?.history.some(event => event.header.event_id === confirmedGameEventId)) {
        throw new BrowserCloudReadError('unsupported_history')
      }
      const accountGame = accountGameOwner?.state as AccountGameBase | undefined
      const games = gameOwners.filter(value => value.event.header.scope === 'project' && value.event.header.project_id === projectId) as (BrowserProjectGame & {event:ProjectGameEvent;state:ProjectGameState;history:ProjectGameEvent[]})[]
      const maps = (await storage.authenticateMaps(this.auth, bindings, keys)).filter(map => map.project_id === projectId)
      const documentOwners = await lease.use(amk => authenticateDocumentTips(scope, snapshot, amk, current))
      if (requiredDocumentEventId && !snapshot.rows.some(row => row.event_id === requiredDocumentEventId &&
        row.state === 'document_proven' && JSON.parse(row.wire_item).event.project_id === projectId))
        throw new BrowserCloudReadError('document_changed')
      const documents = documentsFromTips(documentOwners).filter(document => document.project_id === projectId)
      const documentHeads = Object.fromEntries(documentOwners.flatMap(tips => tips.length === 1 && tips[0]!.header.project_id === projectId
        ? [[tips[0]!.header.entity_id, tips[0]!.header.event_id]] : []))
      const documentConflicts = documentOwners.filter(tips => tips.length > 1 && tips[0]!.header.project_id === projectId)
      const result = await local.withDecryptedSnapshot(scope, source.token, async value => ({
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
        project: structuredClone(value.project), notes: value.notes.filter(note => note.state === 'live').map(note => structuredClone(note.note)), stages, documents, documentHeads, documentConflicts, maps, games, accountGame: accountGame ? structuredClone(accountGame) : null, accountGameHead: accountGameOwner?.event.header.event_id,
      }))
      if (games.some(value => value.event.header.stage_id !== null && !stages.some(stage=>stage.id===value.event.header.stage_id))) throw new BrowserCloudReadError('unsupported_history')
      if (maps.some(map => map.stage_id !== null && !stages.some(stage => stage.id === map.stage_id))) throw new BrowserCloudReadError('unsupported_history')
      if (result.notes.some(note => note.stage_id !== null && !stages.some(stage => stage.id === note.stage_id))
        || result.documents.some(document => document.stage_id !== null && !stages.some(stage => stage.id === document.stage_id))) throw new BrowserCloudReadError('unsupported_history')
      if (!current() || !replaySame(snapshot, await storage.read())) throw new BrowserCloudReadError('unsupported_history')
      return result
    })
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

  stageCreatePending(projectId: string): boolean {
    return this.pendingStage?.projectId === projectId
  }

  async createStage(projectId: string, input: { name: string; goal: number | null; deadline: string | null }, signal: AbortSignal) {
    const operation = this.unlockedSync(signal)
    const name = input.name.trim()
    if (!name || this.stageCreating) throw new BrowserCloudReadError('stage_changed')
    const intent = canonical({ ...input, name })
    this.stageCreating = true
    try {
      let pending = this.pendingStage
      if (pending && (pending.projectId !== projectId || pending.input !== intent))
        throw new BrowserCloudReadError('stage_retry_required')
      if (!pending) {
        await this.readRecoveryProject(projectId, operation.signal)
        const metadata = await this.readCloudProject(projectId, operation.signal, 'recovery', true)
        const parent = metadata.metadataHead, epoch = metadata.cutoverEpoch
        if (!parent || epoch === undefined || metadata.metadata.status !== 'активен')
          throw new BrowserCloudReadError('stage_changed')
        const current = () => { try { operation.check(); return true } catch { return false } }
        pending = await withReceivedBrowserAccountHistory({
          auth: this.auth, lease: operation.lease, scope: operation.scope, delivery: 'recovery', signal: operation.signal, current,
        }, async (_storage, snapshot) => operation.lease.use(async amk => {
          if (snapshot.manifest?.applied_cursor !== metadata.cursor || snapshot.manifest.receive_cursor !== metadata.cursor
            || snapshot.manifest.anchor.transport.cutover_epoch !== epoch)
            throw new BrowserCloudReadError('stage_changed')
          const stages = await readReplayStages(operation.scope, snapshot, projectId, amk, current)
          const order = snapshot.owners.find(owner => owner.owner_kind === 'stage_order' && owner.project_id === projectId)
          const orderHead = order && validateStageOrderHead(order, operation.scope)
          const orderTip = orderHead?.history.find(proof => proof.event_id === orderHead.tip_event_ids[0])
          if (orderHead && (!orderTip || orderHead.tip_event_ids.length !== 1))
            throw new BrowserCloudReadError('stage_changed')
          const now = canonicalizeSyncTimestamp(new Date().toISOString())
          const stageId = crypto.randomUUID(), deviceId = crypto.randomUUID()
          const header = { account_id: operation.scope.canonicalUserId, device_id: deviceId, project_id: projectId,
            bootstrap_id: parent.bootstrap_id, metadata_event_id: parent.event_id, updated_at: now }
          const empty = { version: 1 as const, stage: null, stage_ids: null, stage_heads: null, deleted_at: null }
          const stage: StructuralEvent = { ...empty,
            header: { ...header, entity_type: 'stage', entity_id: stageId, event_id: crypto.randomUUID(),
              revision: 1, generation: 1, parent_event_ids: [], operation: 'create' },
            stage: { name, goal: input.goal, infinite: input.goal === null, deadline: input.deadline,
              unit: metadata.metadata.unit, status: 'активен', work_method: metadata.metadata.work_method,
              personal_goal: 0, auto_freeze: metadata.metadata.auto_freeze, streak_enabled: metadata.metadata.streak_enabled,
              created_at: now, completed_at: null },
          }
          const stageHeads = Object.fromEntries(snapshot.owners.filter(owner => owner.owner_kind === 'stage' && owner.project_id === projectId)
            .map(owner => { const head = validateStageHead(owner, operation.scope); return [head.stage_id, head.tip_event_ids] }))
          const stageOrder: StructuralEvent = { ...empty,
            header: { ...header, entity_type: 'stage_order', entity_id: 'stage_order', event_id: crypto.randomUUID(),
              revision: (orderTip?.revision ?? 0) + 1, generation: (orderTip?.generation ?? 0) + 1,
              parent_event_ids: orderTip ? [orderTip.event_id] : [], operation: orderTip ? 'update' : 'create' },
            stage_ids: [...stages.map(value => value.id), stageId],
            stage_heads: { ...stageHeads, [stageId]: [stage.header.event_id] },
          }
          const items: V3MetadataPushItem[] = []
          try {
            for (const structural of [stage, stageOrder]) {
              const h = structural.header
              items.push({ event: { event_id: h.event_id, project_id: projectId, entity_id: h.entity_id,
                entity_type: h.entity_type, operation: 'upsert', revision: h.revision, updated_at: now, deleted_at: null },
                object: await sealStructuralEvent(amk, structural) })
            }
            if (!metadata.metadata.stages_enabled) {
              const eventId = crypto.randomUUID()
              const revision = parent.revision + 1
              const event: ProjectMetadataEvent = { version: Object.hasOwn(metadata.metadata, 'cover_reference') ? 2 : 1,
                header: { ...parent, device_id: deviceId, event_id: eventId, revision, generation: parent.generation + 1,
                  parent_event_ids: [parent.event_id], operation: 'update', updated_at: now },
                metadata: { ...metadata.metadata, stages_enabled: true }, deleted_at: null }
              items.push({ event: { event_id: eventId, project_id: projectId, entity_id: projectId,
                entity_type: 'project_metadata', operation: 'upsert', revision, updated_at: now, deleted_at: null },
                object: await sealProjectMetadataEvent(amk, event) })
            }
            return { projectId, input: intent, stageId, rawBody: encodeV3MetadataPush(deviceId, items),
              eventIds: items.map(({ event }) => event.event_id),
              pin: { cursor: metadata.cursor, epoch, metadata: parent.event_id, order: orderTip?.event_id ?? null } }
          } finally {
            for (const item of items) { item.object.nonce.fill(0); item.object.ciphertext.fill(0) }
          }
        }))
        operation.check()
        this.pendingStage = pending
      }
      const { rawBody, eventIds, pin, stageId } = pending
      let receipt
      try {
        receipt = await operation.request(token => encryptedSyncV3Api.pushWebStage(token, rawBody, eventIds, pin, operation.signal))
      } catch (error) {
        if (error instanceof ApiError && ['web_stage_parent_changed', 'web_stage_snapshot_changed', 'cloud_project_not_enabled',
          'web_stage_parameters_invalid', 'web_stage_scope_invalid'].includes(error.code)) this.pendingStage = null
        throw error
      }
      if (eventIds.some((id, index) => receipt.results.find(result => result.event_id === id)?.server_sequence !== pin.cursor + index + 1))
        throw new BrowserCloudReadError('stage_changed')
      const registry = await operation.request(token => cloudProjectsApi.listBootstraps(token, operation.signal))
      const echo = await operation.request(token => encryptedSyncV3Api.recoveryRaw(token, pin.cursor, eventIds.length,
        registry.current_cursor, pin.epoch, operation.signal))
      const expected = JSON.parse(rawBody)
      const rows = JSON.parse(echo).items as { event: { device_id: string; server_sequence: number; updated_at: string }; object: unknown }[]
      if (rows.length !== eventIds.length || rows.some(({ event: { device_id, server_sequence, ...event }, object }, index) =>
        device_id !== expected.device_id || server_sequence !== pin.cursor + index + 1
        || immutableWireIdentity({ event: { ...event, updated_at: canonicalizeSyncTimestamp(event.updated_at) }, object })
          !== immutableWireIdentity(expected.items[index])))
        throw new BrowserCloudReadError('stage_changed')
      const project = await this.readRecoveryProject(projectId, operation.signal)
      if (!project.stages.some(stage => stage.id === stageId)) throw new BrowserCloudReadError('stage_changed')
      this.pendingStage = null
      return { project, stageId }
    } finally {
      this.stageCreating = false
    }
  }

  async documentWriteReady(signal: AbortSignal): Promise<boolean> {
    const operation = this.unlockedSync(signal)
    return operation.request(token => encryptedSyncV3Api.webDocumentWriteReady(token, operation.signal))
  }

  async saveDocument(projectId: string, stageId: string | null, parentId: string | null,
    content: TiptapDocument, signal: AbortSignal, resolution?: { entityId: string; eventId: string; tips: string[] }) {
    const operation = this.unlockedSync(signal), keys = this.keys!, bindings = operation.bindings
    const current = () => { try { operation.check(); return true } catch { return false } }
    const parents = resolution ? [...resolution.tips].sort() : parentId ? [parentId] : []
    const contentJson = JSON.parse(JSON.stringify(content))
    const replay = await openBrowserReplayStorage(operation.scope, operation.signal, current)
    let pending: string | null
    try {
      pending = await replay.retryDocument(this.auth, keys, event =>
        event.header.project_id === projectId && event.header.stage_id === stageId
        && (!resolution || event.header.entity_id === resolution.entityId) && (replaySame(event.header.parents, parents) || (!resolution && parentId === null && event.header.parents.length === 1))
        && !!event.document && canonical(event.document.content_json) === canonical(contentJson))
    } finally { await replay.close() }
    if (!pending) await this.readRecoveryProject(projectId, operation.signal)
    const eventId = pending ?? await withReceivedBrowserAccountHistory({
      auth: this.auth, lease: operation.lease, scope: operation.scope, delivery: 'recovery', signal: operation.signal, current,
    }, async storage => {
      const snapshot = await storage.read()
      const manifest = snapshot.manifest
      if (!manifest || manifest.applied_cursor !== manifest.receive_cursor)
        throw new BrowserCloudReadError('unsupported_history')
      if (!(await this.documentWriteReady(operation.signal))) throw new BrowserCloudReadError('document_reader_required')
      const event = await operation.lease.use(async amk => {
        const inventory = documentPreparationInventory(snapshot)
        const owners = await authenticateDocumentTips(operation.scope, snapshot, amk, current)
        const matches = owners.filter(tips => tips.some(value => value.header.project_id === projectId && value.header.stage_id === stageId))
        const tips = (resolution ? matches.find(values => values[0]?.header.entity_id === resolution.entityId) : matches[0]) ?? []
        const selected = resolution ? tips.find(value => value.header.event_id === resolution.eventId) : tips[0]
        const existing = selected?.document
        const recordedParents = tips.map(value => value.header.event_id).sort()
        const recreate = !resolution && parentId === null && tips.length === 1 && !existing
        if (matches.length > 1 || (!resolution && tips.length > 1)
          || (!recreate && !replaySame(recordedParents, parents))
          || (resolution && (tips.length < 2 || !existing || selected?.header.stage_id !== stageId)))
          throw new BrowserCloudReadError('document_changed')
        const eventParents = recreate ? recordedParents : parents
        const metadata = snapshot.owners.find(value => value.owner_kind === 'project_metadata' && value.owner_id === projectId)
        const stage = stageId === null ? undefined : snapshot.owners.find(value =>
          value.owner_kind === 'stage' && value.project_id === projectId && value.stage_id === stageId)
        const metadataEventId = metadata?.tip_event_ids[0], stageEventId = stage?.tip_event_ids[0]
        if (!metadataEventId || metadata.tip_event_ids.length !== 1 || (stageId !== null && (!stageEventId || stage?.tip_event_ids.length !== 1)))
          throw new BrowserCloudReadError('unsupported_history')
        const stages = await readReplayStages(operation.scope, snapshot, projectId, amk, current)
        const target = stages.find(value => value.id === stageId)
        if (stageId !== null && !target) throw new BrowserCloudReadError('unsupported_history')
        const local = storage.contentAuthorOwner(this.auth, bindings, keys).local
        const source = await local.readSnapshot(operation.scope, projectId)
        const project = await local.withDecryptedSnapshot(operation.scope, source.token, async value => value.project)
        const now = canonicalizeSyncTimestamp(new Date().toISOString())
        const allocated = new Set(owners.flatMap(tips => tips.map(value => value.header.entity_id)))
        const id = tips[0]?.header.entity_id ?? await newCloudDocumentId(projectId, stageId, allocated)
        const revision = Math.max(0, ...tips.map(value => value.header.revision)) + 1
        const document: PortableDocument = existing ? { ...existing, content_json: contentJson } : {
          id, project_id: projectId, stage_id: stageId, title: target?.name ?? project.name,
          content_json: contentJson, content_format: 'tiptap-json/v1', created_at: now, extensions: {},
        }
        const event: DocumentEvent = { version: 1, mutation: 'upsert', deleted_at: null, document, header: {
          account_id: operation.scope.canonicalUserId, device_id: operation.scope.deviceId, project_id: projectId,
          stage_id: stageId, entity_id: id, event_id: crypto.randomUUID(), bootstrap_id: metadata.bootstrap_id,
          metadata_event_id: metadataEventId, stage_event_ids: stageEventId ? [stageEventId] : [], parents: eventParents,
          revision, generation: revision, operation: resolution ? 'resolution' : eventParents.length ? 'update' : 'create', updated_at: now,
        } }
        await verifyDocumentDependencies(operation.scope, { server_sequence: manifest.receive_cursor + 1, wire_item: '' },
          event, inventory, amk, current)
        return event
      })
      return storage.publishDocument(this.auth, keys, snapshot, event)
    })
    return this.readRecoveryProject(projectId, operation.signal, eventId)
  }

  async progressWriteReady(signal: AbortSignal): Promise<boolean> {
    const operation = this.unlockedSync(signal)
    return operation.request(token => encryptedSyncV3Api.webProgressWriteReady(token, operation.signal))
  }

  async gameWriteReady(signal: AbortSignal): Promise<boolean> {
    const operation = this.unlockedSync(signal)
    return operation.request(token => encryptedSyncV3Api.webGameWriteReady(token, operation.signal))
  }

  async saveGameShop(projectId: string, parentId: string, command: GameShopCommand, signal: AbortSignal) {
    const operation = this.unlockedSync(signal), keys = this.keys!
    const current = () => { try { operation.check(); return true } catch { return false } }
    command = structuredClone(command)
    const replay = await openBrowserReplayStorage(operation.scope, operation.signal, current)
    let retry: string | null
    try { retry = await replay.publishGameShop(this.auth, keys, command, parentId, true) }
    finally { await replay.close() }
    const eventId = retry ?? await withReceivedBrowserAccountHistory({
      auth: this.auth, lease: operation.lease, scope: operation.scope, delivery: 'recovery', signal: operation.signal, current,
    }, async storage => storage.publishGameShop(this.auth, keys, command, parentId))
    if (!eventId) throw new BrowserCloudReadError('unsupported_history')
    return this.readRecoveryProject(projectId, operation.signal, undefined, eventId)
  }

  /** Compose the same append/tombstone event as Desktop from verified current history. */
  async saveProgress(projectId: string, stageId: string | null, parentId: string,
    action: { total: number } | { remove: string }, signal: AbortSignal) {
    const operation = this.unlockedSync(signal), keys = this.keys!
    const current = () => { try { operation.check(); return true } catch { return false } }
    action = structuredClone(action)
    const symbolsFor = (total: number, unit: ProgressFact['unit']) => {
      const symbols = normalizeProgressTotal(total, unit) * UNIT_FACTORS[unit]
      if (!Number.isSafeInteger(Math.round(symbols * 1_000_000))) throw new RangeError('progress_precision_unsupported')
      return symbols.toFixed(6)
    }
    const replay = await openBrowserReplayStorage(operation.scope, operation.signal, current)
    let pending: string | null
    try {
      pending = await replay.retryProgress(this.auth, keys, event => {
        const header = event.header
        if (header.project_id !== projectId || header.stage_id !== stageId || event.selected_event_id !== parentId) return false
        if ('remove' in action) return header.operation === 'tombstone' && event.target_entry_id === action.remove
        const entry = event.entries[0]
        return header.operation === 'append' && !!entry && entry.new_total === symbolsFor(action.total, entry.unit)
      })
    } finally { await replay.close() }
    const eventId = pending ?? await withReceivedBrowserAccountHistory({
      auth: this.auth, lease: operation.lease, scope: operation.scope, delivery: 'recovery', signal: operation.signal, current,
    }, async (storage, snapshot) => {
      if (snapshot.manifest?.applied_cursor !== snapshot.manifest?.receive_cursor)
        throw new BrowserCloudReadError('unsupported_history')
      const row = snapshot.rows.find(value => value.event_id === parentId && value.state === 'progress_proven')
      if (!row) throw new BrowserCloudReadError('unsupported_history')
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
        if (!settings || settings.work_method !== 'manual' || !['active', 'активен'].includes(settings.status)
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
        const writingDay = now.toLocaleDateString('en-CA')
        return prepareProgressAppend(context, { entryId: crypto.randomUUID(), unit, totalSymbols: symbolsFor(action.total, unit), writingDay })
      })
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

  /** Atomically allocate a cloud slot and publish its encrypted Metadata genesis. */
  async createCloudProject(name: string, signal?: AbortSignal): Promise<{ projectId: string; serverSequence: number }> {
    const operation = this.unlockedSync(signal)
    if (this.projectCreateInFlight) throw new BrowserPersistenceError('writer_busy')
    this.projectCreateInFlight = true
    try {
      const legacyId = legacyPendingCloudProjectId(operation.scope.accountId)
      if (legacyId) {
        const old = await operation.storage.projects.read(operation.scope, legacyId)
        operation.check()
        if (!old || old.remote_state !== 'active') {
          return await stageCloudProjectMetadata(operation.scope, name, {
            auth: this.auth, bindings: operation.bindings, keys: this.keys!, storage: operation.storage,
          }, operation.signal)
        }
      }
      if (this.pendingProjectCreate && this.pendingProjectCreate.event.metadata?.name !== name.trim())
        throw new BrowserCloudReadError('retry_pending_project_create')
      const mode = await operation.request(token => encryptedSyncV2Api.capabilities(token, operation.signal))
      const registry = await operation.request(token => cloudProjectsApi.listBootstraps(token, operation.signal))
      if (mode.writer_transport_version !== 3) throw new BrowserCloudReadError('transport_v3_required')
      const canonicalUserId = operation.scope.canonicalUserId
      const pending = this.pendingProjectCreate ?? await operation.lease.use(amk =>
        createCloudProjectMetadata({ accountId: canonicalUserId, canonicalUserId, deviceId: crypto.randomUUID() }, name, amk))
      try { operation.check() } catch (error) {
        pending.object.nonce.fill(0); pending.object.ciphertext.fill(0)
        throw error
      }
      this.pendingProjectCreate = pending
      try {
        const h = pending.event.header
        const serverSequence = await this.submitWebMetadata(operation, pending.event, pending.object,
          { cursor: registry.current_cursor, epoch: mode.cutover_epoch, bootstrap: h.bootstrap_id })
        this.clearPendingProjectCreate()
        return { projectId: h.project_id, serverSequence }
      } catch (error) {
        if (error instanceof ApiError && ['cloud_project_limit_reached', 'web_metadata_snapshot_changed',
          'web_metadata_scope_invalid', 'sync_transport_mode_incompatible', 'limits_unavailable'].includes(error.code))
          this.clearPendingProjectCreate()
        throw error
      }
    } finally { this.projectCreateInFlight = false }
  }

  private clearPendingProjectCreate() {
    this.pendingProjectCreate?.object.nonce.fill(0)
    this.pendingProjectCreate?.object.ciphertext.fill(0)
    this.pendingProjectCreate = null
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
    this.clearPendingProjectCreate()
    this.pendingStage = null
    this.generation += 1
    this.controller?.abort()
    this.controller = null
    const keys = this.keys, storage = this.storage
    this.keys = null
    this.bindings = null
    this.storage = null
    if (clearIdentity) { this.identity = null; this.everUnlocked = false; this.legalStatus = null }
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

  async login(username: string, password: string, language: SupportedLanguage = 'ru'): Promise<BrowserIdentity | null> {
    this.assertWebRuntime()
    const context = await this.auth.login(username, password)
    try {
      const legal = await this.auth.authorized(token => this.legalTransport.status(token, language))
      this.legalStatus = legal.value
      if (legal.value.missing_required_document_ids.length) return null
      return await this.finishLogin(context)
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
    return await this.finishLogin(context)
  }

  async unlock(passphrase: string): Promise<AuthoritativeKeyContextLease> {
    this.assertWebRuntime()
    const context = this.auth.requireContext()
    await this.openFor(context)
    const keys = this.keys, identity = this.identity, generation = this.generation
    if (!keys || !identity) throw new BrowserPersistenceError('closed')
    const lease = await keys.unlockWithPassphrase(identity.local_account_id, passphrase)
    if (!this.auth.isCurrent(context) || generation !== this.generation || !lease.isCurrent()) {
      await keys.lock()
      throw new StaleAuthContextError()
    }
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
    if (this.auth.state === 'authenticated') this.everUnlocked = true
  }

  async logout(): Promise<void> {
    await this.auth.logout()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide)
    try { await this.logout() } finally { this.unsubscribe(); await this.revoke(true) }
  }
}
