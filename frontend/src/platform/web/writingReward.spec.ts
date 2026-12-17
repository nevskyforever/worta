// @vitest-environment node
import { expect, it } from 'vitest'
import facts from '@/cloud/__fixtures__/progressCodecV1.json'
import projects from '@/cloud/__fixtures__/projectMetadataV2.json'
import type { AccountGameBase } from '@/cloud/gameCodec'
import { streakReward, transitionGame, writingCoefficients, writingReward } from '@/cloud/gameProjectTransition'
import type { ProgressEvent } from '@/cloud/progressCodec'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { createGameProfile, inventoryTrade, shopCatalog, type OnlineGame } from './onlineGame'
import { planWriting } from './writingReward'

it('adds distinct new bottles once without rounding the saved coefficients or reapplying old bonuses', () => {
  const genesis = createGameProfile(crypto.randomUUID(), crypto.randomUUID())
  const state = transitionGame(genesis) as AccountGameBase
  state.coin_coefficient = '1.234567'
  state.experience_coefficient = '1.995001'
  state.inventory = [
    { category: 'Парфюм', item_id: 'First Cherry', count: 1 },
    { category: 'Парфюм', item_id: 'Ласточкина полночь', count: 5 },
    { category: 'Парфюм', item_id: 'Перо из дыма', count: 1 },
    { category: 'Предметы', item_id: 'Крылья цедры', count: 1 },
    { category: 'Парфюм', item_id: 'Крылья цедры', count: 0 },
  ]
  expect(writingCoefficients(state)).toEqual({ coin_coefficient: '1.234567', experience_coefficient: '2.015001' })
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
  const names = ['Ласточкина полночь', 'Крылья цедры']
  for (const name of names) trade(name, 'buy')
  expect(game.state.coins).toBe('4150.000000')
  expect(streakReward(game.state, 2)).toEqual(streakReward(state, 2))
  const plan = await planWriting({
    game, projectId: project_id, kind: 'metadata_only', cursor: 1,
    metadata: (projects[0]!.event as ProjectMetadataEvent).metadata!,
    ready: false, writerAuthorized: false, declarationAllowed: false,
  }, progress)
  const source = plan!.actions.at(-1)!
  const credit = plan!.credits[0]!
  expect(source.action).toMatchObject({
    kind: 'writing', coin_coefficient: '1.010000', experience_coefficient: '1.010000',
    reward: { coins: '2.100000', experience: '101.000000' },
  })
  const forged = structuredClone(source)
  const payment = structuredClone(credit)
  if (forged.action.kind !== 'writing' || payment.action.kind !== 'reward') throw Error('fixture')
  // Both records agree on the inflated reward. Only checking the parent inventory catches it.
  forged.action.experience_coefficient = '1.020000'
  forged.action.reward = writingReward(forged.action)
  payment.action.reward = forged.action.reward
  expect(() => transitionGame(payment, game.state, forged)).toThrow('game_invalid_rule')

  game = { head: credit.header, state: plan!.state }
  for (const name of names) trade(name, 'sell')
  expect(game.state).toMatchObject({
    inventory: [], coins: '7527.100000', experience: '101.000000',
    coin_coefficient: '1.000000', experience_coefficient: '1.000000',
  })
  expect(writingCoefficients(game.state)).toEqual(writingCoefficients(state))
  expect(() => transitionGame(credit, game.state, source)).toThrow('game_invalid_rule')
})
