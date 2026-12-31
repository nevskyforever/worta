// @vitest-environment node
import { expect, it } from 'vitest'
import type { AccountGameEvent } from '@/cloud/gameCodec'
import { applyOnlineGame, createGameProfile, missedWritingDay, type OnlineGame } from './onlineGame'
import { globalStreakView, projectStreakView, recoveredGlobalStreak, streakView } from './streakView'

function gameProfile(): OnlineGame {
  const { header, action } = createGameProfile(crypto.randomUUID(), crypto.randomUUID())
  if (action.kind !== 'genesis') throw new Error('missing genesis')
  return { head: header, state: action.base }
}

it('projects only confirmed streak facts without advancing or losing a streak on read', () => {
  const base = { history: [], enabled: true, maximum: 8, lost_day: null, lost_length: 0,
    freezes: 1, last_reward_day: null }
  expect(streakView(base)).toEqual({ length: 0, status: 'No', max_length: 8 })
  expect(streakView({ ...base, enabled: false }).status).toBe('Off')
  expect(streakView({ ...base, lost_day: '2026-01-03', lost_length: 3 }).status).toBe('No')
  const history = [{day: '2026-01-01', frozen: false}, {day: '2026-01-02', frozen: true}]
  expect(streakView({ ...base, history })).toEqual({ length: 2, status: 'Active', max_length: 8 })
  expect(history).toHaveLength(2)
})

it('matches Desktop status at the writing-day boundary without settling a loss', () => {
  const base = { history: [{day: '2026-12-31', frozen: false}], enabled: true, maximum: 3,
    last_reward_day: '2026-12-31', lost_day: null, lost_length: 0, freezes: 1 }
  expect(streakView(base, '2026-12-31').status).toBe('Start')
  expect(streakView(base, '2027-01-01').status).toBe('Active')
  expect(projectStreakView(base, '2027-01-02', false)).toEqual({ length: 0, status: 'Lose 1', max_length: 3 })
  expect(projectStreakView(base, '2027-01-03', false)).toEqual({ length: 0, status: 'No', max_length: 3 })
  base.history.push({ day: '2027-01-01', frozen: true })
  expect(streakView(base, '2027-01-01').status).toBe('Freeze')
  base.history.push({ day: '2027-01-02', frozen: false })
  expect(streakView(base, '2027-01-02').status).toBe('Go')
  const lost = { ...base, history: [], lost_day: '2027-01-04', lost_length: 3 }
  expect(streakView(lost, '2027-01-04').status).toBe('Lose 3')
  expect(streakView(lost, '2027-01-05').status).toBe('No')
})

it('shows a delayed confirmed loss on its selected writing day without changing the protocol date', async () => {
  const game = gameProfile()
  game.state.global_streak.history.push({ day: '2026-12-31', frozen: false })
  const event = (await missedWritingDay(game, game.head.device_id, '2027-01-05'))!
  const recorded = applyOnlineGame(game, event, {
    ...event.header, canonical_user_id: game.head.account_id, operation: 'upsert', deleted_at: null, server_sequence: 2,
  }, game.head.account_id)
  const id = crypto.randomUUID()
  const resolution: AccountGameEvent = {
    version: 1,
    header: { ...event.header, revision: 3, event_id: id, entity_id: 'game:' + id,
      parents: ['00000000-0000-4000-8000-000000000001', event.header.event_id] },
    action: { kind: 'resolution', selected_event_id: event.header.event_id },
  }
  const selected = { ...recorded, head: resolution.header }
  const rows = [{ event }, { event: resolution }]
  expect(recoveredGlobalStreak(selected, [{event}])).toBeUndefined()
  expect(recoveredGlobalStreak({ ...selected, resolutionPending: true }, rows)).toBeUndefined()
  const view = { ...selected, displayStreak: recoveredGlobalStreak(selected, rows) }
  expect(globalStreakView(view, '2027-01-02', true, true).status).toBe('No')
  expect(globalStreakView(view, '2027-01-05', true, true)).toEqual({
    enabled: true, length: 0, max_length: 1, status: 'Lose 1', writing_day: '2027-01-05', history: [],
    forecast: { kind: 'start', length: 1, coins: 50, experience: 0 },
  })
  expect(globalStreakView(view, '2027-01-06', true, true).status).toBe('No')
  expect(recorded.state.global_streak.lost_day).toBe('2027-01-02')
  expect(globalStreakView(recorded, '2027-01-02', true, true).status).toBe('Lose 1')
})

it('uses the recovered history for display and the portable series for the exact extension reward', () => {
  const game = gameProfile()
  game.state.level = 2
  game.state.coin_coefficient = '1.001000'
  game.state.experience_coefficient = '1.250000'
  game.state.global_streak.history.push({ day: '2026-12-31', frozen: false })
  game.displayStreak = { ...game.state.global_streak, maximum: 8, freezes: 1,
    history: [{ day: '2026-12-30', frozen: true }, ...game.state.global_streak.history] }
  const before = structuredClone(game)
  for (let i = 0; i < 2; i++) {
    const summary = globalStreakView(game, '2027-01-01', true, true)
    expect(summary).toEqual({
      enabled: true, length: 2, max_length: 8, status: 'Active', writing_day: '2027-01-01',
      history: game.displayStreak.history, forecast: { kind: 'extend', length: 2, coins: 23.1, experience: 2500 },
    })
    expect(summary.history![0]).not.toBe(game.displayStreak.history[0])
  }
  expect(game).toEqual(before)
})

it('never offers a disabled, disputed, repeated or unrepresentable reward', () => {
  const game = gameProfile()
  const day = '2027-01-01'
  const summary = () => globalStreakView(game, day, true, true)
  expect(globalStreakView(game, day, false, true)).toMatchObject({ enabled: false, status: 'Off' })
  expect(globalStreakView(game, day, true, false).forecast).toBeNull()
  expect(globalStreakView({ ...game, resolutionPending: true }, day, true, true).forecast).toBeNull()
  game.state.coin_coefficient = '99999999999.000000'
  expect(summary().forecast).toBeNull()
  game.state.coin_coefficient = '1.000000'
  const streak = game.state.global_streak
  for (const date of [day, '2027-01-02']) {
    streak.last_reward_day = date
    expect(summary().forecast).toBeNull()
    streak.last_reward_day = null
    for (const frozen of [false, true]) {
      streak.history = [{ day: date, frozen }]
      expect(summary().forecast).toBeNull()
    }
    streak.history = []
  }
})

it('quotes a pending restart after a gap without confirming a loss, paying or consuming a freeze', () => {
  const game = gameProfile()
  game.state.coin_coefficient = '1.001000'
  game.state.global_streak.history = [{ day: '2026-12-30', frozen: false }]
  const before = structuredClone(game)
  const forecast = { kind: 'start', length: 1, coins: 50.1, experience: 0, pending: true }
  expect(globalStreakView(game, '2027-01-01', true, true)).toMatchObject({
    status: 'Lose 1', length: 0, history: [], forecast,
  })
  expect(globalStreakView(game, '2027-01-02', true, true)).toMatchObject({
    status: 'No', length: 0, history: [], forecast,
  })
  expect(game).toEqual(before)
  game.state.global_streak.last_reward_day = '2027-01-02'
  expect(globalStreakView(game, '2027-01-02', true, true).forecast).toBeNull()
})
