import type { AccountDescriptor } from '@/api/encryptedSyncV3'
import type { AccountGameEvent, AccountGameBase, ProjectGameEvent } from '@/cloud/gameCodec'
import { transitionGame } from '@/cloud/gameProjectTransition'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'

export interface OnlineGame {
  head: AccountGameEvent['header']
  state: AccountGameBase
}

// Fixed-price Desktop catalog entries without inflation or quantity caps.
export const potions = [
  ['Микро зелье здоровья', 29.0, 1],
  ['Малое зелье здоровья', 58.0, 1],
  ['Среднее зелье здоровья', 145.0, 1],
  ['Большое зелье здоровья', 290.0, 1],
  ['Зелье воскрешения', 580.0, 3],
  ['Зелье вдохновения', 217.5, 2],
  ['Большое зелье вдохновения', 507.5, 5],
  ['Часовое зелье познания', 290.0, 2],
  ['Суточное зелье познания', 3480.0, 4],
  ['Недельное зелье познания', 15660.0, 6],
  ['Часовое зелье доходности', 3185.7, 2],
  ['Суточное зелье доходности', 4411.0, 4],
  ['Недельное зелье доходности', 29759.1, 6],
  ['Часовое зелье просвещения', 2900.0, 8],
  ['Суточное зелье просвещения', 34800.0, 10],
  ['Недельное зелье просвещения', 156600.0, 12],
  ['Часовое зелье супердоходности', 63713.2, 15],
  ['Суточное зелье супердоходности', 88218.3, 18],
  ['Недельное зелье супердоходности', 595180.3, 21],
] as const

export const salePrice = (price: number) => Math.round(price * 0.75 * 10) / 10

export function applyOnlineGame(previous: OnlineGame | undefined, event: AccountGameEvent,
  descriptor: AccountDescriptor, user: string, source?: ProjectGameEvent): OnlineGame {
  const h = event.header
  if (descriptor.canonical_user_id !== user || h.account_id !== user || descriptor.entity_type !== 'account_game'
    || descriptor.operation !== 'upsert' || descriptor.deleted_at !== null || h.scope !== 'account'
    || h.entity_id !== descriptor.entity_id || h.event_id !== descriptor.event_id || h.device_id !== descriptor.device_id
    || h.updated_at !== canonicalizeSyncTimestamp(descriptor.updated_at) || h.revision !== descriptor.revision
    || h.revision !== (previous?.head.revision ?? 0) + 1 || h.parents[0] !== previous?.head.event_id
    || (previous ? !['inventory', 'reward', 'global_streak', 'freeze'].includes(event.action.kind) : event.action.kind !== 'genesis')) throw new Error('unsupported_game_history')
  return { head: h, state: transitionGame(event, previous?.state, source) as AccountGameBase }
}

export function potionTrade(game: OnlineGame, device: string, index: number, operation: 'buy' | 'sell'): AccountGameEvent {
  const [item_id, cost, level] = potions[index]!
  if (operation === 'buy' && game.state.level < level) throw new Error('level_required')
  const price = operation === 'buy' ? cost : salePrice(cost)
  const category = 'Зелья'
  const before = game.state.inventory.find(i => i.category === category && i.item_id === item_id)?.count ?? 0
  const id = crypto.randomUUID()
  const event: AccountGameEvent = {
    version: 1,
    header: { ...game.head, event_id: id, entity_id: 'game:' + id, device_id: device, rule: 'native-game-v1',
      revision: game.head.revision + 1, parents: [game.head.event_id], updated_at: canonicalizeSyncTimestamp(new Date().toISOString()) },
    action: { kind: 'inventory', operation, category, item_id, count: 1, unit_price: price.toFixed(6),
      before_count: before, after_count: before + (operation === 'buy' ? 1 : -1),
      coins_delta: (operation === 'buy' ? -price : price).toFixed(6) },
  }
  transitionGame(event, game.state)
  return event
}
