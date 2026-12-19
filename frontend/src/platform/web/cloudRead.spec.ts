// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { frameContentNote, type ContentNoteEvent } from '@/cloud/contentNoteCodec'
import { encryptObjectBytes } from '@/crypto'
import { encodeNoteSyncResolutionV2 } from '@/cloud/noteSyncResolutionV2Codec'
import { encodeNoteSyncPlaintext } from '@/cloud/noteSyncCodec'
import { BrowserCloudAccountSession } from './cloudAccountSession'
import { sealWebMaterial } from './materialAuthor'
import { sealWebStage } from './webStructure'
import { sealStructuralEvent } from '@/cloud/stageCodec'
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
import type { AccountGameEvent } from '@/cloud/gameCodec'
import { planWriting, sealAction, sealCredit } from './writingReward'
import { sealWorkspaceProgress, workspaceProgress } from './workspaceProgress'
import { createGameProfile, inventoryTrade } from './onlineGame'
import { nextAutoFreeze } from './autoFreezeWriter'
import { gameActionId } from '@/cloud/gameProjectTransition'
import { readBrowserCatalog, readBrowserCloudProject, readDesktopNotificationFeed, type HistoryHints } from './cloudRead'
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

it('replays an earned day and a paid day against their exact owner without crediting a second reward', async () => {
  webHistory()
  const {account_id, device_id} = base.header
  const genesis = createGameProfile(account_id, device_id)
  if (genesis.action.kind !== 'genesis') throw Error('fixture')
  genesis.action.base.inventory = [{category: 'Предметы', item_id: 'Заморозка', count: 2}]
  async function push(value: AccountGameEvent) {
    const {event, object} = await sealCredit(amk, value)
    rows.push({event: {...event, device_id, server_sequence: ++high}, object})
  }
  await push(genesis)
  const initial = await read('recovery')
  async function write(current: typeof initial, total: number, day: string) {
    const progress = workspaceProgress(current, device_id, null, {total}, crypto.randomUUID())
    progress.entries[0]!.writing_day = day
    const batch = (await planWriting(current, progress))!
    for (const value of [...batch.facts, ...batch.actions]) {
      const {event, object} = await ('action' in value ? sealAction(amk, value) : sealWorkspaceProgress(amk, value))
      rows.push({event: {...event, device_id, server_sequence: ++high}, object})
    }
    for (const credit of batch.credits) await push(credit)
    return read('recovery')
  }
  const writing = await write(initial, 200, '2026-10-05')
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
  it('rejects a malformed combined recovery registry before fetching history', async () => {
    vi.mocked(cloudProjectsApi.listBootstraps).mockRestore()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      registry: { current_cursor: 0, projects: [{}] },
      mode: { supported_transport_version: 2, writer_transport_version: 3, cutover_epoch: 2 },
    })))
    try {
      await expect(read('recovery')).rejects.toMatchObject({ code: 'invalid_server_registry' })
      expect(fetch).toHaveBeenCalledOnce()
      expect(encryptedSyncV2Api.capabilities).not.toHaveBeenCalled()
    } finally { fetch.mockRestore() }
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

