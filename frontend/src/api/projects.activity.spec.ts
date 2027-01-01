import { invoke } from '@tauri-apps/api/core'
import { afterEach, expect, it, vi } from 'vitest'
import { projectsApi } from './projects'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
afterEach(() => vi.unstubAllGlobals())

it('derives today and the last 30 writing days from one unfiltered Desktop read', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
  const date = '2027-01-01'
  const owner = {project_id: null, unit: 'A4', name: 'Novel', status: 'в архиве', payload_json: '{}'}
  const entry = { project_id: 'p', created_at: '2027-01-02T01:00:00', stage_id: 's' }
  vi.mocked(invoke).mockResolvedValueOnce({
    mirror_status: 'healthy', project_order: ['p'], projects: [{...owner, id: 'p'}],
    stages: [{...owner, project_id: 'p', id: 's', name: 'Draft'}],
    progress_entries: [
      {...entry, id: 'parent', stage_id: null, added_symbols: 500, payload_json: JSON.stringify({writing_day: date})},
      {...entry, id: 'a', added_symbols: 1799, payload_json: JSON.stringify({writing_day: date, edited_symbols: 1805})},
      {...entry, id: 'b', created_at: '2027-01-01T22:00:00', added_symbols: -15, payload_json: '{}'},
      {...entry, id: 'c', added_symbols: 0, payload_json: JSON.stringify({writing_day: '2026-12-31', edited_symbols: 25})},
    ],
  }).mockResolvedValueOnce(date)
  const result = await projectsApi.today()
  expect(result).toMatchObject({ date, symbols: 1784, projects: [{id: 'p', unit: 'A4', value: 1, symbols: 1784}] })
  expect(result.activity).toHaveLength(30)
  expect(result.activity?.at(-1)).toMatchObject({day: date, net: 1784, removed: 15, edited: 6, activity: 1820})
  expect(result.activity?.at(-2)).toMatchObject({day: '2026-12-31', symbols: 0, activity: 25})
  expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).toEqual(['read_sqlite_projects', 'get_current_writing_day'])
})

it('polls the Desktop writing day without reading project history', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
  vi.mocked(invoke).mockClear().mockResolvedValueOnce('2027-01-02')
  await expect(projectsApi.currentWritingDay()).resolves.toBe('2027-01-02')
  expect(invoke).toHaveBeenCalledExactlyOnceWith('get_current_writing_day')
})
