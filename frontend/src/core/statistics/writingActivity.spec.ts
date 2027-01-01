// @vitest-environment node
import { expect, it } from 'vitest'
import { symbolMicros, writingActivity, writingActivitySummary } from './writingActivity'

const today = '2027-01-03'
const entry = (delta: number, edited_symbols?: number, writing_day = today) => ({delta, edited_symbols, writing_day})
const owner = (id: string, ...progress_entries: ReturnType<typeof entry>[]) => ({id, name: id, progress_entries})

it('keeps projected additions, removals and replacement-only editing disjoint by owner', () => {
  const stages = [owner('Draft', entry(20, 45), entry(-4), entry(0, 15)), owner('Revision', entry(-30, 40))]
  const history = writingActivity([
    { ...owner('A', entry(999)), stages },
    { ...owner('B', entry(7), entry(-1)), stages: [] },
    { ...owner('Empty', entry(0)), stages: [] },
  ], today, row => symbolMicros(row.delta))
  const day = history.at(-1)!
  expect(day).toMatchObject({ day: today, added: 27, removed: 35, edited: 50, activity: 112, net: -8, symbols: 6 })
  expect(day.projects).toHaveLength(2)
  expect(day.projects[0]).toMatchObject({ id: 'A', activity: 104, net: -14, symbols: 0, stages: [
    {id: 'Draft', added: 20, removed: 4, edited: 40, activity: 64},
    {id: 'Revision', added: 0, removed: 30, edited: 10, activity: 40},
  ] })
  for (const row of [day, ...day.projects, ...day.projects.flatMap(project => project.stages)]) {
    expect(row.edited).toBe(Math.max(0, row.activity - row.added - row.removed))
    expect(row.added + row.removed + row.edited).toBe(row.activity)
  }
})

it('uses inclusive rolling windows, counts each date once, and groups distinct owners even with equal names', () => {
  const stages = [owner('s', entry(0, 10), entry(0, 10, '2026-12-28'), entry(12, undefined, '2026-12-27')),
    owner('t', entry(-30), entry(-1, undefined, '2026-12-05'))]
  const history = writingActivity([
    {id: 'one', name: 'Same', stages, progress_entries: []},
    {id: 'two', name: 'Same', progress_entries: [entry(100), entry(1000, undefined, '2026-12-04'),
      entry(1000, undefined, '2027-01-04')], stages: []},
  ], today, row => symbolMicros(row.delta))
  const week = writingActivitySummary(history, 7)
  expect(week.days.map(row => row.day)).toEqual([
    '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', today,
  ])
  expect(week).toMatchObject({activeDays: 2, symbols: 100, added: 100, removed: 30, edited: 20, net: 70, activity: 150})
  expect(week.projects).toMatchObject([{id: 'two', activeDays: 1}, {id: 'one', activeDays: 2, stages: [
    {id:'t', activeDays: 1}, {id:'s', activeDays: 2},
  ]}])
  const month = writingActivitySummary(history, 30)
  expect(month).toMatchObject({activeDays: 4, symbols: 112, net: 81, edited: 20, activity: 163})
  expect(month.days).toHaveLength(30)
  expect(month.days[0]!.day).toBe('2026-12-05')
  expect(month.projects[1]?.stages).toMatchObject([{id: 's', activeDays: 3}, {id: 't', activeDays: 2}])
})

it('fills empty leap days while keeping exact fractional changes and ignoring zero entries', () => {
  const date = '2028-03-01'
  const history = writingActivity([{...owner('Book', entry(0.1, undefined, date), entry(0.2, undefined, date),
    entry(-0.3, undefined, date), entry(0, undefined, '2028-02-29')), stages: []}], date, row => symbolMicros(row.delta))
  expect(history.at(-2)).toMatchObject({day: '2028-02-29', activity: 0, projects: []})
  expect(writingActivitySummary(history, 30)).toMatchObject({ activeDays: 1, added: 0.3, removed: 0.3,
    edited: 0, net: 0, symbols: 0, activity: 0.6 })
})

it('assigns old UTC entries to the configured writing day without shifting migrated local dates again', () => {
  const early = new Date(2027, 0, 3, 3, 59).toISOString()
  const atStart = new Date(2027, 0, 3, 4, 0).toISOString()
  const history = writingActivity([{ id: 'one', name: 'Novel', stages: [], progress_entries: [
    { delta: 1, created_at: early },
    { delta: 2, created_at: atStart },
    { delta: 4, created_at: '2027-01-03T02:00:00' },
    { delta: 8, created_at: early, writing_day: today },
  ] }], today, row => symbolMicros(row.delta), '04:00:00')
  expect(history.at(-2)?.symbols).toBe(1)
  expect(history.at(-1)?.symbols).toBe(14)
})
