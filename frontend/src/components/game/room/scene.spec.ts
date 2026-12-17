import { Box3, CanvasTexture, Mesh, MeshBasicMaterial, MeshStandardMaterial, PointLight, Scene, Vector2 } from 'three'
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
  const drawImage = vi.fn()
  const rotate = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    save: noop,
    restore: noop,
    scale: noop,
    translate: noop,
    rotate,
    drawImage,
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
  return { room, canvas, view, fillText, drawImage, rotate }
}

describe('cabinet 3D scene', () => {
  it('keeps the laptop clear of the sill and the planter supported by it', () => {
    const { room, view } = setup()
    room.render(view)
    const scene = gpu.draw.mock.calls[0]![0]
    const bounds = (name: string) => new Box3().setFromObject(scene.getObjectByName(name)!, true)
    const sill = bounds('window-sill')
    const saucer = bounds('window-saucer')
    expect(bounds('laptop-lid').min.x).toBeGreaterThan(sill.max.x)
    expect(saucer.min.y).toBeCloseTo(sill.max.y, 5)
    for (const axis of ['x', 'z'] as const) {
      expect(saucer.min[axis]).toBeGreaterThan(sill.min[axis])
      expect(saucer.max[axis]).toBeLessThan(sill.max[axis])
    }
    room.dispose()
  })

  it('shifts distant scenery more than the foreground and reuses the layers until nightfall', () => {
    const { room, view } = setup()
    room.render(view)
    const scene = gpu.draw.mock.calls[0]![0]
    const maps = [0, 1, 2, 3].map(index => {
      const plane = scene.getObjectByName('window-layer-' + index) as Mesh
      return (plane.material as MeshBasicMaterial).map!
    })
    const centers = () => maps.map(m => new Vector2(0.5, 0.5).applyMatrix3(m.matrix))
    const start = centers()
    const versions = maps.map(m => m.version)
    view.angle = 57
    view.moving = true
    room.render(view)
    const offsets = centers().map((p, i) => p.distanceTo(start[i]!))
    expect(offsets[3]).toBeGreaterThan(0)
    for (let i = 1; i < offsets.length; i++) expect(offsets[i - 1]).toBeGreaterThan(offsets[i]!)
    expect(maps.map(m => m.version)).toEqual(versions)
    view.moving = false
    view.night = true
    room.render(view)
    room.render(view)
    expect(maps.map(m => m.version)).toEqual(versions.map(v => v + 1))
    room.dispose()
  })

  it('keeps empty shelves unlabelled and projects just the visible objects as books and relics change', () => {
    const { room, view, fillText, rotate } = setup()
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

    const titles = ['Туман', 'Река', 'Лето', 'Полночь']
    view.books = titles.map((title, cover) => ({ title, cover }))
    expect(keys().filter((key) => key.startsWith('m'))).toEqual(['m0', 'm1', 'm2', 'm3'])
    // Both the outward-facing spine and the default jacket carry the title.
    expect(fillText.mock.calls.map((args) => args[0])).toEqual(titles.flatMap(title => [title, title]))
    expect(rotate).toHaveBeenCalledWith(-Math.PI / 2)
    view.close = true
    view.library = true
    view.angle = 8
    view.elev = 8
    expect(keys().filter((key) => !key.startsWith('r'))).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(fillText).toHaveBeenCalledTimes(8)
    view.books = []
    expect(keys().filter((key) => key.startsWith('m'))).toEqual([])
    view.close = false
    view.library = false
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

  it('packs two rows of eight separate spines and hides books from the previous page', () => {
    const { room, view, rotate } = setup()
    view.close = true
    view.library = true
    view.angle = 8
    view.elev = 8
    view.books = Array.from({ length: 16 }, (_, i) => ({ title: 'Том ' + i, cover: i % 4 }))
    const spines = () => room.render(view).filter(hit => hit.key.startsWith('m'))
    const full = spines()
    expect(full.map(hit => hit.key)).toEqual(view.books.map((_, i) => 'm' + i))
    for (let i = 0; i < full.length; i++) {
      const current = full[i]!
      if (i % 8) expect(current.x - full[i - 1]!.x).toBeGreaterThan(current.width / 2)
      if (i >= 8) expect(current.y).toBeGreaterThan(full[i - 8]!.y + current.height / 2)
      expect(current.width).toBeLessThan(current.height / 3)
    }
    expect(rotate).toHaveBeenCalledTimes(16)
    view.books = [{ title: 'Том 17', cover: 0 }]
    expect(spines().map(hit => hit.key)).toEqual(['m0'])
    expect(rotate).toHaveBeenCalledTimes(17)
    room.dispose()
  })

  it('repaints changed artwork on same-title books without tinting other volumes or redrawing on rotation', () => {
    const { room, view, drawImage, rotate } = setup()
    const image = document.createElement('canvas')
    const artwork = { image, color: '#89a7a5' }
    view.books = [{ title: 'Путь', cover: 0 }, { title: 'Путь', cover: 0 }]
    room.render(view)
    const scene = gpu.draw.mock.calls[0]![0]
    const clothMeshes = (color: string) => {
      const found: Mesh[] = []
      scene.traverseVisible(node => {
        if (node instanceof Mesh && node.material instanceof MeshStandardMaterial &&
          node.material.color.getHexString() === color) found.push(node)
      })
      return found
    }
    const original = clothMeshes('265897')
    expect(original.length).toBeGreaterThanOrEqual(6)
    view.books[1]!.artwork = artwork
    room.render(view)
    expect(drawImage).toHaveBeenCalledWith(image, 0, 0, expect.any(Number), expect.any(Number))
    expect(clothMeshes('89a7a5')).toHaveLength(3)
    expect(clothMeshes('265897')).toHaveLength(original.length - 3)
    expect(rotate).toHaveBeenCalledTimes(3)
    view.angle = 12
    room.render(view)
    expect(drawImage).toHaveBeenCalledTimes(1)
    const replacement = document.createElement('canvas')
    view.books[1]!.artwork = { ...artwork, image: replacement }
    room.render(view)
    expect(drawImage).toHaveBeenCalledTimes(2)
    expect(drawImage.mock.lastCall?.[0]).toBe(replacement)
    expect(rotate).toHaveBeenCalledTimes(3)
    delete view.books[1]!.artwork
    room.render(view)
    expect(clothMeshes('265897')).toEqual(original)
    expect(rotate).toHaveBeenCalledTimes(4)
    room.dispose()
  })

  it('fits long spine labels to two lines without splitting Unicode characters', () => {
    const { room, view, fillText } = setup()
    const artwork = { image: document.createElement('canvas'), color: '#493b21' }
    const title = '海🌊'.repeat(100)
    view.books = [{ title, cover: 0, artwork }]
    room.render(view)
    const lines = fillText.mock.calls.map(([line]) => line)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toMatch(/…$/)
    expect(lines.join('')).toMatch(/^[海🌊]+…$/u)
    expect(view.books[0]!.title).toBe(title)
    room.dispose()
  })

  it('releases hidden and visible textures once and retires only disconnected contexts', async () => {
    const disposeTexture = vi.spyOn(CanvasTexture.prototype, 'dispose')
    const disposeMaterial = vi.spyOn(MeshStandardMaterial.prototype, 'dispose')
    const { room, view, canvas } = setup()
    document.body.append(canvas)
    view.books = Array.from({ length: 16 }, (_, i) => ({ title: 'Том ' + i, cover: i % 4 }))
    room.render(view)
    view.books = view.books.slice(0, 1)
    room.render(view)
    room.dispose()
    room.dispose()
    canvas.remove()
    await Promise.resolve()
    expect(disposeTexture.mock.calls.length).toBeGreaterThanOrEqual(32)
    expect(new Set(disposeTexture.mock.contexts).size).toBe(disposeTexture.mock.calls.length)
    expect(disposeMaterial.mock.calls.length).toBeGreaterThanOrEqual(16)
    expect(new Set(disposeMaterial.mock.contexts).size).toBe(disposeMaterial.mock.calls.length)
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
