// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { frameContentNote, type ContentNoteEvent } from '@/cloud/contentNoteCodec'
import { frameDocumentEvent, type PortableDocument } from '@/cloud/documentCodec'
import { isDocumentDelta } from '@/cloud/documentDelta'
import { frameMapEvent, type MapHeader } from '@/cloud/mapCodec'
import { selectMaterialFrame } from '@/cloud/materialFrame'
import { encryptObjectBytes } from '@/crypto'
import { encodeNoteSyncResolutionV2 } from '@/cloud/noteSyncResolutionV2Codec'
import { encodeNoteSyncPlaintext } from '@/cloud/noteSyncCodec'
import { BrowserCloudAccountSession } from './cloudAccountSession'
import { readCloudWorkspaceProject } from './cloudWorkspaceReader'
import { globalStreakView } from './streakView'
import * as replay from './replayStorage'
import * as cache from './verifiedReadCache'
import { sealWebMaterial } from './materialAuthor'
import { appendWebMaterial, emptyMaterials } from './webMaterials'
import { sealWebStage } from './webStructure'
import { sealStructuralEvent, type StructuralEvent } from '@/cloud/stageCodec'
import { encodeBase64Url } from '@/api/base64url'
import { NormalUserAuthRuntime } from '@/auth/userAuth'
import { encryptedSyncV2Api } from '@/api/encryptedSyncV2'
import { encryptedSyncV3Api, type V3MetadataPushItem, type V3PullItem } from '@/api/encryptedSyncV3'
import { cloudProjectsApi } from '@/api/cloudProjects'
import { ApiError } from '@/api/client'
import { generateAccountMasterKey, type AccountMasterKey } from '@/crypto'
import { sealProjectMetadataEvent, type ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import vectors from '@/cloud/__fixtures__/projectMetadataV2.json'
import games from '@/cloud/__fixtures__/gameCodecV1.json'
import type { AccountGameBase, AccountGameEvent } from '@/cloud/gameCodec'
import { planCompletion, planWriting, sealAction, sealCredit } from './writingReward'
import { sealWorkspaceProgress, workspaceProgress } from './workspaceProgress'
import { createGameProfile, inventoryTrade, missedWritingDay } from './onlineGame'
import { nextAutoFreeze } from './autoFreezeWriter'
import { gameActionId } from '@/cloud/gameProjectTransition'
import { readBrowserCatalog, readBrowserCloudProject, readDesktopNotificationFeed } from './cloudRead'
const base = vectors[0]!.event as ProjectMetadataEvent
let amk: AccountMasterKey, active: boolean
let auth: NormalUserAuthRuntime
let rows: V3PullItem[]
let high = 1
async function item(event: ProjectMetadataEvent, seq: number): Promise<V3PullItem> {
  return { event: { event_id: event.header.event_id, device_id: event.header.device_id, project_id: event.header.project_id,
    entity_id: event.header.entity_id, entity_type: 'project_metadata', operation: event.header.operation === 'delete' ? 'delete' : 'upsert',
    revision: event.header.revision, updated_at: event.header.updated_at, deleted_at: event.deleted_at, server_sequence: seq }, object: await sealProjectMetadataEvent(amk, event) }
}
const read = (delivery?: 'recovery', proposedName?: {name:string; exceptId?:string}, deviceId = base.header.device_id) => readBrowserCloudProject({ delivery, proposedName, auth, deviceId, projectId: 'project', signal: new AbortController().signal,
  current: () => active, lease: { localAccountId: 'local', canonicalUserId: base.header.account_id, authEpoch: auth.requireContext().authEpoch,
    keyEpoch: 1, keyContextId: 'key', isCurrent: () => active, use: async fn => fn(amk) } })
const feed = () => readDesktopNotificationFeed({ auth, deviceId: base.header.device_id, projectId: base.header.project_id,
    signal: new AbortController().signal, current: () => active, lease: { localAccountId: 'local', canonicalUserId: base.header.account_id,
      authEpoch: auth.requireContext().authEpoch, keyEpoch: 1, keyContextId: 'key', isCurrent: () => active, use: async fn => fn(amk) } })
beforeEach(async () => {
  amk = await generateAccountMasterKey(); active = true; high = 1
  auth = new NormalUserAuthRuntime({ login: async () => ({ access_token: 'test', refresh_token: 'test', access_expires_in: 60 }),
    me: async () => ({ id: base.header.account_id, username: 'writer', email: 'test@example.test', email_verified: true, role: 'user', status: 'active', created_at: 'now' }),
    refresh: vi.fn(), logout: async () => undefined })
  await auth.login('writer', 'test')
  rows = [await item(structuredClone(base), 1)]
  vi.spyOn(encryptedSyncV2Api, 'capabilities').mockImplementation(async () => ({ supported_transport_version: 2, writer_transport_version: 3, cutover_epoch: 2 }))
  vi.spyOn(cloudProjectsApi, 'listBootstraps').mockImplementation(async () => ({ current_cursor: high, projects: [{ project_id: 'project', bootstrap_id: base.header.bootstrap_id,
    origin_device_id: base.header.device_id, state: 'active', initial_event_count: 0, initial_max_server_sequence: 0 }] }))
  vi.spyOn(encryptedSyncV3Api, 'pull').mockImplementation(async () => ({ protocol_version: 3, encrypted_sync_version: 3, items: structuredClone(rows), next_cursor: high, has_more: false }))
})
function webHistory() {
  vi.mocked(cloudProjectsApi.listBootstraps).mockImplementation(async () => ({current_cursor: high, projects: [{
    project_id: 'project', bootstrap_id: base.header.bootstrap_id, origin_device_id: base.header.device_id,
    state: 'active', initial_event_count: 1, initial_max_server_sequence: 1,
  }]}))
  vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async () => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: high, has_more: false,
    items: rows.map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
}

function selectivePage(next: number, blocked: string[], deferred: number[], items: V3PullItem[] = []) {
  return JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: next, has_more: next < high,
    compatibility: { profile: 1, blocked, deferred, producers: items.map(() => '6.2.0') },
    items: items.map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  })
}

it('recovers the last recorded manuscript on the same device without crediting a remote sync', async () => {
  webHistory()
  const project = structuredClone(base)
  project.metadata!.work_method = 'app'
  project.metadata!.unit = 'symbols'
  rows = [await item(project, 1)]
  const { account_id, device_id } = project.header
  const write = async (text: string, deviceId = device_id) => {
    const scope = { accountId:'local', canonicalUserId:account_id, deviceId }
    const draft = { kind:'document' as const, projectId:'project', stageId:null, cursor:high,
      eventId:crypto.randomUUID(), title:'Draft',
      content:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text}]}]} }
    const { event, object } = (await sealWebMaterial(scope, await read('recovery'), draft, amk)).item
    rows.push({event:{...event,device_id:deviceId,server_sequence:++high},object})
  }
  const record = async (edited_symbols?: number) => {
    const progress = workspaceProgress(await read('recovery'), device_id, null,
      {total:3, document:true, edited_symbols}, crypto.randomUUID())
    const {event,object} = await sealWorkspaceProgress(amk, progress)
    rows.push({event:{...event,device_id,server_sequence:++high},object})
  }
  await write('Дом')
  expect((await read('recovery')).recordedDocumentText).toBeUndefined()
  await record()
  await write('Том')
  await write('Тон')
  const restored = await read('recovery')
  const id = restored.materials!.documents[0]!.id
  expect(restored.recordedDocumentText?.get(id)).toBe('Дом')
  expect((await read('recovery', undefined, crypto.randomUUID())).recordedDocumentText).toBeUndefined()
  await record(2)
  expect((await read('recovery')).recordedDocumentText).toBeUndefined()
  await write('Сон', crypto.randomUUID())
  await write('Сын')
  expect((await read('recovery')).recordedDocumentText).toBeUndefined()
})

it('keeps verified notes available across an entirely deferred page without treating unavailable progress as zero', async () => {
  webHistory()
  const scope = { accountId:'local', canonicalUserId:base.header.account_id, deviceId:base.header.device_id }
  const draft = { kind:'note' as const, projectId:'project', stageId:null, create:true, cursor:1,
    eventId:crypto.randomUUID(), noteId:crypto.randomUUID(), title:'First', content:'Text', tags:[], pinned:false, checklist:[] }
  const { event, object } = (await sealWebMaterial(scope, await read('recovery'), draft, amk)).item
  const note = { event: { ...event, device_id: scope.deviceId, server_sequence: 4 }, object }
  high = 4
  const blocked = ['activity', 'document']
  const history = vi.mocked(encryptedSyncV3Api.recoveryRaw).mockImplementation(async (_, cursor) => {
    if (cursor === 0) return selectivePage(1, blocked, [], rows)
    if (cursor === 1) return selectivePage(3, blocked, [2,3])
    return selectivePage(high, blocked, [], [note])
  })
  const ack = vi.spyOn(encryptedSyncV3Api, 'ack')
  const project = await read('recovery')
  expect(project).toMatchObject({ blockedGroups: blocked, cursor: 4, writerAuthorized: false, ready: false,
    declarationAllowed: false, materials: { notes: [{ content: 'Text' }] } })
  expect(project.progress).toBeUndefined()
  expect(project.game).toBeUndefined()
  expect(project.documentIndex).toBeUndefined()
  expect(project.empty).toBeUndefined()
  expect(history.mock.calls.slice(-3).map(call => [call[1], call[6]])).toEqual([[0,true], [1,true], [3,true]])
  expect(ack).not.toHaveBeenCalled()
  await expect(feed()).rejects.toThrow()
  expect(history.mock.calls.at(-1)?.[6]).toBe(false)
  // A group cannot be simultaneously hidden and used as a conflict parent.
  blocked.push('note')
  await expect(read('recovery')).rejects.toThrow()
})

