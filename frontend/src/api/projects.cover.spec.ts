import { invoke } from '@tauri-apps/api/core'
import { afterEach, expect, it, vi } from 'vitest'
import { projectsApi } from './projects'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({})) }))
vi.mock('@/services/localNoteWrites', () => ({
  afterProjectWrite: () => (project: unknown) => project,
}))

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('passes the selected JPEG through Desktop create and edit, preserving omission and explicit removal', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
  const image = 'data:image/jpeg;base64,/9j/2Q=='
  await projectsApi.create({ name: 'Novel', goal: 100, cover_image: image })
  expect(invoke).toHaveBeenCalledWith('create_project', { command: expect.objectContaining({ coverImage: image }) })
  await projectsApi.update('P1', { cover_image: image })
  expect(invoke).toHaveBeenCalledWith('update_project', { projectId: 'P1', patch: { coverImage: image } })
  await projectsApi.update('P1', { name: 'Draft' })
  expect(invoke).toHaveBeenCalledWith('update_project', { projectId: 'P1', patch: { name: 'Draft' } })
  await projectsApi.update('P1', { cover_image: null })
  expect(invoke).toHaveBeenCalledWith('update_project', { projectId: 'P1', patch: { coverImage: null } })
})
