import * as T from 'three'
import { drawBookCover } from './cover'
import type { furnishRoom } from './furnishings'
import type { Primitives } from './primitives'
import { makeRelic } from './relicModels'
import type { RoomMode } from './types'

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

  const volumes = ['#265897', '#197871', '#b75239', '#62469a'].map((spineColor, i) => {
    const texture = paint(325, 445)
    const x = ((i % 2) - 0.5) * 0.783 - 0.024
    const g = sub(library, x, levels[Math.floor(i / 2)]! + 0.006, 0.137)
    g.visible = false
    g.rotation.y = 0.045
    g.scale.setScalar(1.15)
    shade(g, 0, 0.007, 0.01, 0.95, 0.56, 0.395)
    const holder = sub(g, 0, 0.004, -0.018)
    holder.rotation.x = -0.113
    box(holder, 0, 0.391, 0, 0.581, 0.772, 0.141, '#eae3d5', 0.02)
    for (const z of [-0.078, 0.078]) box(holder, 0, 0.391, z, 0.597, 0.774, 0.035, spineColor, 0.017)
    box(holder, -0.273, 0.391, 0.002, 0.078, 0.782, 0.191, spineColor, 0.023)
    illustration(holder, 0.009, 0.395, 0.098, 0.551, 0.739, texture, 0.115)
    const tag = sub(holder, 0.178, 0.723, 0.12)
    box(tag, 0, 0, 0, 0.104, 0.146, 0.014, '#e8ae43', 0.005)
    ball(tag, 0, 0, 0.011, 0.031, 0.031, 0.01, '#fff2bf')
    point('m' + i, g, 0, 0.402, 0.064, 0.685, 0.997)
    return { group: g, texture, title: undefined as string | undefined }
  })

  function update(mode: RoomMode) {
    let changed = false
    for (const { id, open, closed } of relics) {
      const unlocked = mode.unlocked[id] === true
      changed ||= open.visible !== unlocked
      open.visible = unlocked
      closed.visible = !unlocked
    }
    volumes.forEach((volume, i) => {
      const title = mode.books[i]
      if (volume.title === title) return
      const { group, texture } = volume
      changed ||= group.visible !== (title !== undefined)
      group.visible = title !== undefined
      volume.title = title
      const canvas = texture.image
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Book cover context unavailable')
      if (title === undefined) ctx.clearRect(0, 0, canvas.width, canvas.height)
      else drawBookCover(ctx, canvas.width, canvas.height, i, title)
      texture.needsUpdate = true
    })
    return changed
  }
  return { anchors, update }
}
