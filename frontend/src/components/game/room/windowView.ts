import * as T from 'three'
import type { Primitives } from './primitives'
import type { RoomMode } from './types'

// World-space scenic layers projected through the same opening. The window
// clips them, so they never protrude behind the outer wall of the miniature.
const width = 1024,
  height = 832
// Distance beyond the window in texture coordinates, farthest first.
const depths = [293, 168, 84, 26] as const
type Paint = string | CanvasGradient

function drawLayer(c: CanvasRenderingContext2D, layer: number, night: boolean) {
  c.save()
  c.clearRect(0, 0, width, height)
  c.translate(width / 2, (height - 500) / 2)
  let seed = 193
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const color = (day: string, dark: string) => (night ? dark : day)
  function grad(y: number, end: number, ...stops: string[]) {
    const g = c.createLinearGradient(0, y, 0, end)
    stops.forEach((s, i) => g.addColorStop(i / (stops.length - 1), s))
    return g
  }
  function poly(fill: Paint, ...xy: number[]) {
    c.beginPath()
    for (let k = 0; k < xy.length; k += 2) c.lineTo(xy[k]!, xy[k + 1]!)
    c.fillStyle = fill
    c.fill()
  }
  function disc(x: number, y: number, r: number, fill: Paint) {
    c.fillStyle = fill
    c.beginPath()
    c.arc(x, y, r, 0, Math.PI * 2)
    c.fill()
  }

  if (layer === 0) {
    c.fillStyle = night
      ? grad(-60, 285, '#101e48', '#344986', '#bb91ac')
      : grad(-42, 290, '#65b9ec', '#b2e3fa', '#ffedca', '#ffbc87')
    c.fillRect(-512, -166, width, height)
    if (night) {
      for (let i = 0; i < 160; i++) disc(rand() * 950 - 475, rand() * 276 - 74, rand() * 1.25 + 0.35, '#fff6dbce')
    } else {
      for (const [x, y, s] of [
        [-325, 90, 1.3],
        [-208, 127, 1.1],
        [70, 91, 0.82],
        [250, 116, 1.5],
        [-80, 63, 0.7],
      ] as const) {
        c.save()
        c.translate(x, y)
        c.scale(s, s)
        c.fillStyle = grad(-24, 4, '#ffffffdc', '#fff6ed44')
        c.beginPath()
        c.moveTo(-54, 4)
        c.bezierCurveTo(-34, -8, -23, 3, -15, -9)
        c.bezierCurveTo(3, -36, 27, -16, 29, -7)
        c.bezierCurveTo(52, -12, 49, 0, 81, 3)
        c.fill()
        c.restore()
      }
    }
    const glow = c.createRadialGradient(13, 144, 30, 13, 144, 117)
    glow.addColorStop(0, color('#fffaadce', '#a7ccff68'))
    glow.addColorStop(1, color('#fff6a200', '#b9c9ff00'))
    disc(13, 144, 117, glow)
    disc(13, 144, night ? 23 : 32, color('#fff9cf', '#fff8de'))
  }

  if (layer === 1) {
    poly(
      color('#bbcee1', '#596095'),
      -512, 231, -419, 116, -370, 181, -270, 134, -149, 225, -27, 179, 35, 224, 92, 191,
      156, 217, 264, 139, 337, 193, 428, 138, 512, 161, 512, 300, -512, 300,
    )
    function peak(x: number, y: number, s: number, direction: number) {
      c.save()
      c.translate(x, y)
      c.scale(direction * s, s)
      c.beginPath()
      c.moveTo(-262, 200)
      c.lineTo(-121, 71)
      c.lineTo(-98, 79)
      c.lineTo(-63, 53)
      c.lineTo(-49, 56)
      c.lineTo(0, 0)
      c.lineTo(39, 43)
      c.lineTo(52, 40)
      c.lineTo(89, 84)
      c.lineTo(108, 79)
      c.lineTo(272, 200)
      c.clip()
      c.fillStyle = grad(0, 136, color('#5483b4', '#35447c'), color('#b4cee3', '#7076a2'))
      c.fillRect(-280, 0, 560, 201)
      poly(color('#a5c9e6', '#667db4'), 0, 0, 66, 8, 172, 93, 164, 169, 38, 95, 13, 56, 22, 47)
      poly(color('#7ca3c8', '#444f80'), -152, 140, -40, 40, -62, 91, -28, 77)
      poly(color('#d1ebfa', '#a4b9e9'), -90, 20, 0, -13, 15, 37, -1, 26, -18, 42, -17, 32, -42, 54, -38, 37)
      poly(color('#fff4e2', '#cddeff'), 0, 0, 66, 11, 75, 73, 53, 53, 46, 61, 23, 33, 23, 44, 7, 26, 12, 24)
      c.restore()
    }
    peak(-316, 149, 1, 1)
    peak(313, 137, 0.93, -1)
    peak(148, 151, 0.99, -1)
    peak(-114, 139, 1.13, 1)
    const water = grad(283, 537, color('#fcf1d8', '#a996bc'), color('#91d8e6', '#536aa1'), color('#519fba', '#172958'))
    c.fillStyle = water
    c.fillRect(-512, 283, width, 390)
    for (let k = 0; k < 150; k++) {
      const h = rand()
      c.fillStyle = color('#fcffff77', '#a6bfe866')
      c.fillRect(rand() * 914 - 457, 284 + h * 170, 6 + rand() * 55, 1 + rand() * 1.8)
    }
    for (let k = 0; k < 31; k++) {
      c.fillStyle = color('#fffddecc', '#ffeed577')
      c.fillRect(6 + (rand() - 0.5) * (28 + k * 1.6), 285 + k * 3.1, 5 + rand() * 19, 1 + rand() * 1.6)
    }
  }

  function pine(x: number, y: number, h: number, fill: Paint, rim?: Paint) {
    c.save()
    c.translate(x, y - h)
    c.scale(h / 100, h / 100)
    c.fillStyle = fill
    c.fillRect(-1.6, 60, 3.2, 40)
    for (let j = 0; j < 5; j++) {
      const w = 7 + j * 2.7
      const t = 13 * j,
        b = 28 + j * 14
      poly(fill, -w, b, -w * 0.6, b - 10, -w * 0.73, b - 9, 0, t, w * 0.75, b - 9, w * 0.6, b - 10, w, b, 0, b - 2)
      if (rim) poly(rim, 0, t, w * 0.74, b - 9, w * 0.6, b - 10, w, b, w * 0.52, b - 4, w * 0.14, b - 10)
    }
    c.restore()
  }

  if (layer === 2) {
    poly(
      grad(188, 296, color('#407ca0', '#253364'), color('#82b6c8', '#465887')),
      -512, 160, -382, 233, -275, 208, -195, 230, -103, 263, -48, 268, 30, 287, -512, 287,
    )
    poly(color('#508bab', '#3b467a'), 512, 184, 383, 214, 309, 194, 228, 237, 157, 243, 57, 282, -25, 292, 512, 292)
    for (const side of [-1, 1]) {
      const ink = side < 0 ? color('#397a91', '#2e4371') : color('#2e6c84', '#253660')
      const shore = side < 0 ? 313 : 333
      const start = side < 0 ? 47 : 97
      for (let x = start; x < 516; x += 2) {
        const y = shore - (x - start) * 0.28 - 3 * Math.sin((x - start) * 0.044)
        c.fillStyle = ink
        c.fillRect(x * side, y, 3, shore - y)
        pine(x * side, y + 5, Math.min(x - start, 33) * (0.2 + rand() * 0.65), ink)
      }
    }
  }

  if (layer === 3) {
    for (const side of [-1, 1]) {
      c.save()
      c.scale(side, 1)
      const shadow = color('#1c4c62', '#102244')
      const tip = color('#427e7d', '#294570')
      poly(shadow, 37, 451, 189, 378, 254, 369, 391, 298, 512, 272, 512, 680, 37, 680)
      for (let x = 81; x < 530; x += 11) {
        const h = Math.min(115, x - 76) * (0.3 + rand() * 0.55)
        pine(x, 471 - x * 0.35, h, shadow, tip)
      }
      pine(183, 427, side === 1 ? 163 : 120, shadow, tip)
      pine(241, 411, side === 1 ? 129 : 201, shadow, tip)
      pine(336, 400, side === 1 ? 214 : 148, shadow, tip)
      pine(393, 349, 115, shadow, tip)
      c.restore()
    }
    poly(color('#1c4c62', '#102244'), -512, 510, -95, 423, 65, 404, 512, 498, 512, 680, -512, 680)
  }
  c.restore()
}

