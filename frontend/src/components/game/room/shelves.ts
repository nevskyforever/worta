import * as T from 'three'
import { bindingColors, drawBookCover } from './cover'
import type { furnishRoom } from './furnishings'
import { booksPerShelf, shelfSize } from './library'
import type { Primitives } from './primitives'
import { makeRelic } from './relicModels'
import { drawSpine } from './spine'
import type { RoomBook, RoomMode } from './types'

interface Anchor {
  key: string
  center: T.Vector3
  width: number
  height: number
  parent: T.Group
}

export function createDisplays(room: ReturnType<typeof furnishRoom>, shapes: Primitives) {
  const { pc, book, lamp, library, cupboard, tiers, levels } = room
  const { sub, box, cyl, hoop, ball, shade, paint, illustration } = shapes
  const relics: { id: number; open: T.Group; closed: T.Group }[] = []
  const anchors: Anchor[] = []
  // Furniture never moves. Project these fixed world coordinates through the camera on each view change.
  function point(key: string, parent: T.Group, x: number, y: number, z: number, width: number, height: number) {
    anchors.push({ key, parent, center: parent.localToWorld(new T.Vector3(x, y, z)), width, height })
  }
  point('desk', pc, 0, 0.355, -0.18, 1.22, 1.32)
  point('all', book, 0, 0.245, 0, 0.825, 0.648)
  point('lamp', lamp, 0, 0.68, 0, 0.66, 0.85)

  function locked(g: T.Group) {
    cyl(g, 0, 0.056, 0, 0.273, 0.31, 0.095, '#ad9e92')
    cyl(g, 0, 0.126, 0, 0.239, 0.254, 0.052, '#f3e8d5')
    const lock = sub(g, 0, 0.129, 0)
    lock.rotation.y = 0.28
    hoop(lock, 0, 0.355, 0, 0.126, 0.035, '#8090a9')
    box(lock, 0, 0.17, 0, 0.418, 0.308, 0.187, '#bfc9dc', 0.055)
    ball(lock, 0, 0.193, 0.089, 0.045, 0.045, 0.014, '#575d70')
    box(lock, 0, 0.137, 0.092, 0.032, 0.075, 0.019, '#575d70', 0.009)
  }

  for (const [i, id] of [0, 1, 2, 3, 5, 6, 4, 7].entries()) {
    const x = ((i % 4) - 1.5) * 1.092,
      y = tiers[Math.floor(i / 4)]!
    const spot = sub(cupboard, x, y + 0.002, 0.18)
    spot.scale.setScalar(0.958)
    const open = sub(spot),
      closed = sub(spot)
    makeRelic(shapes, open, id)
    locked(closed)
    shade(spot, 0, 0.007, 0, 1.093, 0.61, 0.41)
    relics.push({ id, open, closed })
    point('r' + id, spot, 0, 0.396, 0, 0.92, 0.914)
  }

  const widths = [
    0.206, 0.184, 0.224, 0.19, 0.207, 0.185, 0.217, 0.198,
    0.21, 0.188, 0.206, 0.211, 0.202, 0.192, 0.204, 0.189,
  ]
  const heights = [
    0.979, 0.902, 1.015, 0.959, 0.892, 0.934, 0.982, 0.918,
    0.96, 0.891, 1.012, 0.979, 0.932, 0.966, 0.985, 0.915,
  ]

  function makeVolume(slot: number) {
    const row = Math.floor(slot / booksPerShelf)
    const span = widths[slot]!
    const h = heights[slot]!, w = span - 0.004, d = 0.539 + (h - 0.9) * 0.39
    const x = -0.821 + widths.slice(row * booksPerShelf, slot).reduce((a, b) => a + b, 0) + span / 2
    const g = sub(library, x, levels[row]! + 0.003, 0.32 - ((slot * 7) % 5) * 0.006)
    g.visible = false
    shade(g, 0, 0.002, -0.21, span * 1.8, 0.66, 0.4)
    box(g, 0, h * 0.5, -d * 0.51, w - 0.032, h - 0.036, d - 0.034, '#f1e7cd', 0.008)
    for (let q = -1; q <= 1; q++) {
      box(g, q * w * 0.21, h - 0.016, -d * 0.48, 0.0013, 0.0018, d - 0.07, '#e1d6be', 0.001)
    }

    // One independently tinted cloth material per slot, shared by its spine and both boards.
    const cloth = new T.MeshStandardMaterial({ roughness: 0.79, metalness: 0.015 })
    for (const dir of [-1, 1]) {
      box(g, dir * (w - 0.016) * 0.5, h * 0.5, -d * 0.5, 0.016, h, d, cloth, 0.0075)
    }
    const jacket = paint(325, 445)
    const front = illustration(g, w / 2 + 0.001, h * 0.5, -d * 0.515, d - 0.043, h - 0.034, jacket, 0.08)
    front.rotation.y = Math.PI / 2
    box(g, 0, h * 0.5, -0.012, w, h, 0.064, cloth, 0.017)
    const spine = paint(210, Math.round((210 * h) / w))
    illustration(g, 0, h * 0.5, 0.02025, w - 0.014, h - 0.014, spine, 0.215)
    point('m' + slot, g, 0, h * 0.5, 0.023, w * 0.923, h * 0.965)
    // The rest of the room uses fixed world matrices. Commit the new book's transform once.
    g.updateMatrixWorld(true)

    let lastTitle: string | undefined
    let lastColor: string | undefined
    let lastCover: number | undefined
    let lastImage: HTMLCanvasElement | undefined
    return (next: RoomBook | undefined) => {
      const wasVisible = g.visible
      g.visible = !!next
      if (next) {
        const color = next.artwork?.color ?? bindingColors[next.cover] ?? bindingColors[0]
        if (lastTitle !== next.title || lastColor !== color) {
          cloth.color.set(color)
          const canvas = spine.image
          drawSpine(canvas.getContext('2d')!, canvas.width, canvas.height, next.title, color, slot)
          spine.needsUpdate = true
          lastColor = color
        }
        if (lastTitle !== next.title || lastCover !== next.cover || lastImage !== next.artwork?.image) {
          const canvas = jacket.image
          drawBookCover(canvas.getContext('2d')!, canvas.width, canvas.height, next.cover, next.title, next.artwork)
          jacket.needsUpdate = true
        }
      }
      lastTitle = next?.title
      lastCover = next?.cover
      lastImage = next?.artwork?.image
      return wasVisible !== g.visible
    }
  }

  // Allocate textures only as new positions fill. Reuse the slots on subsequent pages.
  const volumes: ReturnType<typeof makeVolume>[] = []

  function update(mode: RoomMode) {
    let changed = false
    for (const { id, open, closed } of relics) {
      const unlocked = mode.unlocked[id] === true
      changed ||= open.visible !== unlocked
      open.visible = unlocked
      closed.visible = !unlocked
    }
    while (volumes.length < Math.min(mode.books.length, shelfSize)) volumes.push(makeVolume(volumes.length))
    volumes.forEach((updateBook, i) => {
      if (updateBook(mode.books[i])) changed = true
    })
    return changed
  }
  return { anchors, update }
}