it('pins availability for the entire account and never falls back to legacy replay on a format refusal', async () => {
  webHistory()
  high = 2
  const history = vi.mocked(encryptedSyncV3Api.recoveryRaw)
    .mockResolvedValueOnce(selectivePage(1, ['note'], [], rows))
    .mockResolvedValueOnce(selectivePage(2, ['map'], [2]))
  const legacy = vi.fn()
  await expect(readCloudWorkspaceProject({ readCloudProject: () => read('recovery'), readRecoveryProject: legacy },
    'project', new AbortController().signal)).rejects.toMatchObject({ code: 'sync_format_unsupported' })
  expect(legacy).not.toHaveBeenCalled()
  history.mockResolvedValueOnce(selectivePage(2, ['document'], [], rows))
  const reopen = () => readCloudWorkspaceProject({ readCloudProject: () => read('recovery'), readRecoveryProject: legacy },
    'project', new AbortController().signal)
  await expect(reopen()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  history.mockRejectedValueOnce(new TypeError('invalid_sync_profile'))
  await expect(reopen()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  rows[0]!.object.ciphertext[0]! ^= 1
  history.mockResolvedValueOnce(selectivePage(2, ['document'], [2], rows))
  await expect(reopen()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  expect(legacy).not.toHaveBeenCalled()
  history.mockRejectedValueOnce(new ApiError(409, 'sync_format_unsupported', ''))
  await expect(read('recovery')).rejects.toMatchObject({ code: 'sync_format_unsupported' })
})

it.each([false, true])('confirms an independent document only after the authenticated echo (deferred after upload: %s)', async deferred => {
  webHistory()
  high = 2
  const session = new BrowserCloudAccountSession({auth})
  const scope = { accountId:'local', canonicalUserId:base.header.account_id, deviceId:base.header.device_id }
  const signal = new AbortController().signal
  Object.assign(session, {
    unlockedSync: () => ({ scope, signal, check: () => signal.throwIfAborted(),
      lease: { use: (fn: (value: AccountMasterKey) => unknown) => fn(amk) },
      request: (send: (token: string) => Promise<unknown>) => send('test') }),
    readCloudProject: () => read('recovery'),
  })
  const history = vi.mocked(encryptedSyncV3Api.recoveryRaw).mockImplementation(async () => selectivePage(high, ['activity'], [2], rows))
  vi.spyOn(encryptedSyncV3Api, 'materialCapabilities').mockResolvedValue({stage:true,note:true,map:true,document:true})
  vi.spyOn(encryptedSyncV3Api, 'compressionReaderCapabilities').mockResolvedValue(undefined)
  vi.spyOn(encryptedSyncV3Api, 'documentDeltaReader').mockResolvedValue(undefined)
  const upload = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, device, items, pin) => {
    expect(pin).toMatchObject({ cursor: 2, epoch: 2, parentId: null })
    const { event, object } = items[0]!
    rows.push({ event: { ...event, device_id:device, server_sequence:++high }, object:structuredClone(object) })
    if (deferred) {
      history.mockResolvedValueOnce(selectivePage(high, ['activity', 'document'], [2, 3], [rows[0]!]))
      throw new ApiError(0, 'request_timeout', '')
    }
    return {protocol_version:3, encrypted_sync_version:3, results:[], current_cursor:high}
  })
  const edit = { kind:'document' as const, projectId:'project', stageId:null, cursor:high, eventId:crypto.randomUUID(),
    title:'Draft', content:{ type:'doc', content:[{ type:'paragraph' }] } }
  if (deferred) await expect(session.saveWebMaterial(edit, signal)).rejects.toMatchObject({ code: 'sync_group_unsupported' })
  const saved = await session.saveWebMaterial(edit, signal)
  expect(saved).toMatchObject({ blockedGroups:['activity'], cursor:3, materials:{documents:[{title:'Draft'}]} })
  expect(saved.progress).toBeUndefined()
  expect(upload).toHaveBeenCalledOnce()
})

it('exposes partial catalog status and clears it after a complete confirmed refresh', async () => {
  webHistory()
  const session = new BrowserCloudAccountSession({auth})
  const signal = new AbortController().signal
  Object.assign(session, {
    unlockedSync: () => ({ signal, scope: { deviceId: base.header.device_id }, check: () => signal.throwIfAborted(),
      lease: { localAccountId:'local', canonicalUserId:base.header.account_id, authEpoch:auth.requireContext().authEpoch,
        keyEpoch:1, keyContextId:'key', isCurrent:() => active, use:(fn: (value: AccountMasterKey) => unknown) => fn(amk) },
      request: (send: (token: string) => Promise<unknown>) => send('test') }),
  })
  const log = vi.spyOn(session.diagnostics, 'record')
  high = 2
  const cached = vi.spyOn(cache, 'cachedTransport')
  const history = vi.mocked(encryptedSyncV3Api.recoveryRaw)
    .mockResolvedValueOnce(selectivePage(1, ['note'], [], rows))
    .mockResolvedValueOnce(selectivePage(2, ['note'], [2]))
  const view = (await session.readCatalogProjects(['project'], signal)).get('project')
  expect(view).toMatchObject({ blockedGroups:['note'], cursor:2 })
  expect(view).not.toHaveProperty('empty')
  expect(session.blockedGroups).toEqual(['note'])
  expect(log.mock.calls.map(row => row[2])).toEqual(['requested','started','blocker'])
  vi.spyOn(encryptedSyncV3Api, 'materialCapabilities').mockResolvedValue({stage:true,note:true,map:true,document:true})
  vi.spyOn(encryptedSyncV3Api, 'compressionReaderCapabilities').mockResolvedValue(undefined)
  vi.spyOn(encryptedSyncV3Api, 'documentDeltaReader').mockResolvedValue(undefined)
  expect(await session.materialCapabilities(signal)).toEqual({stage:false,note:false,map:false,document:true})
  const h = base.header
  rows.push(await item({ ...base, header: { ...h, event_id:crypto.randomUUID(), operation:'update',
    revision:2, generation:2, parent_event_ids:[h.event_id] } }, 2))
  history.mockResolvedValueOnce(selectivePage(1, [], [], [rows[0]!]))
    .mockResolvedValueOnce(selectivePage(2, [], [], [rows[1]!]))
  expect((await session.readCatalogProjects(['project'], signal)).get('project')).toMatchObject({cursor:2, empty:true})
  expect(session.blockedGroups).toEqual([])
  expect(log.mock.calls.at(-1)?.[2]).toBe('succeeded')
  expect(cached).toHaveBeenCalledTimes(2)
  expect(cached.mock.calls[0]![1]).not.toEqual(cached.mock.calls[1]![1])
})

it('restarts a pinned catalog read once on a moved snapshot or transport failure', async () => {
  webHistory()
  const session = new BrowserCloudAccountSession({auth})
  const signal = new AbortController().signal
  Object.assign(session, {
    unlockedSync: () => ({ signal, scope: { deviceId: base.header.device_id }, check: () => signal.throwIfAborted(),
      lease: { localAccountId:'local', canonicalUserId:base.header.account_id, authEpoch:auth.requireContext().authEpoch,
        keyEpoch:1, keyContextId:'key', isCurrent:() => active, use:(fn: (value: AccountMasterKey) => unknown) => fn(amk) } }),
  })
  const log = vi.spyOn(session.diagnostics, 'record')
  const catalog = () => session.readCatalogProjects(['project'], signal, 'recovery')
  const moved = new ApiError(409, 'recovery_snapshot_changed', 'secret')
  const history = vi.mocked(encryptedSyncV3Api.recoveryRaw).mockRejectedValueOnce(moved)
  expect((await catalog()).get('project')).toMatchObject({ metadata: base.metadata, cursor:1 })
  expect(history).toHaveBeenCalledTimes(2)
  expect(log.mock.calls.map(row => row[2])).toEqual(['requested','started','retrying','recovered','succeeded'])
  expect(new Set(log.mock.calls.slice(1).map(row => row[3])).size).toBe(1)
  history.mockRejectedValueOnce(new ApiError(409, 'encrypted_sync_event_incomplete', 'secret'))
  await expect(catalog()).rejects.toMatchObject({ code:'server_rejected' })
  expect(history).toHaveBeenCalledTimes(3)
  history.mockRejectedValueOnce(moved).mockRejectedValueOnce(moved)
  await expect(catalog()).rejects.toMatchObject({ code:'server_changed' })
  expect(history).toHaveBeenCalledTimes(5)
  history.mockRejectedValueOnce(new ApiError(0, 'network_error', 'secret'))
  expect((await catalog()).get('project')).toMatchObject({ metadata: base.metadata, cursor:1 })
  expect(history).toHaveBeenCalledTimes(7)
  expect(JSON.stringify(log.mock.calls)).not.toContain('secret')
})

async function openCalendar(setup?: (genesis: AccountGameEvent, account: AccountGameBase) => void) {
  webHistory()
  const {account_id, device_id} = base.header
  const genesis = createGameProfile(account_id, device_id)
  if (genesis.action.kind !== 'genesis') throw Error('fixture')
  genesis.action.base.inventory = [{category: 'Предметы', item_id: 'Заморозка', count: 2}]
  setup?.(genesis, genesis.action.base)
  async function push(value: AccountGameEvent) {
    const {event, object} = await sealCredit(amk, value)
    rows.push({event: {...event, device_id, server_sequence: ++high}, object})
  }
  await push(genesis)
  const initial = await read('recovery')
  async function write(current: typeof initial, total: number, day: string, threshold?: number, edited_symbols?: number,
    rewardsEnabled = true, stageId: string | null = null) {
    const progress = workspaceProgress(current, device_id, stageId, {total, edited_symbols}, crypto.randomUUID())
    progress.entries[0]!.writing_day = day
    progress.header.updated_at = day + 'T12:30:00.000000Z'
    progress.entries[0]!.occurred_at = progress.header.updated_at
    const batch = (await planWriting(current, progress, true, threshold, rewardsEnabled))!
    for (const value of [...batch.facts, ...batch.actions]) {
      const {event, object} = await ('action' in value ? sealAction(amk, value) : sealWorkspaceProgress(amk, value))
      rows.push({event: {...event, device_id, server_sequence: ++high}, object})
    }
    for (const credit of batch.credits) await push(credit)
    return read('recovery')
  }
  return { initial, push, write, account_id, device_id }
}

async function calendarHistory(total = 200, setup?: (genesis: AccountGameEvent, account: AccountGameBase) => void) {
  const history = await openCalendar(setup)
  const writing = await history.write(history.initial, total, '2026-10-05')
  return { ...history, writing }
}

it.each([true, false])('reads a native local activity day without a project action (rewards %s)', async rewards_enabled => {
  const { initial, push, account_id, device_id } = await openCalendar()
  const parent = initial.game!.head
  const writing_day = '2026-10-05'
  const event_id = await gameActionId(account_id, 'local_activity_day', [device_id, parent.event_id, writing_day])
  const event: AccountGameEvent = {
    version: 25,
    header: { ...parent, rule: 'native-game-v1', event_id, entity_id: 'game:' + event_id, parents: [parent.event_id],
      revision: parent.revision + 1, updated_at: writing_day + 'T12:30:00.000000Z' },
    action: { kind: 'local_activity_day', writing_day, utc_offset_minutes: 180, rewards_enabled },
  }
  const wrong = await gameActionId(account_id, 'local_activity_day', [crypto.randomUUID(), parent.event_id, writing_day])
  await push({ ...event, header: { ...event.header, event_id: wrong, entity_id: 'game:' + wrong } })
  await expect(read('recovery')).rejects.toMatchObject({ code: 'unsupported_history_family' })
  rows.pop()
  high--
  await push(event)
  const registry = { current_cursor: high, projects: [{ project_id: 'project', bootstrap_id: base.header.bootstrap_id,
    origin_device_id: device_id, state: 'active' as const, initial_event_count: 0, initial_max_server_sequence: 0 }] }
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue(registry)
  const native = await read('recovery', undefined, crypto.randomUUID())
  expect(native.nativeBootstrap).toBe(true)
  expect(native.planHead).toBeUndefined()
  expect(native.games).toEqual([])
  expect(native.progress).toEqual([])
  expect(native.game!.state.global_streak).toMatchObject({ history: [{ day: writing_day, frozen: false }], last_reward_day: writing_day })
  expect(native.notifications?.map(row => row.reward)).toEqual(rewards_enabled
    ? [{ kind: 'global_streak_started', coins: 50, experience: 0 }] : [])
})

it('proves parent activity and goal against two stage chains without inventing parent progress', async () => {
  const metadata = structuredClone(base)
  metadata.metadata!.deadline = '2026-10-14'
  rows = [await item(metadata, 1)]
  const { initial, write, device_id } = await openCalendar()
  const ids = [crypto.randomUUID(), crypto.randomUUID()]
  let view = initial
  for (const stageId of ids) {
    const batch = await sealWebStage(amk, device_id, view.planHead!.header, view.metadata, view.structure, {
      stageId, projectId: view.projectId, cursor: high, create: true, eventId: crypto.randomUUID(),
      orderEventId: crypto.randomUUID(), name: stageId, goal: 500, deadline: null, personalGoal: 10,
      options: { work_method: 'manual', streak_enabled: true, auto_freeze: true }, updatedAt: base.header.updated_at,
    })
    for (const item of batch.items) rows.push({ ...item, event: { ...item.event, device_id, server_sequence: ++high } })
    view = await read('recovery')
  }
  const day = '2026-10-05'
  // A sibling cannot collect a separate local award by quoting its own plan.
  const checkpoint = high
  await expect(write({ ...view, metadata: { ...view.metadata, streak_enabled: false } },
    40, day, 10, undefined, true, ids[0]!)).rejects.toThrow()
  rows.splice(checkpoint)
  high = checkpoint
  const first = await write(view, 40, day, 60, undefined, true, ids[0]!)
  expect(first.games![0]!.displayStreak?.history).toHaveLength(0)
  const second = await write(first, 20, day, 60, undefined, true, ids[1]!)
  expect(second.games).toHaveLength(1)
  expect(second.games![0]!.event).toMatchObject({ version: 24, header: { stage_id: null, stage_event_ids: [] },
    action: { progress_entity_id: 'stage:' + ids[1], fact: { new_total: '20.000000' } } })
  expect(second.games![0]!.displayStreak?.history).toHaveLength(1)
  const met = await write(second, 80, day, 60, undefined, true, ids[0]!)
  expect(met.progress?.map(chain => chain.stage_id).sort()).toEqual([...ids].sort())
  expect(met.notifications?.filter(row => row.reward && row.reward.kind !== 'writing').map(row => row.reward)).toEqual(expect.arrayContaining([
    { kind: 'local_streak_started', coins: 50, experience: 0 },
    { kind: 'global_streak_started', coins: 50, experience: 0 },
    { kind: 'daily_goal', coins: 20, experience: 200 },
  ]))
  const ahead = await write(met, 120, day, 60, undefined, true, ids[1]!)
  const next = await nextAutoFreeze(ahead, device_id, '2026-10-06')
  expect(next?.action).toMatchObject({ kind: 'planned_day', targets: [{ stage_id: null }] })
})

it('replays signed activity and a later daily target independently without paying a second time', async () => {
  const metadata = structuredClone(base)
  metadata.metadata!.deadline = '2026-10-14'
  metadata.metadata!.personal_goal = 0
  rows = [await item(metadata, 1)]
  const { writing, write } = await calendarHistory(100)
  const day = '2026-10-06'
  const notices = (value: typeof writing) => value.notifications?.filter(row => row.tag === 'game' && row.created_at?.startsWith(day)).map(row => row.reward)
  expect(writing.notifications?.map(row => row.reward)).toContainEqual({ kind: 'daily_goal', coins: 20, experience: 200 })
  const shortened = await write(writing, 95, day, 10)
  expect(shortened.game!.state).toEqual(writing.game!.state)
  expect(notices(shortened)).toEqual([])
  const replaced = await write(shortened, 95, day, 10, 5)
  expect(replaced.games![0]!.displayStreak?.history).toHaveLength(2)
  expect(replaced.game!.state.global_streak.history).toHaveLength(2)
  expect(replaced.game!.state.productive_actions).toBe(writing.game!.state.productive_actions)
  expect(notices(replaced)).toEqual(expect.arrayContaining([
    { kind: 'local_streak_continued', coins: 20, experience: 200 },
    { kind: 'global_streak_continued', coins: 20, experience: 2000 },
  ]))
  const met = await write(replaced, 200, day, 10)
  expect(notices(met)).toContainEqual({ kind: 'daily_goal', coins: 20, experience: 200 })
  const repeated = await write(await write(met, 199, day, 10), 200, day, 10)
  expect(notices(repeated)?.filter(row => row?.kind !== 'writing')).toHaveLength(3)
  expect(repeated.game!.state.global_streak.history).toHaveLength(2)
  expect((await read('recovery')).game!.state).toEqual(repeated.game!.state)
})

it('continues a no-plan project without consuming boosts or paying rewards when the game is off', async () => {
  const metadata = structuredClone(base)
  Object.assign(metadata.metadata!, { personal_goal: 0, infinite: true, goal: null })
  rows = [await item(metadata, 1)]
  const { writing, write } = await calendarHistory(100)
  const day = '2026-10-06'
  const edited = await write(writing, 90, day, 10, undefined, false)
  expect(edited.games![0]!.displayStreak?.history).toEqual([{ day, frozen: false }])
  expect(edited.game!.state).toEqual({ ...writing.game!.state,
    global_streak: { ...writing.game!.state.global_streak, last_reward_day: day, maximum: 1, history: [{day, frozen:false}] } })
  expect(edited.notifications?.filter(row => row.tag === 'game')).toEqual(writing.notifications?.filter(row => row.tag === 'game'))
  const next = await write(edited, 91, day, 10)
  expect(next.notifications?.filter(row => row.tag === 'game' && row.created_at?.startsWith(day)).map(row => row.reward?.kind)).toEqual(['writing'])
  const restart = '2026-10-08'
  const afterGap = await write(next, 91, restart, 10, 10, false)
  expect(afterGap.games![0]!.displayStreak?.history).toEqual([{day: restart, frozen: false}])
  expect(afterGap.game!.state).toEqual({ ...next.game!.state,
    global_streak: { ...next.game!.state.global_streak, last_reward_day: restart, history: [{day: restart, frozen:false}] } })
})

it('drops deleted activity but retains the proof for paid streak and goal rewards', async () => {
  const metadata = structuredClone(base)
  metadata.metadata!.deadline = '2026-10-14'
  rows = [await item(metadata, 1)]
  const { writing, write, device_id } = await calendarHistory(100)
  const day = '2026-10-06'
  const removeLast = async (view: typeof writing) => {
    const remove = view.progress![0]!.entries.at(-1)!.entry_id
    const removal = workspaceProgress(view, device_id, null, {remove}, crypto.randomUUID())
    const {event, object} = await sealWorkspaceProgress(amk, removal)
    rows.push({event: {...event, device_id, server_sequence: ++high}, object})
    return read('recovery')
  }
  const deleted = await removeLast(await write(writing, 100, day, 10, 9))
  const partial = await write(deleted, 100, day, 10, 9)
  expect(partial.games![0]!.displayStreak?.history).toHaveLength(1)
  const earned = await write(partial, 100, day, 10, 1)
  const repeated = await write(await removeLast(earned), 100, day, 10, 1)
  expect(repeated.game!.state).toEqual(earned.game!.state)
  const paid = await write(repeated, 200, day, 10)
  const paidAgain = await write(await removeLast(paid), 200, day, 10)
  const bonuses = (view: typeof writing) => view.notifications?.filter(row => row.tag === 'game'
    && row.created_at?.startsWith(day) && row.reward?.kind !== 'writing').map(row => row.reward?.kind).sort()
  expect(bonuses(paid)).toEqual(['daily_goal', 'global_streak_continued', 'local_streak_continued'])
  expect(bonuses(paidAgain)).toEqual(bonuses(paid))
  expect(paidAgain.game!.state.global_streak).toEqual(paid.game!.state.global_streak)
})

it('replays a longer local streak after another project has already extended the global streak today', async () => {
  const day = '2026-10-06'
  const { writing, write } = await calendarHistory(100, (_, account) => {
    Object.assign(account.global_streak, {history: [{day, frozen: false}], maximum: 1, last_reward_day: day})
  })
  const expanded = await write(writing, 200, day)
  expect(expanded.game!.state.global_streak.history).toEqual([{day: '2026-10-05', frozen: false}, {day, frozen: false}])
  expect(expanded.game!.state.global_streak.last_reward_day).toBe(day)
  expect(expanded.notifications?.filter(row => row.tag === 'game' && row.created_at?.startsWith(day))
    .map(row => row.reward?.kind).sort()).toEqual(['local_streak_continued', 'writing'])
  const repeated = await write(expanded, 201, day)
  expect(repeated.game!.state.global_streak).toEqual(expanded.game!.state.global_streak)
  expect(repeated.game!.head.revision).toBe(expanded.game!.head.revision + 1)
})

it('rejects a correctly priced v24 credit that does not prove its target or its activity', async () => {
  const metadata = structuredClone(base)
  metadata.metadata!.deadline = '2026-10-14'
  rows = [await item(metadata, 1)]
  const { writing, push, device_id } = await calendarHistory(100)
  const progress = workspaceProgress(writing, device_id, null, {total: 110}, crypto.randomUUID())
  const day = '2026-10-06'
  progress.entries[0]!.writing_day = day
  progress.entries[0]!.occurred_at = progress.header.updated_at = day + 'T12:30:00.000000Z'
  const batch = (await planWriting(writing, progress, true, 11))!
  const credit = batch.credits[0]!
  if (credit.action.kind !== 'reward') throw Error('fixture')
  expect(credit).toMatchObject({ version: 24, action: { goal_symbols: '0.000000', streak_days: 0 } })
  for (const value of [...batch.facts, ...batch.actions]) {
    const {event, object} = await ('action' in value ? sealAction(amk, value) : sealWorkspaceProgress(amk, value))
    rows.push({event: {...event, device_id, server_sequence: ++high}, object})
  }
  for (const patch of [{goal_symbols: '100.000000'}, {streak_days: 2}]) {
    await push({ ...credit, action: { ...credit.action, ...patch, reward: { coins: '21.000000', experience: '250.000000' } } })
    await expect(read('recovery')).rejects.toThrow()
    rows.pop()
    high--
  }
  await push(credit)
  expect((await read('recovery')).game!.state).toEqual(batch.state)
})

it.each([23, 24] as const)('authenticates v%i local and global rewards at the quoted pre-writing level and blocks repricing', async version => {
  const { writing, push, device_id } = await calendarHistory(100, (genesis, account) => {
    genesis.version = 16
    account.experience = '7000.000000'
    account.item_effects = { draws: [], potions: [
      ['Часовое зелье доходности', '2026-10-06T12:00:00Z'],
      ['Часовое зелье познания', '2026-10-06T12:00:00Z'],
    ] }
  })
  const at = '2026-10-06T12:30:00.000000Z'
  const progress = workspaceProgress(writing, device_id, null, {total: 200}, crypto.randomUUID())
  progress.entries[0]!.writing_day = at.slice(0, 10)
  progress.header.updated_at = at
  progress.entries[0]!.occurred_at = at
  const forecast = globalStreakView(writing.game!, at.slice(0, 10), true, true, new Date(at)).forecast
  expect(forecast).toMatchObject({ length: 2, coins: 30, experience: 4000 })
  const off = (await planWriting(writing, progress, false))!
  expect(off.credits.map(row => row.version)).toEqual([1])
  const batch = (await planWriting(writing, progress))!
  const credit = batch.credits[0]!, growth = batch.credits[1]!
  if (credit.action.kind !== 'reward' || growth.action.kind !== 'global_streak') throw Error('fixture')
  // This personal target has no deadline, so both versions have the same price.
  // Recreate the historical wire shape to keep testing v23 replay and forgery checks.
  if (version === 23) {
    const source = batch.actions.at(-1)!
    if (source.action.kind !== 'writing') throw Error('fixture')
    source.version = 1
    delete source.action.activity_threshold
    delete source.action.rewards_enabled
    delete credit.action.goal_symbols
    credit.version = growth.version = 23
  }
  expect(credit).toMatchObject({ version, action: { streak_days: 2,
    reward: { coins: '40.000000', experience: '900.000000' } } })
  expect(growth).toMatchObject({ version, action: {
    reward: { coins: '30.000000', experience: '4000.000000' } } })
  for (const value of [...batch.facts, ...batch.actions]) {
    const {event, object} = await ('action' in value ? sealAction(amk, value) : sealWorkspaceProgress(amk, value))
    rows.push({event: {...event, device_id, server_sequence: ++high}, object})
  }
  async function reject(value: AccountGameEvent) {
    await push(value)
    await expect(read('recovery')).rejects.toThrow()
    rows.pop()
    high--
  }
  await reject({ ...credit, header: { ...credit.header, updated_at: '2026-10-06T12:31:00.000000Z' } })
  // A correct price for three days cannot prove that the third day was earned.
  await reject({ ...credit, action: { ...credit.action, streak_days: 3,
    reward: { coins: '55.000000', experience: '1100.000000' } } })
  await reject({ ...credit, action: { ...credit.action, reward: { ...credit.action.reward, experience: '901.000000' } } })
  await push(credit)
  await reject({ ...growth, header: { ...growth.header, updated_at: '2026-10-06T12:31:00.000000Z' } })
  await reject({ ...growth, action: { ...growth.action, reward: { ...growth.action.reward, coins: '34.500000' } } })
  await reject({ ...growth, version: 1, action: { ...growth.action, reward: { coins: '23.000000', experience: '2000.000000' } } })
  await push(growth)
  const result = await read('recovery')
  expect(result.game!.state).toEqual(batch.state)
  expect(result.game!.state).toMatchObject({ level: 2, experience: '4400.000000' })
  expect(result.notifications?.map(row => row.reward)).toEqual(expect.arrayContaining([
    { kind: 'writing', coins: 10, experience: 500 },
    { kind: 'local_streak_continued', coins: 30, experience: 400 },
    { kind: 'global_streak_continued', coins: forecast!.coins, experience: forecast!.experience },
  ]))
})

it('retains the confirmed project completion time after reopening and later metadata edits', async () => {
  webHistory()
  const session = new BrowserCloudAccountSession({ auth })
  const signal = new AbortController().signal
  const scope = { accountId: 'local', canonicalUserId: base.header.account_id, deviceId: base.header.device_id }
  Object.assign(session, {
    unlockedSync: () => ({ scope, signal, check: () => signal.throwIfAborted(),
      lease: { use: (fn: (value: AccountMasterKey) => unknown) => fn(amk) },
      request: (send: (token: string) => Promise<unknown>) => send('test') }),
    readCloudProject: () => read('recovery'),
    materialCapabilities: async () => ({ stage: true }),
  })
  vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, device, items) => {
    const { event, object } = items[0]!
    rows.push({ event: { ...event, device_id: device, server_sequence: ++high }, object: structuredClone(object) })
    return { protocol_version: 3, encrypted_sync_version: 3, results: [], current_cursor: high }
  })
  const before = await read('recovery')
  expect(before.completedAt).toBeUndefined()
  const saved = await session.changeProjectStatus(before, 'завершен', signal)
  const completion = rows[1]!.event.updated_at
  expect(saved.completedAt).toBe(completion)
  expect((await read('recovery')).completedAt).toBe(completion)
  const later = { ...base, metadata: { ...saved.metadata, name: 'Updated' },
    header: { ...saved.planHead!.header, revision: 3, generation: 3, updated_at: '2031-02-02T00:00:00.000000Z',
      parent_event_ids: [saved.planHead!.header.event_id], event_id: crypto.randomUUID() } }
  rows.push(await item(later, ++high))
  const reopened = await read('recovery')
  expect(reopened.metadata.name).toBe('Updated')
  expect(reopened.completedAt).toBe(completion)
})

