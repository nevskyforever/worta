import { expect, it, vi } from 'vitest'
import { readCloudWorkspaceProject } from './cloudWorkspaceReader'

it('bypasses cached delivery on manual refresh of the same workspace project', async () => {
  const reader = { readCloudProject: vi.fn().mockResolvedValue({ empty: true }), readRecoveryProject: vi.fn() }
  const signal = new AbortController().signal
  await readCloudWorkspaceProject(reader, 'project', signal)
  await readCloudWorkspaceProject(reader, 'project', signal, true)
  expect(reader.readCloudProject.mock.calls).toEqual([
    ['project', signal, 'cached-recovery'],
    ['project', signal, 'recovery'],
  ])
})

it('projects completion from matching native metadata only, without modifying an older recovery source', async () => {
  const completedAt = '2026-11-25T18:00:00.000000Z'
  const metadata = { projectId: 'p', cursor: 9, nativeMetadataHead: {}, completedAt, metadata: { status: 'завершен' } }
  const project = { id: 'p', status: 'активен', payload: {} }
  const reader = { readCloudProject: vi.fn().mockResolvedValue(metadata),
    readRecoveryProject: vi.fn().mockResolvedValueOnce({ cursor: 9, project }).mockResolvedValue({ cursor: 10, project }) }
  const signal = new AbortController().signal
  expect(await readCloudWorkspaceProject(reader, 'p', signal)).toMatchObject({
    project: { project: { status: 'завершен', payload: { completed_at: completedAt } } },
  })
  expect(await readCloudWorkspaceProject(reader, 'p', signal)).toMatchObject({
    project: { project: { status: 'активен' } },
  })
  expect(project.payload).toEqual({})
})
