import { cachedTransport, clearReadCache } from './verifiedReadCache'
import { readCatalog, type WebCatalog } from './webCatalog'
import type { CatalogEvent } from '@/cloud/accountCatalogCodec'
import type { GameNotification } from '@/types/game'
import { REPLAY_LIMITS } from './replayRecords'
import { appendOnlineGame, type OnlineGame } from './onlineGame'
import { OnlineGameHistory } from './onlineGameHistory'
import { OnlineProgress, type OnlineProjectGame } from './onlineProgress'
import type { ProgressEvent } from '@/cloud/progressCodec'
import type { BrowserProjectProgress } from './progressApply'
import { gameActionId } from '@/cloud/gameProjectTransition'
import type { AccountDescriptor } from '@/api/encryptedSyncV3'
import type { AccountGameEvent, ProjectGameEvent } from '@/cloud/gameCodec'
import { appendInitialDesktopNote, appendWebMaterial, emptyMaterials, resourceDates, projectVerifiedNotes, type NoteHistory, type WebMaterials } from './webMaterials'
import { appendWebStage, type WebStructure } from './webStructure'
import { readSyncState } from './syncState'
import { encryptedSyncV3Api, isAccountItem, parseV3Pull } from '@/api/encryptedSyncV3'
import { ApiError, ApiResponseTooLargeError } from '@/api/client'
import type { NormalUserAuthRuntime } from '@/auth/userAuth'
import type { AuthoritativeKeyContextLease } from '@/auth/keyContext'
import type { ProjectMetadata, ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { metadataImportSnapshot } from '@/cloud/metadataImportSnapshot'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { validateAccountRegistry } from './accountRegistry'
import { BrowserPersistenceError } from './persistence'
import { openBrowserCanonicalObject } from './canonicalReaders'

export class BrowserCloudReadError extends Error {
  constructor(readonly code: string) { super(`browser_cloud_read_${code}`) }
}
export class FolderRevisionConflict extends BrowserCloudReadError {
  #snapshot: BrowserCloudProjectRead | EmptyCatalogRead
  constructor(snapshot: BrowserCloudProjectRead | EmptyCatalogRead) {
    super('server_changed')
    this.#snapshot = snapshot
  }
  get snapshot() { return this.#snapshot }
}

export const ONLINE_EVENT_LIMIT = REPLAY_LIMITS.events
export interface BrowserCloudProjectRead {
  readonly resourceDates?: ReturnType<typeof resourceDates>
  readonly createdAt?: string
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

// One encrypted history covers all the tiles. Keep the original wire pages
// in this unlocked tab, never decoded views or authorization decisions.
export interface HistoryHints {
  last?: { scope: string; registry: string; pages: Map<number, string> }
}
const MAX_HINT_BYTES = 4 * 1024 * 1024

/** Explicit read-only Metadata view, not sync apply/replay or capability evidence.
 * Reads the entire bounded account feed from zero. Unsupported families stop the
 * whole request; nothing is skipped, persisted, ACKed or declared. */
export type EmptyCatalogRead = { game?: OnlineGame; projectId: null; catalog: WebCatalog; cursor: number; catalogEpoch: number; linearAccount: true }
type ReadInput = {
  auth: NormalUserAuthRuntime; lease: AuthoritativeKeyContextLease; deviceId: string
  projectId: string | null; signal: AbortSignal; current: () => boolean
  cacheTransport?: boolean
  hints?: HistoryHints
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
  const context = auth.requireContext()
  const check = () => {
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
      if (error instanceof SyntaxError || error instanceof TypeError && ['invalid_encrypted_sync_v3', 'Invalid encrypted sync v2 payload.'].includes(error.message)) fail('invalid_encrypted_history')
      fail('connection_failed')
    }
  }
  try {
    check()
    const validated = (value: unknown) => {
      try { return validateAccountRegistry(value) } catch { return fail('invalid_server_registry') }
    }
    const { mode, registry: initial } = await readSyncState(request, signal, input.delivery === 'recovery')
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
      if (!batch.some(id => bindings.get(id)?.state === 'active')) {
        if (input.cacheTransport || !batch.length) fail('project_not_authorized')
        // A live refresh replaces individual reads. Preserve each rejection
        // without requesting ciphertext when no listed project is eligible.
        return new Map(batch.map(id => [id, new BrowserCloudReadError(
          bindings.has(id) ? 'project_bootstrap_not_active' : 'project_not_authorized')]))
      }
    } else if (projectId !== null) select(projectId)
    else if (registry.projects.length || !input.delivery) fail('project_not_authorized')
    // Bound memory and full-account history work before fetching ciphertext.
    if (registry.current_cursor > ONLINE_EVENT_LIMIT) fail('history_limit')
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
    const updates = new Map<string, string>()
    const firstSequences = new Map<string, number>()
    const activity = new OnlineProgress()
    const activityEvents: ReturnType<OnlineProgress['prepare']>[] = []
    const notifications: GameNotification[] = []
    const catalogEvents: {event: CatalogEvent; descriptor: AccountDescriptor}[] = []
    const accountEvents: {event: AccountGameEvent; descriptor: AccountDescriptor}[] = []
    const tips = new Map<string, Set<string>>()
    const histories = new Map<string, ProjectMetadataEvent[]>()
    const ids = new Set<string>()
    const hintScope = JSON.stringify([context.userId, context.authEpoch, lease.localAccountId, deviceId, lease.keyContextId,
      lease.keyEpoch, mode.cutover_epoch])
    const hints = input.delivery === 'recovery' ? input.hints : undefined
    const previous = hints?.last?.scope === hintScope ? hints.last : undefined
    const pinned = JSON.stringify(registry)
    // Only ordinary opens can reuse a preloaded page. Both online registry
    // checks and the entire authenticated replay still run on every open.
    const preload = input.cacheTransport && !batch && !notificationOnly && !input.stageBalance
      && !input.proposedName && projectId !== null && previous?.registry === pinned ? previous.pages : undefined
    const pages = new Map<number, string>()
    let cursor = 0, bytes = 0, hintBytes = 0
    await lease.use(async amk => {
      let more = true
      while (more) {
        const recover = async () => {
          const count = Math.min(100, registry.current_cursor - cursor)
          const fetchPage = () => {
            const prior = previous?.pages.get(cursor)
            const items: unknown[] | undefined = prior ? JSON.parse(prior).items : undefined
            // Live refreshes always contact the server. A full retained range
            // can be checked with a fresh challenge, a new suffix cannot.
            const retained = count > 0 && items?.length === count
              ? { canonicalUserId: context.userId, wires: items.map(item => JSON.stringify(item)) } : undefined
            return request(token => encryptedSyncV3Api.recoveryRaw(token, cursor, retained ? count : 100,
              registry.current_cursor, mode.cutover_epoch, signal, retained))
          }
          const raw = preload?.get(cursor) ?? await (input.cacheTransport
            ? cachedTransport(amk, ['history', context.userId, mode.cutover_epoch, registry.current_cursor, cursor, 100], signal, fetchPage)
            : fetchPage())
          const wire = JSON.parse(raw)
          const value = parseV3Pull(wire, cursor, 100)
          if (hints && count > 0 && value.items.length === count && raw.length <= MAX_HINT_BYTES - hintBytes) {
            hintBytes += new TextEncoder().encode(raw).length
            if (hintBytes <= MAX_HINT_BYTES) pages.set(cursor, raw)
          }
          return value
        }
        const page = input.delivery === 'recovery' ? await recover()
          : await request(token => encryptedSyncV3Api.pull(token, deviceId, cursor, 100, signal))
        check()
        try {
          for (const item of page.items) {
            if (item.event.server_sequence !== cursor + 1 || ids.has(item.event.event_id)) fail('history_gap_or_duplicate')
            if (item.event.server_sequence > registry.current_cursor) fail('server_changed')
            bytes += item.object.ciphertext.length
            if (bytes > REPLAY_LIMITS.ciphertextBytes) fail('history_limit')
            // Fail the account read before selecting any project's projection.
            if (isAccountItem(item)) {
              const d = item.event
              if (input.delivery !== 'recovery') fail('unsupported_history_family')
              const event = await openBrowserCanonicalObject(amk, { accountId: context.userId, projectId: null,
                entityId: d.entity_id, entityType: d.entity_type, eventId: d.event_id }, item.object) as AccountGameEvent | CatalogEvent
              check()
              if (d.entity_type === 'account_game') accountEvents.push({event: event as AccountGameEvent, descriptor: d})
              else catalogEvents.push({event: event as CatalogEvent, descriptor: d})
              ids.add(d.event_id)
              cursor = d.server_sequence
              continue
            }
            const e = item.event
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
              desktopNotes.set(e.project_id, { count, last: e.server_sequence })
              materials.set(e.project_id, view)
              ids.add(e.event_id); cursor = e.server_sequence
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
                activityEvents.push(activity.prepare(event, e, metadata, structures.get(e.project_id)))
                if ('entries' in event && (event.header.operation === 'append'
                  || event.header.operation === 'genesis' && event.entries.length === 1 && Number(event.base_total) === 0)) {
                  notifications.push({ id: e.event_id, created_at: e.updated_at, status: 'new', tag: 'progress',
                    text: 'Запись прогресса добавлена.' })
                }
              } else if (e.entity_type === 'stage' || e.entity_type === 'stage_order') {
                if (e.entity_type === 'stage' && !metadata.metadata.stages_enabled) fail('unsupported_history_family')
                const structure = structures.get(e.project_id) ?? { stages: [], order: null }
                await appendWebStage(amk, structure, metadata.header, e, item.object)
                structures.set(e.project_id, structure)
              } else {
                if (!['document', 'map', 'note'].includes(e.entity_type)) fail('unsupported_history_family')
                const view = materials.get(e.project_id) ?? emptyMaterials()
                await appendWebMaterial(amk, view, metadata.header, structures.get(e.project_id), e, item.object,
                  noteHistories?.get(e.project_id))
                materials.set(e.project_id, view)
              }
              check()
              ids.add(e.event_id); cursor = e.server_sequence
              continue
            }
            const event = await openBrowserCanonicalObject(amk, { accountId: context.userId,
              projectId: e.project_id, entityId: e.entity_id, entityType: e.entity_type, eventId: e.event_id }, item.object) as ProjectMetadataEvent
            check()
            const h = event.header
            if (h.bootstrap_id !== binding.bootstrap_id || h.device_id !== e.device_id || h.revision !== e.revision
              || h.updated_at !== canonicalizeSyncTimestamp(e.updated_at)
              || event.deleted_at !== (e.deleted_at === null ? null : canonicalizeSyncTimestamp(e.deleted_at))
              || e.operation !== (h.operation === 'delete' ? 'delete' : 'upsert')) fail('descriptor_mismatch')
            // Cover metadata (reference) is part of authenticated project metadata and is readable here.
            // Encrypted cover blob material/authentication remains a separate concern.
            const history = histories.get(e.project_id) ?? []
            const heads = tips.get(e.project_id) ?? new Set<string>()
            for (const id of h.parent_event_ids) heads.delete(id)
            heads.add(h.event_id)
            tips.set(e.project_id, heads)
            history.push(event); histories.set(e.project_id, history)
            if (noteHistories && event.metadata) {
              const proof = noteHistories.get(e.project_id) ?? { notificationOnly, metadataIds: new Set<string>(), notes: new Map() }
              proof.metadataIds.add(h.event_id)
              noteHistories.set(e.project_id, proof)
            }
            if (!firstSequences.has(e.project_id)) firstSequences.set(e.project_id, e.server_sequence)
            ids.add(e.event_id); cursor = e.server_sequence
          }
          if (page.next_cursor !== cursor || page.has_more && cursor >= registry.current_cursor) fail('server_changed')
          more = page.has_more
        } finally {
          for (const item of page.items) { item.object.nonce.fill(0); item.object.ciphertext.fill(0) }
        }
      }
    })
    check()
    if (cursor !== registry.current_cursor) fail('history_incomplete')
    if (noteHistories && !notificationOnly) {
      for (const [id, history] of noteHistories) {
        const view = materials.get(id)
        if (view) projectVerifiedNotes(history, view)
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
        if (event.version !== 1 || a.project_action_ids.length !== 1 || source?.action.kind !== 'writing'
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
      if (a.kind === 'global_streak' && event.version === 1) {
        const kind = a.after.history.length === 1 ? 'global_streak_started' : 'global_streak_continued'
        notifications.push({ id: event.header.event_id, created_at: event.header.updated_at, status: 'new', tag: 'game',
          text: '', reward: { kind, coins: Number(a.reward.coins), experience: Number(a.reward.experience) } })
      }
      if (a.kind === 'reward' && source?.action.kind === 'writing') {
        notifications.push({ id: event.header.event_id, created_at: event.header.updated_at, status: 'new', tag: 'game',
          text: '', reward: { kind: 'writing', coins: Number(a.reward.coins), experience: Number(a.reward.experience) } })
      }
    }
    const selected = accountHistory.view()
    const game = selected?.pending ? { ...selected.value, resolutionPending: true as const } : selected?.value
    const { mode: afterMode, registry: final } = await readSyncState(request, signal, input.delivery === 'recovery')
    const after = validated(final)
    if (JSON.stringify(after) !== pinned || afterMode.writer_transport_version !== mode.writer_transport_version
      || afterMode.cutover_epoch !== mode.cutover_epoch) fail('server_changed')
    check()
    if (hints) hints.last = { scope: hintScope, registry: pinned, pages }
    if (!batch && projectId === null) {
      return { projectId, ...(game ? {game} : {}), catalog: readCatalog(catalogEvents, histories), cursor, catalogEpoch: mode.cutover_epoch, linearAccount: true }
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
    const multiDevice = linearAccount && registry.projects.some(row => histories.get(row.project_id)!.some(
      event => event.header.device_id !== row.origin_device_id))
      && [...histories.values()].every(chain => chain.every(({header}, index) => {
        if (!index) return true
        const prior = chain[index - 1]!.header
        return header.operation === 'update' && header.parent_event_ids.length === 1
          && header.parent_event_ids[0] === prior.event_id && header.revision === prior.revision + 1
          && header.generation === prior.generation + 1
      }))
    const canPreview = linearAccount || registry.projects.every(row => linear(row.project_id) || (
      row.state === 'active' && row.initial_event_count === 0 && row.initial_max_server_sequence === 0
      && !histories.has(row.project_id)))
    const catalog = linearAccount ? readCatalog(catalogEvents, histories) : undefined
    const feed = notifications.filter(item => item.tag !== 'game' || selected?.lineage.has(item.id))
      .reverse().sort((a,b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    const projectGames = activity.projectViews(selected?.value)
    // The single-origin Desktop importer cannot represent account calendar
    // transitions. Show the verified online replay without opening a Web
    // write path or treating a native project as an empty Web bootstrap.
    const nativeCalendar = linearAccount && !notificationOnly && accountEvents.some(({event}) => event.version === 22)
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
      const preview = input.delivery === 'recovery' && (hasWeb || multiDevice || (linearAccount && desktopNotes.size > 0)
        || (input.stageBalance && linearAccount && structures.has(projectId))) && linear(projectId) && canPreview
      const structure = structures.get(projectId)
      const contents = materials.get(projectId)
      if ((contents || structure) && !linearAccount && !preview) fail('unsupported_history_family')
      return { kind: contents ? 'materials' : structure ? 'structure' : 'metadata_only',
        ...(structure ? {structure} : {}), projectId, metadata: structuredClone(snapshot.metadata), cursor, updatedAt: updates.get(projectId) ?? '',
        ...(input.delivery === 'recovery' ? { notifications: feed } : {}),
        ...(linearAccount ? {linearAccount: true as const, catalogEpoch: mode.cutover_epoch, catalog: catalog!} : {}),
        ...(linearAccount && native ? {
          nativeMetadataHead: { header: structuredClone(histories.get(projectId)!.at(-1)!.header), epoch: mode.cutover_epoch },
        } : {}),
        ...(contents && (linearAccount || preview) ? { resourceDates: resourceDates(contents.heads) } : {}),
        // List authenticated documents without declaring a native history ready for scoped writes.
        ...(contents && (linearAccount || preview) ? { documentIndex: contents.documents.map(({ id, stage_id }) => ({
          id, stage_id, updated_at: contents.heads.find(head => head.entity_type === 'document' && head.entity_id === id)?.updated_at ?? null,
        })) } : {}),
        ...(preview || native && nativeCalendar ? { game, ...activityView, materials: contents ?? emptyMaterials(),
          // A native reservation may be published years after the actual creation.
          ...(native ? { nativeBootstrap: true as const }
            : { createdAt: histories.get(projectId)![0]!.header.updated_at }),
        } : {}),
        ...(preview ? {
          autoFreezeProjects,
          ...(!contents && !structure ? {empty: true as const} : {}),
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
    if (input.hints) input.hints.last = undefined
    // A malformed response must never make the next online retry sticky.
    if (input.cacheTransport && !(error instanceof ApiError)
      && !(error instanceof BrowserCloudReadError && ['duplicate_project_name', 'server_changed', 'connection_failed'].includes(error.code)))
      await clearReadCache()
    if (error instanceof BrowserCloudReadError) throw error
    if (error instanceof BrowserPersistenceError && error.code === 'registry_rejected') fail('invalid_server_registry')
    if (error instanceof ApiError) {
      if (error.status === 0 && error.code === 'network_error') fail('connection_failed')
      const gates = ['sync_device_not_registered', 'sync_transport_mode_incompatible', 'compression_reader_required',
        'content_note_reader_required', 'map_reader_required', 'document_reader_required', 'progress_reader_required']
      fail(gates.includes(error.code) ? error.code : error.status === 401 || error.status === 403 ? 'authorization_required' : 'server_rejected')
    }
    fail('invalid_encrypted_history')
  }
}
