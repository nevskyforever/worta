import { drawTotal, rollTicket, timedEffect } from '@/cloud/gameItemEffects'
import perfumes from '@/cloud/perfumes.json'
import { perfumePrices } from '@/cloud/perfumes'
import type { AccountDescriptor } from '@/api/encryptedSyncV3'
import type { AccountGameEvent, AccountGameBase, ProjectGameEvent } from '@/cloud/gameCodec'
import { streakLossAfter } from '@/cloud/gameCodec'
import { accountDelta, mergeGame, type AccountMerge } from '@/cloud/gameMerge'
import { gameActionId, transitionGame } from '@/cloud/gameProjectTransition'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import type { OnlineGameHistory } from './onlineGameHistory'
import type { OnlineProgress } from './onlineProgress'

export interface OnlineGame {
  head: AccountGameEvent['header']
  state: AccountGameBase
  // Display only. Never used as the input of an account transition.
  displayStreak?: AccountGameBase['global_streak']
  resolutionPending?: true
}

function requireResolved(game: OnlineGame) {
  if (game.resolutionPending) throw new Error('unsupported_game_history')
}

// Canonical item keys are part of the encrypted Desktop inventory.
export const shopCatalog = [
  ['Зелья', 'Микро зелье здоровья', 29.0, 1, 10000, false],
  ['Зелья', 'Малое зелье здоровья', 58.0, 1, 10000, false],
  ['Зелья', 'Среднее зелье здоровья', 145.0, 1, 10000, false],
  ['Зелья', 'Большое зелье здоровья', 290.0, 1, 10000, false],
  ['Зелья', 'Зелье воскрешения', 580.0, 3, 10000, false],
  ['Зелья', 'Зелье вдохновения', 217.5, 2, 10000, false],
  ['Зелья', 'Искра вдохновения', 101.5, 1, 10, false],
  ['Зелья', 'Большое зелье вдохновения', 507.5, 5, 10000, false],
  ['Зелья', 'Эликсир вдохновения', 942.5, 8, 3, false],
  ['Зелья', 'Часовое зелье познания', 290.0, 2, 10000, false],
  ['Зелья', 'Суточное зелье познания', 3480.0, 4, 10000, false],
  ['Зелья', 'Недельное зелье познания', 15660.0, 6, 10000, false],
  ['Зелья', 'Часовое зелье доходности', 3185.7, 2, 10000, false],
  ['Зелья', 'Суточное зелье доходности', 4411.0, 4, 10000, false],
  ['Зелья', 'Недельное зелье доходности', 29759.1, 6, 10000, false],
  ['Зелья', 'Часовое зелье просвещения', 2900.0, 8, 10000, false],
  ['Зелья', 'Суточное зелье просвещения', 34800.0, 10, 10000, false],
  ['Зелья', 'Недельное зелье просвещения', 156600.0, 12, 10000, false],
  ['Зелья', 'Часовое зелье супердоходности', 63713.2, 15, 10000, false],
  ['Зелья', 'Суточное зелье супердоходности', 88218.3, 18, 10000, false],
  ['Зелья', 'Недельное зелье супердоходности', 595180.3, 21, 10000, false],
  ['Предметы', 'Заморозка', 85074.3, 3, 2, false],
  ['Предметы', 'Чернильница потока', 435.0, 3, 10000, false],
  ['Предметы', 'Компас рукописи', 652.5, 4, 10000, false],
  ['Предметы', 'Учебник мастерства', 696.0, 4, 5, false],
  ['Предметы', 'Жетон новой цели', 261.0, 2, 3, false],
  ['Предметы', 'Нить ритуала', 522.0, 3, 3, false],
  ['Предметы', 'Медаль качества', 754.0, 5, 2, false],
  ['Предметы', 'Лотерейный билет', 29.0, 3, 10000, false],
  ['Предметы', 'Печатная машинка Хемингуэя', 14500.0, 5, 1, false],
  ['Предметы', 'Ноутбук Роалинг', 72500.0, 10, 1, false],
  ['Предметы', 'Литературный раб', 145000.0, 20, 10000, false],
  ['Предметы', 'Амулет восстановления', 29000.0, 10, 1, false],
  ['Парфюм', 'First Cherry', 50000.0, 1, 1, true],
  ['Парфюм', 'My Dance', 75000.0, 1, 1, true],
  ['Парфюм', 'Marocco&Bejuin', 125000.0, 1, 1, true],
  ...perfumes.map(item => ['Парфюм', item.key, item.price, item.level, 1, true] as const),
] as const

