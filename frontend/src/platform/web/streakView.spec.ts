import { expect, it } from 'vitest'
import { streakView } from './streakView'

it('projects only confirmed streak facts without advancing or losing a streak on read', () => {
  const base = { history: [], enabled: true, maximum: 8, lost_day: null, lost_length: 0,
    freezes: 1, last_reward_day: null }
  expect(streakView(base)).toEqual({ length: 0, status: 'No', max_length: 8 })
  expect(streakView({ ...base, enabled: false }).status).toBe('Off')
  expect(streakView({ ...base, lost_day: '2026-01-03', lost_length: 3 }).status).toBe('Lose 3')
  const history = [{day: '2026-01-01', frozen: false}, {day: '2026-01-02', frozen: true}]
  expect(streakView({ ...base, history })).toEqual({ length: 2, status: 'Active', max_length: 8 })
  expect(history).toHaveLength(2)
})

it('matches Desktop status at the writing-day boundary without settling a loss', () => {
  const base = { history: [{day: '2026-12-31', frozen: false}], enabled: true, maximum: 3,
    last_reward_day: '2026-12-31', lost_day: null, lost_length: 0, freezes: 1 }
  expect(streakView(base, '2026-12-31').status).toBe('Start')
  expect(streakView(base, '2027-01-01').status).toBe('Active')
  expect(streakView(base, '2027-01-02').status).toBe('Lose 1')
  base.history.push({ day: '2027-01-01', frozen: true })
  expect(streakView(base, '2027-01-01').status).toBe('Freeze')
  base.history.push({ day: '2027-01-02', frozen: false })
  expect(streakView(base, '2027-01-02').status).toBe('Go')
  const lost = { ...base, history: [], lost_day: '2027-01-04', lost_length: 3 }
  expect(streakView(lost, '2027-01-04').status).toBe('Lose 3')
  expect(streakView(lost, '2027-01-05').status).toBe('No')
})
