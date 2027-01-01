// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import projects from '@/cloud/__fixtures__/projectMetadataV2.json'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import type { AccountGameBase, AccountGameEvent, ProjectGameEvent } from '@/cloud/gameCodec'
import { transitionGame } from '@/cloud/gameProjectTransition'
import { openCatalogEvent } from '@/cloud/accountCatalogCodec'
import { readCatalog, sealCatalogEdit } from './webCatalog'
import { generateAccountMasterKey } from '@/crypto'
import { openBrowserCanonicalObject } from './canonicalReaders'
import { BrowserCloudAccountSession } from './cloudAccountSession'
import type { BrowserCloudProjectRead } from './cloudRead'
import { createGameProfile } from './onlineGame'

afterEach(() => vi.restoreAllMocks())

async function setup() {
  const { header, metadata } = structuredClone(projects[0]!.event) as ProjectMetadataEvent
  const projectId = header.project_id
  const deviceId = crypto.randomUUID()
  const key = await generateAccountMasterKey()
  const game = createGameProfile(header.account_id, deviceId)
  const state = transitionGame(game) as AccountGameBase
  state.coins = '100000.000000'
  const baseline: BrowserCloudProjectRead = {
    projectId, cursor: 9, planHead: { header, epoch: 2 },
    metadata: { ...metadata!, status: 'активен', unit: 'symbols', work_method: 'manual' },
    kind: 'metadata_only', ready: false, writerAuthorized: false, declarationAllowed: false,
    game: { head: game.header, state },
  }
  const current = structuredClone(baseline)
  const controller = new AbortController()
  const signal = controller.signal
  const session = new BrowserCloudAccountSession()
  Object.assign(session, {
    unlockedSync: () => ({ signal, scope: { deviceId, canonicalUserId: header.account_id }, check: () => signal.throwIfAborted(),
      lease: { use: (fn: (value: typeof key) => Promise<unknown>) => fn(key) },
      request: (send: (token: string) => Promise<unknown>) => send('test') }),
    preferences: async () => ({ values: {} }),
    readCloudProject: async () => structuredClone(current),
  })
  const log = vi.spyOn(session.diagnostics, 'record')
  vi.spyOn(encryptedSyncV3Api, 'gameReaderGate').mockResolvedValue({ ready: true, missing_devices: 0 })
  vi.spyOn(encryptedSyncV3Api, 'webProgressWriteReady').mockResolvedValue(true)
  return { session, key, signal, baseline, current, projectId, log, accountId: header.account_id, deviceId }
}

it('blocks writes and conflict resolution against hidden groups before composing a replacement history', async () => {
  const { session, signal, baseline, current, projectId } = await setup()
  const upload = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace')
  const game = vi.spyOn(encryptedSyncV3Api, 'tradeGame')
  const catalog = vi.spyOn(encryptedSyncV3Api, 'pushCatalog')
  Object.assign(current, { blockedGroups:['activity', 'note'], cursor:10, game:undefined })
  const blocked = { code:'sync_group_unsupported' }
  await expect(session.tradeGame(projectId, baseline.cursor, 0, 'start', signal)).rejects.toMatchObject(blocked)
  await expect(session.saveWebProgress(projectId, null, baseline.cursor, null, {total:2}, signal, baseline)).rejects.toMatchObject(blocked)
  await expect(session.changeCatalog(baseline, {kind:'folder', id:'F1',name:'Drafts'}, signal)).rejects.toMatchObject(blocked)
  const material = { projectId, stageId:null, cursor:baseline.cursor, eventId:crypto.randomUUID() }
  await expect(session.saveWebMaterial({ ...material, kind:'map', data:{} }, signal, [], baseline)).rejects.toMatchObject(blocked)
  await expect(session.saveWebMaterial({ ...material, kind:'note', create:false, noteId:crypto.randomUUID(),
    title:'Draft', content:'unsent', tags:[], pinned:false, checklist:[] }, signal, [], baseline)).rejects.toMatchObject(blocked)
  Object.assign(current, { blockedGroups:['document'] })
  await expect(session.saveWebProgress(projectId, null, baseline.cursor, null, {total:2,document:true}, signal, baseline)).rejects.toMatchObject(blocked)
  expect(upload).not.toHaveBeenCalled()
  expect(game).not.toHaveBeenCalled()
  expect(catalog).not.toHaveBeenCalled()
})

