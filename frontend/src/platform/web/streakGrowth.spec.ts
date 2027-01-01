import { expect, it } from 'vitest'
import fixtures from '@/cloud/__fixtures__/gameCodecV1.json'
import type { AccountGameEvent, StreakBase } from '@/cloud/gameCodec'
import type { ProgressFact } from '@/cloud/progressCodec'
import { localStreakView, priorDayActivity, priorDayProgress, streakGrowth, writingGrowth } from './streakGrowth'

const genesis = fixtures.examples.find(item => item.name === 'account-genesis')!.event as AccountGameEvent
if (genesis.action.kind !== 'genesis') throw new Error('missing genesis')
const streak: StreakBase = { history: [], enabled: true, maximum: 8, lost_day: null,
  lost_length: 0, freezes: 1, last_reward_day: null }
const account = { ...genesis.action.base, global_streak: streak, level: 2,
  coin_coefficient: '1.000000', experience_coefficient: '1.000000' }
const plan = { goal: 3, unit: 'A4', deadline: null, personal_goal: 1, streak_enabled: true, infinite: false, status: 'active' }
const fact: ProgressFact = { entry_id: 'p', new_total: '3600.000000', delta: '900.000000',
  unit: 'A4', occurred_at: null, writing_time: null, writing_day: '2027-01-01' }

it('counts activity independently of signed progress and never counts a mixed replacement twice', () => {
  const rows = [fact, { ...fact, delta: '-890.000000' }, { ...fact, delta: '2.000000', edited_symbols: 40 },
    { ...fact, delta: '0.000000', edited_symbols: 11 }, { ...fact, writing_day: '2026-12-31' }]
  expect(priorDayActivity(rows, fact.writing_day)).toBe(1841_000000n)
  expect(priorDayProgress(rows, fact.writing_day)).toBe(12_000000n)
})

it('credits a partial final goal in symbols and a longer local run with its freezes only once', () => {
  const project = { ...streak, history: [{day: '2026-12-30', frozen: false}, {day: '2026-12-31', frozen: true}] }
  const settings = { ...plan, deadline: '2027-01-02', goal: 2 }
  const current = { settings, fact, previous: 0n, activityThreshold: 10_000, activity: 900_000000n }
  const at = '2027-01-01T10:00:00.000000Z'
  const first = writingGrowth([], project, current, account, at, 0)
  expect(first).toMatchObject({ length: 3, goalSymbols: '900.000000', growth: { after: { freezes: 1 } } })
  expect(first.growth!.after.history).toEqual([...project.history, { day: fact.writing_day, frozen: false }])
  const repeated = writingGrowth([current], first.growth!.after, current,
    { ...account, global_streak: first.growth!.after }, at, 0, fact.writing_day)
  expect(repeated).toEqual({ length: 0, goalSymbols: '0.000000', growth: undefined })
})

it.each([[1001, '7.820312'], [1003, '7.835938']] as const)('uses the Desktop half-even quote for %i symbols over 128 days', (goal, expected) => {
  const settings = { ...plan, unit: 'symbols', deadline: '2027-05-08', personal_goal: 0, goal }
  const current = {settings, previous: 0n, activityThreshold: null,
    fact: { ...fact, unit: 'symbols' as const, new_total: '10.000000', delta: '10.000000' }}
  expect(writingGrowth([], streak, current, account, '2027-01-01T10:00:00.000000Z', 0).goalSymbols).toBe(expected)
})

it('pays only the remainder of an advance, even when the daily threshold is higher', () => {
  const settings = { ...plan, deadline: '2027-01-03', personal_goal: 1, goal: 3 }
  const yesterday = { settings, fact: { ...fact, writing_day: '2026-12-31', new_total: '2700.000000', delta: '2700.000000' }, previous: 0n }
  const current = { settings, fact, previous: 0n, activityThreshold: null }
  const result = writingGrowth([yesterday], streak, current, account, '2027-01-01T10:00:00.000000Z', 0)
  expect(result).toMatchObject({ length: 1, goalSymbols: '900.000000' })
})

