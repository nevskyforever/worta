// @vitest-environment node
import { expect, it } from 'vitest'
import facts from '@/cloud/__fixtures__/progressCodecV1.json'
import projects from '@/cloud/__fixtures__/projectMetadataV2.json'
import type { AccountGameBase, ProjectGameEvent } from '@/cloud/gameCodec'
import gameEvents from '@/cloud/__fixtures__/gameCodecV1.json'
import { creditRewards } from './streakEffects'
import { streakReward, transitionGame, writingCoefficients, writingReward } from '@/cloud/gameProjectTransition'
import type { ProgressEvent } from '@/cloud/progressCodec'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { createGameProfile, inventoryTrade, shopCatalog, type OnlineGame } from './onlineGame'
import { OnlineProgress } from './onlineProgress'
import { planWriting } from './writingReward'

it.each([
  { name: 'waits for the cumulative target after yesterday fell short', rows: [[1, 50, 50, 0], [2, 150, 100, 0], [2, 200, 50, 1]] },
  { name: 'starts a new plan after writing with tracking off', rows: [[1, 50, 50, 0], [2, 100, 50, 0, false], [3, 200, 100, 1]] },
] as const)('$name on write and replay', async ({ rows }) => {
  const first = structuredClone(facts.examples[0]!.event) as ProgressEvent
  first.base_total = '0.000000'
  first.entries = []
  first.migration = { entry_count: 0, final_total: '0.000000' }
  const h = first.header
  const meta = structuredClone(projects[0]!.event) as ProjectMetadataEvent
  Object.assign(meta.header, { account_id: h.account_id, project_id: h.project_id, bootstrap_id: h.bootstrap_id,
    event_id: h.metadata_event_id })
  Object.assign(meta.metadata!, { unit: 'symbols', status: 'активен', infinite: false, goal: 1000,
    deadline: null, personal_goal: 100, streak_enabled: true })
  const genesis = createGameProfile(h.account_id, h.device_id)
  let game: OnlineGame = { head: genesis.header, state: transitionGame(genesis) as AccountGameBase }
  const view = new OnlineProgress()
  let sequence = 0
  const append = (value: Parameters<OnlineProgress['append']>[0]) => view.append(value, {
    ...value.header, operation: 'event', deleted_at: null, server_sequence: ++sequence,
    entity_type: 'action' in value ? 'project_game' : 'progress',
  }, meta)
  await append(first)
  for (const [day, total, delta, length, enabled = true] of rows) {
    if (meta.metadata!.streak_enabled !== enabled) {
      meta.metadata!.streak_enabled = enabled
      meta.header.event_id = crypto.randomUUID()
    }
    const snapshot = view.view(h.project_id)
    const parent = snapshot.progressHeads[0]!.header
    const date = '2026-10-0' + day
    const at = date + 'T12:00:00.000000Z'
    const progress: ProgressEvent = { ...first, base_total: null, migration: null, selected_event_id: parent.event_id,
      header: { ...h, metadata_event_id: meta.header.event_id, event_id: crypto.randomUUID(), revision: parent.revision + 1, generation: parent.revision + 1,
        operation: 'append', parents: [parent.event_id], updated_at: at },
      entries: [{ entry_id: crypto.randomUUID(), unit: 'symbols', writing_day: date, occurred_at: at, writing_time: null,
        new_total: total.toFixed(6), delta: delta.toFixed(6) }] }
    const plan = (await planWriting({ ...snapshot, game, projectId: h.project_id, kind: 'metadata_only',
      metadata: meta.metadata!, cursor: sequence, ready: false, writerAuthorized: false, declarationAllowed: false }, progress))!
    await append(progress)
    for (const action of plan.actions) await append(action)
    expect(plan.state.global_streak.history).toHaveLength(length)
    const owner = view.view(h.project_id).games[0]!
    expect((owner.rewardSeries ?? owner).displayStreak?.history).toHaveLength(length)
    for (const credit of plan.credits) {
      const source = plan.actions.at(-1)!
      const next = { head: credit.header, state: transitionGame(credit, game.state, source) as AccountGameBase }
      view.applyAccount(credit, game, next, ++sequence, source)
      game = next
    }
    expect(game.state).toEqual(plan.state)
  }
})

it('adds distinct new bottles once without rounding the saved coefficients or reapplying old bonuses', () => {
  const genesis = createGameProfile(crypto.randomUUID(), crypto.randomUUID())
  const state = transitionGame(genesis) as AccountGameBase
  state.coin_coefficient = '1.234567'
  state.experience_coefficient = '1.995001'
  state.inventory = [
    { category: 'Парфюм', item_id: 'First Cherry', count: 1 },
    { category: 'Парфюм', item_id: 'Lavender Margins', count: 5 },
    { category: 'Парфюм', item_id: 'Velvet Backstage', count: 1 },
    { category: 'Предметы', item_id: 'Paper Dove', count: 1 },
    { category: 'Парфюм', item_id: 'Paper Dove', count: 0 },
  ]
  expect(writingCoefficients(state)).toEqual({ coin_coefficient: '1.234567', experience_coefficient: '2.395001' })
})

