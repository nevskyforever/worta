// @vitest-environment node
import { expect, it } from 'vitest'
import fixtures from '@/cloud/__fixtures__/gameCodecV1.json'
import { frameGameEvent, unframeGameEvent, type AccountGameEvent } from '@/cloud/gameCodec'
import { applyOnlineGame, potionTrade } from './onlineGame'

const genesis = fixtures.examples.find(item => item.name === 'account-genesis')!.event as AccountGameEvent
const descriptor = ({ header: h }: AccountGameEvent) => ({
  ...h, canonical_user_id: h.account_id, operation: 'upsert' as const, deleted_at: null, server_sequence: h.revision,
})
it('round trips a native account through buy and sell, rejects replay and foreign devices', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const buy = potionTrade(game, device_id, 0, 'buy')
  const opened = unframeGameEvent(frameGameEvent(buy), 'account') as AccountGameEvent
  const bought = applyOnlineGame(game, opened, descriptor(buy), account_id)
  expect(bought.state.coins).toBe('221.000000')
  expect(() => applyOnlineGame(bought, opened, descriptor(buy), account_id)).toThrow()
  expect(() => applyOnlineGame(game, opened, {...descriptor(buy), device_id: crypto.randomUUID()}, account_id)).toThrow()
  const sale = potionTrade(bought, device_id, 0, 'sell')
  const sold = applyOnlineGame(bought, sale, descriptor(sale), account_id)
  expect(sold.state.coins).toBe('242.800000')
  expect(sold.state.inventory).toEqual(game.state.inventory)
  expect(() => potionTrade(sold, device_id, 0, 'sell')).toThrow()
})
