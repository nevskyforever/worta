// @vitest-environment node
import { expect, it } from 'vitest'
import type { BrowserCloudProjectRead } from './cloudRead'
import { webWritingActivity } from './writingDay'

const day = '2027-01-01'
const chain = (stage_id: string | null, delta: string, edited_symbols?: number) => ({
  stage_id, project_id: 'p', entries: [{ writing_day: day, delta, edited_symbols }],
})
const read = {
  projectId: 'p', metadata: {name: 'Novel'}, planHead: {epoch: 1},
  structure: { stages: ['a','b'].map(id => ({header: {entity_id: id}, stage: {name: id}})) },
  progress: [chain(null, '100.000000'), chain('a', '5.000001'), chain('b', '-2.000000', 4)],
} as BrowserCloudProjectRead

it('uses only staged writing with exact signed symbol fractions across the entire catalog', () => {
  expect(webWritingActivity(['p'], {p: read}, day)?.at(-1)).toMatchObject({
    symbols: 3.000001, added: 5.000001, removed: 2, edited: 2, activity: 9.000001,
    projects: [{id: 'p', name: 'Novel', stages: [{id: 'a', activity: 5.000001}, {id:'b', activity:4}]}],
  })
  expect(webWritingActivity([], {}, day)?.at(-1)).toMatchObject({activity: 0, symbols: 0, projects: []})
  expect(webWritingActivity(['p'], {p: {...read, progress: []}}, day)?.at(-1)?.symbols).toBe(0)
})

it('never substitutes zero for a missing, withheld, conflicted or partially migrated stream', () => {
  const entries = read.progress!
  for (const p of [null, { ...read, progress: undefined }, { ...read, blockedGroups: ['activity'] as const },
    { ...read, nativeBootstrap: true as const, progress: entries.slice(0, 2) },
    { ...read, progress: [{...entries[0]!, conflicted: true as const}] },
    { ...read, progress: [{...entries[0]!, migration: {entry_count: 7, final_total: '10.000000'}}] },
    { ...read, progress: [...entries, entries[1]!] }]) {
    expect(webWritingActivity(['p'], {p}, day)).toBeUndefined()
  }
  expect(webWritingActivity(['p','q'], {p:read}, day)).toBeUndefined()
})