it('preloads only encrypted catalog pages and reauthenticates them between two live checks without Cache Storage', async () => {
  const registry = { current_cursor: 1, projects: [{ project_id: 'project', bootstrap_id: base.header.bootstrap_id,
    origin_device_id: base.header.device_id, state: 'active' as const, initial_event_count: 1, initial_max_server_sequence: 1 }] }
  const state = vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue(registry)
  const history = vi.spyOn(encryptedSyncV3Api, 'recoveryRaw').mockImplementation(async () => JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, next_cursor: 1, has_more: false,
    items: rows.map(({event, object}) => ({event, object: {...object,
      nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext)}})),
  }))
  const hints: HistoryHints = {}
  const input = {
    auth, hints, deviceId: base.header.device_id, signal: new AbortController().signal, current: () => active,
    lease: { localAccountId: 'local', canonicalUserId: base.header.account_id, authEpoch: auth.requireContext().authEpoch,
      keyEpoch: 1, keyContextId: 'key', isCurrent: () => active,
      use: async <T>(fn: (value: AccountMasterKey) => Promise<T>) => fn(amk) },
  }
  const open = (cacheTransport = true) => readBrowserCloudProject({ ...input, projectId: 'project', delivery: 'recovery', cacheTransport })
  const catalog = () => readBrowserCatalog({ ...input, projectIds: ['project'] })
  vi.stubGlobal('caches', undefined)
  try {
    const tile = (await catalog()).get('project')!
    if ('metadata' in tile) tile.metadata.name = 'Changed by UI'
    expect(hints.last!.pages.get(0)).not.toContain(base.metadata!.name)
    expect(await open()).toMatchObject({ metadata: base.metadata, ready: false, writerAuthorized: false })
    expect(history).toHaveBeenCalledOnce()
    expect(state).toHaveBeenCalledTimes(4)
    await open(false)
    expect(history).toHaveBeenCalledTimes(2)
    expect(history.mock.calls.at(-1)![6]?.wires).toHaveLength(1)
    input.lease.keyEpoch++
    await open()
    expect(history).toHaveBeenCalledTimes(3)
    expect(history.mock.calls.at(-1)![6]).toBeUndefined()
    const changed = { ...registry, projects: [{ ...registry.projects[0]!, bootstrap_id: crypto.randomUUID() }] }
    state.mockResolvedValueOnce(registry).mockResolvedValueOnce(changed)
    await expect(open()).rejects.toMatchObject({ code: 'server_changed' })
    expect(hints.last).toBeUndefined()
    await catalog()
    state.mockResolvedValueOnce(changed)
    await expect(open()).rejects.toMatchObject({ code: 'descriptor_mismatch' })
    expect(history).toHaveBeenCalledTimes(5)
    await catalog()
    const page = JSON.parse(hints.last!.pages.get(0)!)
    rows[0]!.object.ciphertext[0]! ^= 1
    page.items[0].object.ciphertext = encodeBase64Url(rows[0]!.object.ciphertext)
    hints.last!.pages.set(0, JSON.stringify(page))
    await expect(open()).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
    expect(hints.last).toBeUndefined()
    rows[0]!.object.ciphertext[0]! ^= 1
    await catalog()
    state.mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    await expect(open()).rejects.toMatchObject({ code: 'connection_failed' })
    expect(hints.last).toBeUndefined()
  } finally { vi.unstubAllGlobals() }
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
  const hints: HistoryHints = {}
  const catalog = (cacheTransport = true, keyEpoch = 1) => readBrowserCatalog({ auth, cacheTransport, hints, deviceId: base.header.device_id, projectIds: ['missing','project','second'],
    signal: new AbortController().signal, current: () => active, lease: {
      localAccountId: 'local', canonicalUserId: base.header.account_id, authEpoch: auth.requireContext().authEpoch,
      keyEpoch, keyContextId: 'key', isCurrent: () => active, use: async fn => fn(amk) } })
  const cache = new Map<string, Response>()
  vi.stubGlobal('location', { origin: 'https://example.test' })
  vi.stubGlobal('caches', { open: async () => ({
    match: async (url: string) => cache.get(url)?.clone(), keys: async () => [...cache.keys()],
    put: async (url: string, value: Response) => cache.set(url, value),
  }), delete: async () => cache.clear() })
  try {
    const results = await catalog()
    expect(history).toHaveBeenCalledOnce()
    expect(cloudProjectsApi.listBootstraps).toHaveBeenCalledTimes(2)
    expect(results.get('missing')).toMatchObject({code: 'project_not_authorized'})
    expect(results.get('project')).toMatchObject({metadata:base.metadata, updatedAt: base.header.updated_at})
    expect(results.get('second')).toMatchObject({metadata:other.metadata, updatedAt: other.header.updated_at})
    expect(await catalog()).toEqual(results)
    expect(history).toHaveBeenCalledOnce()
    expect(await catalog(false)).toEqual(results)
    expect(history).toHaveBeenCalledTimes(2)
    expect(history.mock.calls[1]![2]).toBe(2)
    const retained = history.mock.calls[1]![6]!
    expect(retained.canonicalUserId).toBe(base.header.account_id)
    expect(retained.wires).toHaveLength(2)
    expect(retained.wires[1]).not.toContain('Second')
    expect(cloudProjectsApi.listBootstraps).toHaveBeenCalledTimes(6)
    rows[1]!.object.ciphertext[0]! ^= 1
    await expect(catalog(false)).rejects.toMatchObject({code: 'invalid_encrypted_history'})
    expect(history).toHaveBeenCalledTimes(3)
    expect(hints.last).toBeUndefined()
  } finally { vi.unstubAllGlobals() }
  await expect(catalog()).rejects.toMatchObject({code: 'invalid_encrypted_history'})
  rows[1]!.object.ciphertext[0]! ^= 1
  await catalog(false)
  expect(history.mock.calls.at(-1)![6]).toBeUndefined()
  await catalog(false, 2)
  expect(history.mock.calls.at(-1)![6]).toBeUndefined()
  const loadPage = history.getMockImplementation()!
  history.mockImplementationOnce(async (...args) => {
    const page = await loadPage(...args)
    active = false
    return page
  })
  await expect(catalog(false)).rejects.toMatchObject({code: 'session_closed'})
})

