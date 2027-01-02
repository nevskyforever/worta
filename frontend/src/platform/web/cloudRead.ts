import { cachedTransport, clearReadCache } from './verifiedReadCache'
import { DocumentActivityReplay } from './documentActivityReplay'
import { readCatalog, type WebCatalog } from './webCatalog'
import type { CatalogEvent } from '@/cloud/accountCatalogCodec'
import type { GameNotification } from '@/types/game'
import { REPLAY_LIMITS, prepareReplayPage, replaySame, type ReplayAnchor } from './replayRecords'
import { MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES } from '@/api/encryptedSync'
import type { BrowserOutboxRecord, BrowserSyncScope, BrowserUploadReceipt } from './syncDurability'
import { appendOnlineGame, type OnlineGame } from './onlineGame'
import { creditRewards, globalReward } from './streakEffects'
import { recoveredGlobalStreak } from './streakView'
import { OnlineGameHistory } from './onlineGameHistory'
import { OnlineProgress, type OnlineProjectGame } from './onlineProgress'
import type { ProgressEvent } from '@/cloud/progressCodec'
import type { BrowserProjectProgress } from './progressApply'
import { gameActionId } from '@/cloud/gameProjectTransition'
import type { AccountDescriptor, V3PullResponse } from '@/api/encryptedSyncV3'
import { syncGroup, type SyncGroup } from '@/api/syncCompatibility'
import type { AccountGameEvent, ProjectGameEvent } from '@/cloud/gameCodec'
import { appendInitialDesktopNote, appendWebMaterial, emptyMaterials, resourceDates, projectVerifiedMaterials, type NoteHistory, type WebMaterials } from './webMaterials'
import type { DocumentParent } from '@/cloud/documentDelta'
import { appendWebStage, type WebStructure } from './webStructure'
import { readSyncState } from './syncState'
import { encryptedSyncV3Api, isAccountItem, parseV3Pull } from '@/api/encryptedSyncV3'
import { ApiError, ApiResponseTooLargeError } from '@/api/client'
import { StaleAuthContextError, type NormalUserAuthRuntime } from '@/auth/userAuth'
import type { AuthoritativeKeyContextLease } from '@/auth/keyContext'
import type { ProjectMetadata, ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { metadataImportSnapshot } from '@/cloud/metadataImportSnapshot'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { validateAccountRegistry } from './accountRegistry'
import { openBrowserCanonicalObject } from './canonicalReaders'

export class BrowserCloudReadError extends Error {
  constructor(readonly code: string, readonly onlineOnly = false) { super(`browser_cloud_read_${code}`) }
}
// A pinned recovery read raced a new server snapshot. Other server_changed
// errors (including inconsistent pages) must not be hidden by another read.
export class RecoverySnapshotMoved extends BrowserCloudReadError {
  constructor(onlineOnly = false) { super('server_changed', onlineOnly) }
}
export class FolderRevisionConflict extends BrowserCloudReadError {
  #snapshot: BrowserCloudProjectRead | EmptyCatalogRead
  constructor(snapshot: BrowserCloudProjectRead | EmptyCatalogRead) {
    super('server_changed')
    this.#snapshot = snapshot
  }
  get snapshot() { return this.#snapshot }
}

// V3 server_sequence is a safe wire integer. The separate, durable replay
// inventory has a size limit, but online reads never copy pages into it.
export const ONLINE_EVENT_LIMIT = Number.MAX_SAFE_INTEGER
const ONLINE_PAGE_SIZE = 100
const MAX_RETAINED_CHARS = 64 * 1024 * 1024

// Bound the serialized working set, including decoded data (a compressed
// object may be tiny). Replaced material snapshots no longer count. This
// estimate is in UTF-16 code units, not a limit on historical wire bytes.
class HistoryBudget {
  private readonly heads = new Map<string, number>()
  private retained = 0
  private readonly parents = new Map<string, { value: DocumentParent; size: number }>()
  private cached = 0

  // A sibling delta can name a document which has already ceased to be a
  // tip. Keep recent verified parents across pages within this scan only.
  remember(value: DocumentParent) {
    const size = JSON.stringify(value).length
    this.parents.set(value.eventId, { value, size })
    this.cached += size
  }

  get(id: string) { return this.parents.get(id)?.value }

  forget(id: string) {
    this.retained -= this.heads.get(id) ?? 0
    this.heads.delete(id)
  }

  keep(value: unknown, owner?: string) {
    const size = JSON.stringify(value).length
    if (owner !== undefined) {
      this.retained -= this.heads.get(owner) ?? 0
      this.heads.set(owner, size)
    }
    this.retained += size
    if (this.retained > MAX_RETAINED_CHARS) fail('history_limit')
    while (this.parents.size > 64 || this.cached > Math.min(16 * 1024 * 1024, MAX_RETAINED_CHARS - this.retained)) {
      const id = this.parents.keys().next().value!
      this.cached -= this.parents.get(id)!.size
      this.parents.delete(id)
    }
  }
}

// Only used when a native account would otherwise need the bounded legacy
// importer. Never replace local edits, authorize a writer or advance its ACK.
async function checkNativeReplay(scope: BrowserSyncScope, signal: AbortSignal, current: () => boolean,
  anchor: ReplayAnchor, ids: ReadonlyMap<string, number>, blocked: readonly SyncGroup[],
  load: (cursor: number, limit: number, selective: boolean) => Promise<string>) {
  try {
    const { openBrowserReplayStorage, REPLAY_DATABASE_NAME } = await import('./replayStorage')
    if (globalThis.indexedDB?.databases && !(await indexedDB.databases()).some(db => db.name === REPLAY_DATABASE_NAME)) return false
    const storage = await openBrowserReplayStorage(scope, signal, current)
    try {
      const previous = await storage.read()
      const { manifest, rows, author, noteHistory } = previous
      if (manifest && (!replaySame(manifest.anchor.transport, anchor.transport)
        || manifest.anchor.registry.current_cursor > anchor.registry.current_cursor
        || !replaySame(manifest.anchor.registry.projects, anchor.registry.projects))) fail('server_changed')
      if (author?.intents.length || noteHistory?.some(record => record.record_kind === 'group')
        || (author?.out as BrowserOutboxRecord[] | undefined)?.some(row => row.state !== 'accepted' || !ids.has(row.event_id))
        || (author?.receipts as BrowserUploadReceipt[] | undefined)?.some(row => ids.get(row.event_id) !== row.server_sequence))
        fail('unsupported_history')
      // Older browsers may already hold rows from a now withheld group.
      // They cannot establish a write head or replace a missing online item.
      const withheld = new Set<number>()
      for (const row of rows) {
        if (ids.get(row.event_id) === row.server_sequence) continue
        const event = JSON.parse(row.wire_item).event
        const group = syncGroup(event.entity_type)
        if (!group || !blocked.includes(group) || ids.has(row.event_id)
          || event.event_id !== row.event_id || event.server_sequence !== row.server_sequence) fail('unsupported_history')
        withheld.add(row.server_sequence)
      }
      if (withheld.size) for (const seq of ids.values()) if (withheld.has(seq)) fail('server_changed')
      // Check the whole retained prefix under the legacy writer lease, just
      // as recovery does. This comparison is bounded by the old inventory.
      let offset = 0
      while (manifest && offset < manifest.receive_cursor) {
        const limit = Math.min(REPLAY_LIMITS.page, manifest.receive_cursor - offset)
        const raw = await load(offset, limit, !!blocked.length)
        if (blocked.length) {
          // A strict server refuses the entire account even if this prefix
          // happens to be complete. Compare visible wire rows in place,
          // without submitting a selective page to the legacy importer.
          const wire = JSON.parse(raw)
          const page = parseV3Pull(wire, offset, limit, true)
          try {
            if (!page.compatibility || !replaySame(page.compatibility.blocked, blocked)) fail('sync_format_unsupported')
            checkCoverage(page, offset, blocked)
            if (page.next_cursor <= offset || page.next_cursor > manifest.receive_cursor
              || page.has_more !== (page.next_cursor < anchor.registry.current_cursor)) fail('history_incomplete')
            for (const seq of page.compatibility.deferred) if (!withheld.has(seq)) fail('server_changed')
            for (const [index, {event}] of page.items.entries()) {
              const prior = rows[event.server_sequence - 1]
              if (!prior || ids.get(event.event_id) !== event.server_sequence
                || !replaySame(JSON.parse(prior.wire_item), wire.items[index])) fail('server_changed')
            }
            offset = page.next_cursor
          } finally {
            for (const item of page.items) { item.object.nonce.fill(0); item.object.ciphertext.fill(0) }
          }
          continue
        }
        const { page } = prepareReplayPage(raw, offset, scope, anchor)
        if (!page.items.length || page.next_cursor > manifest.receive_cursor) fail('history_incomplete')
        for (const [index, item] of page.items.entries()) {
          const prior = rows[offset + index]
          if (!prior || !replaySame(JSON.parse(prior.wire_item), item)) fail('server_changed')
        }
        offset = page.next_cursor
      }
      if (!replaySame(await storage.read(), previous)) fail('server_changed')
      return withheld.size > 0
    } finally { await storage.close() }
  } catch (error) {
    if (error instanceof BrowserCloudReadError || error instanceof ApiError) throw error
    fail('unsupported_history')
  }
}
export interface BrowserCloudProjectRead {
  /** Omitted groups are unavailable, never evidence of deletion or empty content. */
  readonly blockedGroups?: readonly SyncGroup[]
  readonly resourceDates?: ReturnType<typeof resourceDates>
  readonly createdAt?: string
  readonly completedAt?: string
  readonly updatedAt?: string
  readonly catalogEpoch?: number
  readonly catalog?: WebCatalog
  readonly game?: OnlineGame
  readonly notifications?: GameNotification[]
  readonly games?: OnlineProjectGame[]
  readonly autoFreezeProjects?: {projectId: string; metadata: ProjectMetadata; structure?: WebStructure; games: OnlineProjectGame[]; progress: BrowserProjectProgress[]}[]
  readonly progressHeads?: ProgressEvent[]
  readonly progress?: BrowserProjectProgress[]
  readonly kind: 'metadata_only' | 'structure' | 'materials'
  readonly materials?: WebMaterials
  readonly recordedDocumentText?: ReadonlyMap<string, string>
  readonly documentIndex?: { id: string; stage_id: string | null; updated_at: string | null }[]
  readonly linearAccount?: true
  readonly nativeBootstrap?: true
  readonly structure?: WebStructure
  readonly projectId: string
  readonly metadata: ProjectMetadata
  readonly cursor: number
  readonly empty?: true
  readonly nativeMetadataHead?: { header: ProjectMetadataEvent['header']; epoch: number }
  readonly planHead?: { header: ProjectMetadataEvent['header']; epoch: number }
  readonly ready: false
  readonly declarationAllowed: false
  readonly writerAuthorized: false
}
function fail(code: string): never { throw new BrowserCloudReadError(code) }

// Metadata v1/v2 has no completion field. Only a verified change of status
// dates the action. An already completed import or a merge cannot date it.
function projectCompletionTime(history: readonly ProjectMetadataEvent[]): string | undefined {
  for (let i = history.length - 1; i > 0; i--) {
    const { header, metadata } = history[i]!
    const previous = history[i - 1]!
    if (metadata?.status !== 'завершен' || header.operation !== 'update'
      || header.parent_event_ids[0] !== previous.header.event_id) return undefined
    const from = previous.metadata?.status
    if (from === 'активен' || from === 'active' || from === 'в архиве') return header.updated_at
  }
}

/** Read-only account view. This projection never authorizes replay or advances ACK. */
export type EmptyCatalogRead = { blockedGroups?: readonly SyncGroup[]; game?: OnlineGame; projectId: null; catalog: WebCatalog; cursor: number; catalogEpoch: number; linearAccount: true }

// The online view is the only consumer of selective recovery. A deferred
// sequence occupies its original position; it is never an event or parent.
function checkCoverage(page: V3PullResponse, since: number, blocked: readonly SyncGroup[]) {
  const deferred = page.compatibility?.deferred ?? []
  if (deferred.length && !blocked.length) fail('history_gap_or_duplicate')
  let sequence = since, index = 0
  const advance = () => {
    while (index < deferred.length && deferred[index] === sequence + 1) { sequence++; index++ }
  }
  for (const { event } of page.items) {
    advance()
    if (event.server_sequence !== ++sequence) fail('history_gap_or_duplicate')
    const group = syncGroup(event.entity_type)
    if (group && blocked.includes(group)) fail('sync_format_unsupported')
  }
  advance()
  if (index !== deferred.length || sequence !== page.next_cursor || page.has_more && sequence === since) fail('history_incomplete')
}
type ReadInput = {
  auth: NormalUserAuthRuntime; lease: AuthoritativeKeyContextLease; deviceId: string
  projectId: string | null; signal: AbortSignal; current: () => boolean
  cacheTransport?: boolean
  delivery?: 'recovery'
  stageBalance?: boolean
  proposedName?: { name: string; exceptId?: string }
}
export function readBrowserCloudProject(input: ReadInput & {projectId:string}): Promise<BrowserCloudProjectRead>
export function readBrowserCloudProject(input: ReadInput & {projectId:null}): Promise<EmptyCatalogRead>
export function readBrowserCloudProject(input: ReadInput): Promise<BrowserCloudProjectRead | EmptyCatalogRead> {
  return readVerifiedHistory(input, false)
}

// The originating Desktop can replay its own history for the notification
// feed. Never expose a project, write head or readiness from that replay.
export async function readDesktopNotificationFeed(input: Pick<ReadInput, 'auth' | 'lease' | 'deviceId' | 'signal' | 'current'> & { projectId: string }) {
  const view = await readVerifiedHistory({ ...input, delivery: 'recovery' }, true)
  if (view.projectId === null || !view.notifications) fail('history_incomplete')
  return { notifications: view.notifications }
}

type CatalogInput = Omit<ReadInput, 'projectId' | 'stageBalance' | 'proposedName' | 'delivery'>
  & { projectIds: readonly string[] }
type CatalogViews = Map<string, BrowserCloudProjectRead | BrowserCloudReadError>

// The history is account-wide. Decrypt it only once for a single catalog
// render. No projection survives here for a subsequent refresh or write.
export function readBrowserCatalog(input: CatalogInput): Promise<CatalogViews> {
  return readVerifiedHistory({ ...input, projectId: null, delivery: 'recovery', cacheTransport: input.cacheTransport ?? true }, false, input.projectIds)
}

function readVerifiedHistory(input: ReadInput, notificationOnly: boolean): Promise<BrowserCloudProjectRead | EmptyCatalogRead>
function readVerifiedHistory(input: ReadInput, notificationOnly: false, batch: readonly string[]): Promise<CatalogViews>
async function readVerifiedHistory(input: ReadInput, notificationOnly: boolean, batch?: readonly string[]): Promise<BrowserCloudProjectRead | EmptyCatalogRead | CatalogViews> {
  const { auth, lease, deviceId, projectId, signal, current } = input
  const selective = input.delivery === 'recovery' && !notificationOnly
  let partial = false
  const context = auth.requireContext()
  const check = () => {
    // authorized() invalidates the session before propagating a 401. Keep
    // this distinct from an interrupted Desktop notification request.
    if (notificationOnly && !signal.aborted && !auth.isCurrent(context)) throw new StaleAuthContextError()
    if (signal.aborted || !current() || !auth.isCurrent(context) || !lease.isCurrent()
      || lease.canonicalUserId !== context.userId || lease.authEpoch !== context.authEpoch) fail('session_closed')
  }
  const request = async <T>(operation: (token: string) => Promise<T>): Promise<T> => {
    check()
    try {
      const response = await auth.authorized(token => { check(); return operation(token) })
      check()
      return response.value
    } catch (error) {
      check()
      if (error instanceof ApiError || error instanceof BrowserCloudReadError) throw error
      if (error instanceof ApiResponseTooLargeError) fail('history_limit')
      if (error instanceof SyntaxError || error instanceof TypeError && ['invalid_encrypted_sync_v3', 'invalid_sync_profile', 'Invalid encrypted sync v2 payload.'].includes(error.message))
        throw new BrowserCloudReadError('invalid_encrypted_history', selective)
      fail('connection_failed')
    }
  }
  try {
    check()
    const validated = (value: unknown) => {
      try { return validateAccountRegistry(value) } catch { return fail('invalid_server_registry') }
    }
    const { mode, registry: initial } = await readSyncState(request, signal)
    check()
    if (mode.writer_transport_version !== 3) fail('transport_v3_required')
    const registry = validated(initial)
    const bindings = new Map(registry.projects.map(row => [row.project_id, row]))
    const select = (id: string) => {
      const row = bindings.get(id)
      if (!row) fail('project_not_authorized')
      if (row.state !== 'active') fail('project_bootstrap_not_active')
      return row
    }
    if (batch) {
      if (!batch.some(id => bindings.get(id)?.state === 'active')) fail('project_not_authorized')
    } else if (projectId !== null) select(projectId)
    else if (registry.projects.length || !input.delivery) fail('project_not_authorized')
    const desktopNotes = new Map<string, { count: number; last: number }>()
    const initialSequenceMatches = (id: string) => {
      const row = bindings.get(id)
      if (!row || row.state !== 'active') return false
      const canReadNative = notificationOnly || row.origin_device_id !== deviceId
      const cohort = desktopNotes.get(id)
      if (cohort) return row.initial_event_count === cohort.count && row.initial_max_server_sequence === cohort.last
        && canReadNative
      if (row.initial_event_count === 0) return row.initial_max_server_sequence === 0 && canReadNative
      return row.initial_event_count === 1 && row.initial_max_server_sequence === firstSequences.get(id)
    }
    const materials = new Map<string, WebMaterials>()
    const noteHistories = input.delivery === 'recovery' ? new Map<string, NoteHistory>() : undefined
    const structures = new Map<string, WebStructure>()
    const structuralSiblings = new Map<string, Set<string>>()
    const updates = new Map<string, string>()
    const firstSequences = new Map<string, number>()
    const activity = new OnlineProgress()
    const activityEvents: ReturnType<OnlineProgress['prepare']>[] = []
    const notifications: GameNotification[] = []
    const catalogEvents: {event: CatalogEvent; descriptor: AccountDescriptor}[] = []
    const accountEvents: {event: AccountGameEvent; descriptor: AccountDescriptor}[] = []
    const tips = new Map<string, Set<string>>()
    const histories = new Map<string, ProjectMetadataEvent[]>()
    const ids = new Map<string, number>()
    const budget = new HistoryBudget()
    const edits = !batch && !notificationOnly && projectId ? new DocumentActivityReplay(deviceId) : undefined
    let requiresMaterialReplay = false
    // Reserve room for a full next upload before routing native saves to
    // the legacy inventory. Its rows include base64 and escaped descriptors.
    let legacyBytes = REPLAY_LIMITS.controlReserveBytes + Math.ceil(MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES * 4 / 3)
    const encoder = new TextEncoder()
    let cursor = 0
    let blocked: readonly SyncGroup[] = [], profileKey: string | undefined
    const recovery = (offset: number, limit: number, allowPartial = false) => request(token => encryptedSyncV3Api.recoveryRaw(
      token, offset, limit, registry.current_cursor, mode.cutover_epoch, signal, allowPartial))
    await lease.use(async amk => {
      let more = true
      while (more) {
        check()
        const fetchPage = () => recovery(cursor, ONLINE_PAGE_SIZE, selective)
        // Always negotiate the first page with the live server. Never reuse
        // pages from a different reader profile, even at the same cursor.
        const page = input.delivery === 'recovery'
          ? parseV3Pull(JSON.parse(await (input.cacheTransport && profileKey
            ? cachedTransport(amk, ['history', profileKey, context.userId, mode.cutover_epoch, registry.current_cursor, cursor, ONLINE_PAGE_SIZE], signal, fetchPage)
            : fetchPage())), cursor, ONLINE_PAGE_SIZE, selective)
          : await request(token => encryptedSyncV3Api.pull(token, deviceId, cursor, ONLINE_PAGE_SIZE, signal))
        try {
          check()
          if (page.next_cursor > registry.current_cursor) fail('server_changed')
          const groups = page.compatibility?.blocked ?? []
          const key = JSON.stringify([page.compatibility?.profile ?? null, groups])
          if ((!selective && groups.length) || (profileKey !== undefined && profileKey !== key)) fail('sync_format_unsupported')
          profileKey = key
          blocked = groups
          partial = blocked.length > 0
          checkCoverage(page, cursor, blocked)
          for (const item of page.items) {
            if (ids.has(item.event.event_id)) fail('history_gap_or_duplicate')
            if (item.event.server_sequence > registry.current_cursor) fail('server_changed')
            ids.set(item.event.event_id, item.event.server_sequence)
            budget.keep(item.event.event_id)
            if (legacyBytes <= REPLAY_LIMITS.inventoryBytes)
              legacyBytes += Math.ceil(item.object.ciphertext.length * 4 / 3) + 2 * JSON.stringify(item.event).length + 512
            // Fail the account read before selecting any project's projection.
            if (isAccountItem(item)) {
              const d = item.event
              if (input.delivery !== 'recovery') fail('unsupported_history_family')
              const event = await openBrowserCanonicalObject(amk, { accountId: context.userId, projectId: null,
                entityId: d.entity_id, entityType: d.entity_type, eventId: d.event_id }, item.object) as AccountGameEvent | CatalogEvent
              check()
              budget.keep([event, d])
              if (d.entity_type === 'account_game') accountEvents.push({event: event as AccountGameEvent, descriptor: d})
              else catalogEvents.push({event: event as CatalogEvent, descriptor: d})
              continue
            }
            const e = item.event
            // Do not let a dependent use one competing stage/order head.
            // Only a contiguous set of updates and a full join can be read.
            if (e.entity_type !== 'stage' && e.entity_type !== 'stage_order') {
              if ((structuralSiblings.get(e.project_id)?.size ?? 0) > 1) fail('structural_conflict')
              structuralSiblings.delete(e.project_id)
            }
            if ((batch || e.project_id === projectId) && e.entity_type !== 'project_game') {
              const time = canonicalizeSyncTimestamp(e.updated_at)
              if (time > (updates.get(e.project_id) ?? '')) updates.set(e.project_id, time)
            }
            const binding = bindings.get(e.project_id)
            if (!binding || binding.state !== 'active') fail('project_bootstrap_not_active')
            // A Desktop bootstrap can contain authenticated legacy notes before Metadata Create.
            if (e.entity_type === 'note' && e.operation === 'upsert' && !histories.has(e.project_id)) {
              const count = (desktopNotes.get(e.project_id)?.count ?? 0) + 1
              if (input.delivery !== 'recovery' || e.device_id !== binding.origin_device_id
                || count > (binding.initial_event_count ?? 0) || e.server_sequence > (binding.initial_max_server_sequence ?? 0))
                fail('unsupported_history_family')
              const view = materials.get(e.project_id) ?? emptyMaterials()
              await appendInitialDesktopNote(amk, view, context.userId, e, item.object)
              check()
              budget.keep([view.notes.at(-1), e])
              desktopNotes.set(e.project_id, { count, last: e.server_sequence })
              materials.set(e.project_id, view)
              continue
            }
            if (e.entity_type !== 'project_metadata') {
              const metadata = histories.get(e.project_id)?.at(-1)
              if (input.delivery !== 'recovery' || !metadata?.metadata || ![1, 2].includes(metadata.version)
                || !initialSequenceMatches(e.project_id)
                || histories.get(e.project_id)?.[0]?.header.device_id !== binding.origin_device_id)
                fail('unsupported_history_family')
              if (tips.get(e.project_id)?.size !== 1) fail('metadata_conflict')
              if (e.entity_type === 'project_game' || e.entity_type === 'progress') {
                const event = await openBrowserCanonicalObject(amk, {accountId: context.userId, projectId: e.project_id,
                  entityId: e.entity_id, entityType: e.entity_type, eventId: e.event_id}, item.object) as ProjectGameEvent | ProgressEvent
                budget.keep([event, e])
                activityEvents.push(activity.prepare(event, e, metadata, structures.get(e.project_id)))
                if (edits && e.project_id === projectId && 'entries' in event) {
                  const stage = event.header.stage_id
                  const settings = stage === null ? metadata.metadata :
                    structures.get(e.project_id)?.stages.find(row => row.header.entity_id === stage)?.stage
                  if (settings?.work_method === 'app') edits.record(event, materials.get(e.project_id))
                }
                if ('entries' in event && (event.header.operation === 'append'
                  || event.header.operation === 'genesis' && event.entries.length === 1 && Number(event.base_total) === 0)) {
                  notifications.push({ id: e.event_id, created_at: e.updated_at, status: 'new', tag: 'progress',
                    text: 'Запись прогресса добавлена.' })
                }
              } else if (e.entity_type === 'stage' || e.entity_type === 'stage_order') {
                if (e.entity_type === 'stage' && !metadata.metadata.stages_enabled) fail('unsupported_history_family')
                const structure = structures.get(e.project_id) ?? { stages: [], order: null }
                const siblings = structuralSiblings.get(e.project_id) ?? new Set<string>()
                await appendWebStage(amk, structure, metadata.header, e, item.object, siblings)
                structuralSiblings.set(e.project_id, siblings)
                budget.keep(e.entity_type === 'stage_order' ? structure.order
                  : structure.stages.find(stage => stage.header.entity_id === e.entity_id),
                  JSON.stringify([e.project_id, e.entity_type, e.entity_id]))
                structures.set(e.project_id, structure)
              } else {
                if (!['document', 'map', 'note'].includes(e.entity_type)) fail('unsupported_history_family')
                const view = materials.get(e.project_id) ?? emptyMaterials()
                const noteCount = view.notes.length
                const parents = await appendWebMaterial(amk, view, metadata.header, structures.get(e.project_id), e, item.object,
                  noteHistories?.get(e.project_id))
                if (view.notes.length > noteCount) {
                  const copy = view.notes.at(-1)!
                  budget.keep([copy, e])
                }
                const tips = noteHistories?.get(e.project_id)?.notes.get(e.entity_id)?.tips
                const live = e.entity_type === 'document' ? view.documents.find(doc => doc.id === e.entity_id)
                  : e.entity_type === 'map' ? view.maps.find(map => map.event_id === e.event_id)
                    : tips?.get(e.event_id)
                if (e.project_id === projectId && e.entity_type === 'document') edits?.edit(e, live ? parents : undefined)
                // A legacy ledger retains the full encrypted projection in
                // addition to the wire. Tiny deltas can restore large books.
                if (legacyBytes <= REPLAY_LIMITS.inventoryBytes && live && e.entity_type !== 'note') {
                  legacyBytes += Math.ceil(encoder.encode(JSON.stringify(live)).length * 4 / 3)
                }
                if (parents && (parents.length > 1 || !live)) requiresMaterialReplay = true
                if (parents && e.entity_type === 'document') {
                  // Charge every live tip, including decoded deltas. Only
                  // superseded snapshots are eligible for cache eviction.
                  for (const id of parents) budget.forget(id)
                  budget.keep([live, e], e.event_id)
                } else {
                  // Only the most recent map is retained in the private view.
                  budget.keep([live, e], e.entity_type === 'note' && tips && tips.size > 1
                    ? undefined : JSON.stringify([e.project_id, e.entity_type, e.entity_id]))
                }
                materials.set(e.project_id, view)
              }
              check()
              continue
            }
            const event = await openBrowserCanonicalObject(amk, { accountId: context.userId,
              projectId: e.project_id, entityId: e.entity_id, entityType: e.entity_type, eventId: e.event_id }, item.object) as ProjectMetadataEvent
            check()
            budget.keep(event)
            const h = event.header
            if (h.bootstrap_id !== binding.bootstrap_id || h.device_id !== e.device_id || h.revision !== e.revision
              || h.updated_at !== canonicalizeSyncTimestamp(e.updated_at)
              || event.deleted_at !== (e.deleted_at === null ? null : canonicalizeSyncTimestamp(e.deleted_at))
              || e.operation !== (h.operation === 'delete' ? 'delete' : 'upsert')) fail('descriptor_mismatch')
            // Cover metadata (reference) is part of authenticated project metadata and is readable here.
            // Encrypted cover blob material/authentication remains a separate concern.
            const history = histories.get(e.project_id) ?? []
            if (!history.length && blocked.includes('note') && binding.initial_event_count
              && (binding.initial_event_count !== 1 || binding.initial_max_server_sequence !== e.server_sequence))
              fail('sync_format_unsupported')
            const heads = tips.get(e.project_id) ?? new Set<string>()
            for (const id of h.parent_event_ids) heads.delete(id)
            heads.add(h.event_id)
            tips.set(e.project_id, heads)
            history.push(event); histories.set(e.project_id, history)
            if (noteHistories && event.metadata) {
              const proof = noteHistories.get(e.project_id) ?? { metadataIds: new Set<string>(),
                notes: new Map(), materials: new Map(), parents: budget }
              proof.metadataIds.add(h.event_id)
              noteHistories.set(e.project_id, proof)
            }
            if (!firstSequences.has(e.project_id)) firstSequences.set(e.project_id, e.server_sequence)
          }
          cursor = page.next_cursor
          if (page.has_more && cursor >= registry.current_cursor) fail('server_changed')
          more = page.has_more
        } finally {
          for (const item of page.items) { item.object.nonce.fill(0); item.object.ciphertext.fill(0) }
        }
      }
    })
    check()
    if (cursor !== registry.current_cursor || cursor - ids.size < blocked.length) fail('history_incomplete')
    const availability = partial ? { blockedGroups: Object.freeze(blocked) } : {}
    for (const siblings of structuralSiblings.values()) if (siblings.size > 1) fail('structural_conflict')
    if (noteHistories && !notificationOnly) {
      for (const [id, history] of noteHistories) {
        const view = materials.get(id)
        if (view) projectVerifiedMaterials(history, view)
      }
    }
    for (const [id, value] of structures) {
      const first = histories.get(id)?.[0]?.header
      const binding = bindings.get(id)
      if (!first || first.operation !== 'create' || first.device_id !== binding?.origin_device_id
        || !initialSequenceMatches(id) || (value.stages.length > 0 && !histories.get(id)?.at(-1)?.metadata?.stages_enabled)
        || !value.order || value.order.stage_ids?.length !== value.stages.length) fail('unsupported_history_family')
    }
    for (const id of desktopNotes.keys()) {
      if (!histories.has(id) || !initialSequenceMatches(id)) fail('history_incomplete')
    }
    const snapshots = new Map<string, ReturnType<typeof metadataImportSnapshot>>()
    for (const [id, history] of histories) {
      const bootstrap = bindings.get(id)!
      try { snapshots.set(id, metadataImportSnapshot(history, bootstrap.bootstrap_id!, id)) }
      catch { fail('metadata_dependency_or_deleted') }
      if (!snapshots.get(id)?.head) fail('metadata_conflict')
    }
    for (const apply of activityEvents) {
      check()
      await apply()
    }
    const accountHistory = new OnlineGameHistory<OnlineGame>(accountEvents.map(item => item.event))
    // Transport order can differ from causal order after offline edits.
    accountEvents.sort((a, b) => a.event.header.revision - b.event.header.revision)
    for (const {event, descriptor} of accountEvents) {
      check()
      const a = event.action
      let source: ProjectGameEvent | undefined
      if (a.kind === 'reward') {
        source = activity.actions.get(a.project_action_id)
        if (!source || event.header.event_id !== await gameActionId(context.userId, 'reward', a.project_action_id))
          fail('unsupported_history_family')
      } else if (a.kind === 'local_activity_day') {
        if (event.header.event_id !== await gameActionId(context.userId, a.kind,
          [event.header.device_id, event.header.parents[0], a.writing_day])) fail('unsupported_history_family')
      } else if (a.kind === 'auto_freeze' || a.kind === 'planned_day') {
        if (event.header.event_id !== await gameActionId(context.userId, a.kind,
          [event.header.parents[0], a.writing_day, a.project_id, a.targets])) fail('unsupported_history_family')
      } else if (a.kind === 'freeze') {
        if (a.project_id !== null || a.project_action_id !== null || !a.before || !a.after
          || event.header.event_id !== await gameActionId(context.userId, 'global_freeze', [a.writing_day,a.before,a.before_count]))
          fail('unsupported_history_family')
      } else if (a.kind === 'global_streak' && event.version === 2) {
        if (event.header.event_id !== await gameActionId(context.userId, 'global_streak_loss', a.before))
          fail('unsupported_history_family')
      } else if (a.kind === 'global_streak') {
        source = activity.actions.get(a.project_action_ids[0]!)
        if ((event.version !== 1 && event.version !== 23 && event.version !== 24) || a.project_action_ids.length !== 1 || source?.action.kind !== 'writing'
          || source.action.fact.writing_day !== a.writing_day
          || event.header.event_id !== await gameActionId(context.userId, 'global_streak', [a.writing_day,a.project_action_ids]))
          fail('unsupported_history_family')
      }
      const {previous, value: game} = appendOnlineGame(accountHistory, event, descriptor, context.userId, source, activity)
      const priorState = previous?.state
      if (a.kind === 'global_streak' && event.version === 1) {
        if (!priorState || !source) fail('unsupported_history_family')
        activity.verifyGrowth(source, priorState, descriptor.server_sequence, a)
      }
      if (a.kind === 'global_streak' && event.version === 2 && priorState) {
        const damage = Math.min(Number(priorState.health), a.after.lost_length * 5)
        notifications.push({ id: event.header.event_id, created_at: event.header.updated_at, status: 'new', tag: 'game',
          text: '', loss: { damage, revived: damage === Number(priorState.health) && Number(game.state.health) > 0 } })
      }
      if (source?.action.kind === 'writing' && source.action.rewards_enabled === false) continue
      if (a.kind === 'local_activity_day' && a.rewards_enabled && priorState) {
        const length = game.state.global_streak.history.length
        const reward = globalReward(priorState, length, new Date(event.header.updated_at), a.utc_offset_minutes)
        const kind = length === 1 ? 'global_streak_started' : 'global_streak_continued'
        notifications.push({ id: event.header.event_id, created_at: event.header.updated_at, status: 'new', tag: 'game',
          text: '', reward: { kind, coins: Number(reward.coins), experience: Number(reward.experience) } })
      }
      if (a.kind === 'global_streak' && (event.version === 1 || event.version === 23 || event.version === 24)) {
        if (event.version === 24 && a.before.history.at(-1)?.day === a.writing_day) continue
        const kind = a.after.history.length === 1 ? 'global_streak_started' : 'global_streak_continued'
        notifications.push({ id: event.header.event_id, created_at: event.header.updated_at, status: 'new', tag: 'game',
          text: '', reward: { kind, coins: Number(a.reward.coins), experience: Number(a.reward.experience) } })
      }
      if (a.kind === 'reward' && (event.version === 23 || event.version === 24) && priorState && source) {
        const { ordinary, streak, goal } = creditRewards(priorState, source, a.streak_days!, a.utc_offset_minutes!, a.goal_symbols)
        const message = { id: event.header.event_id, created_at: event.header.updated_at, status: 'new' as const, tag: 'game', text: '' }
        if (source.action.kind !== 'writing' || Number(source.action.fact.delta) > 0) {
          notifications.push({ ...message, reward: { kind: source.action.kind, coins: Number(ordinary.coins), experience: Number(ordinary.experience) } })
        }
        if (streak) {
          const kind = source.action.kind === 'completion' ? 'local_streak_completed'
            : a.streak_days === 1 ? 'local_streak_started' : 'local_streak_continued'
          notifications.push({ ...message, id: message.id + ':streak',
            reward: { kind, coins: Number(streak.coins), experience: Number(streak.experience) } })
        }
        if (goal) notifications.push({ ...message, id: message.id + ':goal',
          reward: { kind: 'daily_goal', coins: Number(goal.coins), experience: Number(goal.experience) } })
      } else if (a.kind === 'reward' && source?.action.kind === 'writing') {
        notifications.push({ id: event.header.event_id, created_at: event.header.updated_at, status: 'new', tag: 'game',
          text: '', reward: { kind: 'writing', coins: Number(a.reward.coins), experience: Number(a.reward.experience) } })
      }
    }
    const selected = accountHistory.view()
    const game = selected?.pending ? { ...selected.value, resolutionPending: true as const } : selected?.value
    if (game) {
      const restored = recoveredGlobalStreak(game, accountEvents)
      if (restored) game.displayStreak = restored
    }
    // The legacy importer handles only linear upserts for documents and
    // maps. Use the same guarded online path as oversized native histories.
    const nativeAccount = input.delivery === 'recovery' && !notificationOnly && registry.projects.length > 0
      && registry.projects.every(row => row.initial_event_count === 0)
    const streamNative = nativeAccount && (requiresMaterialReplay || cursor + REPLAY_LIMITS.page > REPLAY_LIMITS.events
      || legacyBytes > REPLAY_LIMITS.inventoryBytes)
    let withheldPrefix = false
    if (streamNative || nativeAccount && partial) {
      check()
      withheldPrefix = await checkNativeReplay({ accountId: lease.localAccountId, canonicalUserId: context.userId, deviceId },
        signal, () => current() && auth.isCurrent(context) && lease.isCurrent(), { registry, transport: mode }, ids, blocked, recovery)
    }
    const { mode: afterMode, registry: final } = await readSyncState(request, signal)
    const after = validated(final)
    if (!notificationOnly && input.delivery === 'recovery' && after.current_cursor > registry.current_cursor
      && afterMode.writer_transport_version === mode.writer_transport_version && afterMode.cutover_epoch === mode.cutover_epoch)
      throw new RecoverySnapshotMoved(partial)
    if (JSON.stringify(after) !== JSON.stringify(registry) || afterMode.writer_transport_version !== mode.writer_transport_version
      || afterMode.cutover_epoch !== mode.cutover_epoch) fail('server_changed')
    check()
    if (!batch && projectId === null) {
      return { ...availability, projectId, ...(game ? {game} : {}), catalog: readCatalog(catalogEvents, histories), cursor, catalogEpoch: mode.cutover_epoch, linearAccount: true }
    }
    // Check the authenticated heads in this exact save snapshot. The tile
    // list can still be loading or stale after an edit on another device.
    const proposed = input.proposedName
    if (proposed && [...snapshots].some(([id, value]) =>
      id !== proposed.exceptId && value?.metadata?.name === proposed.name.trim())) fail('duplicate_project_name')
    // Web capture starts with one Metadata Create. A native capture without
    // legacy notes starts with zero events, then publishes the same metadata.
    // The creation event must always come from the registered origin.
    const linear = (id: string) => {
      const chain = histories.get(id)
      const binding = bindings.get(id)
      const first = chain?.[0]?.header
      return !!first && initialSequenceMatches(id) && first.operation === 'create'
        && first.device_id === binding?.origin_device_id && first.revision === 1 && first.generation === 1
        && first.parent_event_ids.length === 0 && chain!.every((event, i) => [1, 2].includes(event.version)
          && (!i || event.header.operation === 'update' || event.header.operation === 'resolution'))
        && snapshots.get(id)?.head === chain!.at(-1)!.header.event_id
    }
    const linearAccount = input.delivery === 'recovery' && registry.projects.every(row => linear(row.project_id))
    // Scoped writes pin a verified project head and the entire account cursor.
    // A native reservation with no events cannot be selected or receive ACKs.
    const hasWeb = registry.projects.some(row => row.initial_event_count === 1 && !desktopNotes.has(row.project_id))
    // A browser edit of Desktop metadata is an online-only update. The
    // single-origin native importer cannot consume it (including self echoes).
    // Only use the online projection for authenticated, unbranched updates.
    // This never applies a native receipt, declares a reader or advances ACK.
    const orderedUpdates = linearAccount && [...histories.values()].every(chain => chain.every(({header}, index) => {
        if (!index) return true
        const prior = chain[index - 1]!.header
        return header.operation === 'update' && header.parent_event_ids.length === 1
          && header.parent_event_ids[0] === prior.event_id && header.revision === prior.revision + 1
          && header.generation === prior.generation + 1
      }))
    const multiDevice = orderedUpdates && registry.projects.some(row => histories.get(row.project_id)!.some(
      event => event.header.device_id !== row.origin_device_id))
    const canPreview = linearAccount || registry.projects.every(row => linear(row.project_id) || (
      row.state === 'active' && row.initial_event_count === 0 && row.initial_max_server_sequence === 0
      && !histories.has(row.project_id)))
    const catalog = linearAccount ? readCatalog(catalogEvents, histories) : undefined
    const feed = notifications.filter(item => item.tag !== 'game' || selected?.lineage.has(item.id.replace(/:(streak|goal)$/, '')))
      .reverse().sort((a,b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    const projectGames = activity.projectViews(selected?.value)
    // The single-origin Desktop importer cannot represent calendar or streak
    // credits. Show the verified online replay without opening a Web
    // write path or treating a native project as an empty Web bootstrap.
    const nativeCalendar = linearAccount && !notificationOnly && accountEvents.some(({event}) =>
      event.version === 22 || event.version === 23 || event.version === 24 || event.version === 25)
    const autoFreezeProjects = game && !batch && !notificationOnly && canPreview
      ? [...projectGames].map(([projectId, { games, progress }]) => {
          const metadata = snapshots.get(projectId)?.metadata
          if (!metadata || !linear(projectId)) fail('metadata_missing')
          return { projectId, metadata, structure: structures.get(projectId), games, progress }
        }) : undefined
    const projectView = (projectId: string): BrowserCloudProjectRead => {
      const selected = select(projectId)
      const snapshot = snapshots.get(projectId)
      if (!snapshot?.metadata) fail('metadata_missing')
      // Account rewards may arrive before the corresponding project action.
      const activityView = projectGames.get(projectId) ?? { progressHeads: [], progress: [], games: [] }
      const native = selected.initial_event_count === 0 || desktopNotes.has(projectId)
      const preview = input.delivery === 'recovery' && !withheldPrefix && (hasWeb || multiDevice || (linearAccount && desktopNotes.size > 0)
        || (streamNative && orderedUpdates && !nativeCalendar && !blocked.includes('activity'))
        || (input.stageBalance && linearAccount && structures.has(projectId))) && linear(projectId) && canPreview
      const structure = structures.get(projectId)
      const contents = materials.get(projectId)
      // Partial delivery must not turn a native read-only import into a new
      // writer. Keep its authenticated materials outside the legacy ledger.
      const readOnlyNative = native && (nativeCalendar || partial && nativeAccount && orderedUpdates)
      if (partial && !preview && !readOnlyNative) fail('sync_format_unsupported')
      if ((contents || structure) && !linearAccount && !preview) fail('unsupported_history_family')
      const completedAt = projectCompletionTime(histories.get(projectId)!)
      return { ...availability, kind: contents ? 'materials' : structure ? 'structure' : 'metadata_only',
        ...(completedAt ? { completedAt } : {}),
        ...(structure ? {structure} : {}), projectId, metadata: structuredClone(snapshot.metadata), cursor, updatedAt: updates.get(projectId) ?? '',
        ...(input.delivery === 'recovery' && !blocked.includes('activity') ? { notifications: feed } : {}),
        ...(linearAccount ? {linearAccount: true as const, catalogEpoch: mode.cutover_epoch, catalog: catalog!} : {}),
        ...(linearAccount && native && !partial ? {
          nativeMetadataHead: { header: structuredClone(histories.get(projectId)!.at(-1)!.header), epoch: mode.cutover_epoch },
        } : {}),
        ...(contents && (linearAccount || preview) ? { resourceDates: resourceDates(contents.heads) } : {}),
        // List authenticated documents without declaring a native history ready for scoped writes.
        ...(contents && !blocked.includes('document') && (linearAccount || preview) ? { documentIndex: contents.documents.map(({ id, stage_id }) => ({
          id, stage_id, updated_at: contents.heads.find(head => head.entity_type === 'document' && head.entity_id === id)?.updated_at ?? null,
        })) } : {}),
        ...(preview || readOnlyNative ? { ...(blocked.includes('activity') ? {} : { game, ...activityView }), materials: contents ?? emptyMaterials(),
          // A native reservation may be published years after the actual creation.
          ...(native ? { nativeBootstrap: true as const }
            : { createdAt: histories.get(projectId)![0]!.header.updated_at }),
        } : {}),
        ...(preview ? {
          autoFreezeProjects,
          ...(!native && !blocked.includes('activity') && !blocked.includes('document')
            ? edits?.restore(activityView.progressHeads, id => budget.get(id)?.document) : {}),
          ...(!contents && !structure && !partial ? {empty: true as const} : {}),
          planHead: { header: structuredClone(histories.get(projectId)!.at(-1)!.header), epoch: mode.cutover_epoch },
        } : {}),
        ready: false, declarationAllowed: false, writerAuthorized: false }
    }
    if (!batch) return projectView(projectId!)
    const views: CatalogViews = new Map()
    for (const id of batch) {
      try { views.set(id, projectView(id)) }
      catch (error) {
        if (!(error instanceof BrowserCloudReadError)) throw error
        views.set(id, error)
      }
    }
    return views
  } catch (error) {
    check()
    // A malformed response must never make the next online retry sticky.
    if (input.cacheTransport && !(error instanceof ApiError)
      && !(error instanceof BrowserCloudReadError && ['duplicate_project_name', 'server_changed', 'connection_failed'].includes(error.code)))
      await clearReadCache()
    const reject = (code: string): never => { throw new BrowserCloudReadError(code, partial) }
    if (error instanceof BrowserCloudReadError) {
      if (partial && !(error instanceof RecoverySnapshotMoved)) reject(error.code)
      throw error
    }
    if (error instanceof ApiError) {
      // Desktop needs the status for session gates and redacted diagnostics.
      // Keep the Web reader's public errors unchanged and drop HTTP details.
      if (notificationOnly) throw new ApiError(error.status, error.code, '')
      if (input.delivery === 'recovery' && error.status === 409 && error.code === 'recovery_snapshot_changed')
        throw new RecoverySnapshotMoved(partial)
      if (error.status === 0 && error.code === 'network_error') reject('connection_failed')
      if (error.code === 'document_delta_reader_required') reject('document_reader_required')
      const gates = ['sync_format_unsupported', 'sync_group_unsupported', 'sync_device_not_registered', 'sync_transport_mode_incompatible', 'compression_reader_required',
        'content_note_reader_required', 'map_reader_required', 'document_reader_required', 'progress_reader_required']
      reject(gates.includes(error.code) ? error.code : error.status === 401 || error.status === 403 ? 'authorization_required' : 'server_rejected')
    }
    throw new BrowserCloudReadError('invalid_encrypted_history', partial || selective &&
      (error instanceof SyntaxError || error instanceof TypeError && ['invalid_sync_profile', 'invalid_encrypted_sync_v3'].includes(error.message)))
  }
}
