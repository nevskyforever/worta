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
