import { sealDocumentForOutbox } from './documentOutbound'
import type { DocumentEvent } from '@/cloud/documentCodec'
import { decodeBase64Url } from '@/api/base64url'
import { ApiError } from '@/api/client'
import { openBrowserCanonicalObject } from './canonicalReaders'
import { commitGameBatch, authenticateReplayGames } from './gameApply'
import { prepareGameBatch } from './gamePrepare'
import { prepareGameShopAction, type GameShopCommand } from '@/cloud/gameShop'
import type { AccountGameBase, AccountGameEvent } from '@/cloud/gameCodec'
import { sealAccountGame } from './gameOutbound'
import { commitProgressEvent, authenticateReplayProgress, progressPreparationInventory } from './progressApply'
import { prepareProgressEvent, inspectPreparedProgressEvent } from './progressPrepare'
import { sealProgressForOutbox } from './progressOutbound'
import { transitionProgress } from '@/cloud/progressTransition'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { commitMapEvent, authenticateReplayMaps, mapPreparationInventory } from './mapApply'
import { prepareMapEvent, inspectPreparedMapEvent } from './mapPrepare'
import { commitDocumentEvent, authenticateReplayDocuments, documentPreparationInventory } from './documentApply'
import { prepareDocumentEvent, inspectPreparedDocumentGenesis } from './documentPrepare'
import { readStageInventory } from './stageApply'
import {BrowserContentNoteIntents} from './contentNoteIntents'
import {BrowserV10Recovery} from './v10Recovery'
import {assertReplayAuthorTransition} from './replayInventory'
import { BrowserNoteReaderReadiness } from './noteReaderReadiness'
import { BrowserDeviceRegistration } from './deviceRegistration'
import { applyReplayContentUpdate } from './replayContentUpdate'
import type { MetadataPort } from './replayMetadata'
import { assertReplayOwnerTransition, replayCoverage, migrateReplay, scheduleReplaySnapshot, type ReplaySnapshot } from './replayInventory'
import type { NormalUserAuthRuntime } from '@/auth/userAuth'
import type { AuthoritativeAccountBinding } from '@/auth/accountBinding'
import type { RuntimeKeyContext } from '@/auth/keyContext'
import { composeReplayMetadata, composeReplayOrderedContent, type ReplayMetadataResult, type ReplayStructuralResult, type ReplayInitialNoteResult } from './replayMetadata'
import { seedReplayNoteSource, type ReplaySourceSeedResult } from './replaySourceSeed'
import { prepareBrowserRemoteProjectImport } from './projectBindings'
import { authenticateSelfMetadataCreate } from './selfMetadataCreate'
import { validateBrowserMetadataHead } from './metadataApplyRecords'
import { isOwnMetadataBootstrap, retainedOwnMetadata } from './replayLegacyMetadata'
import { BrowserLocalAuthority } from './localAuthority'
import { cloudProjectsApi } from '@/api/cloudProjects'
import { encryptedSyncV2Api } from '@/api/encryptedSyncV2'
import { encryptedSyncV3Api, type V3Descriptor } from '@/api/encryptedSyncV3'
import type { LocalProjectRecord } from './localAuthorityRecords'
import { BrowserPersistenceError, persistenceError, runBrowserTransaction, type openBrowserPersistence } from './persistence'
import { BrowserSyncDurability, snapshotBrowserSyncScope, validateBrowserRetainedHistory,
  type BrowserOutboxRecord, type BrowserReceivedInboxRecord, type BrowserSyncScope, type BrowserSyncTransaction } from './syncDurability'
import { REPLAY_LIMITS, prepareReplayPage, recoveryRegistryExtends, replayAnchor, replaySame, replayUuid,
  type ReplayAnchor, type ReplayManifest } from './replayRecords'
import type { ReplaySourceSeedReference } from './replayRecords'

export const REPLAY_DATABASE_NAME = 'worta-web-replay'
export const REPLAY_DATABASE_VERSION = 12
type Schema = readonly [string, string | string[], ReadonlyArray<readonly [string, string | string[], boolean]>]
const previousSchema: readonly Schema[] = [
  ['identities', 'canonical_user_id', [['local_account_id', 'local_account_id', true], ['device_id', 'device_id', true]]],
  ['accountBindings', 'local_account_id', [['canonical_user_id', 'canonical_user_id', true]]],
  ['outbox', ['account_id', 'event_id'], [['ordinal', ['account_id', 'device_id', 'local_ordinal'], true], ['state', ['account_id', 'state', 'local_ordinal'], false]]],
  ['inbox', ['account_id', 'server_sequence'], [['event', ['account_id', 'event_id'], true], ['state', ['account_id', 'state', 'server_sequence'], false]]],
  ['cursors', ['account_id', 'device_id'], []],
  ['receipts', ['account_id', 'event_id'], [['server_sequence', ['account_id', 'server_sequence'], true]]],
  ['projectBindings', ['account_id', 'project_id'], [['bootstrap', ['account_id', 'bootstrap_id'], true]]],
  ['ownerHeads', ['account_id', 'owner_kind', 'owner_id'], []],
  ['localProjects', ['account_id', 'project_id'], []],
  ['localNotes', ['account_id', 'project_id', 'note_id'], [['identity', ['account_id', 'note_id'], true]]],
  ['legacyNoteHistory', ['account_id', 'project_id', 'note_id', 'record_kind', 'record_id'], [['event', ['account_id', 'event_id'], true]]],
  ['legacyNoteIntents', ['account_id', 'event_id'], [['note', ['account_id', 'project_id', 'note_id'], true], ['ordinal', ['account_id', 'device_id', 'local_ordinal'], true]]],
  ['replayManifest', ['account_id', 'device_id'], []],
]
const documentSchema: readonly Schema[] = [
  ['documentLedger', ['account_id', 'event_id'], [['sequence', ['account_id', 'server_sequence'], true]]],
  ['documentProjection', ['account_id', 'project_id', 'entity_id'], []],
]
const mapSchema: readonly Schema[] = [
  ['mapLedger', ['account_id', 'event_id'], [['sequence', ['account_id', 'server_sequence'], true]]],
  ['mapProjection', ['account_id', 'project_id', 'entity_id'], []],
]
const v7Schema = [...previousSchema, ...documentSchema]
const v8Schema = [...v7Schema, ...mapSchema]
const progressSchema: readonly Schema[] = [
  ['progressLedger', ['account_id', 'event_id'], [['sequence', ['account_id', 'server_sequence'], true]]],
  ['progressProjection', ['account_id', 'project_id', 'entity_id'], []],
]
const v9Schema = [...v8Schema, ...progressSchema]
const gameSchema: readonly Schema[] = [
  ['gameLedger', ['account_id', 'event_id'], [['sequence', ['account_id', 'server_sequence'], true]]],
  ['gameProjection', ['account_id', 'project_id', 'entity_id'], []],
]
const schema = [...v9Schema, ...gameSchema]
const names = schema.map(([name]) => name)
function fail(): never { throw new BrowserPersistenceError('corrupt_record') }
const range = (account: string) => IDBKeyRange.bound([account], [account, []])
export type { ReplaySnapshot } from './replayInventory'

function validateSchema(database: IDBDatabase, upgrade?: IDBTransaction, expected: readonly Schema[] = schema): void {
  const expectedNames = expected.map(([name]) => name)
  if (!upgrade && database.version !== REPLAY_DATABASE_VERSION || !replaySame([...database.objectStoreNames].sort(), [...expectedNames].sort())) throw new BrowserPersistenceError('unsupported_version')
  const transaction = upgrade ?? database.transaction(expectedNames, 'readonly')
  for (const [name, path, indexes] of expected) {
    const store = transaction.objectStore(name)
    if (!replaySame(store.keyPath, path) || store.autoIncrement || store.indexNames.length !== indexes.length) fail()
    for (const [index, key, unique] of indexes) {
      if (!store.indexNames.contains(index)) fail()
      const value = store.index(index)
      if (!replaySame(value.keyPath, key) || value.unique !== unique || value.multiEntry) fail()
    }
  }
}

function openDatabase(signal: AbortSignal, current: () => boolean): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest, failed = false
    const stop = (error: unknown) => { failed = true; signal.removeEventListener('abort', cancel); try { request?.transaction?.abort() } catch { /* Already aborted. */ } reject(persistenceError(error)) }
    const cancel = () => stop(new BrowserPersistenceError('closed'))
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) { cancel(); return }
    try { request = indexedDB.open(REPLAY_DATABASE_NAME, REPLAY_DATABASE_VERSION) } catch (error) { stop(error); return }
    request.onblocked = () => stop(new BrowserPersistenceError('upgrade_blocked'))
    request.onerror = () => stop(request.error)
    request.onupgradeneeded = event => {
      try {
        if (failed || signal.aborted || !current() || event.oldVersion < 0 || event.oldVersion >= REPLAY_DATABASE_VERSION) throw new BrowserPersistenceError('unsupported_version')
        if (event.oldVersion === 10 || event.oldVersion === 11) {
          validateSchema(request.result, request.transaction!)
          migrateReplay(request.transaction!, names, () => {
            if (signal.aborted || !current()) throw new BrowserPersistenceError('closed')
          }, stop, 6)
          return
        }
        if (event.oldVersion !== 0) {
          validateSchema(request.result, request.transaction!, event.oldVersion === 9 ? v9Schema : event.oldVersion === 8 ? v8Schema : event.oldVersion === 7 ? v7Schema : previousSchema)
          for (const [name, keyPath, indexes] of (event.oldVersion === 9 ? gameSchema : event.oldVersion === 8 ? [...progressSchema, ...gameSchema] : event.oldVersion === 7 ? [...mapSchema, ...progressSchema, ...gameSchema] : [...documentSchema, ...mapSchema, ...progressSchema, ...gameSchema])) {
            const store = request.result.createObjectStore(name, { keyPath })
            for (const [index, path, unique] of indexes) store.createIndex(index, path, { unique })
          }
          migrateReplay(request.transaction!, (event.oldVersion === 9 ? v9Schema : event.oldVersion === 8 ? v8Schema : event.oldVersion === 7 ? v7Schema : previousSchema).map(([name]) => name), () => { if (signal.aborted || !current()) throw new BrowserPersistenceError('closed') }, stop, Math.min(event.oldVersion, 6) as 1 | 2 | 3 | 4 | 5 | 6)
          return
        }
        for (const [name, keyPath, indexes] of schema) {
          const store = request.result.createObjectStore(name, { keyPath })
          for (const [index, path, unique] of indexes) store.createIndex(index, path, { unique })
        }
      } catch (error) { stop(error) }
    }
    request.onsuccess = () => {
      signal.removeEventListener('abort', cancel)
      if (failed || signal.aborted) { request.result.close(); reject(new BrowserPersistenceError('closed')); return }
      try { validateSchema(request.result); resolve(request.result) }
      catch (error) { request.result.close(); reject(persistenceError(error)) }
    }
  })
}

