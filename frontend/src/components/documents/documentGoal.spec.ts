import { expect, it } from 'vitest'
import { documentGoal } from './documentGoal'

const project = { total: 130, added_today: 30, today_goal: 200, plan_daily_goal: 100 }
it('uses the owner total before the first edit and zero for a cleared document', () => {
  expect(documentGoal(project, null)).toEqual({ completed: false, percent: 30 })
  expect(documentGoal(project, 0)).toEqual({ completed: false, percent: 0 })
  expect(documentGoal(project, 150)).toEqual({ completed: false, percent: 50 })
  expect(documentGoal(project, 200 - 1e-10)).toEqual({ completed: true, percent: 100 })
  expect(documentGoal({ ...project, today_goal: null }, 500)).toEqual({ completed: false, percent: 0 })
  expect(documentGoal({ ...project, today_goal: null }, 500, false)).toEqual({ completed: true, percent: 100 })
})
