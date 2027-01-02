// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import games from '@/cloud/__fixtures__/gameCodecV1.json'
import projects from '@/cloud/__fixtures__/projectMetadataV2.json'
import stages from '@/cloud/__fixtures__/stageCodecV1.json'
import { frameGameEvent, streakLossAfter, unframeGameEvent, type AccountGameEvent, type ProjectGameEvent } from '@/cloud/gameCodec'
import { gameActionId } from '@/cloud/gameProjectTransition'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import type { StructuralEvent } from '@/cloud/stageCodec'
import { asAccountMasterKey, type AccountMasterKey } from '@/crypto'
import { decryptAccountObject } from '@/crypto/accountObjectCrypto'
import type { BrowserCloudProjectRead, EmptyCatalogRead } from './cloudRead'
import { BrowserCloudAccountSession } from './cloudAccountSession'
import { needsAutoFreeze, nextAutoFreeze } from './autoFreezeWriter'
import { appendOnlineGame, type OnlineGame } from './onlineGame'
import { OnlineGameHistory } from './onlineGameHistory'
import { OnlineProgress } from './onlineProgress'

const fixture = (name: string) => structuredClone(games.examples.find(e => e.name === name)!.event)
const device = crypto.randomUUID()
const today = '2026-10-03'

async function setup(count = 1, ids: Array<string | null> = ['s']) {
  const genesis = fixture('account-genesis') as AccountGameEvent
  if (genesis.action.kind !== 'genesis') throw Error('fixture')
  genesis.action.base.inventory = count ? [{ category: 'Предметы', item_id: 'Заморозка', count }] : []
  const graph = new OnlineGameHistory<OnlineGame>()
  const activity = new OnlineProgress()
  const append = (e: AccountGameEvent) => appendOnlineGame(graph, e, { ...e.header, canonical_user_id: e.header.account_id,
    operation: 'upsert', deleted_at: null, server_sequence: e.header.revision }, e.header.account_id, undefined, activity).value
  const game = append(genesis)
  const meta = structuredClone(projects[0]!.event) as ProjectMetadataEvent
  const metadata = meta.metadata!
  const structure = { stages: [] as StructuralEvent[], order: null }
  for (const id of ids) {
    const e = fixture(id ? 'stage-genesis' : 'project-genesis') as ProjectGameEvent
    const h = e.header
    Object.assign(meta.header, { account_id: h.account_id, bootstrap_id: h.bootstrap_id,
      project_id: h.project_id, event_id: h.metadata_event_id })
    if (id) {
      const stage = structuredClone(stages.event) as StructuralEvent
      Object.assign(stage.header, { entity_id: id, event_id: crypto.randomUUID() })
      Object.assign(stage.stage!, metadata)
      structure.stages.push(stage)
      h.stage_id = id
      h.event_id = crypto.randomUUID()
      h.entity_id = 'game:stage:' + id + ':' + h.event_id
      h.stage_event_ids = [stage.header.event_id]
    }
    await activity.prepare(e, { ...h, entity_type: 'project_game', operation: 'event', deleted_at: null,
      server_sequence: 2 + structure.stages.length }, meta, structure)()
  }
  metadata.stages_enabled = structure.stages.length > 0
  if (!ids.includes(null)) metadata.personal_goal = 0
  function read(game: OnlineGame) {
    const owners = activity.projectViews(game).get('p')!
    const project = { ...owners, projectId: 'p', metadata, structure }
    const current = { game, autoFreezeProjects: [project], kind: 'metadata_only', projectId: 'elsewhere', metadata, cursor: 9,
      planHead: { header: meta.header, epoch: 2 },
      ready: false, writerAuthorized: false, declarationAllowed: false } satisfies BrowserCloudProjectRead
    return { current, project }
  }
  return { ...read(game), reload: (e: AccountGameEvent) => read(append(e)) }
}

