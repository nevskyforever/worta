import { expect, it } from 'vitest'
import golden from './__fixtures__/gameCodecV1.json'
import { applyAward } from './gameAwards'
import { changeGameAmount, formatGameMicros } from './gameBalance'
import { applyBank } from './gameBank'
import { validateAccountProjection, type AccountGameBase, type AccountGameEvent, type ProjectGameEvent } from './gameCodec'
import { transitionGame, writingCoefficients } from './gameProjectTransition'

const event = (name: string) => structuredClone(golden.examples.find(row => row.name === name)!.event)
const account = () => transitionGame(event('account-genesis') as AccountGameEvent) as AccountGameBase

it('permits signed coins on a projected account only, with the original fixed-point bounds', () => {
  const genesis = event('account-genesis') as AccountGameEvent
  if (genesis.action.kind !== 'genesis') throw Error('fixture')
  const state = genesis.action.base
  state.coins = formatGameMicros(-1n)
  state.health = '0.000000'
  expect(state.coins).toBe('-0.000001')
  expect(() => validateAccountProjection(state)).not.toThrow()
  expect(() => transitionGame(genesis)).toThrow()
  expect(() => changeGameAmount(state, 'coins', -1n)).toThrow('game_invalid_rule')
  expect(() => changeGameAmount(state, 'experience', -500_000_001n)).toThrow('game_invalid_rule')
  expect(() => formatGameMicros(-1_000_000_000_000_000_001n)).toThrow('game_invalid_rule')
  expect(() => validateAccountProjection({...state, health: '-0.000001'})).toThrow()
  changeGameAmount(state, 'coins', 1n)
  expect(state.coins).toBe('0.000000')
})

it('accounts for subsequent writing while the balance remains negative', () => {
  const state = {...account(), coins: '-10.525000', health: '0.000000'}
  const writing = event('progress-reward-source') as ProjectGameEvent
  const reward = event('linked-reward') as AccountGameEvent
  if (reward.action.kind !== 'reward') throw Error('fixture')
  reward.action.project_action_id = writing.header.event_id
  reward.action.reward_id = 'reward:' + writing.header.event_id
  const after = transitionGame(reward, state, writing) as AccountGameBase
  expect(after).toMatchObject({coins: '-0.500000', health: '0.000000', experience: '1000.000000'})
  expect(() => transitionGame(event('inventory-buy') as AccountGameEvent, after)).toThrow('game_invalid_rule')
})

it('counts two independently obtained perfumes, grants a single bonus and credits a partial sale', () => {
  const state = {...account(), coins: '-1125.325000', inventory: [{category: 'Парфюм', item_id: 'Lavender Margins', count: 2}]}
  const sell = event('inventory-buy') as AccountGameEvent
  sell.action = {
    kind: 'inventory', operation: 'sell', category: 'Парфюм', item_id: 'Lavender Margins', count: 1,
    before_count: 2, after_count: 1, unit_price: '1125.000000', coins_delta: '1125.000000',
  }
  const after = transitionGame(sell, state) as AccountGameBase
  expect(after.coins).toBe('-0.325000')
  expect(after.inventory[0]?.count).toBe(1)
  expect(writingCoefficients(state).experience_coefficient).toBe('1.100000')
  expect(writingCoefficients(after)).toEqual(writingCoefficients(state))
})

it('keeps negative remainders after an award sale and a withdrawal, and rejects new spending', () => {
  const state = account()
  state.coins = '-10.125000'
  state.awards = {
    items: [{id: 'tea', name: 'Чай', tenths: 40, inflation: false}],
    inventory: [{name: 'Чай', count: 1}],
  }
  const award = {kind: 'award' as const, id: 'tea', count: 1}
  applyAward(state, {...award, operation: 'sell'})
  expect(state.coins).toBe('-7.125000')
  expect(() => applyAward(state, {...award, operation: 'buy'})).toThrow('game_invalid_rule')
  state.bank = {credit: null, deposit: {opened: '2026-10-01T00:00:00Z', principal: 70, days: 1, withdraw: false}, history: []}
  const action = {kind: 'bank' as const, at: '2026-10-04T00:00:00Z', tenths: 0, days: 0, flag: false}
  applyBank(state, {...action, operation: 'withdraw'})
  expect(state.coins).toBe('-0.125000')
  expect(() => applyBank(state, {...action, operation: 'deposit', tenths: 10, days: 1})).toThrow('game_invalid_rule')
})
