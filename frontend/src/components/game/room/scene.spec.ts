import { CanvasTexture, Mesh, PointLight, Scene } from 'three'
import { describe, expect, it, vi } from 'vitest'

import { createRoomScene } from './scene'
import type { RoomMode } from './types'

// Keep all geometry, materials and camera projection real. Only drawing needs GPU/canvas substitutes in jsdom.
const gpu = vi.hoisted(() => ({
  draw: vi.fn<(scene: Scene) => void>(),
  release: vi.fn(),
  lose: vi.fn(),
}))
vi.mock('three', async (importOriginal) => ({
  ...(await importOriginal<typeof import('three')>()),
  WebGLRenderer: class {
    capabilities = { getMaxAnisotropy: () => 1 }
    extensions = { has: (id: string) => id === 'WEBGL_lose_context' }
    shadowMap = {}
    setClearColor = vi.fn()
    setDrawingBufferSize = vi.fn()
    getContext = () => ({ isContextLost: () => false })
    render = gpu.draw
    dispose = gpu.release
    forceContextLoss = gpu.lose
  },
}))

function setup() {
  vi.clearAllMocks()
  const noop = () => undefined
  const gradient = () => ({ addColorStop: noop })
  const fillText = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    save: noop,
    restore: noop,
    scale: noop,
    createLinearGradient: gradient,
    createRadialGradient: gradient,
    fillRect: noop,
    roundRect: noop,
    beginPath: noop,
    arc: noop,
    fill: noop,
    stroke: noop,
    moveTo: noop,
    clip: noop,
    lineTo: noop,
    closePath: noop,
    bezierCurveTo: noop,
    clearRect: noop,
    measureText: (title: string) => ({ width: title.length * 18 }),
    fillText,
  } as unknown as CanvasRenderingContext2D)
  const canvas = document.createElement('canvas')
  Object.defineProperties(canvas, { clientWidth: { value: 980 }, clientHeight: { value: 580 } })
  const room = createRoomScene(canvas)
  const view: RoomMode = {
    angle: 29,
    elev: 20,
    close: false,
    night: false,
    lamp: false,
    moving: false,
    unlocked: Array(8).fill(false),
    books: [],
  }
  return { room, canvas, view, fillText }
}

describe('cabinet 3D scene', () => {
  it('keeps empty shelves unlabelled and projects just the visible objects as books and relics change', () => {
    const { room, view, fillText } = setup()
    const keys = () => room.render(view).map((hit) => hit.key)
    const empty = keys()
    expect(empty.filter((key) => key.startsWith('r'))).toHaveLength(8)
    expect(empty.filter((key) => !key.startsWith('r'))).toEqual(['desk', 'all', 'lamp'])
    expect(fillText).not.toHaveBeenCalled()

    const scene = gpu.draw.mock.calls[0]![0]
    const visibleMeshes = () => {
      const visible = new Set<Mesh>()
      scene.traverseVisible((node) => {
        if (node instanceof Mesh) visible.add(node)
      })
      return visible
    }
    const locked = visibleMeshes()
    view.unlocked[3] = true
    expect(keys()).toEqual(empty)
    const unlocked = visibleMeshes()
    expect([...locked].some((mesh) => !unlocked.has(mesh))).toBe(true)
    expect([...unlocked].some((mesh) => !locked.has(mesh))).toBe(true)

    view.books = ['Туман', 'Река', 'Лето', 'Полночь']
    expect(keys().filter((key) => key.startsWith('m'))).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(fillText.mock.calls.map((args) => args[0])).toEqual(view.books)
    view.close = true
    view.angle = 8
    view.elev = 8
    expect(keys().filter((key) => !key.startsWith('r'))).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(fillText).toHaveBeenCalledTimes(4)
    view.books = []
    expect(keys().filter((key) => key.startsWith('m'))).toEqual([])
    view.close = false
    view.night = true
    view.lamp = true
    const hits = room.render(view)
    expect(
      hits.every((hit) => hit.x > 0 && hit.x < 1 && hit.y > 0 && hit.y < 1 && hit.width > 0 && hit.height > 0),
    ).toBe(true)
    const lamp = scene.getObjectByProperty('type', 'PointLight') as PointLight
    expect(lamp.intensity).toBeGreaterThan(0)
    view.lamp = false
    room.render(view)
    expect(lamp.intensity).toBe(0)
    room.dispose()
  })

  it('releases hidden and visible textures once and retires only disconnected contexts', async () => {
    const disposeTexture = vi.spyOn(CanvasTexture.prototype, 'dispose')
    const { room, view, canvas } = setup()
    document.body.append(canvas)
    room.render(view)
    room.dispose()
    room.dispose()
    canvas.remove()
    await Promise.resolve()
    expect(disposeTexture).toHaveBeenCalled()
    expect(new Set(disposeTexture.mock.contexts).size).toBe(disposeTexture.mock.calls.length)
    expect(gpu.release).toHaveBeenCalledTimes(1)
    expect(gpu.lose).toHaveBeenCalledTimes(1)
    expect(room.render(view)).toEqual([])

    const next = setup()
    document.body.append(next.canvas)
    next.room.dispose()
    await Promise.resolve()
    expect(gpu.lose).not.toHaveBeenCalled()
    next.canvas.remove()
  })
})