it('freezes two stages of an unopened project in one debit and never repeats the day on replay', async () => {
  const { current, reload } = await setup(2, ['z', 'a', 'off'])
  current.autoFreezeProjects[0]!.structure.stages[2]!.stage!.auto_freeze = false
  expect(needsAutoFreeze(current, '2026-10-02')).toBe(false)
  const event = (await nextAutoFreeze(current, device, today))!
  expect(event).toMatchObject({ version: 22, action: { kind: 'auto_freeze', writing_day: '2026-10-02', project_id: 'p',
    before_count: 2, after_count: 1, targets: [{ stage_id: 'a' }, { stage_id: 'z' }] } })
  expect(event.header.event_id).toBe((await nextAutoFreeze(current, crypto.randomUUID(), today))!.header.event_id)
  expect(current.game.state.inventory[0]!.count).toBe(2)
  const after = reload(unframeGameEvent(frameGameEvent(event), 'account') as AccountGameEvent)
  expect(after.current.game.state.global_streak.history.at(-1)).toEqual({ day: '2026-10-02', frozen: true })
  expect(after.current.game.state.inventory[0]!.count).toBe(1)
  expect(after.project.games.map(g => g.displayStreak!.freezes)).toEqual([1, 1, 0])
  expect(await nextAutoFreeze(after.current, device, today)).toBeUndefined()
})

it('can freeze an activity streak without a plan, including an unlimited project', async () => {
  const { current, project, reload } = await setup(1, [null])
  Object.assign(project.metadata, { personal_goal: 0, goal: null, infinite: true })
  const preferences = { streak_mode: 'activity' as const }
  const event = (await nextAutoFreeze(current, device, today, true, preferences))!
  expect(event.action).toMatchObject({ kind: 'auto_freeze', targets: [{ stage_id: null }] })
  const after = reload(event)
  expect(after.project.games[0]!.displayStreak?.freezes).toBe(1)
  expect(after.current.game.state.global_streak.history.at(-1)).toEqual({ day: '2026-10-02', frozen: true })
  expect(needsAutoFreeze(after.current, today, true, preferences)).toBe(false)
})

it('reserves only the missed days before an activity-only owner stopped tracking', async () => {
  const { current, project } = await setup(1, [null])
  Object.assign(project.metadata, { personal_goal: 0, goal: null, infinite: true })
  const preferences = { streak_mode: 'goal' as const, streak_change_day: '2026-10-02', streak_previous_threshold: 1 }
  const event = await nextAutoFreeze(current, device, '2026-10-04', true, preferences)
  expect(event?.action).toMatchObject({kind: 'auto_freeze', writing_day: '2026-10-02', before_count: 1, after_count: 0})
})

it('respects parent precedence, opt-out and the entire gap before spending', async () => {
  const { current, project } = await setup(1, [null, 's'])
  expect(await nextAutoFreeze(current, device, '2026-10-04')).toBeUndefined()
  expect((await nextAutoFreeze(current, device, today))?.action).toMatchObject({ targets: [{ stage_id: null }] })
  project.metadata.auto_freeze = false
  expect(needsAutoFreeze(current, today)).toBe(false)
  project.metadata.streak_enabled = false
  expect((await nextAutoFreeze(current, device, today))?.action).toMatchObject({ targets: [{ stage_id: 's' }] })
  Object.assign(project.metadata, { streak_enabled: true, infinite: true })
  expect((await nextAutoFreeze(current, device, today))?.action).toMatchObject({ targets: [{ stage_id: 's' }] })
  project.games[1]!.resolutionPending = true
  expect(needsAutoFreeze(current, today)).toBe(false)
})

it('reserves the complete gap before funding a different project on a later day', async () => {
  const { current, project, reload } = await setup(2)
  const later = structuredClone(project)
  later.projectId = 'a'
  later.games[0]!.event.header.project_id = 'a'
  later.games[0]!.displayStreak!.history[0]!.day = '2026-10-02'
  current.autoFreezeProjects.push(later)
  const first = (await nextAutoFreeze(current, device, '2026-10-04'))!
  expect(first.action).toMatchObject({ project_id: 'p', writing_day: '2026-10-02' })
  const after = reload(first).current
  after.autoFreezeProjects.push(later)
  const second = (await nextAutoFreeze(after, device, '2026-10-04'))!
  expect(second.action).toMatchObject({ project_id: 'p', writing_day: '2026-10-03', after_count: 0 })
})