it('does not date a completed Desktop import from its publication timestamp', async () => {
  const imported = structuredClone(base)
  imported.metadata!.status = 'завершен'
  rows = [await item(imported, 1)]
  expect((await read()).completedAt).toBeUndefined()
})

it('applies v23 completion and the deadline streak together and advances finisher mastery just once', async () => {
  const metadata = structuredClone(base)
  metadata.metadata!.deadline = '2026-10-20'
  rows = [await item(metadata, 1)]
  const { writing, push, device_id } = await calendarHistory(100, (genesis, account) => {
    genesis.version = 12
    account.specialty = { selected: 'finisher', changed: null, mastery: { finisher: 3 }, activated: {}, effects: {} }
    account.inventory = [{ category: 'Предметы', item_id: 'Литературный раб', count: 2 }]
  })
  metadata.metadata!.status = 'завершен'
  metadata.header = { ...metadata.header, event_id: crypto.randomUUID(), operation: 'update',
    parent_event_ids: [base.header.event_id], revision: 2, generation: 2 }
  const update = await item(metadata, ++high)
  rows.push(update)
  if (!('project_id' in update.event)) throw Error('fixture')
  const plan = (await planCompletion(writing, device_id, update.event))!
  expect(plan.credit).toMatchObject({ version: 23, action: { streak_days: 1,
    reward: { coins: '221.300000', experience: '25875.000000' } } })
  for (const action of plan.actions) {
    const {event, object} = await sealAction(amk, action)
    rows.push({event: {...event, device_id, server_sequence: ++high}, object})
  }
  await push(plan.credit)
  const after = await read('recovery')
  expect(after.completedAt).toBe(metadata.header.updated_at)
  expect(after.game!.state).toEqual(plan.state)
  expect(after.game!.state.specialty?.mastery.finisher).toBe(6)
  expect(after.notifications?.map(row => row.reward)).toEqual(expect.arrayContaining([
    { kind: 'completion', coins: 183.8, experience: 18375 },
    { kind: 'local_streak_completed', coins: 37.5, experience: 7500 },
  ]))
  expect(await planCompletion(after, device_id, update.event)).toBeUndefined()
})

it('joins the days covered after a legacy loss without changing balances or hiding a later real gap', async () => {
  const { writing, push, device_id } = await calendarHistory(300)
  await push((await missedWritingDay(writing.game!, device_id, '2026-10-07'))!)
  const lost = await read('recovery')
  expect(lost.game!.displayStreak).toBeUndefined()
  let current = lost
  for (const [today, length] of [['2026-10-06', 2], ['2026-10-07', 3], ['2026-10-09', 4]] as const) {
    const event = (await nextAutoFreeze(current, device_id, today))!
    expect(event.action.kind).toBe(length === 4 ? 'auto_freeze' : 'planned_day')
    await push(event)
    current = await read('recovery')
    expect(current.game!.displayStreak!.history).toHaveLength(length)
    expect(current.game!.displayStreak!.history).toEqual(current.games![0]!.displayStreak!.history)
    expect(current.game!.displayStreak!.maximum).toBe(length)
    expect(current.game!.state.global_streak.history).toHaveLength(length - 1)
    expect(current.game!.state.coins).toBe(lost.game!.state.coins)
    expect(current.game!.state.experience).toBe(lost.game!.state.experience)
  }
  expect(current.game!.displayStreak!.freezes).toBe(1)
  await push((await missedWritingDay(current.game!, device_id, '2026-10-12'))!)
  const broken = await read('recovery')
  // The actual loss was recorded two days after the canonical gap. Only
  // its display date changes, with no restored history or extra reward.
  const raw = broken.game!.state.global_streak
  expect(raw).toMatchObject({ history: [], lost_day: '2026-10-10', lost_length: 3 })
  expect(broken.game!.displayStreak).toBeUndefined()
  expect(globalStreakView(broken.game!, '2026-10-10', true, true)).toMatchObject({
    status: 'Lose 3', length: 0, history: [],
  })
  expect(globalStreakView(broken.game!, '2026-10-12', true, true).status).toBe('No')
  expect(globalStreakView(broken.game!, '2026-10-13', true, true).status).toBe('No')
})

