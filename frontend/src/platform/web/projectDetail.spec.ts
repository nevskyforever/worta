import { describe, expect, it } from 'vitest'
import { calculateLocalStatistics } from '@/services/statisticsAdapter'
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
  it('keeps the project and stage completion times independent of later edits and progress', () => {
    const finished = '2026-11-25T18:00:00.000000Z'
    const stage = { ...settings, name: 'a', status: 'завершен', deadline: null, personal_goal: 0,
      auto_freeze: false, streak_enabled: true, work_method: 'manual', completed_at: '2026-11-24T11:00:00Z' }
    const view = projectDetail({ ...snapshot,
      project: { ...project, status: 'завершен', payload: { completed_at: finished }, updated_at: '2026-11-27' },
      stages: [
        { ...stages[0]!, portable: stage, editedAt: '2026-11-28' },
        { ...stages[1]!, portable: { ...stage, name: 'b', completed_at: null } },
      ],
    }, false)
    expect(view.project.completed_at).toBe(finished)
    expect(view.project.stages.map(row => row.completed_at)).toEqual([stage.completed_at, null])
    expect(projectDetail({ ...snapshot, project: { ...project, status: 'завершен', updated_at: day } }, true)
      .project.completed_at).toBeNull()
  })

  it('uses stage activity and later edits instead of the shared Desktop publication time', () => {
    const source = { ...snapshot, stages: [
      stages[0]!, { ...stages[1]!, editedAt: day + 'T13:00:00+03:00' },
      { id: 'c', name: 'c', settings }, { id: 'd', name: 'd' },
    ] }
    expect(projectDetail(source, false).project.stages.map(stage => stage.updated_at)).toEqual([
      day + 'T09:00:00.000Z', day + 'T10:00:00.000Z', day + 'T00:00:00.000Z', null,
    ])
  })

  it('rounds daily net symbols per synced owner and uses exact deltas for percentages', () => {
    const owner = { ...project, unit: 'A4' as const, goal: 10 }
    const make = (stage_id: string | null) => presentProgress({
      project_id: 'p', stage_id, event_id: stage_id ?? 'p', base_total: '0.000000',
      entries: [900, 900, -450].map((delta, i) => ({
        entry_id: String(i), unit: 'symbols' as const, occurred_at: day + 'T09:00:00Z',
        writing_time: null, writing_day: day, new_total: [900, 1800, 1350][i]!.toFixed(6), delta: delta.toFixed(6),
      })),
    }, owner, day)
    const now = new Date(2026, 10, 23)
    const one = projectDetail({ ...snapshot, project: owner, stages: [], progress: [make(null)] }, true, now)
    expect(one.project.added_today).toBe(1)
    expect(one.project.progress_entries.map(row => row.added_progress)).toEqual([5, 5, -2.5])
    const two = projectDetail({ ...snapshot, project: owner,
      stages: stages.map(row => ({ ...row, settings: owner })), progress: [make('a'), make('b')] }, true, now)
    expect(two.project.added_today).toBe(2)
    expect(two.project.stages.map(stage => stage.added_today)).toEqual([1, 1])
  })

  it('only infers an unstarted streak from a new Web history without entries', () => {
    const empty = { ...snapshot, stages: [], progress: [] }
    expect(projectDetail(empty, true).project.streak_status).toBe('No')
    expect(projectDetail(empty, false).project.streak_status).toBeNull()
    expect(projectDetail(snapshot, true).project.streak_status).toBeNull()
  })

  it('passes the authenticated head only to its own history', () => {
    const {project} = projectDetail({...snapshot, progress:progress.slice(0,1)}, false)
    expect(project.progress_heads).toBeUndefined()
    expect(project.stages.map(stage => stage.progress_heads)).toEqual([['a'],undefined])
  })

  it.each([
    ['symbols', 1], ['A4', 1800], ['author_list', 40000], ['ficbook_pages', 4500],
  ] as const)('matches Desktop statistics and day rollover for %s', (unit, factor) => {
    const owner = { ...project, unit }
    const chain = presentProgress({
      project_id: 'p', stage_id: null, event_id: 'p', base_total: '0.000000',
      entries: [{ entry_id: 'first', unit, occurred_at: day + 'T09:00:00Z', writing_time: null,
        writing_day: day, new_total: (factor * 2).toFixed(6), delta: (factor * 2).toFixed(6) }],
    }, owner, day)
    const data = {...snapshot, project: owner, stages: [], progress: [chain]}
    const view = projectDetail(data, true, new Date(2026, 10, 23))
    expect(view.project.added_today).toBe(2)
    const next = projectDetail(data, true, new Date(2026, 10, 24))
    expect(next.project.added_today).toBe(0)
    const statistics = next.statistics('')!
    expect(statistics.timeline).toEqual([{date: day, symbols: 2 * factor, value: 2}])
    expect(statistics.metrics).toMatchObject({total: 2, days_since_start: 2, active_days_percent: 50})
    expect(calculateLocalStatistics(next.project)).toMatchObject(statistics)
  })

  it('shows the earned day only on the qualifying stage when the game base is still empty', () => {
    const base = { enabled: true, maximum: 0, freezes: 0, history: [] }
    const games = stages.map(({id}) => ({
      event: {header: {stage_id: id}}, state: {streak: base},
      displayStreak: id === 'a' ? {...base, maximum: 1, history: [{day, frozen: false}]} : undefined,
    })) as unknown as Parameters<typeof projectDetail>[0]['games']
    const view = projectDetail({...snapshot, games}, false, new Date(2026, 10, 23))
    expect(view.project.stages[0]).toMatchObject({streak_status: 'Start', streak_length: 1, max_streak: 1})
    expect(view.project.stages[1]).toMatchObject({streak_status: 'No', streak_length: 0})
    expect(view.statistics('a')?.metrics).toMatchObject({current_streak: 1, max_streak: 1})
  })

  it('shows verified stage series independently of project and account totals', () => {
    const games = [{
      event: {header: {stage_id: 'a'}},
      state: {streak: {enabled: true, maximum: 7, freezes: 2, history: [{day, frozen: false}]}},
    }] as unknown as Parameters<typeof projectDetail>[0]['games']
    const view = projectDetail({...snapshot, games}, false, new Date(2026, 10, 23))
    expect(view.statistics('a')?.metrics).toMatchObject({current_streak: 1, max_streak: 7, freezes_used: 2})
    expect(view.statistics('b')?.metrics).not.toHaveProperty('current_streak')
    expect(view.statistics('')?.metrics).not.toHaveProperty('current_streak')
  })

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