it('uses the original global-only identity for an empty catalog and rejects incomplete snapshots', async () => {
  const { current, reload } = await setup()
  const empty: EmptyCatalogRead = { game: current.game, projectId: null, catalog: { heads: new Map(), projects: {} },
    cursor: 3, catalogEpoch: 1, linearAccount: true }
  expect(needsAutoFreeze({ ...current, autoFreezeProjects: undefined }, today)).toBe(false)
  expect(needsAutoFreeze(empty, '2026-10-04')).toBe(false)
  const event = (await nextAutoFreeze(empty, device, today))!
  expect(event).toMatchObject({ version: 1, action: { kind: 'freeze', project_id: null, before_count: 1, after_count: 0 } })
  expect(event.header.event_id).toBe(await gameActionId(current.game.head.account_id, 'global_freeze',
    ['2026-10-02', current.game.state.global_streak, 1]))
  const after = reload(event).current.game.state
  expect(after.inventory).toEqual([])
  expect(after.global_streak.freezes).toBe(1)
})

async function setupAdvance() {
  const { current, project } = await setup(0)
  const stage = project.structure.stages[0]!.stage!
  stage.auto_freeze = false
  const fact = { entry_id: crypto.randomUUID(), writing_day: '2026-10-01', new_total: '200.000000',
    delta: '200.000000', unit: 'symbols' as const, occurred_at: null, writing_time: null }
  project.games[0]!.writes = [{ settings: { ...stage }, fact, previous: 0n }]
  project.progress.push({ project_id: 'p', stage_id: 's', event_id: crypto.randomUUID(),
    base_total: '0.000000', entries: [{ ...fact }] })
  return { current, project, stage }
}

it('credits an advance on the current day without a freeze and rejects stale or deleted balances', async () => {
  const { current, project, stage } = await setupAdvance()
  const next = () => nextAutoFreeze(current, device, '2026-10-02')
  const event = (await next())!
  expect(event).toMatchObject({ version: 22, action: { kind: 'planned_day', writing_day: '2026-10-02' } })
  expect(event.action).not.toHaveProperty('before_count')
  expect((await nextAutoFreeze(current, device, '2026-10-02', false))?.action.kind).toBe('planned_day')
  project.metadata.personal_goal = 100
  expect(await next()).toBeUndefined()
  project.metadata.personal_goal = 0
  stage.personal_goal = 101
  expect(await next()).toBeUndefined()
  stage.personal_goal = 100
  project.progress[0]!.entries[0]!.new_total = '199.000000'
  expect(await next()).toBeUndefined()
  project.progress[0]!.entries[0]!.new_total = '200.000000'
  current.game.state.global_streak.history[0]!.day = '2026-09-30'
  expect(await next()).toBeUndefined()
})

it('does not reopen a lost global streak by replaying a previously covered day', async () => {
  const { current } = await setupAdvance()
  const before = current.game.state.global_streak
  before.history[0]!.day = '2026-10-02'
  current.game.state.global_streak = streakLossAfter(before, '2026-10-04')!
  expect(current.game.state.global_streak.lost_day).toBe('2026-10-04')
  expect(needsAutoFreeze(current, '2026-10-04')).toBe(false)
  expect(await nextAutoFreeze(current, device, '2026-10-04')).toBeUndefined()
})

it.each(['2026-09-29', '2026-09-30', '2026-10-01'])('allows an earned bridge or a fresh planned day after a series ending %s', async last => {
  const { current } = await setupAdvance()
  const before = current.game.state.global_streak
  before.history[0]!.day = last
  current.game.state.global_streak = streakLossAfter(before, today)!
  expect((await nextAutoFreeze(current, device, today))?.action).toMatchObject({
    kind: 'planned_day', writing_day: '2026-10-02',
  })
})

it('skips a closed local gap without spending a freeze or blocking a sibling on the loss date', async () => {
  const { current, project } = await setup(2, ['old', 'recent'])
  current.game.state.global_streak = streakLossAfter(current.game.state.global_streak, today)!
  const recent = project.games.find(g => g.event.header.stage_id === 'recent')!
  recent.displayStreak!.history[0]!.day = '2026-10-02'
  expect((await nextAutoFreeze(current, device, '2026-10-04'))?.action).toMatchObject({
    kind: 'auto_freeze', writing_day: today, before_count: 2, after_count: 1, targets: [{ stage_id: 'recent' }],
  })
})