it('replays an earned day and a paid day against their exact owner without crediting a second reward', async () => {
  const { writing, push, write, account_id, device_id } = await calendarHistory()
  const planned = (await nextAutoFreeze(writing, device_id, '2026-10-08'))!
  expect(planned.action).toMatchObject({kind: 'planned_day', writing_day: '2026-10-06'})
  await push(planned)
  const earned = await read('recovery')
  const before = writing.game!.state
  expect(earned.game!.state).toEqual({ ...before, global_streak: { ...before.global_streak, maximum: 2,
    history: [...before.global_streak.history, { day: '2026-10-06', frozen: false }] } })
  const paid = (await nextAutoFreeze(earned, device_id, '2026-10-08'))!
  if (paid.action.kind !== 'auto_freeze') throw Error('fixture')
  const { writing_day, project_id, targets } = paid.action
  expect(writing_day).toBe('2026-10-07')

  const forgedId = crypto.randomUUID()
  await push({ ...paid, header: { ...paid.header, event_id: forgedId, entity_id: 'game:' + forgedId } })
  await expect(read('recovery')).rejects.toMatchObject({code: 'unsupported_history_family'})
  rows.pop()
  high--

  // Keep the correct deterministic ID on forged proofs to test owner and plan verification too.
  for (const action of [{ ...paid.action, project_id: 'foreign' }, { ...paid.action, after_count: 0, before_count: 1 },
    { ...paid.action, targets: [{ stage_id: null, project_event_id: crypto.randomUUID() }] },
    { kind: 'planned_day' as const, writing_day, project_id, targets }]) {
    const event_id = await gameActionId(account_id, action.kind, [paid.header.parents[0], writing_day, action.project_id, action.targets])
    await push({ ...paid, action, header: { ...paid.header, event_id, entity_id: 'game:' + event_id } })
    await expect(read('recovery')).rejects.toThrow()
    rows.pop()
    high--
  }
  await push(paid)
  const frozen = await read('recovery')
  const expected = [...earned.game!.state.global_streak.history, { day: writing_day, frozen: true }]
  expect(frozen.game!.state).toEqual({ ...earned.game!.state, inventory: [{ ...before.inventory[0], count: 1 }],
    global_streak: { ...earned.game!.state.global_streak, history: expected, freezes: 1 } })
  expect(frozen.games![0]!.displayStreak).toMatchObject({ history: expected, maximum: 3, freezes: 1 })
  expect(frozen.games![0]!.state.streak.history).toEqual([])
  expect(await nextAutoFreeze(frozen, device_id, '2026-10-08')).toBeUndefined()

  // A Desktop-only account has no Web bootstrap. It needs the verified
  // online calendar too, without gaining permission to append Web events.
  const nativeRegistry = { current_cursor: high, projects: [{ project_id: 'project', bootstrap_id: base.header.bootstrap_id,
    origin_device_id: device_id, state: 'active' as const, initial_event_count: 0, initial_max_server_sequence: 0 }] }
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValueOnce(nativeRegistry).mockResolvedValueOnce(nativeRegistry)
  const native = await read('recovery', undefined, crypto.randomUUID())
  expect(native).toMatchObject({ nativeBootstrap: true, materials: { notes: [] }, ready: false,
    writerAuthorized: false, declarationAllowed: false })
  expect(native.game).toEqual(frozen.game)
  expect(native.games).toEqual(frozen.games)
  expect(native.planHead).toBeUndefined()
  expect(native.autoFreezeProjects).toBeUndefined()

  // A later sync can deliver actual writing on the frozen day. It wins
  // for the project display, without undoing the verified account debit.
  const updated = await write(frozen, 310, writing_day)
  expect(updated.games![0]!.displayStreak).toMatchObject({ maximum: 3, freezes: 0,
    history: [...earned.game!.state.global_streak.history, { day: writing_day, frozen: false }] })
  expect(updated.game!.state.inventory).toEqual(frozen.game!.state.inventory)
  rows.splice(frozen.cursor)
  high = frozen.cursor

  // Selecting a sibling must also discard the day from the owner's display.
  const sibling = inventoryTrade(earned.game!, device_id, 0, 'buy')
  await push(sibling)
  const event_id = crypto.randomUUID()
  const merge: AccountGameEvent = { version: 21, header: { ...sibling.header, event_id, entity_id: 'game:' + event_id,
    revision: sibling.header.revision + 1, parents: [paid.header.event_id, sibling.header.event_id].sort() },
    action: { kind: 'merge', selected_event_id: sibling.header.event_id } }
  await push({ ...merge, version: 20 })
  await expect(read('recovery')).rejects.toThrow()
  rows.pop()
  high--
  await push(merge)
  const merged = await read('recovery')
  expect(merged.games![0]!.displayStreak).toEqual(earned.games![0]!.displayStreak)
  expect(merged.game!.state.inventory).toContainEqual(before.inventory[0])
})

it.each([1, 20] as const)('authenticates both branches and waits for a verified v%i decision before writing', async version => {
  const genesis = structuredClone(games.examples.find(row => row.name === 'account-genesis')!.event) as AccountGameEvent
  const {account_id, device_id} = base.header
  Object.assign(genesis.header, {account_id, device_id})
  if (genesis.action.kind !== 'genesis') throw Error('fixture')
  const game = {head:genesis.header, state:genesis.action.base}
  const recent = inventoryTrade(game, device_id, 0, 'buy')
  const stale = inventoryTrade(game, crypto.randomUUID(), 0, 'buy', 2)
  recent.header.updated_at = '2026-01-03T12:00:00.000000Z'
  stale.header.updated_at = '2026-01-03T11:00:00.000000Z'
  async function push(value: AccountGameEvent) {
    const {event, object} = await sealCredit(amk, value)
    rows.push({event:{...event, device_id:value.header.device_id, server_sequence:++high}, object})
  }
  await push(genesis)
  await push(recent)
  await push(stale)
  webHistory()
  const preview = (await read('recovery')).game!
  expect(preview).toMatchObject({head:recent.header, state:{coins:'221.000000'}, resolutionPending:true})
  expect(() => inventoryTrade(preview, device_id, 0, 'buy')).toThrow('unsupported_game_history')
  const event_id = crypto.randomUUID()
  await push({version, header:{...recent.header, event_id, entity_id:'game:' + event_id,
    parents:[recent.header.event_id, stale.header.event_id].sort(), revision:3},
    action:{kind:version === 20 ? 'merge' : 'resolution', selected_event_id:recent.header.event_id}})
  const merged = (await read('recovery')).game!
  expect(merged.resolutionPending).toBeUndefined()
  if (version === 1) expect(merged.state).toEqual(preview.state)
  else {
    expect(merged.state.coins).toBe('163.000000')
    expect(merged.state.inventory).toContainEqual({category:'Зелья', item_id:'Микро зелье здоровья', count:3})
  }
  expect(inventoryTrade(merged, device_id, 0, 'buy').header.parents).toEqual([event_id])
  rows[3]!.object.ciphertext[0]! ^= 1
  await expect(read('recovery')).rejects.toThrow()
})

describe('read-only server Metadata preview', () => {
  it('starts both checks together and waits for a new pair after replay', async () => {
    const order: string[] = []
    const calls = [vi.mocked(encryptedSyncV2Api.capabilities), vi.mocked(cloudProjectsApi.listBootstraps)] as const
    const mode = calls[0].getMockImplementation()!
    const registry = calls[1].getMockImplementation()!
    calls[0].mockImplementation(async (...args) => {
      order.push('mode')
      const result = await mode(...args)
      order.push('mode done')
      return result
    })
    calls[1].mockImplementation(async (...args) => {
      order.push('registry')
      return registry(...args)
    })
    await read()
    expect(order).toEqual(['mode', 'registry', 'mode done', 'mode', 'registry', 'mode done'])
    expect(encryptedSyncV3Api.pull).toHaveBeenCalledOnce()
  })
  it('rejects a cutover during replay even when the registry stays unchanged', async () => {
    vi.mocked(encryptedSyncV2Api.capabilities)
      .mockResolvedValueOnce({ supported_transport_version: 2, writer_transport_version: 3, cutover_epoch: 2 })
      .mockResolvedValueOnce({ supported_transport_version: 2, writer_transport_version: 3, cutover_epoch: 3 })
    await expect(read()).rejects.toMatchObject({code: 'server_changed'})
  })
  it('authenticates real AEAD and reuses the shared history reducer without writes/declarations', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    expect(await read()).toMatchObject({ kind: 'metadata_only', projectId: 'project', metadata: base.metadata, cursor: 1, ready: false, writerAuthorized: false })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('rejects duplicate project creation at the authenticated head but permits editing the owner', async () => {
    const name = '  ' + base.metadata!.name + '  '
    await expect(read(undefined, {name})).rejects.toMatchObject({code: 'duplicate_project_name'})
    await expect(read(undefined, {name, exceptId:'project'})).resolves.toMatchObject({metadata:base.metadata})
  })
  it('reads authenticated project metadata including a non-null cover reference', async () => {
    rows = [await item(vectors[2]!.event as ProjectMetadataEvent, 1)]
    high = 1
    const result = await read()
    expect(result.metadata.name).toBe('Cover vector')
    expect(result.metadata.cover_reference).toMatchObject({ blob_id: '123e4567-e89b-42d3-a456-426614174004', mime_type: 'image/jpeg' })
  })
  it('validates a two-page account sequence and preserves the exact update', async () => {
    const update = structuredClone(base); update.header = { ...update.header, event_id: crypto.randomUUID(), operation: 'update', parent_event_ids: [base.header.event_id], revision: 2, generation: 2 }; update.metadata!.name = 'Updated'
    rows.push(await item(update, 2)); high = 2
    vi.mocked(encryptedSyncV3Api.pull).mockImplementation(async (_token, _device, since) => ({ protocol_version: 3, encrypted_sync_version: 3, items: structuredClone([rows[since]!]), next_cursor: since + 1, has_more: since === 0 }))
    expect((await read()).metadata.name).toBe('Updated')
  })
  it.each(['gap', 'duplicate', 'ciphertext', 'foreign_account', 'missing_parent', 'conflict', 'unsupported', 'registry_drift', 'locked', 'mode'] as const)('rejects %s without returning a partial project', async kind => {
    if (kind === 'gap') rows[0]!.event.server_sequence = 2
    if (kind === 'duplicate') { rows.push(structuredClone(rows[0]!)); rows[1]!.event.server_sequence = 2; high = 2 }
    if (kind === 'ciphertext') rows[0]!.object.ciphertext[0]! ^= 1
    if (kind === 'foreign_account') { const event = structuredClone(base); event.header.account_id = crypto.randomUUID(); rows = [await item(event, 1)] }
    if (kind === 'missing_parent') { const event = structuredClone(base); event.header = { ...event.header, revision: 2, generation: 2, operation: 'update', parent_event_ids: [crypto.randomUUID()] }; rows = [await item(event, 1)] }
    if (kind === 'conflict') { const event = structuredClone(base); event.header.event_id = crypto.randomUUID(); rows.push(await item(event, 2)); high = 2 }
    if (kind === 'unsupported') rows[0]!.event.entity_type = 'stage'
    if (kind === 'registry_drift') vi.mocked(cloudProjectsApi.listBootstraps).mockImplementation(async () => ({ current_cursor: high++, projects: [{ project_id: 'project', bootstrap_id: base.header.bootstrap_id, origin_device_id: base.header.device_id, state: 'active', initial_event_count: 0, initial_max_server_sequence: 0 }] }))
    if (kind === 'locked') vi.mocked(encryptedSyncV3Api.pull).mockImplementation(async () => { active = false; return { protocol_version: 3, encrypted_sync_version: 3, items: rows, next_cursor: 1, has_more: false } })
    if (kind === 'mode') vi.mocked(encryptedSyncV2Api.capabilities).mockResolvedValue({ supported_transport_version: 2, writer_transport_version: 2, cutover_epoch: 1 })
    const codes = { gap: 'history_gap_or_duplicate', duplicate: 'history_gap_or_duplicate', ciphertext: 'invalid_encrypted_history', foreign_account: 'invalid_encrypted_history', missing_parent: 'metadata_dependency_or_deleted', conflict: 'metadata_conflict', unsupported: 'unsupported_history_family', cover: 'cover_material_unavailable', registry_drift: 'server_changed', locked: 'session_closed', mode: 'transport_v3_required' }
    await expect(read()).rejects.toMatchObject({ code: codes[kind] })
  })
  it.each([new TypeError('Failed to fetch'), new ApiError(0, 'network_error', 'offline')])('reports a network failure without returning the last read', async failure => {
    await read()
    vi.mocked(encryptedSyncV3Api.pull).mockRejectedValue(failure)
    await expect(read()).rejects.toMatchObject({ code: 'connection_failed' })
  })
  it.each(['compression_reader_required', 'content_note_reader_required', 'sync_device_not_registered'])('preserves the concrete server gate %s without declaring support', async code => {
    vi.mocked(encryptedSyncV3Api.pull).mockRejectedValue(new ApiError(409, code, 'test'))
    await expect(read()).rejects.toMatchObject({ code })
  })
})

it('authenticates a resolved fork and updates beyond the second page', async () => {
  let parents = [base.header.event_id]
  let revision = 2
  for (let seq = 2; seq <= 205; seq++) {
    const event = structuredClone(base)
    event.header = { ...base.header, event_id: crypto.randomUUID(), revision, generation: revision,
      operation: seq === 4 ? 'resolution' : 'update', parent_event_ids: parents }
    event.metadata!.name = 'Version ' + seq
    rows.push(await item(event, seq))
    if (seq === 2) continue
    parents = seq === 3 ? [rows[1]!.event.event_id, event.header.event_id].sort() : [event.header.event_id]
    revision++
  }
  high = rows.length
  vi.mocked(encryptedSyncV3Api.pull).mockImplementation(async (_token, _device, since, limit = 100) => ({
    protocol_version: 3, encrypted_sync_version: 3, items: structuredClone(rows.slice(since, since + limit)),
    next_cursor: Math.min(since + limit, high), has_more: since + limit < high,
  }))
  expect((await read()).metadata.name).toBe('Version 205')
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({current_cursor: high, projects: [{
    project_id: 'project', bootstrap_id: base.header.bootstrap_id, origin_device_id: base.header.device_id,
    state: 'active', initial_event_count: 1, initial_max_server_sequence: 1,
  }]})
  vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async (_token, since, limit) => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: Math.min(since + limit, high), has_more: since + limit < high,
    items: rows.slice(since, since + limit).map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
  const view = await read('recovery')
  expect(view.planHead?.header.event_id).toBe(rows[204]!.event.event_id)
  expect(view.createdAt).toBe(base.header.updated_at)
  rows[200]!.object.ciphertext[0]! ^= 1
  await expect(read()).rejects.toThrow()
})

function pagedRecovery(maxItems = 100) {
  return vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async (_token, since, limit, cursor, epoch) => {
    expect([cursor, epoch]).toEqual([high, 2])
    expect(limit).toBeLessThanOrEqual(100)
    const next = Math.min(since + Math.min(limit, maxItems), high)
    return JSON.stringify({ protocol_version: 3, encrypted_sync_version: 3, next_cursor: next, has_more: next < high,
      items: rows.slice(since, next).map(({ event, object }) => ({ event, object: { ...object,
        nonce: encodeBase64Url(object.nonce), ciphertext: Buffer.from(object.ciphertext).toString('base64url') } })) })
  })
}