it('re-pins a folder edit over an unrelated metadata update only with unchanged project owners', async () => {
  const { session, key, signal, baseline, current, projectId, log, accountId, deviceId } = await setup()
  const metadata = projects[0]!.event as ProjectMetadataEvent
  const catalog = readCatalog([], new Map([[projectId,[metadata]]]))
  const edit = { kind:'folder' as const, id:'F1', name:'Drafts' }
  const {pending} = await sealCatalogEdit(key, accountId, deviceId, catalog, edit)
  for (const event of pending) catalog.heads.set(event.header.entity_type + ':' + event.header.entity_id, event)
  Object.assign(current, { catalog, catalogEpoch:2, linearAccount:true })
  Object.assign(baseline, { catalog:structuredClone(catalog), catalogEpoch:2, linearAccount:true })
  const push = vi.spyOn(encryptedSyncV3Api, 'pushCatalog').mockImplementationOnce(async () => {
    catalog.projects[projectId]!.metadata_event_id = crypto.randomUUID()
    Object.assign(current, {cursor:10})
    throw new ApiError(409, 'catalog_snapshot_changed', '')
  }).mockImplementationOnce(async (_, __, items, cursor) => {
    expect(cursor).toBe(10)
    expect(items).toHaveLength(1)
    const updated = await openCatalogEvent(key, accountId, edit.id, 'folder', items[0]!.object)
    expect(updated.header.parent_event_ids).toEqual([catalog.heads.get('folder:F1')!.header.event_id])
    catalog.heads.set('folder:F1', updated)
    Object.assign(current, {cursor:12})
    throw new ApiError(503, 'unavailable', '')
  })
  const read = await session.changeCatalog(baseline, {...edit, name:'Renamed'}, signal)
  expect(read.catalog?.heads.get('folder:F1')?.payload).toEqual({ name:'Renamed' })
  catalog.projects[projectId]!.bootstrap_id = crypto.randomUUID()
  Object.assign(current, {cursor:13})
  await expect(session.changeCatalog(read, edit, signal)).rejects.toMatchObject({code:'server_changed'})
  expect(push).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/Renamed|Drafts/)
})

it('starts tracking only by explicit request with a verified empty profile while rewards remain off', async () => {
  const { session, key, signal, baseline, current, accountId } = await setup()
  const values = { game_mode: false, global_streak: true, streak_mode: 'activity' }
  Object.assign(session, { preferences: async () => ({values}) })
  Object.assign(baseline, { game: undefined })
  Object.assign(current, { game: undefined })
  const push = vi.spyOn(encryptedSyncV3Api, 'tradeGame').mockImplementation(async (_, __, item, cursor, _epoch, parent) => {
    expect(parent).toBeNull()
    const {event, object} = item
    const genesis = await openBrowserCanonicalObject(key, { accountId, projectId: null, entityType: 'account_game',
      entityId: event.entity_id, eventId: event.event_id }, object) as AccountGameEvent
    expect(genesis.action.kind).toBe('genesis')
    Object.assign(current, { cursor: cursor + 1, game: { head: genesis.header, state: transitionGame(genesis) } })
    throw new ApiError(503, 'unavailable', '')
  })
  await expect(session.tradeGame(current.projectId, baseline.cursor, 0, 'start', signal)).rejects.toMatchObject({code: 'server_changed'})
  expect(push).not.toHaveBeenCalled()
  const confirmed = await session.startStreakTracking(baseline, signal)
  expect(encryptedSyncV3Api.gameReaderGate).toHaveBeenCalledWith('test', 24)
  expect(confirmed.game?.state).toMatchObject({coins: '0.000000', experience: '0.000000',
    productive_actions: 0, global_streak: {history: [], last_reward_day: null}})
  expect(values.game_mode).toBe(false)
  await expect(session.startStreakTracking(baseline, signal)).rejects.toMatchObject({code: 'server_changed'})
  await expect(session.startStreakTracking(current, signal)).rejects.toMatchObject({code: 'server_changed'})
  expect(push).toHaveBeenCalledOnce()
})