it('derives writing bonuses from the confirmed inventory, matching the Desktop buy/write/sell sequence', async () => {
  const progress = facts.examples.find(row => row.name === 'append-stage')!.event as ProgressEvent
  const { account_id, device_id, project_id } = progress.header
  const genesis = createGameProfile(account_id, device_id)
  const state = transitionGame(genesis) as AccountGameBase
  Object.assign(state, { level: 3, coins: '10000.000000' })
  let game: OnlineGame = { head: genesis.header, state }
  const trade = (name: string, operation: 'buy' | 'sell') => {
    const index = shopCatalog.findIndex(item => item[1] === name)
    const event = inventoryTrade(game, device_id, index, operation)
    game = { head: event.header, state: transitionGame(event, game.state) as AccountGameBase }
  }
  const names = ['Lavender Margins', 'Paper Dove']
  for (const name of names) trade(name, 'buy')
  expect(game.state.coins).toBe('5450.000000')
  expect(streakReward(game.state, 2)).toEqual(streakReward(state, 2))
  const plan = await planWriting({
    game, projectId: project_id, kind: 'metadata_only', cursor: 1,
    metadata: (projects[0]!.event as ProjectMetadataEvent).metadata!,
    ready: false, writerAuthorized: false, declarationAllowed: false,
  }, progress)
  const source = plan!.actions.at(-1)!
  const credit = plan!.credits[0]!
  expect(source.action).toMatchObject({
    kind: 'writing', coin_coefficient: '1.100000', experience_coefficient: '1.100000',
    reward: { coins: '2.200000', experience: '110.000000' },
  })
  const forged = structuredClone(source)
  const payment = structuredClone(credit)
  if (forged.action.kind !== 'writing' || payment.action.kind !== 'reward') throw Error('fixture')
  // Both records agree on the inflated reward. Only checking the parent inventory catches it.
  forged.action.experience_coefficient = '1.200000'
  forged.action.reward = writingReward(forged.action)
  payment.action.reward = forged.action.reward
  expect(() => transitionGame(payment, game.state, forged)).toThrow('game_invalid_rule')

  game = { head: credit.header, state: plan!.state }
  for (const name of names) trade(name, 'sell')
  expect(game.state).toMatchObject({
    inventory: [], coins: '8077.200000', experience: '110.000000',
    coin_coefficient: '1.000000', experience_coefficient: '1.000000',
  })
  expect(writingCoefficients(game.state)).toEqual(writingCoefficients(state))
  expect(() => transitionGame(credit, game.state, source)).toThrow('game_invalid_rule')
})

it('uses the encrypted writer offset for legacy buffs, UTC for timed items and ties-to-even stage units', () => {
  const genesis = createGameProfile(crypto.randomUUID(), crypto.randomUUID())
  const account = transitionGame(genesis) as AccountGameBase
  account.legacy = {
    coefficients: ['1.000000','1.000000','0.000000'], completed: {}, receipts: {}, savings: null,
    buffs: [['🧪⚡️ Супербустер прибыли', '2026-10-06T15:00:00.001123', '2026-10-06T16:00:00.001456', '10.000000', 60, '']],
  }
  account.item_effects = { draws: [], potions: [['Часовое зелье познания', '2026-10-06T12:00:00Z']] }
  account.cabinet = { journeys: [], relics: ['first_binding'] }
  const stage = structuredClone(gameEvents.examples.find(row => row.name === 'stage-completion')!.event) as ProjectGameEvent
  if (stage.action.kind !== 'completion') throw Error('fixture')
  stage.action.total_symbols = '2000.000000'
  stage.header.updated_at = '2026-10-06T12:00:00.001000Z'
  const original = structuredClone(account)
  // 2.5 rounds to 2, the binding applies to ordinary rewards only.
  expect(creditRewards(account, stage, 2, 180)).toEqual({
    ordinary: { coins: '577.500000', experience: '10500.000000' },
    streak: { coins: '550.000000', experience: '20000.000000' },
    total: { coins: '1127.500000', experience: '30500.000000' },
  })
  expect(creditRewards(account, stage, 2, -180).total).toEqual({ coins: '102.500000', experience: '30500.000000' })
  stage.header.updated_at = '2026-10-06T13:00:00.001000Z'
  expect(creditRewards(account, stage, 2, 180).total).toEqual({ coins: '102.500000', experience: '15250.000000' })
  expect(account).toEqual(original)
})