function priorReplay() {
  const snapshot: replay.ReplaySnapshot = { manifest: null, rows: [], bindings: [], owners: [] }
  const close = vi.fn(async () => {})
  const open = vi.spyOn(replay, 'openBrowserReplayStorage').mockResolvedValue({
    read: async () => structuredClone(snapshot), close,
  } as unknown as replay.ReplayStorage)
  return { snapshot, open, close }
}

function retainPrefix(snapshot: replay.ReplaySnapshot, deviceId: string, count: number) {
  const prefix = rows.slice(0, count)
  snapshot.manifest = { record_version: 6, contract_version: 6, metadata_cursor: 0, applied_cursor: 0,
    source_seeds: [], account_id: 'local', canonical_user_id: base.header.account_id,
    device_id: deviceId, generation: crypto.randomUUID(), receive_cursor: count,
    ciphertext_bytes: prefix.reduce((sum, item) => sum + item.object.ciphertext.length, 0), phase: 'received', revision: 1,
    anchor: { registry: { current_cursor: count, projects: [{ project_id: 'project', bootstrap_id: base.header.bootstrap_id,
      origin_device_id: base.header.device_id, state: 'active', initial_event_count: 0, initial_max_server_sequence: 0 }] },
      transport: { supported_transport_version: 2, writer_transport_version: 3, cutover_epoch: 2 } } }
  for (const { event, object } of prefix) {
    const wire = JSON.stringify({ event, object: { ...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext) } })
    snapshot.rows.push({ record_version: 1, protocol_version: 3, account_id: 'local', device_id: deviceId,
      event_id: event.event_id, server_sequence: event.server_sequence, wire_item: wire, state: 'received' })
  }
}

it.each([1, 2])('checks a retained Desktop prefix of %i rows online without trusting hidden rows or advancing ACK', async count => {
  const { snapshot, close } = priorReplay()
  const browser = crypto.randomUUID(), h = base.header
  const header = { event_id: crypto.randomUUID(), entity_id: 'first', project_id: h.project_id, entity_type: 'note' as const,
    operation: 'upsert' as const, updated_at: h.updated_at, deleted_at: null, revision: 1 }
  const bytes = encodeNoteSyncPlaintext({ version: 1, mutation: 'create', header: { ...header, parent_event_id: null },
    note: { id: 'first', project_id: h.project_id, stage_id: null, source_type: 'project', source_map_id: null,
      source_node_id: null, title: 'Private', content: '', content_format: 'html', color: '', tags: [], pinned: false,
      archived: false, metadata: {}, checklist: [], sort_order: 0, created_at: h.updated_at, updated_at: h.updated_at } })
  const object = await encryptObjectBytes(amk, { userId: h.account_id, projectId: h.project_id, entityId: 'first', entityType: 'note' }, bytes)
  rows.push({ event: { ...header, device_id: h.device_id, server_sequence: ++high }, object })
  retainPrefix(snapshot, browser, count)
  const prior = structuredClone(snapshot)
  const rename = { ...base, metadata: { ...base.metadata!, name: 'Updated' }, header: { ...h, event_id: crypto.randomUUID(),
    operation: 'update' as const, revision: 2, generation: 2, parent_event_ids: [h.event_id] } }
  rows.push(await item(rename, ++high))
  const ack = vi.spyOn(encryptedSyncV3Api, 'ack')
  const history = vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async (_, since, limit, cursor, _epoch, _signal, selective) => {
    if (!selective) throw new ApiError(409, 'sync_format_unsupported', '')
    expect([since, cursor]).toEqual([0, high])
    const next = Math.min(high, limit)
    return selectivePage(next, ['note'], next > 1 ? [2] : [], rows.slice(0, next).filter(row => row.event.server_sequence !== 2))
  })
  const view = await read('recovery', undefined, browser)
  expect(view).toMatchObject({ metadata: { name: 'Updated' }, blockedGroups: ['note'], materials: { notes: [] }, ready: false })
  expect(view.planHead).toBeUndefined()
  expect(history.mock.calls.map(call => call[2])).toEqual([100, count])
  expect(close).toHaveBeenCalledOnce()
  expect(snapshot).toEqual(prior)
  expect(ack).not.toHaveBeenCalled()
  snapshot.rows[0]!.wire_item = JSON.stringify({ event: rows[0]!.event, object: null })
  await expect(read('recovery', undefined, browser)).rejects.toMatchObject({ code: 'server_changed' })
})

it('keeps a native read-only recovery outside the legacy ledger and refuses an incomplete native capture', async () => {
  const { snapshot, open, close } = priorReplay()
  const prior = structuredClone(snapshot)
  high = 2
  const browser = crypto.randomUUID()
  const history = vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockResolvedValue(selectivePage(2, ['activity'], [2], rows))
  const readOnly = await read('recovery', undefined, browser)
  expect(readOnly).toMatchObject({ nativeBootstrap:true, blockedGroups:['activity'], ready:false, writerAuthorized:false })
  expect(readOnly.nativeMetadataHead).toBeUndefined()
  expect(readOnly.planHead).toBeUndefined()
  expect(open).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(snapshot).toEqual(prior)
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({current_cursor:high, projects:[{
    project_id:'project', bootstrap_id:base.header.bootstrap_id, origin_device_id:base.header.device_id,
    state:'active', initial_event_count:1, initial_max_server_sequence:1,
  }]})
  history.mockResolvedValueOnce(selectivePage(2, ['note'], [1], [await item(base, 2)]))
  await expect(read('recovery', undefined, browser)).rejects.toMatchObject({ code:'sync_format_unsupported' })
})