it.each(['активен', 'active'])('carries surplus through a stage day without entries and reports proven freezes (%s)', status => {
  const active = { ...settings, personal_goal: 50, status, deadline: null, streak_enabled: true }
  const base = { enabled: true, maximum: 0, freezes: 0, history: [] }
  const games = [{
    event: { header: { stage_id: 'a' } }, state: { streak: base },
    displayStreak: { ...base, maximum: 2, freezes: 1, history: [
      { day, frozen: false }, { day: '2026-11-24', frozen: true },
    ] },
    writes: [{ settings: active, previous: 0n,
      fact: { writing_day: day, new_total: '200.000000', delta: '100.000000' } }],
  }] as unknown as Parameters<typeof projectDetail>[0]['games']
  const data = { ...snapshot, stages: [{ id: 'a', name: 'a', settings: active }], games }
  const view = projectDetail(data, false, new Date(2026, 10, 24))
  expect(view.project.stages[0]).toMatchObject({ added_today: 0, today_goal: 200, total: 200, plan_daily_goal: 50 })
  expect(view.statistics('a')?.metrics).toMatchObject({ freezes_used: 1 })
  const edited = { ...data, stages: [{ ...data.stages[0]!, settings: { ...active, personal_goal: 100 } }] }
  expect(projectDetail(edited, false, new Date(2026, 10, 24)).project.stages[0]?.today_goal).toBe(300)
})