it.each(['ready', 'gate_closed', 'legacy', 'unresolved', 'empty'])('refreshes missed days from verified data (%s)', async mode => {
  const empty = mode === 'empty'
  const { current, reload } = await setup(empty ? 0 : 2)
  if (mode === 'unresolved') current.autoFreezeProjects[0]!.games[0]!.resolutionPending = true
  let snapshot: BrowserCloudProjectRead | EmptyCatalogRead = !empty ? current : {
    game: current.game, projectId: null, catalog: { heads: new Map(), projects: {} },
    cursor: current.cursor, catalogEpoch: 2, linearAccount: true,
  }
  const session = new BrowserCloudAccountSession()
  const signal = new AbortController().signal
  const key = asAccountMasterKey(new Uint8Array(32))
  const read = vi.fn(async () => snapshot)
  Object.assign(session, {
    unlockedSync: () => ({ signal, scope: { deviceId: device }, check: vi.fn(),
      request: (send: (token: string) => Promise<unknown>) => send('test'),
      lease: { use: (fn: (value: AccountMasterKey) => Promise<unknown>) => fn(key) } }),
    preferences: async () => ({ values: { game_mode: true, global_streak: true } }),
    readCloudProject: read,
    readEmptyCatalog: read,
    progressWriteReady: async () => false,
  })
  const gate = vi.spyOn(encryptedSyncV3Api, 'gameReaderGate').mockImplementation(async (_, version) => {
    if (version === 22 && mode === 'legacy') throw Error('web_game_parameters_invalid')
    const ok = version === undefined || mode !== 'gate_closed'
    return { ready: ok, missing_devices: ok ? 0 : 1 }
  })
  const push = vi.spyOn(encryptedSyncV3Api, 'tradeGame')
    .mockImplementation(async (_, writer, item, cursor, epoch, parent, _signal, version) => {
      expect([writer, cursor, epoch, parent, version]).toEqual([device, snapshot.cursor, 2, snapshot.game!.head.event_id,
        empty ? undefined : 22])
      const frame = await decryptAccountObject(key, { userId: item.event.canonical_user_id, scope: 'account',
        entityType: 'account_game', entityId: item.event.entity_id }, item.object)
      const event = unframeGameEvent(frame, 'account') as AccountGameEvent
      expect(event.action.kind).toBe(empty ? 'global_streak' : 'auto_freeze')
      const verified = reload(event).current
      snapshot = { ...(empty ? snapshot : verified), game: verified.game, cursor: cursor + 1 }
    })
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(2026, 9, 4, 12))
  try {
    const verified = await session.refreshGameDay(snapshot.projectId, snapshot.cursor, signal)
    if (empty || mode === 'unresolved') expect(gate).not.toHaveBeenCalledWith('test', 22)
    else expect(gate).toHaveBeenCalledWith('test', 22)
    const commits = empty ? 1 : mode === 'ready' ? 2 : 0
    expect(push).toHaveBeenCalledTimes(commits)
    expect(read).toHaveBeenCalledTimes(commits + 1)
    if (empty) {
      expect(verified.game?.state.global_streak).toMatchObject({ history: [], lost_day: '2026-10-03', lost_length: 1 })
      return
    }
    if (!commits) {
      expect(verified).toBe(current)
      expect(verified.game?.state.global_streak.lost_day).toBeNull()
      expect(verified.game?.state.inventory[0]!.count).toBe(2)
      return
    }
    expect(verified.cursor).toBe(current.cursor + 2)
    expect(verified.game?.state.inventory).toEqual([])
    expect(verified.game?.state.global_streak.history.slice(1)).toEqual([
      { day: '2026-10-02', frozen: true }, { day: '2026-10-03', frozen: true },
    ])
    expect(needsAutoFreeze(verified, '2026-10-04')).toBe(false)
  } finally {
    vi.useRealTimers()
    gate.mockRestore()
    push.mockRestore()
    await session.dispose()
  }
})


it('does not spend an item when only streaks are enabled', async () => {
  const { current } = await setup(2)
  expect(await nextAutoFreeze(current, device, today, false)).toBeUndefined()
})


it('never spends on a stage after its deadline even when the project remains active', async () => {
  const { current, project, reload } = await setup(2)
  project.structure.stages[0]!.stage!.deadline = '2026-10-02'
  const first = (await nextAutoFreeze(current, device, '2026-10-04'))!
  expect(first.action).toMatchObject({ kind: 'auto_freeze', writing_day: '2026-10-02' })
  const after = reload(first).current
  expect((await nextAutoFreeze(after, device, '2026-10-04'))?.action).toMatchObject({ kind: 'freeze', project_id: null })
})