it.each(['document', 'map'] as const)('checks Desktop %s branches across pages, including resolutions and tombstones', async kind => {
  const { open } = priorReplay()
  pagedRecovery(2)
  const h = base.header, browser = crypto.randomUUID(), entity = kind === 'document' ? 'book' : 'project-map'
  const root = crypto.randomUUID(), left = crypto.randomUUID(), right = crypto.randomUUID()
  const scene = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
  const unchanged = Array.from({ length: 180 }, (_, i) => scene('Глава ' + i + '. Ветер и дождь над городом.'))
  const document = (text: string): PortableDocument => ({ id: entity, stage_id: null, project_id: h.project_id,
    title: 'История', content_format: 'tiptap-json/v1', created_at: h.updated_at, extensions: {},
    content_json: { type: 'doc', content: [...unchanged, scene(text)] } })
  const recover = () => read('recovery', undefined, browser)
  async function add(id: string, parents: string[], revision: number, text: string | null, metadataId = h.event_id) {
    const header: MapHeader = { account_id: h.account_id, device_id: h.device_id, project_id: h.project_id,
      bootstrap_id: h.bootstrap_id, stage_id: null, stage_event_ids: [], entity_id: entity, metadata_event_id: metadataId,
      revision, generation: revision, event_id: id, parents: parents.sort(), updated_at: h.updated_at,
      operation: !parents.length ? 'create' : parents.length > 1 ? 'resolution' : text === null ? 'delete' : 'update' }
    const fields = { version: 1, header, mutation: text === null ? 'delete' : 'upsert', deleted_at: text === null ? h.updated_at : null } as const
    const raw = kind === 'document'
      ? await frameDocumentEvent({ ...fields, document: text === null ? null : document(text) })
      : await frameMapEvent({ ...fields, map: text === null ? null : { data: { nodeData: { id: 'root', topic: text, children: [] } }, annotations: {} } })
    const frame = await selectMaterialFrame(raw, async () => ({ compression_id1: true, document_delta_v1: true }),
      async () => ({ eventId: root, bootstrapId: h.bootstrap_id, revision: 1, document: document('Начало') }))
    if (kind === 'document' && (id === left || id === right)) expect(isDocumentDelta(frame)).toBe(true)
    const object = await encryptObjectBytes(amk, { userId: h.account_id, projectId: h.project_id, entityId: entity, entityType: kind }, frame)
    const event = { project_id: h.project_id, device_id: h.device_id, entity_id: entity, entity_type: kind, event_id: id, revision,
      operation: 'event' as const, updated_at: h.updated_at, deleted_at: null, server_sequence: ++high }
    rows.push({ event, object })
    return { event, object }
  }
  const first = await add(root, [], 1, 'Начало')
  const linear = emptyMaterials()
  await appendWebMaterial(amk, linear, h, undefined, first.event, first.object)
  const second = await add(left, [root], 2, 'Первая правка')
  await appendWebMaterial(amk, linear, h, undefined, second.event, second.object)
  const renamed = structuredClone(base)
  renamed.header = { ...h, operation: 'update', revision: 2, generation: 2,
    event_id: crypto.randomUUID(), parent_event_ids: [h.event_id] }
  renamed.metadata!.name = 'Новая версия'
  rows.push(await item(renamed, ++high))
  // Both edits refer to the same authenticated parent and pre-rename metadata.
  await add(right, [root], 2, 'Вторая правка')
  await expect(recover()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  expect(open).not.toHaveBeenCalled()
  const merged = crypto.randomUUID()
  for (const [parents, revision, metadataId] of [
    [[left, root], 3, h.event_id], [[left, crypto.randomUUID()], 3, h.event_id],
    [[left, right], 4, h.event_id], [[left, right], 3, crypto.randomUUID()],
  ] as const) {
    await add(merged, [...parents], revision, 'Недопустимый результат', metadataId)
    await expect(recover()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
    rows.pop()
    high--
  }
  const decision = await add(merged, [left, right], 3, 'Обе правки')
  await expect(appendWebMaterial(amk, linear, h, undefined, decision.event, decision.object)).rejects.toThrow()
  const result = await recover()
  expect(open).toHaveBeenCalledOnce()
  expect(result).toMatchObject({ writerAuthorized: false, ready: false, declarationAllowed: false,
    materials: { heads: [{ event_id: merged, revision: 3 }] } })
  expect(JSON.stringify(result.materials)).toContain('Обе правки')
  // Equal independent decisions must still be joined before projection.
  const parallel = crypto.randomUUID(), joined = crypto.randomUUID()
  await add(parallel, [left, right], 3, 'Обе правки')
  await expect(recover()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  await add(joined, [parallel, merged], 4, 'Обе правки')
  await expect(recover()).resolves.toMatchObject({ materials: { heads: [{ event_id: joined, revision: 4 }] } })
  const removed = crypto.randomUUID()
  await add(removed, [joined], 5, null)
  await expect(recover()).resolves.toMatchObject({ materials: { documents: [], maps: [], heads: [{ event_id: removed }] } })
  const pending = crypto.randomUUID(), resolved = crypto.randomUUID()
  await add(pending, [joined], 5, 'Правка до удаления')
  await expect(recover()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  await add(resolved, [removed, pending], 6, null)
  await expect(recover()).resolves.toMatchObject({ materials: { documents: [], maps: [], heads: [{ event_id: resolved }] } })
  rows[2]!.object.ciphertext[0]! ^= 1
  await expect(recover()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
})

it('reconstructs compact Desktop edits across pages without exhausting the legacy projection inventory', async () => {
  const { open } = priorReplay()
  const history = pagedRecovery(2)
  const scope = { accountId: 'local', canonicalUserId: base.header.account_id, deviceId: base.header.device_id }
  const materials = emptyMaterials()
  const large = { type: 'paragraph', content: [{ type: 'text', text: 'a'.repeat(900000) }] }
  for (let revision = 1; revision <= 10; revision++) {
    const { item } = await sealWebMaterial(scope, {
      kind: 'materials', cursor: high, projectId: 'project', metadata: base.metadata!,
      planHead: { header: base.header, epoch: 2 }, materials,
      ready: false, writerAuthorized: false, declarationAllowed: false,
    }, {
      kind: 'document', eventId: crypto.randomUUID(), projectId: 'project', cursor: high, stageId: null,
      title: 'Book', content: { type: 'doc', content: [large,
        { type: 'paragraph', content: [{ type: 'text', text: 'Правка ' + revision }] }] },
    }, amk, async () => ({ compression_id1: true, document_delta_v1: true }))
    const event = { ...item.event, device_id: scope.deviceId, server_sequence: ++high }
    if (revision > 1) expect(item.object.ciphertext.length).toBeLessThan(2048)
    await appendWebMaterial(amk, materials, base.header, undefined, event, item.object)
    rows.push({ event, object: item.object })
  }
  const browser = crypto.randomUUID()
  const result = await read('recovery', undefined, browser)
  expect(result.materials?.documents).toEqual(materials.documents)
  expect(result.planHead?.header).toEqual(base.header)
  expect(open).toHaveBeenCalledOnce()
  expect(history).toHaveBeenCalledTimes(6)
  rows[2]!.object.ciphertext[0]! ^= 1
  await expect(read('recovery', undefined, browser)).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
}, 20000)

it('opens a native account at 4096 and verifies an online Web save at 4097, including the last page', async () => {
  for (let seq = 2; seq <= 4096; seq++) {
    const event = structuredClone(base)
    event.header = { ...base.header, event_id: crypto.randomUUID(), revision: seq, generation: seq,
      operation: 'update', parent_event_ids: [rows.at(-1)!.event.event_id] }
    event.metadata!.name = 'Version ' + seq
    rows.push(await item(event, seq))
  }
  high = rows.length
  const { snapshot, open, close } = priorReplay()
  const history = pagedRecovery()
  const signal = new AbortController().signal
  const scope = { accountId: 'local', canonicalUserId: base.header.account_id, deviceId: crypto.randomUUID() }
  retainPrefix(snapshot, scope.deviceId, 1)
  const { event } = rows[0]!
  const wire = snapshot.rows[0]!.wire_item
  const prior = structuredClone(snapshot)
  const session = new BrowserCloudAccountSession({ auth })
  const legacy = vi.spyOn(session, 'readRecoveryProject')
  Object.assign(session, {
    unlockedSync: () => ({ scope, signal, check: () => signal.throwIfAborted(),
      lease: { use: (fn: (value: AccountMasterKey) => unknown) => fn(amk) },
      request: (send: (token: string) => Promise<unknown>) => send('test') }),
    readCloudProject: () => read('recovery', undefined, scope.deviceId),
  })
  const workspace = await readCloudWorkspaceProject(session, 'project', signal)
  expect(workspace).toMatchObject({ kind: 'webProject', metadata: { cursor: 4096, nativeBootstrap: true,
    metadata: { name: 'Version 4096' }, planHead: { header: { revision: 4096 } }, writerAuthorized: false } })
  expect(legacy).not.toHaveBeenCalled()
  expect(history).toHaveBeenCalledTimes(42) // 41 streamed pages and one retained prefix check.
  const gate = vi.spyOn(encryptedSyncV3Api, 'materialCapabilities').mockResolvedValue({
    stage: true, note: true, document: true, map: true,
  })
  vi.spyOn(encryptedSyncV3Api, 'compressionReaderCapabilities')
    .mockRejectedValue(new ApiError(409, 'sync_device_not_registered', 'Unregistered'))
  const upload = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, device, items, pin) => {
    expect(pin).toMatchObject({ cursor: 4096, epoch: 2, parentId: null })
    const { event, object } = items[0]!
    rows.push({ event: { ...event, device_id: device, server_sequence: ++high }, object: structuredClone(object) })
    return { protocol_version: 3, encrypted_sync_version: 3, results: [], current_cursor: high }
  })
  const edit = { kind: 'note' as const, projectId: 'project', stageId: null, create: true, cursor: high,
    eventId: crypto.randomUUID(), noteId: crypto.randomUUID(), title: 'After', content: '4097', tags: [], pinned: false, checklist: [] }
  const verified = await session.saveWebMaterial(edit, signal)
  expect(verified).toMatchObject({ cursor: 4097, nativeBootstrap: true, ready: false, writerAuthorized: false,
    declarationAllowed: false, materials: { notes: [{ content: '4097' }], heads: [{ event_id: edit.eventId }] } })
  expect(gate).toHaveBeenCalledOnce()
  expect(upload).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledTimes(3)
  expect(close).toHaveBeenCalledTimes(3)
  expect(snapshot).toEqual(prior)
  snapshot.rows[0]!.wire_item = JSON.stringify({ event, object: null })
  await expect(read('recovery', undefined, scope.deviceId)).rejects.toMatchObject({ code: 'server_changed' })
  snapshot.rows[0]!.wire_item = wire
  snapshot.author = { out: [{ state: 'sealed', event_id: edit.eventId }], intents: [], receipts: [] }
  await expect(read('recovery', undefined, scope.deviceId)).rejects.toMatchObject({ code: 'unsupported_history' })
  expect(close).toHaveBeenCalledTimes(5)
  delete snapshot.author
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({ current_cursor: high, projects: [{
    project_id: 'project', bootstrap_id: base.header.bootstrap_id, origin_device_id: base.header.device_id,
    state: 'active', initial_event_count: 1, initial_max_server_sequence: 1,
  }] })
  await expect(read('recovery')).resolves.toMatchObject({ cursor: 4097, materials: { notes: [{ content: '4097' }] } })
  expect(open).toHaveBeenCalledTimes(5)
  rows.at(-1)!.object.ciphertext[0]! ^= 1
  await expect(read('recovery', undefined, scope.deviceId)).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  rows[100]!.event.event_id = rows[0]!.event.event_id
  await expect(read('recovery', undefined, scope.deviceId)).rejects.toMatchObject({ code: 'history_gap_or_duplicate' })
}, 60000)

it('discards superseded note text across pages beyond 32 MiB of authenticated native history', async () => {
  const h = base.header
  const note = { id: 'n', project_id: h.project_id, stage_id: null, source_type: 'project' as const, source_map_id: null,
    source_node_id: null, title: '', content: '', content_format: 'plain' as const, color: '', tags: [], pinned: false,
    archived: false, metadata: {}, checklist: [], sort_order: 0, created_at: h.updated_at, updated_at: h.updated_at }
  const header = { project_id: h.project_id, entity_id: note.id, entity_type: 'note' as const, updated_at: h.updated_at }
  for (let revision = 1; revision <= 128; revision++) {
    const event_id = crypto.randomUUID()
    const frame = frameContentNote({ version: 1, account_id: h.account_id, device_id: h.device_id,
      dependencies: { bootstrap_id: h.bootstrap_id, metadata_event_id: h.event_id, stage_event_ids: [] },
      event: { version: 1, mutation: revision === 1 ? 'create' : 'update',
        note: { ...note, content: 'x'.repeat(256 * 1024) + revision },
        header: { ...header, event_id, operation: 'upsert', revision, deleted_at: null,
          parent_event_id: revision === 1 ? null : rows.at(-1)!.event.event_id } } })
    const object = await encryptObjectBytes(amk, { userId: h.account_id, projectId: h.project_id, entityId: note.id, entityType: 'note' }, frame)
    rows.push({ event: { ...header, event_id, revision, device_id: h.device_id,
      operation: 'event', deleted_at: null, server_sequence: ++high }, object })
  }
  expect(rows.reduce((bytes, row) => bytes + row.object.ciphertext.length, 0)).toBeGreaterThan(32 * 1024 * 1024)
  const history = pagedRecovery(10)
  priorReplay()
  const result = await read('recovery', undefined, crypto.randomUUID())
  expect(history).toHaveBeenCalledTimes(13)
  expect(result.planHead?.header.event_id).toBe(h.event_id)
  expect(result.materials?.notes).toHaveLength(1)
  expect(result.materials?.notes[0]!.content).toBe('x'.repeat(256 * 1024) + '128')
}, 60000)

it('opens verified Web metadata beside an unpublished native project and a Desktop empty order', async () => {
  const h = base.header
  const order = { ...h, entity_type: 'stage_order' as const, entity_id: 'stage_order', operation: 'create' as const,
    event_id: crypto.randomUUID(), device_id: crypto.randomUUID(), metadata_event_id: h.event_id }
  const object = await sealStructuralEvent(amk, {version: 1, header: order, stage: null, stage_ids: [], stage_heads: {}, deleted_at: null})
  rows.push({event: {project_id: h.project_id, revision: 1, updated_at: h.updated_at, deleted_at: null, operation: 'upsert', event_id: order.event_id, entity_type: 'stage_order',
    entity_id: order.entity_id, device_id: order.device_id, server_sequence: 2}, object})
  high = 2
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({current_cursor: high, projects: [
    {project_id: 'project', bootstrap_id: h.bootstrap_id, origin_device_id: h.device_id,
      state: 'active', initial_event_count: 1, initial_max_server_sequence: 1},
    {project_id: 'unpublished', bootstrap_id: crypto.randomUUID(), origin_device_id: order.device_id,
      state: 'active', initial_event_count: 0, initial_max_server_sequence: 0},
  ]})
  vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async (_token, since, limit) => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: Math.min(since + limit, high), has_more: since + limit < high,
    items: rows.slice(since, since + limit).map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
  const view = await read('recovery')
  expect(view.structure?.order?.stage_ids).toEqual([])
  expect(view.planHead?.header.event_id).toBe(h.event_id)
  expect(view.linearAccount).toBeUndefined()
  expect(view.writerAuthorized).toBe(false)
  const device = crypto.randomUUID()
  const stageId = crypto.randomUUID()
  const batch = await sealWebStage(amk, device, h, view.metadata, view.structure, {
    stageId, projectId: h.project_id, cursor: high, create: true, eventId: crypto.randomUUID(),
    orderEventId: crypto.randomUUID(), name: 'Этап', goal: 100, deadline: null, personalGoal: 10, updatedAt: h.updated_at,
  })
  expect(batch.orderParent).toBe(order.event_id)
  expect(batch.parentId).toBe(h.event_id)
  expect(batch.items.map(item => item.event.revision)).toEqual([2, 1, 2])
  const registry = await cloudProjectsApi.listBootstraps('test')
  for (const item of batch.items) rows.push({ ...item, event: { ...item.event, device_id: device, server_sequence: ++high } })
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({ ...registry, current_cursor: high })
  const updated = await read('recovery')
  expect(updated.metadata.stages_enabled).toBe(true)
  expect(updated.structure?.order?.stage_ids).toEqual([stageId])
  expect(updated.linearAccount).toBeUndefined()
  rows[1]!.event.device_id = crypto.randomUUID()
  await expect(read('recovery')).rejects.toThrow()
})

it.each(['stage', 'stage_order'] as const)('accepts only an exact Desktop %s join of authenticated sibling updates', async kind => {
  webHistory()
  const { project_id, device_id, updated_at } = base.header
  for (const name of ['First', 'Second']) {
    const view = await read('recovery')
    const batch = await sealWebStage(amk, device_id, view.planHead!.header, view.metadata, view.structure, {
      stageId: crypto.randomUUID(), projectId: project_id, cursor: high, create: true, eventId: crypto.randomUUID(),
      orderEventId: crypto.randomUUID(), name, goal: 100, deadline: null, personalGoal: 10, updatedAt: updated_at,
    })
    for (const item of batch.items) rows.push({ ...item, event: { ...item.event, device_id, server_sequence: ++high } })
  }
  const structure = (await read('recovery')).structure!
  const original = kind === 'stage' ? structure.stages[0]! : structure.order!
  const make = (parents: string[], resolution = false) => {
    const event = structuredClone(original)
    if (resolution) event.version = 2
    event.header = { ...original.header, operation:'update', event_id:crypto.randomUUID(), device_id:crypto.randomUUID(),
      parent_event_ids:[...parents].sort(), revision:original.header.revision + (resolution ? 2 : 1),
      generation:original.header.generation + (resolution ? 2 : 1) }
    return event
  }
  const append = async (value:StructuralEvent) => {
    const {entity_id, entity_type, event_id, device_id, revision} = value.header
    rows.push({event: {project_id, device_id, entity_type, entity_id, event_id, updated_at, revision,
      deleted_at:null, operation:'upsert', server_sequence:++high}, object:await sealStructuralEvent(amk,value)})
  }
  const siblings = Array.from({length:3}, () => make([original.header.event_id]))
  if (kind === 'stage') {
    siblings[0]!.stage!.goal = 200
    siblings[1]!.stage!.name = 'Renamed'
  } else siblings[1]!.stage_ids!.reverse()
  for (const event of siblings) await append(event)
  await expect(read('recovery')).rejects.toMatchObject({code:'structural_conflict'})
  const parents = siblings.map(event => event.header.event_id)
  const reject = async (event:StructuralEvent) => {
    await append(event)
    await expect(read('recovery')).rejects.toThrow()
    rows.pop(); high--
  }
  await reject(make(parents.slice(1), true))
  await reject(make([crypto.randomUUID(), ...parents.slice(1)], true))
  const invalid = make(parents, true)
  if (kind === 'stage') invalid.header.metadata_event_id = crypto.randomUUID()
  else invalid.stage_heads![invalid.stage_ids![0]!] = [crypto.randomUUID()]
  await reject(invalid)
  const decision = make(parents, true)
  if (kind === 'stage') decision.stage = { ...decision.stage!, name:'Renamed', goal:200 }
  else decision.stage_ids!.reverse()
  await append(decision)
  const verified = await read('recovery')
  expect(verified.writerAuthorized).toBe(false)
  expect(verified.declarationAllowed).toBe(false)
  if (kind === 'stage') expect(verified.structure?.stages[0]).toEqual(decision)
  else {
    expect(verified.structure?.order).toEqual(decision)
    expect(verified.structure?.stages.map(value => value.header.entity_id)).toEqual(decision.stage_ids)
  }
})

it('keeps HTTP status for Desktop notification failures without exposing the response or changing Web errors', async () => {
  webHistory()
  vi.mocked(encryptedSyncV3Api.recoveryRaw).mockRejectedValue(new ApiError(502, 'server_error', 'private', { private: true }))
  await expect(feed()).rejects.toMatchObject({ status: 502, code: 'server_error', message: '', details: undefined })
  await expect(read('recovery')).rejects.toMatchObject({ code: 'server_rejected' })
})

it('retains the invalidated account signal on a real Desktop replay 401', async () => {
  webHistory()
  vi.mocked(encryptedSyncV3Api.recoveryRaw).mockRejectedValue(new ApiError(401, 'unauthorized', 'private'))
  await expect(feed()).rejects.toMatchObject({ name: 'StaleAuthContextError' })
  expect(auth.state).toBe('unauthenticated')
})

it('reads only notifications on the originating Desktop with an empty bootstrap and stage order', async () => {
  const h = base.header
  const order = { ...h, entity_type: 'stage_order' as const, entity_id: 'stage_order', operation: 'create' as const,
    event_id: crypto.randomUUID(), metadata_event_id: h.event_id }
  const object = await sealStructuralEvent(amk, {version: 1, header: order, stage: null, stage_ids: [], stage_heads: {}, deleted_at: null})
  rows.push({event: {project_id: h.project_id, revision: 1, updated_at: h.updated_at, deleted_at: null, operation: 'upsert', event_id: order.event_id,
    entity_type: 'stage_order', entity_id: order.entity_id, device_id: h.device_id, server_sequence: 2}, object})
  high = 2
  vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async () => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: high, has_more: false,
    items: rows.map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
  await expect(read('recovery')).rejects.toMatchObject({code: 'unsupported_history_family'})
  await expect(feed()).resolves.toStrictEqual({notifications: []})
  active = false
  await expect(feed()).rejects.toMatchObject({code: 'session_closed'})
})

it('opens an authenticated Desktop note cohort preceding metadata and rejects incomplete or altered captures', async () => {
  const h = base.header
  const header = { event_id: crypto.randomUUID(), entity_id: 'first', project_id: h.project_id, entity_type: 'note' as const,
    operation: 'upsert' as const, updated_at: h.updated_at, deleted_at: null, revision: 1 }
  const bytes = encodeNoteSyncPlaintext({ version: 1, mutation: 'create', header: { ...header, parent_event_id: null },
    note: { id: 'first', project_id: h.project_id, stage_id: null, source_type: 'project', source_map_id: null,
      source_node_id: null, title: 'First', content: '', content_format: 'html', color: '', tags: [], pinned: false,
      archived: false, metadata: {}, checklist: [], sort_order: 0, created_at: h.updated_at, updated_at: h.updated_at } })
  const object = await encryptObjectBytes(amk, { userId: h.account_id, projectId: h.project_id, entityId: 'first', entityType: 'note' }, bytes)
  rows = [{ event: { ...header, device_id: h.device_id, server_sequence: 1 }, object }, await item(base, 2)]
  const binding = { project_id: h.project_id, bootstrap_id: h.bootstrap_id, origin_device_id: h.device_id,
    state: 'active' as const, initial_event_count: 1, initial_max_server_sequence: 1 }
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({ projects: [binding], current_cursor: 2 })
  vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async () => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: 2, has_more: false,
    items: rows.map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
  const open = () => readBrowserCloudProject({ delivery: 'recovery', auth, deviceId: crypto.randomUUID(), projectId: h.project_id,
    signal: new AbortController().signal, current: () => true, lease: { localAccountId: 'local', canonicalUserId: h.account_id,
      authEpoch: auth.requireContext().authEpoch, keyEpoch: 1, keyContextId: 'key', isCurrent: () => true, use: async fn => fn(amk) } })
  expect(await open()).toMatchObject({ nativeBootstrap: true, writerAuthorized: false, materials: { notes: [{ title: 'First' }] } })
  await expect(read('recovery')).rejects.toMatchObject({ code: 'history_incomplete' })
  await expect(feed()).resolves.toStrictEqual({ notifications: [] })
  expect(encryptedSyncV3Api.pull).not.toHaveBeenCalled()
  binding.origin_device_id = crypto.randomUUID()
  await expect(feed()).rejects.toThrow()
  binding.origin_device_id = h.device_id
  binding.initial_max_server_sequence = 2
  await expect(feed()).rejects.toThrow()
  await expect(open()).rejects.toThrow()
  binding.initial_max_server_sequence = 1
  object.ciphertext[0]! ^= 1
  await expect(open()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  await expect(feed()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
})

it('replays a catalog once, isolates missing tiles and rejects a corrupted account page', async () => {
  const other = structuredClone(base)
  other.header = { ...base.header, project_id: 'second', entity_id: 'second', event_id: crypto.randomUUID(),
    bootstrap_id: crypto.randomUUID(), updated_at: '2026-10-12T10:00:00.000000Z' }
  other.metadata!.name = 'Second'
  rows.push(await item(other, 2))
  high = rows.length
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({current_cursor: high, projects: [base, other].map(({header}, i) => ({
    project_id: header.project_id, bootstrap_id: header.bootstrap_id, origin_device_id: header.device_id,
    state: 'active' as const, initial_event_count: 1, initial_max_server_sequence: i + 1,
  }))})
  const history = vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async () => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: high, has_more: false,
    items: rows.map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
  const catalog = () => readBrowserCatalog({auth, deviceId: base.header.device_id, projectIds: ['missing','project','second'],
    signal: new AbortController().signal, current: () => active, lease: {
      localAccountId: 'local', canonicalUserId: base.header.account_id, authEpoch: auth.requireContext().authEpoch,
      keyEpoch: 1, keyContextId: 'key', isCurrent: () => active, use: async fn => fn(amk) } })
  const results = await catalog()
  expect(history).toHaveBeenCalledOnce()
  expect(cloudProjectsApi.listBootstraps).toHaveBeenCalledTimes(2)
  expect(results.get('missing')).toMatchObject({code: 'project_not_authorized'})
  expect(results.get('project')).toMatchObject({metadata:base.metadata, updatedAt: base.header.updated_at})
  expect(results.get('second')).toMatchObject({metadata:other.metadata, updatedAt: other.header.updated_at})
  rows[1]!.object.ciphertext[0]! ^= 1
  await expect(catalog()).rejects.toMatchObject({code: 'invalid_encrypted_history'})
})

async function desktopNoteConflict(mode: string) {
  const h = base.header
  const stage_id = mode === 'stage' ? crypto.randomUUID() : null
  const dependencies = { bootstrap_id: h.bootstrap_id, metadata_event_id: h.event_id, stage_event_ids: [] as string[] }
  if (stage_id) {
    const batch = await sealWebStage(amk, h.device_id, h, base.metadata!, undefined, {
      stageId: stage_id, projectId: h.project_id, cursor: high, create: true, eventId: crypto.randomUUID(),
      orderEventId: crypto.randomUUID(), name: 'Этап', goal: 100, deadline: null, personalGoal: 10, updatedAt: h.updated_at,
    })
    for (const item of batch.items) {
      rows.push({ ...item, event: { ...item.event, device_id:h.device_id, server_sequence:++high } })
      if (item.event.entity_type === 'project_metadata') dependencies.metadata_event_id = item.event.event_id
      if (item.event.entity_type === 'stage') dependencies.stage_event_ids.push(item.event.event_id)
    }
  }
  const format: 'plain' | 'html' = mode === 'native' || stage_id ? 'plain' : 'html'
  const note = { id: 'n', project_id: h.project_id, stage_id, source_type: 'project' as const, source_map_id: null,
    source_node_id: null, title: '', content: '', content_format: format, color: '', tags: [], pinned: false,
    archived: false, metadata: {}, checklist: [], sort_order: 0, created_at: h.updated_at, updated_at: h.updated_at }
  const header = { project_id: h.project_id, entity_id: note.id, entity_type: 'note' as const, updated_at: h.updated_at }
  async function add(event: ContentNoteEvent['event']) {
    const legacy = mode === 'mixed' && event.header.event_id !== parents[0]
    const frame = legacy
      ? event.version === 1 ? encodeNoteSyncPlaintext(event) : encodeNoteSyncResolutionV2(event)
      : frameContentNote({ version: 1, account_id: h.account_id, device_id: h.device_id,
      dependencies, event })
    const entityId = event.header.entity_id
    const object = await encryptObjectBytes(amk, { userId: h.account_id, projectId: h.project_id, entityId, entityType: 'note' }, frame)
    rows.push({ event: { ...header, entity_id: entityId, event_id: event.header.event_id, revision: event.header.revision,
      device_id: h.device_id, operation: legacy ? event.header.operation : 'event',
      deleted_at: legacy && event.version === 1 ? event.header.deleted_at : null, server_sequence: ++high }, object })
  }
  vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async () => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: high, has_more: false,
    items: rows.map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
  const root = crypto.randomUUID()
  const parents = [crypto.randomUUID(), crypto.randomUUID()].sort()
  await add({ version: 1, mutation: 'create', note, header: { ...header, event_id: root, operation: 'upsert',
    revision: 1, parent_event_id: null, deleted_at: null } })
  for (const id of parents) await add({ version: 1, mutation: 'update', note: { ...note, content: id },
    header: { ...header, event_id: id, operation: 'upsert', revision: 2, parent_event_id: root, deleted_at: null } })
  if (mode === 'native') priorReplay()
  else vi.mocked(cloudProjectsApi.listBootstraps).mockImplementation(async () => ({current_cursor: high, projects: [{
    project_id: h.project_id, bootstrap_id: h.bootstrap_id, origin_device_id: h.device_id,
    state: 'active', initial_event_count: 1, initial_max_server_sequence: 1,
  }]}))
  const decision: ContentNoteEvent['event'] = { version: 2, mutation: 'resolution', header: { ...header, operation: 'resolution', revision: 3,
    event_id: crypto.randomUUID(), parent_event_id: parents[0]!, additional_parent_event_ids: parents.slice(1) },
    resolution: { strategy: 'choose_version', conflict_group_id: crypto.randomUUID(), conflict_generation: 1,
      resolved_event_ids: parents, selected_event_id: parents[0]! },
    result: { operation: 'upsert', note: { ...note, content: parents[0]! } } }
  return { h, note, header, parents, add, decision }
}

it('replays a withheld note fork from its original parent after support returns at the same cursor', async () => {
  const { add, decision, parents } = await desktopNoteConflict('mixed')
  await add(decision)
  const history = vi.mocked(encryptedSyncV3Api.recoveryRaw)
    .mockResolvedValueOnce(selectivePage(high, ['note'], [2, 3, 4, 5], [rows[0]!]))
  const view = await read('recovery')
  expect(view).toMatchObject({ cursor: 5, blockedGroups: ['note'], materials: { notes: [], heads: [] } })
  history.mockResolvedValueOnce(selectivePage(3, [], [], rows.slice(0, 3)))
    .mockResolvedValueOnce(selectivePage(high, [], [], rows.slice(3)))
  const restored = await read('recovery')
  expect(restored.blockedGroups).toBeUndefined()
  expect(restored).toMatchObject({ cursor: 5, materials: {
    notes: [{ content: parents[0], revision: 3 }], heads: [{ event_id: decision.header.event_id }],
  } })
})

it.each(['framed', 'mixed'])('preserves both %s Desktop note versions and verifies the first edit of the retained copy', async mode => {
  const { h, note, header, parents, add, decision } = await desktopNoteConflict(mode)
  const retained = { ...note, id: 'copy', content: parents[1]! }
  const keep = { ...decision, resolution: { ...decision.resolution, strategy: 'keep_both' as const,
    selected_event_id: parents[0]!, retained_event_id: parents[1]!, retained_note: retained } }
  await add({ ...keep, resolution: { ...keep.resolution, retained_note: { ...retained, title: 'Forged' } } })
  await expect(read('recovery')).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  rows.pop()
  high--
  await add(keep)
  const view = await read('recovery')
  expect(view.materials?.notes).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: note.id, content: parents[0], revision: 3 }),
    expect.objectContaining({ id: retained.id, content: parents[1], revision: 3 }),
  ]))
  expect(view.materials?.heads).toMatchObject([{ entity_id: note.id, event_id: keep.header.event_id }])
  const scope = { accountId:'local', canonicalUserId:h.account_id, deviceId:h.device_id }
  const edit = { kind:'note' as const, projectId:h.project_id, stageId:null, create:false, cursor:high,
    eventId:crypto.randomUUID(), noteId:retained.id, title:'Copy', content:'Text', tags:[], pinned:false, checklist:[] }
  expect(view.materials?.retainedNoteParents).toEqual([{noteId: retained.id, resolution: view.materials!.heads[0]}])
  const first = await sealWebMaterial(scope, view, edit, amk)
  expect(first).toMatchObject({parentId: keep.header.event_id, retainedNote: true,
    item: {event: {entity_id:retained.id, revision:4, operation:'event'}}})
  const noProof = { ...view, materials: { ...view.materials!, retainedNoteParents: undefined } }
  await expect(sealWebMaterial(scope, noProof, edit, amk)).rejects.toMatchObject({ code:'stale_authority' })
  await expect(sealWebMaterial(scope, view, { ...edit, create: true }, amk)).rejects.toMatchObject({ code:'stale_authority' })
  const next = crypto.randomUUID()
  await add({ version: 1, mutation: 'update', note: { ...retained, content: 'Edited copy' },
    header: { ...header, entity_id: retained.id, event_id: next, operation: 'upsert',
      revision: 4, parent_event_id: keep.header.event_id, deleted_at: null } })
  const updated = await read('recovery')
  expect(updated.materials?.notes).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: note.id, content: parents[0], revision: 3 }),
    expect.objectContaining({ id: retained.id, content: 'Edited copy', revision: 4 }),
  ]))
  expect(updated.materials?.retainedNoteParents).toBeUndefined()
  const child = await sealWebMaterial(scope, updated, { ...edit, cursor: high }, amk)
  expect(child.parentId).toBe(next)
  expect(child.retainedNote).toBeUndefined()
  await expect(feed()).resolves.toStrictEqual({ notifications: [] })
})

