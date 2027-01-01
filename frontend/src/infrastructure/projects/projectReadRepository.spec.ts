import { beforeEach, describe, expect, it, vi } from 'vitest'

const { apiList, apiGet, invoke } = vi.hoisted(() => ({
  apiList: vi.fn(), apiGet: vi.fn(), invoke: vi.fn(),
}))

vi.mock('@/api/projects', () => ({
  projectsApi: { list: apiList, get: apiGet },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

import { getProjectReadRepository } from './projectReadRepository'

describe('project read repository resolver', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiList.mockResolvedValue([{ id: 'api' }])
    apiGet.mockResolvedValue({ id: 'api' })
    Object.assign(window, { __TAURI_INTERNALS__: undefined })
  })

  it('uses API outside Tauri', async () => {
    await expect(getProjectReadRepository().getProject('p')).resolves.toMatchObject({ id: 'api' })
    expect(apiGet).toHaveBeenCalledWith('p', undefined)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('returns the native mirror error when it is unhealthy', async () => {
    Object.assign(window, { __TAURI_INTERNALS__: {} })
    invoke.mockResolvedValue({ mirror_status: 'dirty', projects: [], stages: [], progress_entries: [], project_order: [] })
    await expect(getProjectReadRepository().getProject('p')).rejects.toThrow('SQLite mirror is not healthy')
    expect(apiGet).not.toHaveBeenCalled()
  })

  it('uses healthy SQLite for a non-manual list', async () => {
    Object.assign(window, { __TAURI_INTERNALS__: {} })
    invoke.mockResolvedValue({ mirror_status: 'healthy', projects: [], stages: [], progress_entries: [], project_order: [] })
    await expect(getProjectReadRepository().listProjects({ sort: 'name' })).resolves.toEqual([])
    expect(invoke).toHaveBeenCalledWith('read_sqlite_projects')
    expect(apiList).not.toHaveBeenCalled()
  })

  it('finds the parent by a partial stage name and respects the selected status', async () => {
    Object.assign(window, { __TAURI_INTERNALS__: {} })
    const row = { project_id:null, goal:1000, infinite:0, unit:'symbols', status:'активен',
      created_at:null, updated_at:null, payload_json:'{}' }
    invoke.mockResolvedValue({
      mirror_status:'healthy', project_order:['p','q'],
      projects:[{...row,id:'p',name:'Роман'}, {...row,id:'q',name:'Повесть'}],
      stages:[{...row,id:'s',name:'Морской пролог',project_id:'p'}], progress_entries:[],
    })
    const projects = getProjectReadRepository()
    await expect(projects.listProjects({search:'  ПРОЛ  '})).resolves.toMatchObject([{id:'p'}])
    await expect(projects.listProjects({search:'прол',status:'в архиве'})).resolves.toEqual([])
    await expect(projects.listProjects({search:'повесть'})).resolves.toMatchObject([{id:'q'}])
  })
})
