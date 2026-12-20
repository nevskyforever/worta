import { createApp } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { currentPlatform } from '@/platform/runtime'
import { mindMapFixture } from '@/test/noteFixtures'
import { localPosition, receivedPosition, rememberDesktopPosition } from './desktopWorkPositions'
import { useMapViewport, workPositionsKey, type WorkPositions } from './workPositions'

vi.mock('@/platform/runtime', () => ({ currentPlatform: vi.fn() }))
vi.mock('./desktopWorkPositions', () => ({
  localPosition: vi.fn(), receivedPosition: vi.fn(), rememberDesktopPosition: vi.fn(),
}))

const view = { x: 25, y: -7, scale: 1.2, branchId: 'branch', nodeId: 'child' }
const position = (savedAt: number, combined = true) => ({
  kind: 'map' as const, savedAt, combined, viewport: { ...view, x: savedAt },
})
const load = vi.fn<WorkPositions['load']>()
const save = vi.fn<NonNullable<WorkPositions['save']>>()

function adapter() {
  return createApp({}).provide(workPositionsKey, { load, save }).runWithContext(useMapViewport)
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(currentPlatform).mockReturnValue('web')
  vi.mocked(localPosition).mockResolvedValue(null)
  vi.mocked(receivedPosition).mockReturnValue(null)
  load.mockResolvedValue(null)
  save.mockResolvedValue(undefined)
})

describe('Web map positions', () => {
  it('uses the latest matching position and preserves the verified events for the next save', async () => {
    const positionEvents = ['first', 'second', 'stage-only', 'document', 'missing'].map(eventId => ({
      stage_id: eventId, eventId,
    }))
    const map = mindMapFixture({ combined: true, positionEvents })
    const before = structuredClone(map)
    const signal = new AbortController().signal
    load.mockImplementation(async eventId => {
      if (eventId === 'document') return { kind: 'document', selection: 2 }
      if (eventId === 'stage-only') return position(99, false)
      if (eventId === 'missing') throw new Error('unavailable')
      return position(eventId === 'first' ? 4 : 12)
    })
    const { loadMapViewport, saveMapViewport } = adapter()
    expect(await loadMapViewport(map, signal)).toEqual(position(12).viewport)
    expect(map).toEqual(before)
    for (const { eventId } of positionEvents) expect(load).toHaveBeenCalledWith(eventId, signal)
    const next = { ...map, positionEvents: positionEvents.map(owner =>
      owner.stage_id === 'second' ? { ...owner, eventId: 'revision' } : owner) }
    await saveMapViewport(next, view, map)
    expect(save).toHaveBeenCalledExactlyOnceWith('revision', {
      kind: 'map', viewport: view, combined: true, savedAt: expect.any(Number),
    })
    expect(localPosition).not.toHaveBeenCalled()
    expect(rememberDesktopPosition).not.toHaveBeenCalled()
  })

  it('ignores late responses after cancellation and does not invent an event for an empty map', async () => {
    const controller = new AbortController()
    const map = mindMapFixture({ positionEvents: [{ stage_id: null, eventId: 'project' }] })
    const { loadMapViewport, saveMapViewport } = adapter()
    load.mockImplementation(async () => { controller.abort(); return position(7, false) })
    expect(await loadMapViewport(map, controller.signal)).toBeNull()
    expect(await loadMapViewport(map, controller.signal)).toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
    await saveMapViewport(map, view, map)
    await saveMapViewport(mindMapFixture({ positionEvents: [] }), view, map)
    expect(save).not.toHaveBeenCalled()
  })
})

describe('Desktop map positions', () => {
  beforeEach(() => { vi.mocked(currentPlatform).mockReturnValue('tauri') })

  it('remembers only changed owners by content, even when their parent heads have not advanced', async () => {
    const stage = { stage_id: 'stage', heads: ['parent'], data: { nodeData: { topic: 'Draft' } } }
    const project = { stage_id: null, heads: ['project'], data: { nodeData: { topic: 'Book' } } }
    const initial = mindMapFixture({ combined: true, expected_heads: { stage, project } })
    const data = { nodeData: { topic: 'Revised' } }
    const next = { ...initial, expected_heads: { project, stage: { ...stage, data } } }
    const { saveMapViewport } = adapter()
    await saveMapViewport(next, view, initial)
    await saveMapViewport(next, view, next)
    expect(rememberDesktopPosition).toHaveBeenCalledExactlyOnceWith(
      { kind: 'map', project_id: initial.project_id, stage_id: 'stage' },
      data, { kind: 'map', viewport: view, combined: true, savedAt: expect.any(Number) },
    )
    expect(save).not.toHaveBeenCalled()
  })

  it('restores a matching local edit or the received position for a single verified head', async () => {
    const stage = { stage_id: 'stage', heads: ['remote'], data: { nodeData: { topic: 'Chapter' } } }
    const map = mindMapFixture({ stage_id: stage.stage_id, expected_heads: { stage } })
    const slot = { kind: 'map', project_id: map.project_id, stage_id: stage.stage_id }
    const signal = new AbortController().signal
    const { loadMapViewport } = adapter()
    vi.mocked(localPosition).mockResolvedValueOnce(position(5, false))
    vi.mocked(receivedPosition).mockReturnValue(position(3, false))
    expect(await loadMapViewport(map, signal)).toEqual(position(5, false).viewport)
    expect(localPosition).toHaveBeenCalledWith(slot, stage.data, 'remote')
    expect(await loadMapViewport(map, signal)).toEqual(position(3, false).viewport)
    expect(receivedPosition).toHaveBeenCalledWith(slot, 'remote')
    vi.mocked(receivedPosition).mockClear()
    const conflict = { ...map, expected_heads: { stage: { ...stage, heads: ['a', 'b'] } } }
    expect(await loadMapViewport(conflict, signal)).toBeNull()
    expect(receivedPosition).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
  })
})