it('never creates a streak profile from hidden, imported, unsupported or opted out histories', async () => {
  const { session, signal, current } = await setup()
  const values = { game_mode: false, global_streak: true, streak_mode: 'activity' }
  Object.assign(session, { preferences: async () => ({values}) })
  const push = vi.spyOn(encryptedSyncV3Api, 'tradeGame')
  Object.assign(current, {game: undefined, nativeBootstrap: true})
  const start = () => session.startStreakTracking(current, signal)
  await expect(start()).rejects.toMatchObject({code: 'server_changed'})
  Object.assign(current, {nativeBootstrap: undefined, blockedGroups: ['activity']})
  await expect(start()).rejects.toMatchObject({code: 'sync_group_unsupported'})
  Object.assign(current, {blockedGroups: []})
  values.global_streak = false
  await expect(start()).rejects.toMatchObject({code: 'server_changed'})
  values.global_streak = true
  values.streak_mode = 'goal'
  await expect(start()).rejects.toMatchObject({code: 'server_changed'})
  values.streak_mode = 'activity'
  vi.spyOn(session, 'gameActionWriteReady').mockResolvedValue(false)
  await expect(start()).rejects.toMatchObject({code: 'unsupported_history'})
  expect(push).not.toHaveBeenCalled()
})

it('retries a refused game purchase against the exact same balance only and authenticates a lost reply', async () => {
  const { session, key, signal, baseline, current, projectId, log, accountId } = await setup()
  const ids: string[] = []
  const push = vi.spyOn(encryptedSyncV3Api, 'tradeGame').mockImplementation(async (_, __, item, cursor) => {
    const { event, object } = item
    const action = await openBrowserCanonicalObject(key, { accountId, projectId: null, entityType: 'account_game',
      entityId: event.entity_id, eventId: event.event_id }, object) as AccountGameEvent
    ids.push(action.header.event_id)
    if (ids.length === 1) {
      Object.assign(current, { cursor: cursor + 1 })
      throw new ApiError(409, 'web_game_snapshot_changed', '')
    }
    expect(cursor).toBe(10)
    // An unrelated account event has already followed our purchase.
    Object.assign(current, { cursor: cursor + 2, game: { head: action.header,
      state: transitionGame(action, current.game!.state) } })
    throw new ApiError(0, 'request_timeout', '')
  })
  const verified = await session.tradeGame(projectId, baseline.cursor, 0, 'buy', signal, 1, baseline)
  expect(push).toHaveBeenCalledTimes(2)
  expect(ids[1]).toBe(ids[0])
  expect(verified.game?.state.inventory).toMatchObject([{ count: 1 }])
  expect(log.mock.calls.some(([, , code]) => code === 'recovered')).toBe(true)
  expect(JSON.stringify(log.mock.calls)).not.toContain(ids[0])
})

it('rejects a purchase after a real account change, reporting the unresolved conflict without content', async () => {
  const { session, signal, baseline, current, projectId, log } = await setup()
  const push = vi.spyOn(encryptedSyncV3Api, 'tradeGame').mockImplementation(async () => {
    current.game!.state.coins = '100001.000000'
    Object.assign(current, { cursor: baseline.cursor + 1 })
    throw new ApiError(409, 'web_game_snapshot_changed', 'secret')
  })
  await expect(session.tradeGame(projectId, baseline.cursor, 0, 'buy', signal, 1, baseline))
    .rejects.toMatchObject({ code: 'server_changed' })
  expect(push).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(log.mock.calls)).toContain('sync_unresolved_conflict')
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|100001/)
})