it.each([fact.writing_day, '2026-12-31'])('adopts a longer local series without rewarding an already counted day (last reward %s)', last_reward_day => {
  const project = { ...streak, history: [{day: '2026-12-30', frozen: true}, {day: '2026-12-31', frozen: false}] }
  const global = { ...streak, maximum: 2, freezes: 0, last_reward_day,
    history: [{day: '2026-12-31', frozen: false}, {day: fact.writing_day, frozen: false}] }
  const current = { settings: plan, fact, previous: 0n, activityThreshold: 1, activity: 900_000000n }
  const extend = (before: StreakBase, owner = project) => writingGrowth([], owner, current,
    { ...account, global_streak: before }, '2027-01-01T10:00:00.000000Z', 0)
  const growth = extend(global).growth!
  expect(growth.reward).toEqual({coins: '0.000000', experience: '0.000000'})
  expect(growth.after).toEqual({ ...global, freezes: 1, maximum: 3,
    history: [...project.history, {day: fact.writing_day, frozen: false}] })
  expect(extend(growth.after).growth).toBeUndefined()
  expect(extend(global, growth.after).growth).toBeUndefined()
  global.history[1]!.frozen = true
  expect(extend(global).growth).toBeUndefined()
})

it('counts signed changes for this writing day only, using the owner unit and inclusive deadline', () => {
  const prior = { ...fact, new_total: '2700.000000' }
  const growth = (entries: ProgressFact[]) => streakGrowth(plan, fact, priorDayProgress(entries, fact.writing_day), streak, account)
  expect(growth([])).toBeUndefined()
  expect(growth([{ ...prior, writing_day: '2026-12-31' }])).toBeUndefined()
  expect(growth([prior, { ...prior, delta: '-1.000000' }])).toBeUndefined()
  const result = growth([prior])!
  expect(result.reward).toEqual({ coins: '50.000000', experience: '0.000000' })
  expect(result.after.maximum).toBe(8)
  expect(streak.history).toEqual([])
  expect(streakGrowth({ ...plan, personal_goal: 0, deadline: '2027-01-03' }, fact, 0n, streak, account)).toEqual(result)
  expect(streakGrowth({ ...plan, deadline: fact.writing_day }, fact, 900000000n, streak, account)).toBeUndefined()
})

it('respects disabled, frozen, already rewarded and missed days across a year boundary', () => {
  const grow = (base: StreakBase) => streakGrowth(plan, fact, 900000000n, streak, { ...account, global_streak: base })
  expect(grow({ ...streak, enabled: false })).toBeUndefined()
  expect(grow({ ...streak, last_reward_day: fact.writing_day })).toBeUndefined()
  expect(grow({ ...streak, history: [{day: fact.writing_day, frozen: true}] })).toBeUndefined()
  expect(grow({ ...streak, history: [{day: '2026-12-30', frozen: false}] })).toBeUndefined()
  const result = grow({ ...streak, history: [{day: '2026-12-31', frozen: false}] })!
  expect(result.reward).toEqual({ coins: '23.000000', experience: '2000.000000' })
  expect(result.after.history).toHaveLength(2)
})

it('starts a stage from its own cumulative goal, counts each day once and preserves its best run', () => {
  const stage = { ...plan, goal: 10000, unit: 'symbols', deadline: '2027-01-03', personal_goal: 500 }
  const entry = { ...fact, unit: 'symbols' as const, new_total: '1792.000000', delta: '174.000000' }
  const initial = { ...streak, maximum: 0 }
  expect(localStreakView(initial, stage, entry, 0n)).toBe(initial)
  expect(localStreakView(initial, { ...stage, streak_enabled: false }, entry, 685000000n)).toBe(initial)
  const start = localStreakView(initial, stage, entry, 685000000n)
  expect(start).toMatchObject({ maximum: 1, history: [{ day: entry.writing_day, frozen: false }] })
  expect(localStreakView(start, stage, entry, 685000000n)).toBe(start)
  const next = localStreakView(start, stage, { ...entry, writing_day: '2027-01-02' }, 685000000n)
  expect(next.history).toHaveLength(2)
  const restart = localStreakView(next, stage, { ...entry, writing_day: '2027-01-04', new_total: '10000.000000' }, 0n)
  expect(restart).toMatchObject({ maximum: 2, history: [{ day: '2027-01-04', frozen: false }] })
  expect(initial.history).toEqual([])
})
