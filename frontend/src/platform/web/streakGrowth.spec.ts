import { expect, it } from 'vitest'
import fixtures from '@/cloud/__fixtures__/gameCodecV1.json'
import type { AccountGameEvent, StreakBase } from '@/cloud/gameCodec'
import type { ProgressFact } from '@/cloud/progressCodec'
import { priorDayProgress, streakGrowth } from './streakGrowth'

const genesis = fixtures.examples.find(item => item.name === 'account-genesis')!.event as AccountGameEvent
if (genesis.action.kind !== 'genesis') throw new Error('missing genesis')
const streak: StreakBase = { history: [], enabled: true, maximum: 8, lost_day: null,
  lost_length: 0, freezes: 1, last_reward_day: null }
const account = { ...genesis.action.base, global_streak: streak, level: 2,
  coin_coefficient: '1.000000', experience_coefficient: '1.000000' }
const plan = { goal: 3, unit: 'A4', deadline: null, personal_goal: 1, streak_enabled: true, infinite: false, status: 'active' }
const fact: ProgressFact = { entry_id: 'p', new_total: '3600.000000', delta: '900.000000',
  unit: 'A4', occurred_at: null, writing_time: null, writing_day: '2027-01-01' }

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