const money = (price: number) => Math.round(price * 10) / 10

export function shopOffer(state: AccountGameBase, index: number) {
  const [category, name, cost, level, maximum, inflation] = shopCatalog[index]!
  const count = state.inventory.find(i => i.category === category && i.item_id === name)?.count ?? 0
  const { buy, sell } = inflation ? perfumePrices(cost, state.level) : { buy: cost, sell: money(cost * 0.75) }
  return { index, category, name, level, count, buy, sell,
    canBuy: count < maximum && state.level >= level && Number(state.coins) >= buy }
}

export function applyOnlineGame(previous: OnlineGame | undefined, event: AccountGameEvent,
  descriptor: AccountDescriptor, user: string, source?: ProjectGameEvent): OnlineGame {
  const h = event.header
  if (event.version === 23 || event.version === 24 || event.action.kind === 'auto_freeze' || event.action.kind === 'planned_day' || previous?.resolutionPending || h.parents.length > 1 || h.revision !== (previous?.head.revision ?? 0) + 1
    || h.parents[0] !== previous?.head.event_id || (previous ? event.action.kind === 'genesis' : event.action.kind !== 'genesis'))
    throw new Error('unsupported_game_history')
  return accountProjection(previous, event, descriptor, user, source)
}

export function appendOnlineGame(history: OnlineGameHistory<OnlineGame>, event: AccountGameEvent,
  descriptor: AccountDescriptor, user: string, source?: ProjectGameEvent, activity?: OnlineProgress) {
  const grouped = event.version === 23 || event.version === 24 || event.action.kind === 'auto_freeze' || event.action.kind === 'planned_day'
  if (grouped && !activity) throw new Error('unsupported_game_history')
  return history.append(event, descriptor.server_sequence, (previous, merge) => {
    const next = grouped || event.action.kind === 'resolution' || event.action.kind === 'merge' || event.action.kind === 'adopt_local'
      ? accountProjection(previous, event, descriptor, user, source, merge)
      : applyOnlineGame(previous, event, descriptor, user, source)
    activity?.applyAccount(event, previous, next, descriptor.server_sequence, source)
    return next
  }, (before, after) => accountDelta(event, before.state, after.state, source))
}

function accountProjection(previous: OnlineGame | undefined, event: AccountGameEvent,
  descriptor: AccountDescriptor, user: string, source?: ProjectGameEvent, merge?: AccountMerge): OnlineGame {
  const h = event.header
  if (descriptor.canonical_user_id !== user || h.account_id !== user || descriptor.entity_type !== 'account_game'
    || descriptor.operation !== 'upsert' || descriptor.deleted_at !== null || descriptor.scope !== 'account' || h.scope !== 'account'
    || h.entity_id !== descriptor.entity_id || h.event_id !== descriptor.event_id || h.device_id !== descriptor.device_id
    || h.updated_at !== canonicalizeSyncTimestamp(descriptor.updated_at) || h.revision !== descriptor.revision)
    throw new Error('unsupported_game_history')
  if (event.action.kind === 'resolution' && h.parents.length > 1 && previous)
    return { head: h, state: structuredClone(previous.state) }
  if (event.action.kind === 'merge' && previous && merge)
    return { head: h, state: mergeGame(previous.state, merge, event.version === 21) }
  if (event.action.kind === 'adopt_local' && !previous)
    return { head: h, state: structuredClone(event.action.base) }
  if (previous && !['resolution','creative','challenge_focus','daily','specialization','session_start','session_cancel','session_finish','session_spark','weekly','bank','quest', 'award', 'creative_surge', 'skill', 'inventory', 'reward', 'global_streak', 'freeze', 'auto_freeze', 'planned_day', 'local_activity_day'].includes(event.action.kind)) throw new Error('unsupported_game_history')
  return { head: h, state: transitionGame(event, previous?.state, source) as AccountGameBase }
}

