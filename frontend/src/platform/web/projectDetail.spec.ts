import { describe, expect, it } from 'vitest'
import { projectDetail } from './projectDetail'
import { presentProgress } from './progressView'

const day = '2026-11-23'
const settings = { unit: 'symbols' as const, goal: 500, infinite: false, created_at: day }
const project = { ...settings, id: 'p', name: 'Novel', goal: 1000, status: 'активен', updated_at: null, payload: { personal_goal: 200 } }
const stages = ['a', 'b'].map(id => ({ id, name: id, settings }))
const progress = stages.map(({id}, i) => presentProgress({
  project_id: 'p', stage_id: id, event_id: id, base_total: '100.000000',
  entries: [{ entry_id: id, occurred_at: day + 'T09:00:00Z', writing_time: null, writing_day: day,
    unit: 'symbols', new_total: (200 + 50 * i).toFixed(6), delta: (100 + 50 * i).toFixed(6) }],
}, settings, day))
const snapshot = { project, stages, progress, notes: [], documents: [], maps: [], games: [], accountGame: null, cursor: 1 }

describe('cloud project detail', () => {
  it('combines stage totals and daily changes without adding stage entries to project history', () => {
    const view = projectDetail(snapshot, false, new Date(2026, 10, 23))
    expect(view.project).toMatchObject({total: 450, progress: 45, today_goal: 400, progress_entries: []})
    expect(view.statistics('')?.metrics).toMatchObject({entries_count: 2, total: 450, active_days: 1})
    expect(view.statistics('')?.timeline).toEqual([{date: day, symbols: 250, value: 250}])
    expect(view.statistics('b')?.metrics.total).toBe(250)
    expect(view.project.stages[1]?.progress_entries[0]).toMatchObject({id: 'b', new_total: 250, added: 150})
  })

  it('withholds partial aggregates while keeping the published stage available', () => {
    const view = projectDetail({...snapshot, progress: progress.slice(0, 1)}, false)
    expect(view.unknown).toEqual(['b', 'p'])
    expect(view.statistics('')).toBeNull()
    expect(view.statistics('a')?.metrics.total).toBe(200)
    expect(view.project.today_goal).toBeNull()
  })
})

it('inherits active stage plans and includes unplanned stage totals unless archived', () => {
  const view = (status: string) => projectDetail({
    ...snapshot, project: {...project, payload: {}},
    stages: stages.map(stage => ({...stage, settings: stage.id === 'a'
      ? {...stage.settings, personal_goal: 30} : {...stage.settings, status}})),
  }, false, new Date(2026, 10, 23)).project
  expect(view('активен')).toMatchObject({plan_daily_goal: 30, today_goal: 380})
  expect(view('в архиве')).toMatchObject({plan_daily_goal: 30, today_goal: 130})
})

it('carries forward an anchored target, finishes on deadline and omits completed plans', () => {
  const view = (date: number, status = 'активен') => projectDetail({
    ...snapshot, project: {...project, status, payload: {
      deadline: '2026-11-25', planning_date: day, today_goal: 400, plan_daily_goal: 200,
    }},
  }, false, new Date(2026, 10, date)).project
  expect(view(24).today_goal).toBe(600)
  expect(view(25).today_goal).toBe(1000)
  expect(view(25, 'завершен').today_goal).toBeNull()
})