it('keeps individual denials without fetching history when refreshing an entirely blocked catalog', async () => {
  vi.mocked(cloudProjectsApi.listBootstraps).mockResolvedValue({ current_cursor: 0, projects: [{
    project_id: 'project', bootstrap_id: base.header.bootstrap_id, origin_device_id: base.header.device_id,
    state: 'initializing', initial_event_count: null, initial_max_server_sequence: null,
  }] })
  const history = vi.spyOn(encryptedSyncV3Api, 'recoveryRaw')
  const result = await readBrowserCatalog({ auth, cacheTransport: false, deviceId: base.header.device_id,
    projectIds: ['project', 'missing'], signal: new AbortController().signal, current: () => active, lease: {
      localAccountId: 'local', canonicalUserId: base.header.account_id, authEpoch: auth.requireContext().authEpoch,
      keyEpoch: 1, keyContextId: 'key', isCurrent: () => active, use: async fn => fn(amk) } })
  expect(result.get('project')).toMatchObject({code: 'project_bootstrap_not_active'})
  expect(result.get('missing')).toMatchObject({code: 'project_not_authorized'})
  expect(history).not.toHaveBeenCalled()
})

it.each(['framed', 'mixed'])('verifies %s Desktop note edits and their resolution without choosing a branch for notifications', async mode => {
  const h = base.header
  const note = { id: 'n', project_id: h.project_id, stage_id: null, source_type: 'project' as const, source_map_id: null,
    source_node_id: null, title: '', content: '', content_format: 'html' as const, color: '', tags: [], pinned: false,
    archived: false, metadata: {}, checklist: [], sort_order: 0, created_at: h.updated_at, updated_at: h.updated_at }
  const header = { project_id: h.project_id, entity_id: note.id, entity_type: 'note' as const, updated_at: h.updated_at }
  async function add(event: ContentNoteEvent['event']) {
    const legacy = mode === 'mixed' && event.header.event_id !== parents[0]
    const frame = legacy
      ? event.version === 1 ? encodeNoteSyncPlaintext(event) : encodeNoteSyncResolutionV2(event)
      : frameContentNote({ version: 1, account_id: h.account_id, device_id: h.device_id,
      dependencies: { bootstrap_id: h.bootstrap_id, metadata_event_id: h.event_id, stage_event_ids: [] }, event })
    const object = await encryptObjectBytes(amk, { userId: h.account_id, projectId: h.project_id, entityId: note.id, entityType: 'note' }, frame)
    rows.push({ event: { ...header, event_id: event.header.event_id, revision: event.header.revision,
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
  await expect(feed()).resolves.toStrictEqual({ notifications: [] })
  vi.mocked(cloudProjectsApi.listBootstraps).mockImplementation(async () => ({current_cursor: high, projects: [{
    project_id: h.project_id, bootstrap_id: h.bootstrap_id, origin_device_id: h.device_id,
    state: 'active', initial_event_count: 1, initial_max_server_sequence: 1,
  }]}))
  await expect(read('recovery')).rejects.toMatchObject({ code: 'invalid_encrypted_history' })
  const rename = structuredClone(base)
  rename.header = { ...h, event_id: crypto.randomUUID(), revision: 2, generation: 2, operation: 'update', parent_event_ids: [h.event_id] }
  rename.metadata!.name = 'Renamed'
  rows.push(await item(rename, ++high))
  const decision: ContentNoteEvent['event'] = { version: 2, mutation: 'resolution', header: { ...header, operation: 'resolution', revision: 3,
    event_id: crypto.randomUUID(), parent_event_id: parents[0]!, additional_parent_event_ids: parents.slice(1) },
    resolution: { strategy: 'choose_version', conflict_group_id: crypto.randomUUID(), conflict_generation: 1,
      resolved_event_ids: parents, selected_event_id: parents[0]! },
    result: { operation: 'upsert', note: { ...note, content: parents[0]! } } }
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
    expect(result.materials!.notes[0]?.content).toBe('New text')
    // A competing edit already visible at preflight is handled entirely in
    // memory. Only a rejected upload requires a second attempt.
    const attempts = mode === 'changed during upload' ? 2 : 1
    const reads = attempts + 1
    expect(upload).toHaveBeenCalledTimes(attempts)
    expect(gate).toHaveBeenCalledTimes(attempts)
    expect(history).toHaveBeenCalledTimes(reads)
    expect(registry).toHaveBeenCalledTimes(2 * reads)
    expect(encryptedSyncV2Api.capabilities).toHaveBeenCalledTimes(2 * reads)
    expect(encryptedSyncV3Api.pull).not.toHaveBeenCalled()
  },
)