export function createGameProfile(account: string, device: string): AccountGameEvent {
  const id = crypto.randomUUID()
  const zero = '0.000000'
  return {
    version: 1,
    header: { scope: 'account', entity_type: 'account_game', account_id: account, device_id: device,
      event_id: id, entity_id: 'game:' + id, rule: 'legacy-game-v1', revision: 1,
      parents: [], updated_at: canonicalizeSyncTimestamp(new Date().toISOString()) },
    action: { kind: 'genesis', base: {
      coins: zero, experience: zero, level: 1, available_skill_points: 0, skill_points_awarded_for_level: 1,
      skills: { productivity: 0, profitability: 0, endurance: 0 }, inspiration: zero,
      inventory: [], completion_claims: [], health: '100.000000', max_health: '100.000000',
      coin_coefficient: '1.000000', experience_coefficient: '1.000000', health_recovery_coefficient: zero,
      writing_bonus: zero, productive_actions: 0, creative_event_pending: 'none',
      global_streak: { enabled: true, freezes: 0, history: [], last_reward_day: null,
        lost_day: null, lost_length: 0, maximum: 0 },
    } },
  }
}

function weekStart(at: string) {
  const date = new Date(at)
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay()+6)%7)
  return date.toISOString().slice(0,10)
}
export function accountAction(game: OnlineGame, device: string, action?: import('@/cloud/gameAwards').AwardAction | import('@/cloud/gameQuests').QuestAction | import('@/cloud/gameBank').BankRequest | {kind:'weekly';key:string} | import('@/cloud/gameCodec').SessionRequest | import('@/cloud/gameCodec').SpecialtyRequest | import('@/cloud/gameCodec').DailyRequest | import('@/cloud/gameCodec').CreativeRequest): AccountGameEvent {
  requireResolved(game)
  const id = crypto.randomUUID()
  const updated_at = canonicalizeSyncTimestamp(new Date().toISOString())
  const event: AccountGameEvent = {
    version: action?.kind === 'creative' ? 14 : action?.kind === 'challenge_focus' || action?.kind === 'daily' ? 13 : action?.kind === "specialization" ? 12 : action?.kind.startsWith('session_') ? 11 : action?.kind === 'weekly' ? 10 : action?.kind === 'bank' ? (game.state.legacy?.savings && !game.state.legacy.savings.closed ? 19 : 9) : action?.kind === 'quest' ? 8 : action ? 7 : 6,
    header: { ...game.head, event_id: id, entity_id: 'game:' + id, device_id: device, rule: 'native-game-v1',
      revision: game.head.revision + 1, parents: [game.head.event_id], updated_at },
    action: action?.kind === 'creative' ? {...action,resolved_at:updated_at.slice(0,19)+'Z',
      success:action.choice==='safe' || crypto.getRandomValues(new Uint32Array(1))[0]! / 2**32 < 0.55}
      : action?.kind === 'specialization' ? {...action,at:updated_at.slice(0,19)+'Z'}
      : action?.kind === 'session_start' ? {kind:action.kind,session:{...action.config,started_at:updated_at.slice(0,19)+'Z',progress:'0.000000'}}
      : action?.kind === 'session_finish' ? {kind:action.kind,at:updated_at.slice(0,19)+'Z'}
      : action?.kind === 'weekly' ? {...action,week_start:weekStart(updated_at)}
      : action?.kind === 'bank' ? {...action,at:updated_at.slice(0,19)+'Z'}
      : action?.kind === 'quest' ? {...action, started_at:action.start ? updated_at : null} : action ?? { kind: 'creative_surge', before_inspiration: game.state.inspiration },
  }
  transitionGame(event, game.state)
  return event
}