/** Separate reconstructible encrypted replay cache; only the approved real owners may add proofs. */
class BrowserReplayStorage {
  private closed = false
  private readonly active = new Set<IDBTransaction>()
  private readonly cancel = () => { void this.close() }
  constructor(private readonly db: IDBDatabase, private readonly scope: BrowserSyncScope, private readonly signal: AbortSignal,
    private readonly current: () => boolean, private readonly release: () => void, private readonly flight: () => Promise<unknown>, private readonly cleanup: () => void) {
    signal.addEventListener('abort', this.cancel, { once: true })
    db.onversionchange = this.cancel
    db.onclose = this.cancel
  }
  private check(): void { if (this.closed || this.signal.aborted || !this.current()) throw new BrowserPersistenceError('closed') }
  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true; this.signal.removeEventListener('abort', this.cancel); this.cleanup()
      for (const transaction of this.active) { try { transaction.abort() } catch { /* Native transaction already ended. */ } }
      this.db.close(); this.release()
    }
    await this.flight().catch(() => undefined)
  }
  private run<T>(mode: IDBTransactionMode, schedule: (tx: IDBTransaction, result: (value: T) => void, abort: (error: unknown) => void) => void): Promise<T> {
    this.check()
    return runBrowserTransaction<T>(this.db, names, mode === 'readonly' ? 'readonly' : 'readwrite', (tx, result, abort) => {
      this.check(); schedule(tx, value => { this.check(); result(value) }, abort)
    }, (tx, completion) => {
      this.active.add(tx)
      void completion.finally(() => this.active.delete(tx)).catch(() => undefined)
    }).then(value => { this.check(); return value }).catch(error => { this.check(); throw error })
  }
  private load(tx: IDBTransaction, result: (value: ReplaySnapshot) => void, abort: (error: unknown) => void): void {
    scheduleReplaySnapshot(tx, this.scope, () => this.check(), result, abort)
  }
  read(): Promise<ReplaySnapshot> { return this.run('readonly', (tx, result, abort) => this.load(tx, result, abort)) }

  async publishGameShop(auth: NormalUserAuthRuntime, keys: RuntimeKeyContext,
    command: GameShopCommand, parentId: string, retryOnly = false): Promise<string | null> {
    command = structuredClone(command)
    const context = auth.requireContext(), lease = keys.leaseForAccount(this.scope.accountId)
    const current = () => !this.signal.aborted && auth.isCurrent(context) && !!lease?.isCurrent()
    if (!lease || context.userId !== this.scope.canonicalUserId || !current()) throw new BrowserPersistenceError('closed')
    const expected = await this.read(), manifest = expected.manifest
    if (!manifest || manifest.phase !== 'received' || manifest.applied_cursor !== manifest.receive_cursor) {
      if (retryOnly && !(expected.author?.out.length)) return null
      throw new BrowserPersistenceError('stale_authority')
    }
    const proven = new Set(expected.rows.filter(row => row.state === 'game_proven').map(row => row.event_id))
    const unresolved = (expected.author?.out as BrowserOutboxRecord[] | undefined)?.filter(item =>
      !proven.has(item.event_id) && JSON.parse(item.raw_body).items[0].event.entity_type === 'account_game') ?? []
    if (unresolved.length > 1) throw new BrowserPersistenceError('conflicting_record')
    let item = unresolved[0]
    if (item) {
      const wire = JSON.parse(item.raw_body).items[0]
      await lease.use(async amk => {
        const nonce = decodeBase64Url(wire.object.nonce), ciphertext = decodeBase64Url(wire.object.ciphertext)
        try {
          const event = await openBrowserCanonicalObject(amk, { accountId: this.scope.canonicalUserId, projectId: null,
            entityId: wire.event.entity_id, entityType: 'account_game', eventId: item!.event_id },
          { ...wire.object, nonce, ciphertext }) as AccountGameEvent
          const { action, header } = event
          if (header.device_id !== this.scope.deviceId || header.updated_at !== wire.event.updated_at
            || header.revision !== wire.event.revision || header.parents[0] !== parentId
            || action.kind !== 'inventory' || action.operation !== command.operation || action.category !== command.category
            || action.item_id !== command.item_id || action.count !== command.count) {
            throw new BrowserPersistenceError('stale_authority')
          }
        } finally { nonce.fill(0); ciphertext.fill(0) }
      })
      if (item.state === 'accepted') return item.event_id
    } else if (retryOnly) return null
    const gate = await auth.authorized(token => encryptedSyncV3Api.webGameWriteReady(token, this.signal))
    if (!current() || !gate.value) throw new BrowserPersistenceError('unsupported_local_source')
    if (!item) {
      const raw = await lease.use(async amk => {
        const owner = (await authenticateReplayGames(this.scope, expected, amk, current))
          .find(value => value.event.header.scope === 'account')
        if (!owner || owner.event.header.event_id !== parentId) throw new BrowserPersistenceError('stale_authority')
        const event = prepareGameShopAction(owner.state as AccountGameBase, owner.event as AccountGameEvent,
          this.scope.deviceId, command, new Date().toISOString(), crypto.randomUUID())
        return sealAccountGame(this.scope, event, amk)
      })
      const [queued] = await new BrowserSyncDurability(this.onlineAuthorTransaction(expected, current)).enqueue(this.scope, [raw])
      item = queued?.item
      if (!item) throw new BrowserPersistenceError('closed')
    }
    const staged = await this.read()
    if (!current() || !staged.author?.out.some(value => replaySame(value, item)) || !replaySame(staged.manifest?.anchor, manifest.anchor)) {
      throw new BrowserPersistenceError('stale_authority')
    }
    const pending = item
    const response = await auth.authorized(token => encryptedSyncV3Api.pushSealedAccountGame(token, pending.event_id, pending.raw_body,
      this.signal, { cursor: manifest.anchor.registry.current_cursor, epoch: manifest.anchor.transport.cutover_epoch, parentId }))
      .catch(async error => {
        if (current() && error instanceof ApiError && error.status === 409
          && ['web_game_snapshot_changed', 'web_game_parent_changed'].includes(error.code)) {
          await this.discardRejectedPublication(staged, pending, current)
        }
        throw error
      })
    if (!current()) throw new BrowserPersistenceError('closed')
    await new BrowserSyncDurability(this.onlineAuthorTransaction(staged, current)).commitUploadAcceptance(this.scope, pending, response.value)
    return pending.event_id
  }

  /** A live save only. The retained body supports idempotency, never a background upload. */
  async publishProgress(auth: NormalUserAuthRuntime, keys: RuntimeKeyContext, expected: ReplaySnapshot, event: ProgressEvent) {
    event = structuredClone(event)
    const context = auth.requireContext(), lease = keys.leaseForAccount(this.scope.accountId)
    const current = () => !this.signal.aborted && auth.isCurrent(context) && !!lease?.isCurrent()
    if (!lease || context.userId !== this.scope.canonicalUserId || !current() || !expected.manifest
      || expected.manifest.phase !== 'received' || expected.manifest.applied_cursor !== expected.manifest.receive_cursor
      || !replaySame(await this.read(), expected)) throw new BrowserPersistenceError('stale_authority')
    const proven = new Set(expected.rows.filter(row => row.state === 'progress_proven').map(row => row.event_id))
    if (expected.author?.out.some(value => {
      const item = value as { event_id: string; raw_body: string }
      return JSON.parse(item.raw_body).items[0].event.entity_type === 'progress' && !proven.has(item.event_id)
    })) throw new BrowserPersistenceError('stale_authority')
    const parent = expected.rows.find(row => row.state === 'progress_proven' && row.event_id === event.header.parents[0])
    if (!parent || event.header.parents.length !== 1) throw new BrowserPersistenceError('missing_history')
    const gate = await auth.authorized(token => encryptedSyncV3Api.webProgressWriteReady(token, this.signal))
    if (!gate.value) throw new BrowserPersistenceError('unsupported_local_source')
    const raw = await lease.use(async amk => {
      const inventory = progressPreparationInventory(expected)
      const plan = inspectPreparedProgressEvent(await prepareProgressEvent(this.scope, parent, inventory, amk, current), this.scope, inventory)
      const chain = (await authenticateReplayProgress(this.scope, expected, amk, current)).find(value =>
        value.project_id === event.header.project_id && value.stage_id === event.header.stage_id)
      if (!chain || chain.conflicted || chain.migration || chain.event_id !== parent.event_id
        || event.header.entity_id !== plan.event.header.entity_id || event.header.bootstrap_id !== plan.event.header.bootstrap_id
        || event.header.revision !== plan.event.header.revision + 1) throw new BrowserPersistenceError('stale_authority')
      transitionProgress(event, plan.projection)
      return sealProgressForOutbox(this.scope, event, amk)
    })
    const [queued] = await new BrowserSyncDurability(this.onlineAuthorTransaction(expected, current)).enqueue(this.scope, [raw])
    if (!queued || !current()) throw new BrowserPersistenceError('closed')
    return this.sendProgress(auth, await this.read(), queued.item, parent.event_id, current)
  }

  async publishDocument(auth: NormalUserAuthRuntime, keys: RuntimeKeyContext, expected: ReplaySnapshot, event: DocumentEvent) {
    event = structuredClone(event)
    const context = auth.requireContext(), lease = keys.leaseForAccount(this.scope.accountId)
    const current = () => !this.signal.aborted && auth.isCurrent(context) && !!lease?.isCurrent()
    if (!lease || !current() || context.userId !== this.scope.canonicalUserId || !expected.manifest
      || expected.manifest.applied_cursor !== expected.manifest.receive_cursor)
      throw new BrowserPersistenceError('stale_authority')
    const applied = new Set(expected.rows.map(row => row.event_id))
    if (expected.author?.out.some(value => !applied.has((value as BrowserOutboxRecord).event_id)))
      throw new BrowserPersistenceError('stale_authority')
    const raw = await lease.use(amk => sealDocumentForOutbox(this.scope, event, amk))
    const [queued] = await new BrowserSyncDurability(this.onlineAuthorTransaction(expected, current)).enqueue(this.scope, [raw])
    if (!queued || !current()) throw new BrowserPersistenceError('closed')
    return this.sendOnline(auth, await this.read(), queued.item, this.documentParentPin(expected, event), current, 'document')
  }

  private documentParentPin(snapshot: ReplaySnapshot, event: DocumentEvent) {
    const parents = new Set(event.header.parents)
    const last = snapshot.rows.filter(row => parents.has(row.event_id)).at(-1)
    if (parents.size && !last) throw new BrowserPersistenceError('missing_history')
    return last?.event_id ?? null
  }

  /** Explicit retry of the same save. Never constructs a replacement event ID. */
  async retryDocument(auth: NormalUserAuthRuntime, keys: RuntimeKeyContext, matches: (event: DocumentEvent) => boolean) {
    const expected = await this.read()
    const applied = new Set(expected.rows.filter(row => row.state === 'document_proven').map(row => row.event_id))
    const unresolved = (expected.author?.out as BrowserOutboxRecord[] | undefined)?.filter(item =>
      !applied.has(item.event_id) && JSON.parse(item.raw_body).items[0].event.entity_type === 'document') ?? []
    if (!unresolved.length) return null
    if (unresolved.length !== 1) throw new BrowserPersistenceError('conflicting_record')
    const context = auth.requireContext(), lease = keys.leaseForAccount(this.scope.accountId)
    const current = () => !this.signal.aborted && auth.isCurrent(context) && !!lease?.isCurrent()
    if (!lease || context.userId !== this.scope.canonicalUserId || !current()) throw new BrowserPersistenceError('closed')
    const item = unresolved[0]!, wire = JSON.parse(item.raw_body).items[0]
    const parentId = await lease.use(async amk => {
      const nonce = decodeBase64Url(wire.object.nonce), ciphertext = decodeBase64Url(wire.object.ciphertext)
      try {
        const event = await openBrowserCanonicalObject(amk, { accountId: this.scope.canonicalUserId,
          projectId: wire.event.project_id, entityId: wire.event.entity_id, entityType: 'document', eventId: item.event_id },
        { ...wire.object, nonce, ciphertext }) as DocumentEvent
        if (event.header.device_id !== this.scope.deviceId || event.header.revision !== wire.event.revision
          || event.header.updated_at !== wire.event.updated_at || !matches(event))
          throw new BrowserPersistenceError('stale_authority')
        return this.documentParentPin(expected, event)
      } finally { nonce.fill(0); ciphertext.fill(0) }
    })
    if (item.state === 'accepted') return item.event_id
    const gate = await auth.authorized(token => encryptedSyncV3Api.webDocumentWriteReady(token, this.signal))
    if (!gate.value) throw new BrowserPersistenceError('unsupported_local_source')
    return this.sendOnline(auth, expected, item, parentId, current, 'document')
  }

  /** Explicit retry of the same save. Never constructs a replacement event ID. */
  async retryProgress(auth: NormalUserAuthRuntime, keys: RuntimeKeyContext, matches: (event: ProgressEvent) => boolean) {
    const expected = await this.read()
    const applied = new Set(expected.rows.filter(row => row.state === 'progress_proven').map(row => row.event_id))
    const unresolved = (expected.author?.out as BrowserOutboxRecord[] | undefined)?.filter(item =>
      !applied.has(item.event_id) && JSON.parse(item.raw_body).items[0].event.entity_type === 'progress') ?? []
    if (!unresolved.length) return null
    if (unresolved.length !== 1) throw new BrowserPersistenceError('conflicting_record')
    const context = auth.requireContext(), lease = keys.leaseForAccount(this.scope.accountId)
    const current = () => !this.signal.aborted && auth.isCurrent(context) && !!lease?.isCurrent()
    if (!lease || context.userId !== this.scope.canonicalUserId || !current()) throw new BrowserPersistenceError('closed')
    const item = unresolved[0]!, wire = JSON.parse(item.raw_body).items[0]
    const parentId = await lease.use(async amk => {
      const nonce = decodeBase64Url(wire.object.nonce), ciphertext = decodeBase64Url(wire.object.ciphertext)
      try {
        const event = await openBrowserCanonicalObject(amk, { accountId: this.scope.canonicalUserId,
          projectId: wire.event.project_id, entityId: wire.event.entity_id, entityType: 'progress', eventId: item.event_id },
        { ...wire.object, nonce, ciphertext }) as ProgressEvent
        if (event.header.device_id !== this.scope.deviceId || event.header.revision !== wire.event.revision
          || event.header.updated_at !== wire.event.updated_at || !event.selected_event_id || !matches(event))
          throw new BrowserPersistenceError('stale_authority')
        return event.selected_event_id
      } finally { nonce.fill(0); ciphertext.fill(0) }
    })
    if (item.state === 'accepted') return item.event_id
    const gate = await auth.authorized(token => encryptedSyncV3Api.webProgressWriteReady(token, this.signal))
    if (!gate.value) throw new BrowserPersistenceError('unsupported_local_source')
    return this.sendProgress(auth, expected, item, parentId, current)
  }

  private async sendProgress(auth: NormalUserAuthRuntime, staged: ReplaySnapshot, item: BrowserOutboxRecord,
    parentId: string, current: () => boolean) {
    return this.sendOnline(auth, staged, item, parentId, current, 'progress')
  }

  private async sendOnline(auth: NormalUserAuthRuntime, staged: ReplaySnapshot, item: BrowserOutboxRecord,
    parentId: string | null, current: () => boolean, family: 'progress' | 'document') {
    const manifest = staged.manifest
    if (!manifest || !current() || !replaySame(await this.read(), staged)) throw new BrowserPersistenceError('stale_authority')
    const pin = { cursor: manifest.anchor.registry.current_cursor, epoch: manifest.anchor.transport.cutover_epoch, parentId }
    const response = await auth.authorized(token => family === 'document'
      ? encryptedSyncV3Api.pushSealedDocument(token, item.event_id, item.raw_body, this.signal, pin)
      : encryptedSyncV3Api.pushSealedProgress(token, item.event_id, item.raw_body, this.signal, { ...pin, parentId: parentId! }))
      .catch(async error => {
        if (current() && error instanceof ApiError && error.status === 409
          && [`web_${family}_snapshot_changed`, `web_${family}_parent_changed`].includes(error.code))
          await this.discardRejectedPublication(staged, item, current)
        throw error
      })
    if (!current()) throw new BrowserPersistenceError('closed')
    await new BrowserSyncDurability(this.onlineAuthorTransaction(staged, current)).commitUploadAcceptance(this.scope, item, response.value)
    return item.event_id
  }

  private async discardRejectedPublication(staged: ReplaySnapshot, item: BrowserOutboxRecord, current: () => boolean) {
    // The scoped API returns these conflicts only before inserting an event.
    // An unknown network outcome must keep the sealed body for exact retry.
    await this.run<void>('readwrite', (tx, result, abort) => this.load(tx, before => {
      try {
        if (!current() || !replaySame(before, staged) || !before.manifest || !before.author || !before.checkpoint
          || before.checkpoint.next_local_ordinal !== item.local_ordinal + 1 || item.state !== 'sealed'
          || !before.author.out.some(row => replaySame(row, item))
          || before.rows.some(row => row.event_id === item.event_id)
          || before.author.receipts.some(receipt => (receipt as {event_id: string}).event_id === item.event_id))
          throw new BrowserPersistenceError('stale_authority')
        const checkpoint = { ...before.checkpoint, next_local_ordinal: item.local_ordinal }
        const manifest = { ...before.manifest, revision: before.manifest.revision + 1 }
        const out = before.author.out.filter(row => !replaySame(row, item))
        const author = out.length || before.author.receipts.length || before.author.intents.length ? { ...before.author, out } : undefined
        tx.objectStore('outbox').delete([this.scope.accountId, item.event_id])
        tx.objectStore('cursors').put({ ...checkpoint, record_version: 1, account_id: this.scope.accountId, device_id: this.scope.deviceId })
        tx.objectStore('replayManifest').put(manifest)
        this.load(tx, after => {
          try {
            const expected = { ...before, checkpoint, manifest }
            if (author) expected.author = author
            else delete expected.author
            if (!current() || !replaySame(after, expected)) fail()
            result(undefined)
          } catch (error) { abort(error) }
        }, abort)
      } catch (error) { abort(error) }
    }, abort))
  }

  private onlineAuthorTransaction(base: ReplaySnapshot, current: () => boolean): BrowserSyncTransaction {
    return (scope, _stores, mode, schedule) => {
      if (!replaySame(scope, this.scope) || mode !== 'readwrite' || !current()) fail()
      return this.run(mode, (tx, result, abort) => this.load(tx, before => {
        try {
          if (!current() || !replaySame(before, base) || !base.manifest) throw new BrowserPersistenceError('stale_authority')
          schedule(tx, value => {
            try {
              if (!current()) throw new BrowserPersistenceError('closed')
              tx.objectStore('replayManifest').put({ ...base.manifest!, revision: base.manifest!.revision + 1 })
              this.load(tx, after => { try { assertReplayAuthorTransition(before, after); result(value) } catch (error) { abort(error) } }, abort)
            } catch (error) { abort(error) }
          }, abort)
        } catch (error) { abort(error) }
      }, abort))
    }
  }
  applyMetadata(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext): Promise<ReplayMetadataResult> {
    return this.applyOwners(auth, bindings, keys, false) as Promise<ReplayMetadataResult>
  }
  applyStructure(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext): Promise<ReplayStructuralResult> {
    return this.applyOwners(auth, bindings, keys, true) as Promise<ReplayStructuralResult>
  }
  async applyInitialNotes(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext): Promise<ReplayInitialNoteResult> {
    const snapshot = await this.read(), projects = new Set(snapshot.rows.filter(row => JSON.parse(row.wire_item).event.entity_type === 'note')
      .map(row => JSON.parse(row.wire_item).event.project_id as string))
    // All source admissions finish before the first Note outcome. A later restart
    // never needs to recreate one from an already mutated source.
    for (const projectId of projects) if (!snapshot.bindings.some(binding => binding.project_id === projectId)) {
      await this.seedNoteSource(projectId, auth, bindings, keys)
      await this.admitInitialNoteBinding(projectId, auth, keys)
    }
    return this.applyOwners(auth, bindings, keys, true, true) as Promise<ReplayInitialNoteResult>
  }
  private async admitInitialNoteBinding(projectId: string, auth: NormalUserAuthRuntime, keys: RuntimeKeyContext, delivery: 'ordinary' | 'recovery' = 'ordinary'): Promise<void> {
    const stop = () => { void this.close() }
    const unAuth = auth.onInvalidated(stop), unKey = keys.onInvalidated(stop)
    try {
      const context = auth.requireContext(), lease = keys.leaseForAccount(this.scope.accountId)
      const check = () => { this.check(); if (!auth.isCurrent(context) || !lease?.isCurrent() || lease.localAccountId !== this.scope.accountId
        || lease.canonicalUserId !== this.scope.canonicalUserId || lease.authEpoch !== context.authEpoch) throw new BrowserPersistenceError('closed') }
      check()
      const before = await this.read(), manifest = before.manifest, seed = manifest?.source_seeds?.find(value => value.project_id === projectId)
      if (!manifest || !seed || !before.sources?.some(value => value.project_id === projectId) || before.bindings.some(value => value.project_id === projectId)
        || before.rows.some(row => row.state !== 'received' && (delivery !== 'recovery' || JSON.parse(row.wire_item).event.project_id === projectId)))
        throw new BrowserPersistenceError('stale_authority')
      const server = async () => {
        check()
        const registry = await auth.authorized(token => cloudProjectsApi.listBootstraps(token, this.signal)); check()
        const mode = await auth.authorized(token => encryptedSyncV2Api.capabilities(token, this.signal)); check()
        if (!replaySame(replayAnchor(registry.value, mode.value), manifest.anchor)) throw new BrowserPersistenceError('stale_authority')
        const tail = await auth.authorized(token => delivery === 'recovery'
          ? encryptedSyncV3Api.recoveryRaw(token, manifest.anchor.registry.current_cursor, 1, manifest.anchor.registry.current_cursor, manifest.anchor.transport.cutover_epoch, this.signal)
          : encryptedSyncV3Api.pullRaw(token, this.scope.deviceId, manifest.anchor.registry.current_cursor, 1, this.signal)); check()
        const { page } = prepareReplayPage(tail.value, manifest.anchor.registry.current_cursor, this.scope, manifest.anchor)
        if (page.items.length || page.has_more) throw new BrowserPersistenceError('stale_authority')
      }
      await server()
      const record = prepareBrowserRemoteProjectImport(this.scope, { project_id: projectId, bootstrap_id: seed.bootstrap_id,
        remote_state: 'active', remote_high_water: manifest.anchor.registry.current_cursor })
      await this.run('readwrite', (tx, result, abort) => this.load(tx, now => {
        try {
          check()
          if (!replaySame(now, before)) throw new BrowserPersistenceError('stale_authority')
          tx.objectStore('projectBindings').add(record)
          result(undefined)
        } catch (error) { abort(error) }
      }, abort))
    } finally { unAuth(); unKey() }
  }
  seedNoteSource(projectId: string, auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding,
    keys: RuntimeKeyContext, delivery: 'ordinary' | 'recovery' = 'ordinary'): Promise<ReplaySourceSeedResult> {
    const stop = () => { void this.close() }
    const unAuth = auth.onInvalidated(stop), unKey = keys.onInvalidated(stop)
    return seedReplayNoteSource({ read: () => this.read(), readSource: async (expected, projectId) => {
      const transaction: BrowserSyncTransaction = (scope, _stores, mode, schedule) => {
        if (!replaySame(scope, this.scope) || mode !== 'readonly') fail()
        return this.run(mode, (tx, result, abort) => this.load(tx, before => {
          try { if (!replaySame(before, expected)) throw new BrowserPersistenceError('stale_authority'); schedule(tx, result, abort) }
          catch (error) { abort(error) }
        }, abort))
      }
      const local = new BrowserLocalAuthority(transaction).bind(auth, bindings, keys)
      const source = await local.readSnapshot(this.scope, projectId)
      const project = await local.withDecryptedSnapshot(this.scope, source.token, async value => structuredClone(value.project))
      return { source, project }
    }, commit: async (expected: ReplaySnapshot, row: LocalProjectRecord,
      reference: ReplaySourceSeedReference, server: () => Promise<void>) => {
      await server()
      await this.run('readwrite', (tx, result, abort) => this.load(tx, before => {
        try {
          if (!replaySame(before, expected) || !before.manifest || before.manifest.revision === Number.MAX_SAFE_INTEGER
            || before.sources?.some(source => source.project_id === row.project_id)
            || before.manifest.source_seeds?.some(seed => seed.project_id === row.project_id)) throw new BrowserPersistenceError('stale_authority')
          const writes = [tx.objectStore('localProjects').add(row), tx.objectStore('replayManifest').put({ ...before.manifest,
            source_seeds: [...before.manifest.source_seeds!, reference], revision: before.manifest.revision + 1 })]
          writes.forEach(write => { write.onsuccess = () => { try { this.check() } catch (error) { abort(error) } } })
          result(undefined)
        } catch (error) { abort(error) }
      }, abort))
    } }, this.scope, projectId, this.signal, () => { try { this.check(); return true } catch { return false } },
    auth, bindings, keys, delivery).finally(() => { unAuth(); unKey() })
  }
  private applyOwners(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext, structural: boolean, initialNotes = false) {
    const stop = () => { void this.close() }
    const unAuth = auth.onInvalidated(stop), unKey = keys.onInvalidated(stop)
    return composeReplayMetadata(this.ownerPort(), this.scope, this.signal, () => { try { this.check(); return true } catch { return false } }, auth, bindings, keys, structural, initialNotes).finally(() => { unAuth(); unKey() })
  }
  applyContentUpdate(sequence: number, auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const stop = () => { void this.close() }
    const unAuth = auth.onInvalidated(stop), unKey = keys.onInvalidated(stop)
    return applyReplayContentUpdate(this.ownerPort(), this.scope, sequence, this.signal,
      () => { try { this.check(); return true } catch { return false } }, auth, bindings, keys).finally(() => { unAuth(); unKey() })
  }
  async applyOrderedContentUpdate(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const stop = () => { void this.close() }
    const unAuth = auth.onInvalidated(stop), unKey = keys.onInvalidated(stop)
    try {
      const snapshot = await this.read(), projects = new Set(snapshot.rows.filter(row => JSON.parse(row.wire_item).event.entity_type === 'note')
        .map(row => JSON.parse(row.wire_item).event.project_id as string))
      for (const projectId of projects) if (!snapshot.bindings.some(binding => binding.project_id === projectId)) {
        await this.seedNoteSource(projectId, auth, bindings, keys)
        await this.admitInitialNoteBinding(projectId, auth, keys)
      }
      return await composeReplayOrderedContent(this.ownerPort(), this.scope, this.signal,
        () => { try { this.check(); return true } catch { return false } }, auth, bindings, keys)
    } finally { unAuth(); unKey() }
  }
  /** Internal owner binding only. No UI composition, upload, capability or writer grant. */
  contentAuthorOwner(auth:NormalUserAuthRuntime,bindings:AuthoritativeAccountBinding,keys:RuntimeKeyContext){
    const current=()=>{try{this.check();return true}catch{return false}}
    const transaction:BrowserSyncTransaction=async(scope,_stores,mode,schedule)=>{
      if(!replaySame(scope,this.scope))fail()
      return this.run(mode,(tx,result,abort)=>this.load(tx,before=>{
        try{if(mode==='readwrite'&&(!before.manifest||before.manifest.phase!=='received'||before.manifest.revision===Number.MAX_SAFE_INTEGER||!before.noteHistory?.some(r=>r.record_kind==='resolution'||r.record_kind==='group')))throw new BrowserPersistenceError('unsupported_local_source')
          schedule(tx,value=>{
          if(mode==='readonly'){result(value);return}
          this.load(tx,unchanged=>{try{
            if(replaySame(before,unchanged)){result(value);return}
            tx.objectStore('replayManifest').put({...before.manifest!,revision:before.manifest!.revision+1})
            this.load(tx,after=>{try{assertReplayAuthorTransition(before,after);result(value)}catch(e){abort(e)}},abort)
          }catch(e){abort(e)}},abort)
        },abort)}catch(e){abort(e)}
      },abort))
    }
    return new BrowserContentNoteIntents(transaction,new BrowserLocalAuthority(transaction),current).bind(auth,bindings,keys)
  }
  /** Exact accepted author echo only, through the normal authenticated pull (and its reader gate). */
  async receiveContentAuthorEcho(auth:NormalUserAuthRuntime,bindings:AuthoritativeAccountBinding,keys:RuntimeKeyContext){
    const stop=()=>{void this.close()},unAuth=auth.onInvalidated(stop),unKey=keys.onInvalidated(stop)
    try{
    const context=auth.requireContext(),lease=keys.leaseForAccount(this.scope.accountId),before=await this.read()
    const check=()=>{this.check();if(!auth.isCurrent(context)||!lease?.isCurrent()||context.userId!==this.scope.canonicalUserId)throw new BrowserPersistenceError('closed')}
    check();await this.contentAuthorOwner(auth,bindings,keys).authority.authenticate(this.scope);check()
    const registry=await auth.authorized(token=>cloudProjectsApi.listBootstraps(token,this.signal));check()
    const mode=await auth.authorized(token=>encryptedSyncV2Api.capabilities(token,this.signal));check()
    const anchor=replayAnchor(registry.value,mode.value),previous=before.manifest!
    if(previous&&replaySame(anchor,previous.anchor)&&(before.rows.at(-1)?.state==='content_note_self_echo_proven'||before.rows.at(-1)?.state==='note_resolution_proven'&&JSON.parse(before.rows.at(-1)!.wire_item).event.device_id===this.scope.deviceId)){
      await this.applyOrderedContentUpdate(auth,bindings,keys);check()
      return {committed_cursor:previous.receive_cursor,new_events:0,replayed_events:1,has_more:false}
    }
    if(!previous||previous.phase!=='received'||previous.applied_cursor!==previous.receive_cursor||anchor.registry.current_cursor!==previous.receive_cursor+1
      ||!replaySame(anchor.transport,previous.anchor.transport)||!replaySame(anchor.registry.projects,previous.anchor.registry.projects))fail()
    const response=await auth.authorized(token=>encryptedSyncV3Api.pullRaw(token,this.scope.deviceId,previous.receive_cursor,100,this.signal));check()
    const {page}=prepareReplayPage(response.value,previous.receive_cursor,this.scope,anchor)
    const item=page.items[0],receipt=before.author?.receipts.find((r:any)=>r.event_id===item?.event.event_id) as {server_sequence:number}|undefined
    if(page.items.length!==1||page.has_more||!receipt||receipt.server_sequence!==page.next_cursor||item!.event.device_id!==this.scope.deviceId)fail()
    const transaction:BrowserSyncTransaction=(scope,_stores,_mode,schedule)=>this.run('readwrite',(tx,result,abort)=>this.load(tx,now=>{
      try{check();if(!replaySame(scope,this.scope)||!replaySame(now,before))throw new BrowserPersistenceError('stale_source')
        schedule(tx,value=>{
          try{check();const bytes=Math.floor((JSON.parse(response.value).items[0].object.ciphertext as string).length*3/4)
            tx.objectStore('replayManifest').put({...previous,anchor,receive_cursor:page.next_cursor,ciphertext_bytes:previous.ciphertext_bytes+bytes,revision:previous.revision+1})
            this.load(tx,after=>{try{if(!before.checkpoint||!after.checkpoint||!replaySame(after.checkpoint,{...before.checkpoint,pull_cursor:page.next_cursor})||!replaySame({...after,checkpoint:before.checkpoint,manifest:before.manifest,rows:before.rows},before)||after.rows.length!==before.rows.length+1||!replaySame(after.rows.slice(0,-1),before.rows))fail();result(value)}catch(e){abort(e)}},abort)
          }catch(e){abort(e)}
        },abort)
      }catch(e){abort(e)}
    },abort))
    return await new BrowserSyncDurability(transaction).commitInboundPage(this.scope,previous.receive_cursor,response.value)
    }finally{unAuth();unKey()}
  }
  /** Negative qualification diagnostic over the real replay inventory. It never
   * pulls data, declares a reader, advances coverage or opens a project. */
  async inspectNoteReaderReadiness(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding,
    keys: RuntimeKeyContext, options: { checkServerGate?: boolean } = {}) {
    const stop = () => { void this.close() }
    const unAuth = auth.onInvalidated(stop), unKey = keys.onInvalidated(stop)
    try {
      const current = () => { try { this.check(); return true } catch { return false } }
      const snapshot = await this.read()
      const transaction = this.ownerPort().transaction(snapshot, 0, async () => { throw new BrowserPersistenceError('corrupt_record') })
      const device = await new BrowserDeviceRegistration(transaction, current).bind(auth, bindings).registerVerified(this.scope)
      return await new BrowserNoteReaderReadiness(transaction, current).bind(auth, bindings, keys, device).inspect(this.scope, options)
    } finally { unAuth(); unKey() }
  }
  /** Bounded recovery; each owner commit retains the ordinary replay CAS and coverage. */
  async importRecoveryProject(projectId: string, auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext, delivery: 'ordinary' | 'recovery' = 'ordinary') {
    await this.seedNoteSource(projectId, auth, bindings, keys, delivery)
    const snapshot = await this.read()
    if (!snapshot.bindings.some(binding => binding.project_id === projectId))
      await this.admitInitialNoteBinding(projectId, auth, keys, delivery)
  }
  /** Copy only previously authenticated legacy bootstrap evidence into the replay ledger. */
  async retainOwnMetadataBootstraps(received: ReplaySnapshot,
    local: Pick<Awaited<ReturnType<typeof openBrowserPersistence>>, 'projects' | 'sync'>, keys: RuntimeKeyContext) {
    let expected = received
    const scope = this.scope, lease = keys.leaseForAccount(scope.accountId)
    if (!expected.manifest || !lease?.isCurrent()) throw new BrowserPersistenceError('closed')
    const anchor = expected.manifest.anchor
    for (const row of expected.rows) {
      const event = JSON.parse(row.wire_item).event as V3Descriptor
      if (!isOwnMetadataBootstrap(scope, anchor, event)
        || retainedOwnMetadata(scope, row, expected.author?.out ?? [], expected.author?.receipts ?? [])) continue
      const binding = await local.projects.read(scope, event.project_id)
      const [retained] = await local.sync.readRetainedHistory(scope, [event])
      if (binding?.mode !== 'upload_existing' || binding.phase !== 'completing' || binding.remote_state !== 'active'
        || binding.initial_metadata_event_id !== event.event_id || binding.initial_event_count !== 1
        || binding.initial_max_server_sequence !== event.server_sequence || retained?.inbox?.state !== 'applied')
        throw new BrowserPersistenceError('ineligible_lineage')
      const proof = await lease.use(amk => authenticateSelfMetadataCreate(scope, binding, retained, amk))
      const evidence = validateBrowserRetainedHistory(scope, event, retained.outbox, retained.receipt, row)
      if (!replaySame(proof, retained.inbox.applied_proof) || !evidence.outbox || evidence.receipt?.record_version !== 1)
        throw new BrowserPersistenceError('conflicting_record')
      await this.run('readwrite', (tx, result, abort) => this.load(tx, before => {
        try {
          this.check()
          if (!lease.isCurrent() || !replaySame(before, expected) || !before.checkpoint) fail()
          const ordinal = before.checkpoint.next_local_ordinal
          if (ordinal === Number.MAX_SAFE_INTEGER) fail()
          // Only the local replay ordinal is assigned here. The sealed body
          // and its original server receipt are copied byte for byte.
          tx.objectStore('outbox').add({ ...evidence.outbox, local_ordinal: ordinal })
          tx.objectStore('receipts').add(evidence.receipt)
          tx.objectStore('cursors').put({ ...before.checkpoint, next_local_ordinal: ordinal + 1 })
          this.load(tx, after => {
            if (!lease.isCurrent() || !replaySame({ ...after, author: before.author, checkpoint: before.checkpoint },
              { ...before, author: before.author })) {
              abort(new BrowserPersistenceError('stale_authority')); return
            }
            result(undefined)
          }, abort)
        } catch (error) { abort(error) }
      }, abort))
      expected = await this.read()
    }
  }

  private async applyOwnMetadataBootstrap(sequence: number, keys: RuntimeKeyContext, transaction: BrowserSyncTransaction) {
    const expected = await this.read(), scope = this.scope, lease = keys.leaseForAccount(scope.accountId)
    const row = expected.rows.find(candidate => candidate.server_sequence === sequence)
    if (!lease?.isCurrent() || !expected.manifest || row?.state !== 'received') throw new BrowserPersistenceError('closed')
    const event = JSON.parse(row.wire_item).event as V3Descriptor
    const binding = expected.bindings.find(value => value.project_id === event.project_id)
    const retained = retainedOwnMetadata(scope, row, expected.author?.out ?? [], expected.author?.receipts ?? [])
    if (!binding || !retained || !isOwnMetadataBootstrap(scope, expected.manifest.anchor, event)
      || expected.owners.some(owner => owner.owner_kind === 'project_metadata' && owner.owner_id === event.project_id))
      throw new BrowserPersistenceError('ineligible_lineage')
    const proof = await lease.use(amk => authenticateSelfMetadataCreate(scope, binding, retained, amk))
    const head = validateBrowserMetadataHead({ record_version: 1, account_id: scope.accountId, device_id: scope.deviceId,
      owner_kind: 'project_metadata', owner_id: event.project_id, bootstrap_id: binding.bootstrap_id,
      tip_event_ids: [event.event_id], history: [proof] }, scope)
    return transaction<'applied'>(scope, ['ownerHeads', 'inbox'], 'readwrite', (tx, result, abort) => {
      if (!lease.isCurrent()) { abort(new BrowserPersistenceError('closed')); return }
      tx.objectStore('ownerHeads').add(head)
      tx.objectStore('inbox').put({ ...row, record_version: 2, state: 'applied', applied_proof: proof })
      result('applied')
    })
  }
  async recoverV10(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext, delivery: 'ordinary' | 'recovery' = 'ordinary') {
    const stop = () => { void this.close() }
    const unAuth = auth.onInvalidated(stop), unKey = keys.onInvalidated(stop)
    try {
      const current = () => { try { this.check(); return true } catch { return false } }
      const port = this.ownerPort()
      const readonly: BrowserSyncTransaction = async (scope, stores, mode, schedule) => {
        if (mode !== 'readonly') throw new BrowserPersistenceError('unsupported_local_source')
        return port.transaction(await this.read(), 0, async () => { throw new BrowserPersistenceError('closed') })(scope, stores, mode, schedule)
      }
      const registration = new BrowserDeviceRegistration(readonly, current).bind(auth, bindings)
      const recoveryAnchor = (await this.read()).manifest?.anchor
      if (delivery === 'recovery' && !recoveryAnchor) throw new BrowserPersistenceError('stale_authority')
      const device = delivery === 'recovery'
        ? await registration.verifyRecovery(this.scope, recoveryAnchor!.registry.current_cursor, recoveryAnchor!.transport.cutover_epoch, this.signal)
        : await registration.registerVerified(this.scope)
      const ownerTransaction = async (sequence: number) => {
        const expected = await this.read(), manifest = expected.manifest
        if (!manifest || manifest.contract_version !== 6 || manifest.phase !== 'received' || sequence !== 0 && sequence !== (manifest.applied_cursor ?? 0) + 1) throw new BrowserPersistenceError('stale_cursor')
        const context = auth.requireContext(), lease = keys.leaseForAccount(this.scope.accountId)
        const server = async () => {
          this.check()
          if (!auth.isCurrent(context) || !lease?.isCurrent()) throw new BrowserPersistenceError('closed')
          const registry = await auth.authorized(token => cloudProjectsApi.listBootstraps(token, this.signal))
          const mode = await auth.authorized(token => encryptedSyncV2Api.capabilities(token, this.signal))
          if (!replaySame(replayAnchor(registry.value, mode.value), manifest.anchor)) throw new BrowserPersistenceError('stale_authority')
          const tail = await auth.authorized(token => delivery === 'recovery'
            ? encryptedSyncV3Api.recoveryRaw(token, manifest.anchor.registry.current_cursor, 1, manifest.anchor.registry.current_cursor, manifest.anchor.transport.cutover_epoch, this.signal)
            : encryptedSyncV3Api.pullRaw(token, this.scope.deviceId, manifest.anchor.registry.current_cursor, 1, this.signal))
          const { page } = prepareReplayPage(tail.value, manifest.anchor.registry.current_cursor, this.scope, manifest.anchor)
          if (page.items.length || page.has_more) throw new BrowserPersistenceError('stale_authority')
          this.check()
          if (!auth.isCurrent(context) || !lease.isCurrent()) throw new BrowserPersistenceError('closed')
        }
        if (sequence !== 0) return port.transaction(expected, sequence, server)
        const transaction: BrowserSyncTransaction = async (scope, _stores, mode, schedule) => {
          if (!replaySame(scope, this.scope)) throw new BrowserPersistenceError('account_mismatch')
          if (mode === 'readwrite') await server()
          return this.run(mode, (tx, result, abort) => this.load(tx, before => {
            try {
              if (!replaySame(before, expected)) throw new BrowserPersistenceError('stale_authority')
              schedule(tx, value => this.load(tx, after => {
                try {
                  const checkpoint = after.checkpoint, previous = before.checkpoint
                  if (!checkpoint || !previous || checkpoint.proven_prefix < previous.proven_prefix
                    || checkpoint.proven_prefix > (manifest.applied_cursor ?? 0)
                    || !replaySame(checkpoint, { ...previous, proven_prefix: checkpoint.proven_prefix })
                    || !replaySame({ ...after, checkpoint: previous }, before)) throw new BrowserPersistenceError('corrupt_record')
                  result(value)
                } catch (error) { abort(error) }
              }, abort), abort)
            } catch (error) { abort(error) }
          }, abort))
        }
        return transaction
      }
      const validatePrefix = async (candidate: number) => {
        const snapshot = await this.read(), manifest = snapshot.manifest
        if (!manifest || manifest.contract_version !== 6 || manifest.phase !== 'received'
          || candidate > (manifest.applied_cursor ?? 0)) throw new BrowserPersistenceError('corrupt_record')
      }
      return await new BrowserV10Recovery(readonly, new BrowserLocalAuthority(readonly), current, ownerTransaction, validatePrefix, () => ownerTransaction(0), {
        authenticate: () => this.authenticateDocuments(auth, bindings, keys),
        apply: sequence => this.applyDocumentEvent(sequence, auth, bindings, keys),
      }, { authenticate: () => this.authenticateMaps(auth, bindings, keys), apply: sequence => this.applyMapEvent(sequence, auth, bindings, keys) }, { authenticate: () => this.authenticateProgress(auth, bindings, keys), apply: sequence => this.applyProgressEvent(sequence, auth, bindings, keys) }, { authenticate: () => this.authenticateGames(auth, bindings, keys), apply: sequence => this.applyGameEvent(sequence, auth, bindings, keys) },
      delivery === 'recovery' ? async sequence => this.applyOwnMetadataBootstrap(sequence, keys, await ownerTransaction(sequence)) : undefined)
        .bind(auth, bindings, keys, device).run(this.scope, { maxEvents: 1 })
    } finally { unAuth(); unKey() }
  }
  async authenticateGames(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const snapshot=await this.read(),{context}=await bindings.ensureForCurrentUser(this.scope.accountId),lease=keys.leaseForAccount(this.scope.accountId)
    const current=()=>{try{this.check();return auth.isCurrent(context)&&!!lease?.isCurrent()}catch{return false}}
    if(!lease||lease.localAccountId!==this.scope.accountId||context.userId!==this.scope.canonicalUserId||lease.canonicalUserId!==context.userId||lease.authEpoch!==context.authEpoch||!current())throw new BrowserPersistenceError('closed')
    const progress=await lease.use(amk=>authenticateReplayGames(this.scope,snapshot,amk,current))
    if(!current()||!replaySame(snapshot,await this.read()))throw new BrowserPersistenceError('stale_authority')
    return progress
  }

  async authenticateProgress(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const snapshot=await this.read(),{context}=await bindings.ensureForCurrentUser(this.scope.accountId),lease=keys.leaseForAccount(this.scope.accountId)
    const current=()=>{try{this.check();return auth.isCurrent(context)&&!!lease?.isCurrent()}catch{return false}}
    if(!lease||lease.localAccountId!==this.scope.accountId||context.userId!==this.scope.canonicalUserId||lease.canonicalUserId!==context.userId||lease.authEpoch!==context.authEpoch||!current())throw new BrowserPersistenceError('closed')
    const progress=await lease.use(amk=>authenticateReplayProgress(this.scope,snapshot,amk,current))
    if(!current()||!replaySame(snapshot,await this.read()))throw new BrowserPersistenceError('stale_authority')
    return progress
  }

  async authenticateMaps(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const snapshot=await this.read(),{context}=await bindings.ensureForCurrentUser(this.scope.accountId),lease=keys.leaseForAccount(this.scope.accountId)
    const current=()=>{try{this.check();return auth.isCurrent(context)&&!!lease?.isCurrent()}catch{return false}}
    if(!lease||lease.localAccountId!==this.scope.accountId||context.userId!==this.scope.canonicalUserId||lease.canonicalUserId!==context.userId||lease.authEpoch!==context.authEpoch||!current())throw new BrowserPersistenceError('closed')
    const maps=await lease.use(amk=>authenticateReplayMaps(this.scope,snapshot,amk,current))
    if(!current()||!replaySame(snapshot,await this.read()))throw new BrowserPersistenceError('stale_authority')
    return maps
  }

  async authenticateDocuments(auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const snapshot=await this.read(),{context}=await bindings.ensureForCurrentUser(this.scope.accountId),lease=keys.leaseForAccount(this.scope.accountId)
    const current=()=>{try{this.check();return auth.isCurrent(context)&&!!lease?.isCurrent()}catch{return false}}
    if(!lease||lease.localAccountId!==this.scope.accountId||context.userId!==this.scope.canonicalUserId||lease.canonicalUserId!==context.userId||lease.authEpoch!==context.authEpoch||!current())throw new BrowserPersistenceError('closed')
    const documents=await lease.use(amk=>authenticateReplayDocuments(this.scope,snapshot,amk,current))
    if(!current()||!replaySame(snapshot,await this.read()))throw new BrowserPersistenceError('stale_authority')
    return documents
  }

  async applyDocumentGenesis(sequence:number, auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const row=(await this.read()).rows.find(row=>row.server_sequence===sequence)
    if(!row||JSON.parse(row.wire_item).event.revision!==1)throw new BrowserPersistenceError('unsupported_local_source')
    return this.applyDocumentEvent(sequence,auth,bindings,keys)
  }
  private async applyDocumentEvent(sequence:number, auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const stop=()=>{void this.close()},unAuth=auth.onInvalidated(stop),unKey=keys.onInvalidated(stop)
    try {
    await this.authenticateDocuments(auth,bindings,keys)
    const expected=await this.read(),manifest=expected.manifest,row=expected.rows.find(row=>row.server_sequence===sequence)
    if(!manifest||manifest.phase!=='received'||!row)throw new BrowserPersistenceError('stale_cursor')
    if(row.state==='document_proven')return 'already_applied' as const
    if(row.state!=='received'||sequence!==manifest.applied_cursor!+1)throw new BrowserPersistenceError('stale_cursor')
    const {context}=await bindings.ensureForCurrentUser(this.scope.accountId),lease=keys.leaseForAccount(this.scope.accountId)
    const current=()=>{try{this.check();return auth.isCurrent(context)&&!!lease?.isCurrent()}catch{return false}}
    if(!lease||!current())throw new BrowserPersistenceError('closed')
    const server=async()=>{
      if(!current())throw new BrowserPersistenceError('closed')
      const registry=await auth.authorized(token=>cloudProjectsApi.listBootstraps(token,this.signal)),mode=await auth.authorized(token=>encryptedSyncV2Api.capabilities(token,this.signal))
      if(!replaySame(replayAnchor(registry.value,mode.value),manifest.anchor))throw new BrowserPersistenceError('stale_authority')
      let since=0,more=true
      while(more){
        const raw=await auth.authorized(token=>encryptedSyncV3Api.recoveryRaw(token,since,REPLAY_LIMITS.page,manifest.anchor.registry.current_cursor,manifest.anchor.transport.cutover_epoch,this.signal))
        const page=prepareReplayPage(raw.value,since,this.scope,manifest.anchor).page
        if(page.items.some((value,index)=>!expected.rows[since+index]||!replaySame(value,JSON.parse(expected.rows[since+index]!.wire_item))))throw new BrowserPersistenceError('stale_authority')
        if(page.has_more&&page.next_cursor<=since)throw new BrowserPersistenceError('stale_authority')
        since=page.next_cursor;more=page.has_more
      }
      if(since!==expected.rows.length)throw new BrowserPersistenceError('stale_authority')
      if(!current())throw new BrowserPersistenceError('closed')
    }
    return await lease.use(async amk=>{
      const inventory=documentPreparationInventory(expected),token=await prepareDocumentEvent(this.scope,row,inventory,amk,current)
      const document=inspectPreparedDocumentGenesis(token,this.scope,inventory).projection
      const existing=await authenticateReplayDocuments(this.scope,expected,amk,current)
      if(document && existing.some(value=>value.project_id===document.project_id&&value.stage_id===document.stage_id&&value.id!==document.id))throw new BrowserPersistenceError('unsupported_local_source')
      return commitDocumentEvent(this.ownerPort().transaction(expected,sequence,server),this.scope,token,inventory,amk,current,
        (tx,done,abort)=>readStageInventory(tx,this.scope,done,abort))
    })
    } finally { unAuth();unKey() }
  }

  private async applyGameEvent(sequence:number, auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const stop=()=>{void this.close()},unAuth=auth.onInvalidated(stop),unKey=keys.onInvalidated(stop)
    try {
    await this.authenticateGames(auth,bindings,keys)
    const expected=await this.read(),manifest=expected.manifest,row=expected.rows.find(row=>row.server_sequence===sequence)
    if(!manifest||manifest.phase!=='received'||!row)throw new BrowserPersistenceError('stale_cursor')
    if(row.state==='game_proven')return 'already_applied' as const
    if(row.state!=='received'||sequence!==manifest.applied_cursor!+1)throw new BrowserPersistenceError('stale_cursor')
    const {context}=await bindings.ensureForCurrentUser(this.scope.accountId),lease=keys.leaseForAccount(this.scope.accountId)
    const current=()=>{try{this.check();return auth.isCurrent(context)&&!!lease?.isCurrent()}catch{return false}}
    if(!lease||!current())throw new BrowserPersistenceError('closed')
    const server=async()=>{
      if(!current())throw new BrowserPersistenceError('closed')
      const registry=await auth.authorized(token=>cloudProjectsApi.listBootstraps(token,this.signal)),mode=await auth.authorized(token=>encryptedSyncV2Api.capabilities(token,this.signal))
      if(!replaySame(replayAnchor(registry.value,mode.value),manifest.anchor))throw new BrowserPersistenceError('stale_authority')
      let since=0,more=true
      while(more){
        const raw=await auth.authorized(token=>encryptedSyncV3Api.recoveryRaw(token,since,REPLAY_LIMITS.page,manifest.anchor.registry.current_cursor,manifest.anchor.transport.cutover_epoch,this.signal))
        const page=prepareReplayPage(raw.value,since,this.scope,manifest.anchor).page
        if(page.items.some((value,index)=>!expected.rows[since+index]||!replaySame(value,JSON.parse(expected.rows[since+index]!.wire_item))))throw new BrowserPersistenceError('stale_authority')
        if(page.has_more&&page.next_cursor<=since)throw new BrowserPersistenceError('stale_authority')
        since=page.next_cursor;more=page.has_more
      }
      if(since!==expected.rows.length)throw new BrowserPersistenceError('stale_authority')
      if(!current())throw new BrowserPersistenceError('closed')
    }
    return await lease.use(async amk=>{
      await authenticateReplayGames(this.scope,expected,amk,current)
      const tokens=await prepareGameBatch(this.scope,sequence,expected,amk,current)
      return commitGameBatch(this.ownerPort().transaction(expected,sequence,server),this.scope,tokens,expected,amk,current,
        (tx,done,abort)=>this.load(tx,done,abort))
    })
    } finally { unAuth();unKey() }

  }
  private async applyProgressEvent(sequence:number, auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const stop=()=>{void this.close()},unAuth=auth.onInvalidated(stop),unKey=keys.onInvalidated(stop)
    try {
    await this.authenticateProgress(auth,bindings,keys)
    const expected=await this.read(),manifest=expected.manifest,row=expected.rows.find(row=>row.server_sequence===sequence)
    if(!manifest||manifest.phase!=='received'||!row)throw new BrowserPersistenceError('stale_cursor')
    if(row.state==='progress_proven')return 'already_applied' as const
    if(row.state!=='received'||sequence!==manifest.applied_cursor!+1)throw new BrowserPersistenceError('stale_cursor')
    const {context}=await bindings.ensureForCurrentUser(this.scope.accountId),lease=keys.leaseForAccount(this.scope.accountId)
    const current=()=>{try{this.check();return auth.isCurrent(context)&&!!lease?.isCurrent()}catch{return false}}
    if(!lease||!current())throw new BrowserPersistenceError('closed')
    const server=async()=>{
      if(!current())throw new BrowserPersistenceError('closed')
      const registry=await auth.authorized(token=>cloudProjectsApi.listBootstraps(token,this.signal)),mode=await auth.authorized(token=>encryptedSyncV2Api.capabilities(token,this.signal))
      if(!replaySame(replayAnchor(registry.value,mode.value),manifest.anchor))throw new BrowserPersistenceError('stale_authority')
      let since=0,more=true
      while(more){
        const raw=await auth.authorized(token=>encryptedSyncV3Api.recoveryRaw(token,since,REPLAY_LIMITS.page,manifest.anchor.registry.current_cursor,manifest.anchor.transport.cutover_epoch,this.signal))
        const page=prepareReplayPage(raw.value,since,this.scope,manifest.anchor).page
        if(page.items.some((value,index)=>!expected.rows[since+index]||!replaySame(value,JSON.parse(expected.rows[since+index]!.wire_item))))throw new BrowserPersistenceError('stale_authority')
        if(page.has_more&&page.next_cursor<=since)throw new BrowserPersistenceError('stale_authority')
        since=page.next_cursor;more=page.has_more
      }
      if(since!==expected.rows.length)throw new BrowserPersistenceError('stale_authority')
      if(!current())throw new BrowserPersistenceError('closed')
    }
    return await lease.use(async amk=>{
      const inventory=progressPreparationInventory(expected),token=await prepareProgressEvent(this.scope,row,inventory,amk,current)
      const plan = inspectPreparedProgressEvent(token, this.scope, inventory)
      const other = (await authenticateReplayProgress(this.scope, expected, amk, current))
        .filter(value => value.project_id !== plan.event.header.project_id || value.stage_id !== plan.event.header.stage_id)
      const ids = new Set(other.flatMap(value => value.entries.map(entry => entry.entry_id)))
      if (plan.projection.entries.some(entry => ids.has(entry.entry_id))) throw new BrowserPersistenceError('conflicting_record')
      return commitProgressEvent(this.ownerPort().transaction(expected,sequence,server),this.scope,token,inventory,amk,current,
        (tx,done,abort)=>readStageInventory(tx,this.scope,done,abort))
    })
    } finally { unAuth();unKey() }
  }
  private async applyMapEvent(sequence:number, auth: NormalUserAuthRuntime, bindings: AuthoritativeAccountBinding, keys: RuntimeKeyContext) {
    const stop=()=>{void this.close()},unAuth=auth.onInvalidated(stop),unKey=keys.onInvalidated(stop)
    try {
    await this.authenticateMaps(auth,bindings,keys)
    const expected=await this.read(),manifest=expected.manifest,row=expected.rows.find(row=>row.server_sequence===sequence)
    if(!manifest||manifest.phase!=='received'||!row)throw new BrowserPersistenceError('stale_cursor')
    if(row.state==='map_proven')return 'already_applied' as const
    if(row.state!=='received'||sequence!==manifest.applied_cursor!+1)throw new BrowserPersistenceError('stale_cursor')
    const {context}=await bindings.ensureForCurrentUser(this.scope.accountId),lease=keys.leaseForAccount(this.scope.accountId)
    const current=()=>{try{this.check();return auth.isCurrent(context)&&!!lease?.isCurrent()}catch{return false}}
    if(!lease||!current())throw new BrowserPersistenceError('closed')
    const server=async()=>{
      if(!current())throw new BrowserPersistenceError('closed')
      const registry=await auth.authorized(token=>cloudProjectsApi.listBootstraps(token,this.signal)),mode=await auth.authorized(token=>encryptedSyncV2Api.capabilities(token,this.signal))
      if(!replaySame(replayAnchor(registry.value,mode.value),manifest.anchor))throw new BrowserPersistenceError('stale_authority')
      let since=0,more=true
      while(more){
        const raw=await auth.authorized(token=>encryptedSyncV3Api.recoveryRaw(token,since,REPLAY_LIMITS.page,manifest.anchor.registry.current_cursor,manifest.anchor.transport.cutover_epoch,this.signal))
        const page=prepareReplayPage(raw.value,since,this.scope,manifest.anchor).page
        if(page.items.some((value,index)=>!expected.rows[since+index]||!replaySame(value,JSON.parse(expected.rows[since+index]!.wire_item))))throw new BrowserPersistenceError('stale_authority')
        if(page.has_more&&page.next_cursor<=since)throw new BrowserPersistenceError('stale_authority')
        since=page.next_cursor;more=page.has_more
      }
      if(since!==expected.rows.length)throw new BrowserPersistenceError('stale_authority')
      if(!current())throw new BrowserPersistenceError('closed')
    }
    return await lease.use(async amk=>{
      const inventory=mapPreparationInventory(expected),token=await prepareMapEvent(this.scope,row,inventory,amk,current)
      const plan = inspectPreparedMapEvent(token, this.scope, inventory)
      const existing = await authenticateReplayMaps(this.scope, expected, amk, current)
      // Native projection() refuses a derived Note identity already owned by
      // ordinary Content or by another project/node. Read-only does not waive
      // that ownership rule or create a second Note authority.
      for (const [node, value] of Object.entries(plan.projection.annotations)) {
        const noteId = (value as { note_id: string }).note_id
        if (expected.notes?.some(note => note.note_id === noteId)
          || existing.some(map => Object.entries(map.annotations).some(([oldNode, annotation]) =>
            (annotation as { note_id: string }).note_id === noteId && (map.project_id !== plan.event.header.project_id || map.stage_id !== plan.event.header.stage_id || oldNode !== node))))
          throw new BrowserPersistenceError('unsupported_local_source')
      }
      return commitMapEvent(this.ownerPort().transaction(expected,sequence,server),this.scope,token,inventory,amk,current,
        (tx,done,abort)=>readStageInventory(tx,this.scope,done,abort))
    })
    } finally { unAuth();unKey() }
  }

  private ownerPort(): MetadataPort {
    return { read: () => this.read(), transaction: (expected, sequence, server) => async (scope, _stores, mode, schedule) => {
      if (!replaySame(scope, this.scope)) fail()
      if (mode === 'readwrite') await server()
      return this.run(mode, (tx, result, abort) => this.load(tx, before => {
        try {
          if (!replaySame(before, expected)) throw new BrowserPersistenceError('stale_authority')
          schedule(tx, value => {
            try {
              this.check()
              if (mode === 'readonly') { result(value); return }
              const finish = (after: ReplaySnapshot) => {
                try { assertReplayOwnerTransition(before, after, sequence, value && typeof value === 'object' && 'game_sequences' in value ? value : value && typeof value === 'object' && 'status' in value ? value.status : value); result(value) } catch (error) { abort(error) }
              }
              if (value === 'applied' || value === 'conflict_preserved' || value==='self_echo_applied'|| value && typeof value === 'object' && 'status' in value && (value.status === 'applied'||value.status==='self_echo_applied')) {
                const manifest = before.manifest!
                if (manifest.revision === Number.MAX_SAFE_INTEGER) fail()
                const last=value&&typeof value==='object'&&'game_sequences' in value ? (value.game_sequences as number[]).at(-1)! : sequence
                const row = tx.objectStore('inbox').get([this.scope.accountId, last])
                row.onsuccess = () => { try { tx.objectStore('replayManifest').put(replayCoverage(manifest, row.result)); this.load(tx, finish, abort) } catch (error) { abort(error) } }
                return
              }
              this.load(tx, finish, abort)
            } catch (error) { abort(error) }
          }, abort)
        } catch (error) { abort(error) }
      }, abort))
    } }
  }

  async start(input: ReplayAnchor): Promise<ReplaySnapshot> {
    const anchor = replayAnchor(input.registry, input.transport), s = this.scope
    await this.run('readwrite', (tx, result, abort) => this.load(tx, old => {
      try {
        if (old.manifest && replaySame(old.manifest.anchor, anchor)) { result(undefined); return }
        if (old.manifest) {
          if (old.manifest.applied_cursor || old.manifest.source_seeds?.length) throw new BrowserPersistenceError('stale_authority')
          const prior = old.manifest.anchor
          if (anchor.registry.current_cursor < prior.registry.current_cursor || anchor.transport.cutover_epoch < prior.transport.cutover_epoch) throw new BrowserPersistenceError('stale_cursor')
          if (prior.registry.projects.some(project => !replaySame(project, anchor.registry.projects.find(next => next.project_id === project.project_id)))) throw new BrowserPersistenceError('stale_lineage')
        }
        // Only this account's known, owner-free replay cache can be rebuilt.
        for (const name of ['inbox', 'cursors', 'replayManifest']) tx.objectStore(name).delete(range(s.accountId))
        tx.objectStore('identities').put({ record_version: 1, canonical_user_id: s.canonicalUserId, local_account_id: s.accountId, device_id: s.deviceId })
        tx.objectStore('accountBindings').put({ record_version: 1, local_account_id: s.accountId, canonical_user_id: s.canonicalUserId })
        tx.objectStore('cursors').put({ record_version: 1, account_id: s.accountId, device_id: s.deviceId, pull_cursor: 0, ack_cursor: 0, proven_prefix: 0, next_local_ordinal: 1 })
        const manifest: ReplayManifest = { record_version: 6, contract_version: 6, metadata_cursor: 0, applied_cursor: 0, source_seeds: [], account_id: s.accountId, canonical_user_id: s.canonicalUserId, device_id: s.deviceId,
          generation: crypto.randomUUID(), anchor, receive_cursor: 0, ciphertext_bytes: 0, phase: 'receiving', revision: 1 }
        tx.objectStore('replayManifest').put(manifest); result(undefined)
      } catch (error) { abort(error) }
    }, abort))
    return this.read()
  }
  /** Atomically stage one bounded authenticated recovery extension; owner proofs remain pending. */
  async stageRecoveryExtension(input: ReplaySnapshot, nextAnchor: ReplayAnchor, raw: string, server: () => Promise<void>): Promise<ReplaySnapshot> {
    const expected = structuredClone(input), prior = expected.manifest, anchor = replayAnchor(nextAnchor.registry, nextAnchor.transport)
    if (!prior || prior.contract_version !== 6 || anchor.registry.current_cursor < prior.anchor.registry.current_cursor
      || replaySame(prior.anchor, anchor) || prior.receive_cursor > prior.anchor.registry.current_cursor
      || !recoveryRegistryExtends(prior.anchor, anchor)
      || prior.revision === Number.MAX_SAFE_INTEGER) throw new BrowserPersistenceError('stale_authority')
    const { page, bytes } = prepareReplayPage(raw, prior.receive_cursor, this.scope, anchor)
    const registryOnly = page.items.length === 0 && prior.phase === 'received'
      && page.next_cursor === prior.anchor.registry.current_cursor && page.next_cursor === anchor.registry.current_cursor
    if (page.next_cursor > anchor.registry.current_cursor || !page.items.length && !registryOnly
      || prior.ciphertext_bytes + bytes > REPLAY_LIMITS.ciphertextBytes) throw new BrowserPersistenceError('source_limit')
    const nextManifest = { ...prior, anchor, receive_cursor: page.next_cursor, ciphertext_bytes: prior.ciphertext_bytes + bytes,
      phase: page.has_more ? 'receiving' as const : 'received' as const, revision: prior.revision + 1 }
    if (registryOnly) {
      await server()
      this.check()
      await this.run('readwrite', (tx, result, abort) => this.load(tx, before => {
        try {
          this.check()
          if (!replaySame(before, expected)) throw new BrowserPersistenceError('stale_authority')
          tx.objectStore('replayManifest').put(nextManifest)
          result(undefined)
        } catch (error) { abort(error) }
      }, abort))
      return this.read()
    }
    const transaction: BrowserSyncTransaction = async (scope, _stores, mode, schedule) => {
      if (!replaySame(scope, this.scope) || mode !== 'readwrite') fail()
      await server(); this.check()
      return this.run('readwrite', (tx, result, abort) => this.load(tx, before => {
        try {
          if (!replaySame(before, expected)) throw new BrowserPersistenceError('stale_authority')
          schedule(tx, value => {
            try {
              this.check(); tx.objectStore('replayManifest').put(nextManifest)
              this.load(tx, after => {
                try {
                  if (!before.checkpoint || !after.checkpoint || !replaySame(after.checkpoint, { ...before.checkpoint, pull_cursor: page.next_cursor })
                    || !replaySame(after.rows.slice(0, before.rows.length), before.rows)
                    || after.rows.length !== before.rows.length + page.items.length
                    || !replaySame({ ...after, manifest: before.manifest, checkpoint: before.checkpoint, rows: before.rows }, before)) fail()
                  result(value)
                } catch (error) { abort(error) }
              }, abort)
            } catch (error) { abort(error) }
          }, abort)
        } catch (error) { abort(error) }
      }, abort))
    }
    await new BrowserSyncDurability(transaction).commitInboundPage(this.scope, prior.receive_cursor, raw)
    return this.read()
  }
  async commitPage(input: ReplaySnapshot, since: number, raw: string): Promise<ReplaySnapshot> {
    const expected = structuredClone(input), manifest = expected.manifest
    if (!manifest) fail()
    if (manifest.revision === Number.MAX_SAFE_INTEGER) fail()
    const { page, bytes } = prepareReplayPage(raw, since, this.scope, manifest.anchor)
    const replay = since < manifest.receive_cursor && page.next_cursor === manifest.receive_cursor
    const nextBytes = manifest.ciphertext_bytes + (replay ? 0 : bytes)
    const nextManifest = replay ? manifest : { ...manifest, receive_cursor: page.next_cursor, ciphertext_bytes: nextBytes, phase: 'receiving' as const, revision: manifest.revision + 1 }
    const newRows: BrowserReceivedInboxRecord[] = replay ? [] : page.items.map(item => ({ record_version: 1, account_id: this.scope.accountId, device_id: this.scope.deviceId,
      event_id: item.event.event_id, server_sequence: item.event.server_sequence!, protocol_version: 3, state: 'received', wire_item: JSON.stringify(item) }))
    // Match the persisted row representation, including escaped wire_item JSON.
    // Reserve bounds the three fixed-shape identity/binding/cursor control rows.
    const retainedBytes = [...expected.rows, ...newRows].reduce((total, row) => total + new TextEncoder().encode(JSON.stringify(row)).length,
      REPLAY_LIMITS.controlReserveBytes + new TextEncoder().encode(JSON.stringify(nextManifest)).length)
    if (nextBytes > REPLAY_LIMITS.ciphertextBytes || retainedBytes > REPLAY_LIMITS.inventoryBytes) throw new BrowserPersistenceError('source_limit')
    const transaction: BrowserSyncTransaction = (scope, _stores, mode, schedule) => {
      if (!replaySame(scope, this.scope) || mode !== 'readwrite') fail()
      return this.run(mode, (tx, result, abort) => this.load(tx, now => {
        try {
          if (!replaySame(now, expected)) throw new BrowserPersistenceError('stale_cursor')
          schedule(tx, value => {
            try {
              this.check()
              if (!replay) tx.objectStore('replayManifest').put(nextManifest)
              result(value)
            } catch (error) { abort(error) }
          }, abort)
        } catch (error) { abort(error) }
      }, abort))
    }
    await new BrowserSyncDurability(transaction).commitInboundPage(this.scope, since, raw)
    return this.read()
  }
  async finish(input: ReplaySnapshot): Promise<ReplaySnapshot> {
    const expected = structuredClone(input)
    await this.run('readwrite', (tx, result, abort) => this.load(tx, now => {
      try {
        if (!replaySame(now, expected)) throw new BrowserPersistenceError('stale_cursor')
        const manifest = now.manifest
        if (!manifest || manifest.receive_cursor !== manifest.anchor.registry.current_cursor) fail()
        if (manifest.revision === Number.MAX_SAFE_INTEGER) fail()
        if (manifest.phase !== 'received') tx.objectStore('replayManifest').put({ ...manifest, phase: 'received', revision: manifest.revision + 1 })
        result(undefined)
      } catch (error) { abort(error) }
    }, abort))
    return this.read()
  }
}