export function createWindowView(win: T.Group, shapes: Primitives, resolution: number) {
  const layers = depths.map((depth, i) => {
    const texture = shapes.paint(width * resolution, height * resolution)
    const context = texture.image.getContext('2d')!
    context.scale(resolution, resolution)
    texture.matrixAutoUpdate = false
    const material = new T.MeshBasicMaterial({ map: texture, transparent: i > 0, depthWrite: i === 0 })
    const plane = shapes.sheet(win, 0, 0, 0.012 + i * 0.001, 3.83, 2.18, material, 0)
    plane.name = 'window-layer-' + i
    plane.receiveShadow = false
    plane.renderOrder = i
    return { texture, depth, context }
  })
  let wasNight: boolean | undefined
  return (mode: RoomMode) => {
    const a = T.MathUtils.degToRad(mode.angle)
    const e = T.MathUtils.degToRad(mode.elev)
    const yaw = Math.sin(T.MathUtils.degToRad(40) - a)
    const pitch = Math.sin(e) - Math.sin(T.MathUtils.degToRad(15))
    // Project the glass into camera space. The shear keeps the horizon level,
    // the sun round, and the distant peaks moving independently of nearby pines.
    const sx = 880 * Math.sin(a)
    const sy = 500 * Math.cos(e)
    const shear = 880 * Math.cos(a) * Math.sin(e)
    layers.forEach(({ texture, depth, context }, i) => {
      if (wasNight !== mode.night) {
        drawLayer(context, i, mode.night)
        texture.needsUpdate = true
      }
      texture.matrix.set(
        sx / width, 0, 0.5 + (depth * yaw - sx * 0.5) / width,
        shear / height, sy / height, 0.5 - (depth * pitch + (sy + shear) * 0.5) / height,
        0, 0, 1,
      )
    })
    wasNight = mode.night
  }
}
