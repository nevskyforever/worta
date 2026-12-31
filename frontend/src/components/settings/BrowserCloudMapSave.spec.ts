import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import type { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import type { JsonObject, MindMapResponse } from '@/types/notes'
import BrowserCloudProjectRead from './BrowserCloudProjectRead.vue'

const tree = (topic: string, peer: boolean) => ({
  nodeData: { id: 'root', topic, children: peer ? [{ id: 'peer', topic: 'Remote', children: [] }] : [] },
})
const project = (cursor: number, data: JsonObject) => ({
  cursor, project: { id: 'p', name: 'Novel', goal: 500 }, stages: [], notes: [], documents: [],
  maps: [{ project_id: 'p', stage_id: null, event_id: 'map-' + cursor, data, annotations: {} }],
})

it('keeps peer nodes from a confirmed merge when the open map editor saves again', async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const first = tree('First', false), second = tree('Second', false)
  const session = {
    status: 'unlocked', onRevoked: () => () => {},
    readCloudProject: async () => ({ empty: false }),
    readRecoveryProject: async () => project(1, tree('Initial', false)),
    materialCapabilities: async () => ({ map: true }),
    diagnostics: { record: vi.fn().mockReturnValue('merge'), failure: vi.fn() },
    saveMaterial: vi.fn().mockResolvedValueOnce(project(3, tree('First', true)))
      .mockResolvedValueOnce(project(4, tree('Second', true))),
  }
  const wrapper = mount(BrowserCloudProjectRead, {
    props: { session: session as unknown as BrowserCloudAccountSession, projectId: 'p',
      autoOpenRecovery: true, workspace: true, section: 'maps' },
    global: { plugins: [pinia], stubs: { MindMapEditor: true } },
  })
  try {
    await flushPromises()
    const persist = wrapper.getComponent({ name: 'MindMapEditor' }).props('persist') as (
      data: JsonObject, scope: { projectId: string; stageId: null }, heads: undefined, baseline: JsonObject,
    ) => Promise<MindMapResponse>
    const scope = { projectId: 'p', stageId: null }
    const saved = await persist(first, scope, undefined, tree('Initial', false))
    expect(saved.data).toEqual(tree('First', true))
    await persist(second, scope, undefined, first)
    expect(session.saveMaterial.mock.calls[1]![0]).toMatchObject({ cursor: 3, data: tree('Second', true) })
    expect(first).toEqual(tree('First', false))
    expect(second).toEqual(tree('Second', false))
    expect(session.diagnostics.record).toHaveBeenLastCalledWith('sync', 'map_resolution', 'recovered', 'merge')
    await expect(persist(second, scope, undefined, { nodeData: { id: 'other', topic: 'Other', children: [] } })).rejects.toThrow()
    expect(session.saveMaterial).toHaveBeenCalledTimes(2)
    expect(session.diagnostics.failure).toHaveBeenCalledOnce()
  } finally { wrapper.unmount() }
})