export type ReplayStorage = Pick<BrowserReplayStorage, 'authenticateGames' | 'authenticateProgress' | 'authenticateMaps' | 'authenticateDocuments' | 'applyDocumentGenesis' | 'importRecoveryProject' | 'retainOwnMetadataBootstraps' | 'recoverV10' | 'start' | 'read' | 'stageRecoveryExtension' | 'commitPage' | 'finish' | 'close' | 'applyMetadata' | 'applyStructure' | 'seedNoteSource' | 'applyInitialNotes' | 'applyContentUpdate' | 'applyOrderedContentUpdate' | 'inspectNoteReaderReadiness'|'contentAuthorOwner'|'receiveContentAuthorEcho'|'publishProgress'|'retryProgress'|'publishDocument'|'retryDocument'|'publishGameShop'>

export async function openBrowserReplayStorage(input: BrowserSyncScope, signal: AbortSignal, current: () => boolean): Promise<ReplayStorage> {
  const scope = snapshotBrowserSyncScope(input)
  if (![scope.accountId, scope.canonicalUserId, scope.deviceId].every(replayUuid)) throw new BrowserPersistenceError('account_mismatch')
  if (signal.aborted || !current()) throw new BrowserPersistenceError('closed')
  if (typeof window === 'undefined' || !globalThis.isSecureContext || !globalThis.indexedDB || !navigator.locks) throw new BrowserPersistenceError('unavailable')
  const controller = new AbortController(), cancel = () => controller.abort()
  signal.addEventListener('abort', cancel, { once: true }); window.addEventListener('pagehide', cancel, { once: true })
  const cleanup = () => { signal.removeEventListener('abort', cancel); window.removeEventListener('pagehide', cancel) }
  let resolve!: (store: ReplayStorage) => void, reject!: (error: unknown) => void, store: BrowserReplayStorage | undefined
  const ready = new Promise<ReplayStorage>((yes, no) => { resolve = yes; reject = no })
  let flight: Promise<unknown>
  try { flight = navigator.locks.request(`${REPLAY_DATABASE_NAME}:writer`, { mode: 'exclusive', ifAvailable: true }, async lock => {
    if (controller.signal.aborted || !current()) throw new BrowserPersistenceError('closed')
    if (!lock) throw new BrowserPersistenceError('writer_busy')
    const db = await openDatabase(controller.signal, current)
    if (controller.signal.aborted || !current()) { db.close(); throw new BrowserPersistenceError('closed') }
    let release!: () => void
    const held = new Promise<void>(yes => { release = yes })
    store = new BrowserReplayStorage(db, scope, controller.signal, current, release, () => flight, cleanup)
    resolve(store)
    await held
  }) } catch (error) { cleanup(); throw persistenceError(error) }
  void flight.catch(error => { cleanup(); reject(persistenceError(error)); if (store) void store.close() })
  return ready
}