async function editablePair(mode: string) {
  const { h, note, parents, add, decision } = await desktopNoteConflict(mode)
  const copy = { ...note, id:'copy', content:parents[1]! }
  await add({ ...decision, resolution: { ...decision.resolution, strategy:'keep_both',
    selected_event_id:parents[0]!, retained_event_id:parents[1]!, retained_note:copy } })
  const session = new BrowserCloudAccountSession({auth})
  const scope = { accountId:'local', canonicalUserId:h.account_id, deviceId:crypto.randomUUID() }
  const baseline = await read('recovery', undefined, scope.deviceId)
  const signal = new AbortController().signal
  Object.assign(session, {
    unlockedSync: () => ({ scope, signal, check: () => signal.throwIfAborted(),
      lease: { use: (fn: (value: AccountMasterKey) => unknown) => fn(amk) },
      request: (send: (token: string) => Promise<unknown>) => send('test') }),
    readCloudProject: () => read('recovery', undefined, scope.deviceId),
    materialCapabilities: async () => ({note:true}),
  })
  vi.spyOn(encryptedSyncV3Api, 'materialWriter').mockResolvedValue({ compression_id1:true, document_delta_v1:false })
  const upload = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, device, items) => {
    for (const {event, object} of items)
      rows.push({event:{...event, device_id:device, server_sequence:++high}, object:structuredClone(object)})
    // The server committed the whole batch. Confirm only from the encrypted echo.
    throw new ApiError(0, 'request_timeout', '')
  })
  const draft = (noteId:string, content:string) => ({ kind:'note' as const, projectId:h.project_id, stageId:note.stage_id,
    create:false, cursor:baseline.cursor, editedAt:'2030-01-02T00:00:00.000000Z', eventId:crypto.randomUUID(),
    noteId, title:'', content, tags:[], pinned:false, checklist:[] })
  return { session, signal, baseline, upload, draft, parents, resolutionId:decision.header.event_id }
}