it.each([false, true])('pins v24 for a manual same-length edit with game off and account history %s', async hasProfile => {
  const { session, key, signal, current, projectId, accountId } = await setup()
  const initial = current.game!.state
  if (!hasProfile) Object.assign(current, {game: undefined})
  Object.assign(current.metadata, {deadline: null, personal_goal: 0, streak_enabled: true})
  const values = { game_mode: false, global_streak: true, streak_mode: 'activity', streak_min_symbols: 5 }
  Object.assign(session, {preferences: async () => ({values})})
  const progress = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, __, items, pin) => {
    expect(pin.activityProgress).toBe(true)
    const {event, object} = items[0]!
    const head = await openBrowserCanonicalObject(key, {accountId, projectId, entityType: 'progress',
      entityId: event.entity_id, eventId: event.event_id}, object)
    Object.assign(current, {cursor: pin.cursor + 1, progressHeads: [head]})
    throw new ApiError(503, 'unavailable', '')
  })
  const batch = vi.spyOn(encryptedSyncV3Api, 'pushReward').mockImplementation(async (_, __, facts, actions, credits,
    cursor, _epoch, _parent, _game, _signal, _completion, version) => {
    expect(version).toBe(24)
    const fact = facts.at(-1)!, action = actions.at(-1)!
    const head = await openBrowserCanonicalObject(key, {accountId, projectId, entityType: 'progress',
      entityId: fact.event.entity_id, eventId: fact.event.event_id}, fact.object)
    const source = await openBrowserCanonicalObject(key, {accountId, projectId, entityType: 'project_game',
      entityId: action.event.entity_id, eventId: action.event.event_id}, action.object) as ProjectGameEvent
    expect(source).toMatchObject({ version: 24, action: {activity_threshold: 5, rewards_enabled: false} })
    for (const {event, object} of credits) {
      const credit = await openBrowserCanonicalObject(key, {accountId, projectId: null, entityType: 'account_game',
        entityId: event.entity_id, eventId: event.event_id}, object) as AccountGameEvent
      Object.assign(current, {game: {head: credit.header, state: transitionGame(credit, current.game!.state, source)}})
    }
    Object.assign(current, {cursor: cursor + facts.length + actions.length + credits.length, progressHeads: [head]})
    throw new ApiError(503, 'unavailable', '')
  })
  const verified = await session.saveWebProgress(projectId, null, current.cursor, null, {total: 0, edited_symbols: 5}, signal, current)
  expect(verified.progressHeads?.[0]?.entries[0]).toMatchObject({delta: '0.000000', edited_symbols: 5})
  expect(encryptedSyncV3Api.gameReaderGate).toHaveBeenCalledWith('test', 24)
  expect(batch).toHaveBeenCalledTimes(hasProfile ? 1 : 0)
  expect(progress).toHaveBeenCalledTimes(hasProfile ? 0 : 1)
  if (hasProfile) {
    expect(verified.game!.state.global_streak.history).toHaveLength(1)
    expect(verified.game!.state).toEqual({ ...initial, global_streak: verified.game!.state.global_streak })
  } else expect(verified.game).toBeUndefined()
})

it('requires the exact authenticated progress head after an uncertain submission and never resends it', async () => {
  const { session, key, signal, baseline, current, projectId, accountId } = await setup()
  Object.assign(current, { cursor: 10, game: undefined })
  const push = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, __, items, pin) => {
    const { event, object } = items[0]!
    expect(pin.cursor).toBe(10)
    const head = await openBrowserCanonicalObject(key, { accountId, projectId, entityType: 'progress',
      entityId: event.entity_id, eventId: event.event_id }, object) as ProgressEvent
    Object.assign(current, { cursor: 12, progressHeads: [head] })
    throw new ApiError(503, 'unavailable', '')
  })
  const verified = await session.saveWebProgress(projectId, null, baseline.cursor, null, { total: 15 }, signal, baseline)
  expect(verified.progressHeads?.[0]?.entries[0]?.delta).toBe('15.000000')
  expect(push).toHaveBeenCalledTimes(1)
})

it('does not repin a progress edit across a changed plan, stale parent or unverified reply', async () => {
  const { session, signal, baseline, current, projectId } = await setup()
  Object.assign(current, { cursor: 10, game: undefined })
  const push = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockRejectedValue(new ApiError(503, 'unavailable', ''))
  const save = (parent: string | null) => session.saveWebProgress(projectId, null, baseline.cursor, parent, { total: 15 }, signal, baseline)
  await expect(save(crypto.randomUUID())).rejects.toMatchObject({ code: 'server_changed' })
  current.planHead!.epoch++
  await expect(save(null)).rejects.toMatchObject({ code: 'server_changed' })
  expect(push).not.toHaveBeenCalled()
  current.planHead!.epoch--
  await expect(save(null)).rejects.toMatchObject({ code: 'unavailable' })
  expect(push).toHaveBeenCalledTimes(1)
})