export function spendSkill(game: OnlineGame, device: string, key: string): AccountGameEvent {
  requireResolved(game)
  if (key !== 'productivity' && key !== 'profitability' && key !== 'endurance') throw new Error('invalid_skill')
  const id = crypto.randomUUID()
  const event: AccountGameEvent = {
    version: 3,
    header: { ...game.head, event_id: id, entity_id: 'game:' + id, device_id: device, rule: 'native-game-v1',
      revision: game.head.revision + 1, parents: [game.head.event_id], updated_at: canonicalizeSyncTimestamp(new Date().toISOString()) },
    action: { kind: 'skill', skill_id: key, points: 1, before_available: game.state.available_skill_points },
  }
  transitionGame(event, game.state)
  return event
}

export function inventoryTrade(game: OnlineGame, device: string, index: number, operation: 'buy' | 'sell' | 'use', quantity = 1): AccountGameEvent {
  requireResolved(game)
  const offer = shopOffer(game.state, index)
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000
    || (operation === 'buy' ? !offer.canBuy || offer.count + quantity > shopCatalog[index]![4]
      || money(offer.buy * quantity) > Number(game.state.coins) : offer.count < quantity))
    throw new Error('trade_unavailable')
  const {category, name: item_id, count: before} = offer
  const start = new Date().toISOString().slice(0,19) + 'Z'
  const result = operation !== 'use' ? undefined : item_id === 'Лотерейный билет'
    ? Array.from({length:quantity}, rollTicket) : timedEffect(item_id, start) ? start : undefined
  const winnings = Array.isArray(result) ? drawTotal(result) : 0
  const price = operation === 'use' ? 0 : offer[operation]
  const id = crypto.randomUUID()
  const event: AccountGameEvent = {
    version: operation === 'use' && item_id === 'Жетон новой цели' ? 17 : result ? 16 : operation === 'use' ? (category === 'Предметы' ? 15 : 4) : 1,
    header: { ...game.head, event_id: id, entity_id: 'game:' + id, device_id: device, rule: 'native-game-v1',
      revision: game.head.revision + 1, parents: [game.head.event_id], updated_at: canonicalizeSyncTimestamp(new Date().toISOString()) },
    action: { kind: 'inventory', operation, category, item_id, count: quantity, unit_price: price.toFixed(6),
      before_count: before, after_count: before + (operation === 'buy' ? quantity : -quantity),
       ...(result ? { result } : {}), coins_delta: (winnings + (operation === 'buy' ? -price : price) * quantity).toFixed(6) },
  }
  transitionGame(event, game.state)
  return event
}

// game_writer::capture_loss uses the prior streak as identity, even on a later retry.
export async function missedWritingDay(game: OnlineGame, device: string, writingDay: string): Promise<AccountGameEvent | undefined> {
  requireResolved(game)
  const before = game.state.global_streak
  const after = streakLossAfter(before, writingDay)
  if (!after) return
  const id = await gameActionId(game.head.account_id, 'global_streak_loss', before)
  return {
    version: 2,
    header: { ...game.head, event_id: id, entity_id: 'game:' + id, device_id: device, rule: 'native-game-v1',
      revision: game.head.revision + 1, parents: [game.head.event_id], updated_at: canonicalizeSyncTimestamp(new Date().toISOString()) },
    action: { kind: 'global_streak', writing_day: writingDay, before, after, project_action_ids: [],
      reward: { coins: '0.000000', experience: '0.000000' } },
  }
}
