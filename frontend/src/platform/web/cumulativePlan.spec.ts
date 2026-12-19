import { expect, it } from 'vitest'
import { coveredByPlan, cumulativePlan, type PlanWrite } from './cumulativePlan'

const settings = { goal: 5, unit: 'A4', deadline: '2027-01-05', personal_goal: 1, streak_enabled: true, infinite: false, status: 'active' }
const first: PlanWrite = {
  settings, previous: 900000000n,
  fact: { entry_id: 'p', new_total: '5400.000000', delta: '4500.000000',
    unit: 'A4', occurred_at: null, writing_time: null, writing_day: '2027-01-01' },
}

it('uses the original writing-day balance even when several days pass with no entries', () => {
  expect(cumulativePlan([first], settings, '2027-01-03')).toEqual({ rate: 1, target: 3 })
  expect(coveredByPlan([first], '2027-01-03')).toBe(true)
  expect(coveredByPlan([first], '2027-01-04')).toBe(false)
  const deadlineOnly = { ...settings, personal_goal: 0 }
  expect(cumulativePlan([{ ...first, settings: deadlineOnly }], deadlineOnly, '2027-01-04')).toEqual({ rate: 1, target: 4 })
  expect(cumulativePlan([first], deadlineOnly, '2027-01-04')).toBeUndefined()
})

it('does not close a missed day with later work or extend indefinitely after the deadline', () => {
  const writes = [first, { ...first, previous: 0n, fact: { ...first.fact, writing_day: '2027-01-05', new_total: '9000.000000', delta: '3600.000000' } }]
  expect(coveredByPlan(writes, '2027-01-04')).toBe(false)
  expect(coveredByPlan(writes, '2027-01-05')).toBe(true)
  expect(coveredByPlan(writes, '2027-01-06')).toBe(false)
})