it.each(['mixed','framed','native','stage'])('edits both %s outputs online even when the original has moved on', async mode => {
  const { session, signal, baseline, upload, draft, resolutionId } = await editablePair(mode)
  const a = draft('n', 'Original edit'), b = draft('copy', 'Copy edit')
  await session.saveWebMaterial(a, signal, [], baseline)
  const saved = await session.saveWebMaterial(b, signal, [], baseline)
  expect(upload.mock.calls[0]![3]).toMatchObject({cursor:baseline.cursor, parentId:resolutionId})
  expect(upload.mock.calls[0]![3]).not.toHaveProperty('retainedNoteIndices')
  expect(upload.mock.calls[1]![3]).toMatchObject({cursor:baseline.cursor + 1, parentId:resolutionId, retainedNoteIndices:[0]})
  expect(saved.materials?.notes).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'n', content:a.content, revision:4}),
    expect.objectContaining({id:'copy', stage_id:b.stageId, content:b.content, revision:4}),
  ]))
  expect(saved.materials?.retainedNoteParents).toBeUndefined()
  await session.saveWebMaterial(b, signal, [], baseline)
  expect(upload).toHaveBeenCalledTimes(2)
})

it('keeps the plain copy editable after the selected note was deleted', async () => {
  const { session, signal, baseline, draft, resolutionId, upload } = await editablePair('native')
  await session.saveWebMaterial({ ...draft('n', ''), remove:true }, signal, [], baseline)
  const updated = await session.saveWebMaterial(draft('copy', 'Still here'), signal, [], baseline)
  expect(upload.mock.calls[1]![3]).toMatchObject({parentId:resolutionId, retainedNoteIndices:[0]})
  expect(updated.materials?.notes).toMatchObject([{id:'copy', content:'Still here', content_format:'plain'}])
})

it('preserves a concurrent first edit of the copy while updating another field', async () => {
  const { session, signal, baseline, upload, draft, parents } = await editablePair('mixed')
  const remote = draft('copy', 'Remote')
  await session.saveWebMaterial(remote, signal, [], baseline)
  const mine = { ...draft('copy', parents[1]!), title:'Local title' }
  const saved = await session.saveWebMaterial(mine, signal, [], baseline)
  expect(upload.mock.calls[1]![3]).toMatchObject({parentId:remote.eventId})
  expect(upload.mock.calls[1]![3]).not.toHaveProperty('retainedNoteIndices')
  expect(saved.materials?.notes.find(n => n.id === 'copy')).toMatchObject({title:mine.title, content:remote.content, revision:5})
})

it('reorders the two outputs in one batch without inventing a second resolution', async () => {
  const { session, signal, baseline, upload, draft, parents, resolutionId } = await editablePair('framed')
  const a = { ...draft('n', parents[0]!), sortOrder:2 }, b = { ...draft('copy', parents[1]!), sortOrder:1 }
  const saved = await session.saveWebMaterial(a, signal, [b], baseline)
  expect(upload.mock.calls[0]![3]).toMatchObject({noteParents:[resolutionId, resolutionId], retainedNoteIndices:[1]})
  expect(saved.materials?.notes.find(n => n.id === 'copy')?.sort_order).toBe(1)
  expect(saved.materials?.notes.find(n => n.id === 'n')?.sort_order).toBe(2)
})

it('can delete the copy immediately without deleting the original or resurrecting a stale edit', async () => {
  const { session, signal, baseline, upload, draft, parents } = await editablePair('framed')
  const saved = await session.saveWebMaterial({...draft('copy',''), remove:true}, signal, [], baseline)
  expect(saved.materials?.notes).toMatchObject([{id:'n', content:parents[0]}])
  expect(saved.materials?.retainedNoteParents).toBeUndefined()
  await expect(session.saveWebMaterial(draft('copy', 'Stale'), signal, [], baseline)).rejects.toThrow()
  expect(upload).toHaveBeenCalledOnce()
})

it.each(['framed', 'mixed'])('verifies %s Desktop note edits and their resolution without choosing a branch for notifications', async mode => {
  const { h, note, header, parents, add, decision } = await desktopNoteConflict(mode)
  await expect(feed()).resolves.toStrictEqual({ notifications: [] })
  await expect(read('recovery')).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  const rename = structuredClone(base)
  rename.header = { ...h, event_id: crypto.randomUUID(), revision: 2, generation: 2, operation: 'update', parent_event_ids: [h.event_id] }
  rename.metadata!.name = 'Renamed'
  rows.push(await item(rename, ++high))
  await add({ ...decision, result: { operation: 'upsert', note: { ...note, content: parents[1]! } } })
  await expect(read('recovery')).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  rows.pop()
  high--
  await add(decision)
  await expect(feed()).resolves.toStrictEqual({ notifications: [] })
  const resolutionId = rows.at(-1)!.event.event_id
  await expect(read('recovery')).resolves.toMatchObject({
    writerAuthorized: false, ready: false, declarationAllowed: false,
    materials: { notes: [{ content: parents[0], revision: 3 }], heads: [{ event_id: resolutionId }] },
  })
  await add({ version: 1, mutation: 'delete', header: { ...header, event_id: crypto.randomUUID(),
    operation: 'delete', revision: 4, parent_event_id: resolutionId, deleted_at: h.updated_at },
    note: { id: note.id, project_id: h.project_id, source_type: 'project', stage_id: null, source_map_id: null,
      source_node_id: null, content_format: 'html', deleted_at: h.updated_at } })
  await expect(feed()).resolves.toStrictEqual({ notifications: [] })
  await expect(read('recovery')).resolves.toMatchObject({ materials: { notes: [] } })
  if (mode === 'mixed') {
    const deletion = rows.at(-1)!.event
    deletion.deleted_at = '2026-01-03T00:00:00.000000Z'
    await expect(feed()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
    deletion.deleted_at = h.updated_at
  }
  rows[3]!.object.ciphertext[0]! ^= 1
  await expect(read('recovery')).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  await expect(feed()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  rows[3]!.object.ciphertext[0]! ^= 1
  await add({ version: 1, mutation: 'update', note, header: { ...header, event_id: crypto.randomUUID(),
    operation: 'upsert', revision: 4, parent_event_id: crypto.randomUUID(), deleted_at: null } })
  await expect(feed()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
})


it('replays a Desktop deletion competing with a Web edit and exposes only the selected result in the catalog', async () => {
  const h = base.header
  const desktop = h.device_id
  const browser = crypto.randomUUID()
  const header = { project_id: h.project_id, entity_id: 'first', entity_type: 'note' as const, updated_at: h.updated_at }
  const route = { id: header.entity_id, project_id: h.project_id, stage_id: null, source_type: 'project' as const,
    source_map_id: null, source_node_id: null, content_format: 'html' as const }
  const initial = { ...route, title: 'First', content: '', color: '', tags: [], pinned: false, archived: false,
    metadata: {}, checklist: [], sort_order: 0, created_at: h.updated_at, updated_at: h.updated_at }
  const deleted = { ...route, deleted_at: h.updated_at }
  rows = []
  async function append(event: ContentNoteEvent['event'], framed = false) {
    const bytes = framed ? frameContentNote({ version: 1, account_id: h.account_id, device_id: browser,
      dependencies: { bootstrap_id: h.bootstrap_id, metadata_event_id: h.event_id, stage_event_ids: [] }, event })
      : event.version === 1 ? encodeNoteSyncPlaintext(event) : encodeNoteSyncResolutionV2(event)
    const object = await encryptObjectBytes(amk, { userId: h.account_id, projectId: h.project_id,
      entityId: header.entity_id, entityType: 'note' }, bytes)
    rows.push({ object, event: { ...header, device_id: framed ? browser : desktop, event_id: event.header.event_id,
      revision: event.header.revision, server_sequence: rows.length + 1, operation: framed ? 'event' : event.header.operation,
      deleted_at: !framed && event.version === 1 ? event.header.deleted_at : null } })
  }
  const root = crypto.randomUUID()
  const edit = crypto.randomUUID()
  const remove = crypto.randomUUID()
  const parents = [edit, remove].sort()
  await append({ version: 1, mutation: 'create', note: initial, header: { ...header, event_id: root,
    parent_event_id: null, operation: 'upsert', revision: 1, deleted_at: null } })
  rows.push(await item(base, 2))
  await append({ version: 1, mutation: 'update', note: { ...initial, content: 'Edited' }, header: { ...header,
    event_id: edit, parent_event_id: root, operation: 'upsert', revision: 2, deleted_at: null } }, true)
  await append({ version: 1, mutation: 'delete', note: deleted, header: { ...header, event_id: remove,
    parent_event_id: root, operation: 'delete', revision: 2, deleted_at: h.updated_at } })
  const resolved = crypto.randomUUID()
  await append({ version: 2, mutation: 'resolution', header: { ...header, operation: 'resolution', revision: 3,
    event_id: resolved, parent_event_id: parents[0]!, additional_parent_event_ids: parents.slice(1) },
    resolution: { strategy: 'choose_version', conflict_group_id: crypto.randomUUID(), conflict_generation: 1,
      resolved_event_ids: parents, selected_event_id: remove },
    result: { operation: 'delete', note: deleted } })
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({ current_cursor: rows.length, projects: [{
    project_id: h.project_id, bootstrap_id: h.bootstrap_id, origin_device_id: desktop,
    state: 'active', initial_event_count: 1, initial_max_server_sequence: 1,
  }] })
  vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async () => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: rows.length, has_more: false,
    items: rows.map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
  const catalog = await readBrowserCatalog({ auth, deviceId: browser, projectIds: [h.project_id],
    signal: new AbortController().signal, current: () => active, lease: {
      localAccountId: 'local', canonicalUserId: h.account_id, authEpoch: auth.requireContext().authEpoch,
      keyEpoch: 1, keyContextId: 'key', isCurrent: () => active, use: async fn => fn(amk) } })
  expect(catalog.get(h.project_id)).toMatchObject({ metadata: base.metadata, nativeBootstrap: true,
    ready: false, writerAuthorized: false, declarationAllowed: false,
    materials: { notes: [], heads: [{ event_id: resolved, revision: 3 }] } })
})

it.each(['ordinary', 'changed before save', 'changed during upload'])(
  'bounds Web save requests for a single page of authenticated history (%s)', async mode => {
    const session = new BrowserCloudAccountSession({auth})
    const signal = new AbortController().signal
    const scope = { accountId:'local', canonicalUserId:base.header.account_id, deviceId:base.header.device_id }
    Object.assign(session, {
      unlockedSync: () => ({ scope, signal, check: () => signal.throwIfAborted(),
        lease: { use: (fn: (value: AccountMasterKey) => unknown) => fn(amk) },
        request: (send: (token: string) => Promise<unknown>) => send('test') }),
      readCloudProject: () => read('recovery'),
    })
    const registry = vi.mocked(cloudProjectsApi.listBootstraps).mockImplementation(async () => ({
      current_cursor: high, projects:[{project_id: 'project', bootstrap_id:base.header.bootstrap_id,
        origin_device_id:scope.deviceId, state:'active', initial_event_count:1, initial_max_server_sequence:1}],
    }))
    const history = vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async () => JSON.stringify({
      protocol_version:3, encrypted_sync_version:3, next_cursor:high, has_more:false,
      items:rows.map(({event, object}) => ({event, object:{...object,
        nonce:encodeBase64Url(object.nonce), ciphertext:encodeBase64Url(object.ciphertext)}})),
    }))
    function commit({event, object}: V3MetadataPushItem) {
      rows.push({event:{...event, device_id:scope.deviceId, server_sequence:++high}, object:structuredClone(object)})
    }
    const edit = { kind:'note' as const, projectId:'project', stageId:null, create:true, cursor:1,
      eventId:crypto.randomUUID(), noteId:crypto.randomUUID(), title:'First', content:'', tags:[], pinned:false, checklist:[] }
    commit((await sealWebMaterial(scope, await read('recovery'), edit, amk)).item)
    const baseline = await read('recovery')
    const draft = { ...edit, create:false, cursor:baseline.cursor, eventId:crypto.randomUUID(),
      content:'New text', editedAt:'2026-12-17T17:02:00.000000Z' }
    const remote = (await sealWebMaterial(scope, baseline, {...draft, eventId:crypto.randomUUID(),
      content:'Earlier text', editedAt:'2026-12-17T17:01:00.000000Z'}, amk)).item
    if (mode === 'changed before save') commit(remote)
    const gate = vi.spyOn(encryptedSyncV3Api, 'materialCapabilities').mockResolvedValue({
      stage:true, note:true, document:true, map:true,
    })
    const compression = vi.spyOn(encryptedSyncV3Api, 'compressionReaderCapabilities').mockResolvedValue(undefined)
    const delta = vi.spyOn(encryptedSyncV3Api, 'documentDeltaReader').mockResolvedValue(undefined)
    const writer = vi.spyOn(encryptedSyncV3Api, 'materialWriter').mockResolvedValue({ compression_id1: true, document_delta_v1: false })
    const upload = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, __, items, pin) => {
      if (mode === 'changed during upload' && high === baseline.cursor) {
        commit(remote)
        throw new ApiError(409, 'workspace_snapshot_changed', '')
      }
      expect(pin.cursor).toBe(high)
      commit(items[0]!)
      return { protocol_version:3, encrypted_sync_version:3, results:[], current_cursor:high }
    })
    vi.clearAllMocks()
    const result = await session.saveWebMaterial(draft, signal, [], baseline)
    // Both clients inserted into an empty note. The combined frame now
    // reaches the compression threshold and needs one admission check.
    expect(result.materials!.notes[0]?.content).toBe(mode === 'ordinary' ? 'New text' : 'Earlier textNew text')
    expect(writer).toHaveBeenCalledTimes(mode === 'ordinary' ? 0 : 1)
    // A competing edit already visible at preflight is handled entirely in
    // memory. Only a rejected upload requires a second attempt.
    const attempts = mode === 'changed during upload' ? 2 : 1
    const reads = attempts + 1
    expect(upload).toHaveBeenCalledTimes(attempts)
    expect(gate).toHaveBeenCalledTimes(attempts)
    expect(compression).toHaveBeenCalledOnce()
    expect(delta).toHaveBeenCalledOnce()
    expect(history).toHaveBeenCalledTimes(reads)
    expect(registry).toHaveBeenCalledTimes(2 * reads)
    expect(encryptedSyncV2Api.capabilities).toHaveBeenCalledTimes(2 * reads)
    expect(encryptedSyncV3Api.pull).not.toHaveBeenCalled()
  },
)
