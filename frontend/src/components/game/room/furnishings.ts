import * as T from 'three'
import type { Primitives } from './primitives'
import type { RoomMode } from './types'
import { createWindowView } from './windowView'

const pi = Math.PI
function landscape(c: CanvasRenderingContext2D, w: number, h: number, night = false, logo = false) {
  const grad = c.createLinearGradient(0, 0, 0, h)
  grad.addColorStop(0, night ? '#192457' : logo ? '#6cbaef' : '#8fcdf7')
  grad.addColorStop(0.7, night ? '#766695' : logo ? '#b8e3f7' : '#ffe6c4')
  grad.addColorStop(1, night ? '#aa8375' : '#ffd09d')
  c.fillStyle = grad
  c.fillRect(0, 0, w, h)
  if (night)
    for (let i = 0; i < 40; i++) {
      c.fillStyle = '#fff0c1'
      c.beginPath()
      c.arc(((i * 0.714) % 1) * w, ((i * 0.31) % 1) * h * 0.49, 1.4 + (i % 3) * 0.6, 0, pi * 2)
      c.fill()
    }
  c.fillStyle = night ? '#fff5ce' : logo ? '#ffcd51' : '#ffedaa'
  c.beginPath()
  c.arc(w * (logo ? 0.5 : 0.69), h * (logo ? 0.45 : 0.31), w * (logo ? 0.218 : 0.088), 0, 2 * pi)
  c.fill()
  function poly(points: [number, number][], color: string) {
    c.beginPath()
    for (const [x, y] of points) c.lineTo(x * w, y * h)
    c.closePath()
    c.fillStyle = color
    c.fill()
  }
  if (logo) {
    poly(
      [
        [0, 0.87],
        [0.5, 0.37],
        [1, 0.87],
        [1, 1],
        [0, 1],
      ],
      '#2a5ab2',
    )
    poly(
      [
        [0, 0.87],
        [0.5, 0.37],
        [0.5, 1],
        [0, 1],
      ],
      '#4289d7',
    )
    poly(
      [
        [0.5, 0.37],
        [0.5, 1],
        [0.35, 0.55],
      ],
      '#75c2ed',
    )
    poly(
      [
        [0, 1],
        [0, 0.81],
        [0.45, 1],
      ],
      '#234187',
    )
    return
  }
  const bands: readonly [string, string, string, string] = night
    ? ['#626292', '#414d83', '#313d6d', '#21335c']
    : (['#b4cce1', '#86b0d1', '#5286b0', '#336080'] as const)
  poly(
    [
      [0, 0.53],
      [0.22, 0.35],
      [0.38, 0.46],
      [0.55, 0.29],
      [0.72, 0.47],
      [0.85, 0.3],
      [1, 0.43],
      [1, 1],
      [0, 1],
    ],
    bands[0],
  )
  poly(
    [
      [0, 0.48],
      [0.16, 0.52],
      [0.32, 0.37],
      [0.59, 0.67],
      [0.8, 0.47],
      [1, 0.54],
      [1, 1],
      [0, 1],
    ],
    bands[1],
  )
  poly(
    [
      [0, 0.54],
      [0.38, 0.7],
      [0.73, 0.54],
      [1, 0.6],
      [1, 1],
      [0, 1],
    ],
    bands[2],
  )
  poly(
    [
      [0, 0.68],
      [1, 0.68],
      [1, 1],
      [0, 1],
    ],
    night ? '#3e5b90' : '#94d4e9',
  )
  for (let i = 0; i < 19; i++) {
    const x = (i * 0.74) % 1,
      y = 0.7 + ((i * 0.23) % 1) * 0.25
    c.fillStyle = night ? '#7d8abd' : '#c3edf7'
    c.fillRect(x * w, y * h, w * 0.065, 2)
  }
  poly(
    [
      [0, 0.6],
      [0.26, 0.77],
      [0.6, 0.89],
      [0.72, 1],
      [0, 1],
    ],
    bands[3],
  )
  poly(
    [
      [0.42, 1],
      [0.82, 0.79],
      [1, 0.68],
      [1, 1],
    ],
    bands[3],
  )
  for (let i = 0; i < 33; i++) {
    const x = (i * 0.37531) % 1,
      y = 0.66 + Math.min(x, 1 - x) * 0.58
    const s = 0.05 + ((i * 0.17) % 1) * 0.14
    poly(
      [
        [x - 0.036, y + 0.12],
        [x, y - s],
        [x + 0.036, y + 0.12],
      ],
      bands[3],
    )
  }
}

export function furnishRoom(scene: T.Scene, shapes: Primitives, shadowSize: number) {
  const { sub, box, cyl, mesh, ball, rod, hoop, shade, sheet, paint, illustration } = shapes
  const inkBlue = '#3855a1',
    walnut = '#aa6e42'
  const hemi = new T.HemisphereLight('#fff8f1', '#f6e1d8', 1.96)
  scene.add(hemi)
  const sun = new T.DirectionalLight('#fff0d6', 2.08)
  sun.position.set(-4, 9, 6)
  sun.castShadow = true
  scene.add(sun)
  Object.assign(sun.shadow.camera, { left: -7, right: 7, bottom: -7, top: 7, near: 0.5, far: 28 })
  sun.shadow.mapSize.set(shadowSize, shadowSize)
  sun.shadow.bias = -0.00022
  sun.shadow.normalBias = 0.012
  sun.shadow.radius = 5
  sun.shadow.blurSamples = 8
  const fill = new T.DirectionalLight('#dde9ff', 0.85)
  fill.position.set(6, 5, 3)
  scene.add(fill)
  const base = sub(scene)

  // Keep the planks and plant leaves in the same positions across visits.
  let seed = 1278
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
  const X = 4.15,
    Z = 2.48,
    H = 4.35
  const edge = '#edf0f8'
  box(base, 0, -0.205, 0, 8.52, 0.27, 5.18, '#d6d5e0', 0.075)
  box(base, 0, -0.091, 0, 8.5, 0.165, 5.15, '#edc79d', 0.045)
  box(base, 0, -0.04, 0, 8.31, 0.06, 4.97, '#c9a585')
  for (let i = 0; i < 14; i++) {
    let sp = -X
    for (let j = 0; sp < X - 0.002; j++) {
      const len = Math.min(X - sp, j ? 2.99 + rand() * 0.5 : 1.55 + (i % 3) * 0.84)
      const z = Z * ((i + 0.5) / 7 - 1)
      box(
        base,
        sp + len / 2,
        -0.019,
        z,
        len - 0.005,
        0.04,
        (2 * Z) / 14 - 0.006,
        ['#e2bc96', '#ebc8a4', '#edcba9', '#e8c19c'][Math.floor(rand() * 4)]!,
        0.005,
      )
      sp += len
    }
  }
  box(base, 0, H / 2, -Z - 0.04, 8.5, H + 0.05, 0.17, '#d4dff2', 0.028)
  box(base, -X - 0.03, H / 2, 0, 0.18, H + 0.05, 5.12, '#f5f2ee', 0.028).castShadow = false
  box(base, 0.04, 0.12, -Z + 0.07, 8.23, 0.23, 0.09, edge, 0.016)
  box(base, -4, 0.12, 0, 0.09, 0.23, 4.93, edge, 0.016)
  box(base, 0, H + 0.024, -Z - 0.035, 8.55, 0.085, 0.23, edge, 0.023)
  box(base, -X - 0.03, H + 0.024, 0, 0.226, 0.087, 5.17, edge, 0.02)
  box(base, -X - 0.03, H / 2, 2.52, 0.21, H + 0.07, 0.11, edge, 0.026)
  box(base, 4.2, H / 2, -2.52, 0.12, H + 0.07, 0.2, edge, 0.02)
  shade(scene, 0, -0.36, 0, 11.3, 7.15, 0.28)
  const ambient = paint(400, 300, (c, w, h) => {
    for (const [x0, y0, x1, y1, a] of [
      [0, 0, 0, 82, 0.24],
      [0, 0, 69, 0, 0.17],
    ] as const) {
      const gr = c.createLinearGradient(x0, y0, x1, y1)
      gr.addColorStop(0, 'rgba(57,30,27,' + a + ')')
      gr.addColorStop(0.45, 'rgba(57,30,27,.05)')
      gr.addColorStop(1, 'rgba(57,30,27,0)')
      c.fillStyle = gr
      c.fillRect(0, 0, w, h)
    }
  })
  sheet(
    base,
    0,
    0.006,
    0,
    8.3,
    4.96,
    new T.MeshBasicMaterial({ map: ambient, transparent: true, depthWrite: false }),
  )

  // Window, landscape and roller blind.
  const win = sub(base, -4.014, 2.739, 0.15)
  win.rotation.y = pi / 2
  const updateView = createWindowView(win, shapes, shadowSize === 1024 ? 0.5 : 1)
  for (const x of [-1.95, -0.73, 0.73, 1.95])
    box(win, x, 0, 0.073, Math.abs(x) > 1 ? 0.115 : 0.064, 2.3, 0.118, '#fffdf3', 0.013)
  for (const y of [-1.13, 0.64, 1.13]) box(win, 0, y, 0.07, 4, y === 0.64 ? 0.07 : 0.105, 0.146, '#fffdf3', 0.017)
  const sillThickness = 0.118
  const sill = box(win, 0, -1.16, 0.184, 4.18, sillThickness, 0.474, '#e1ba91', 0.025)
  sill.name = 'window-sill'
  box(win, 0, 1.09, 0.165, 4.03, 0.22, 0.21, '#eee1c8', 0.044)
  for (const y of [0.96, 0.91]) box(win, 0, y, 0.205, 4.04, 0.054, 0.096, '#f8ebd3', 0.016)
  rod(win, [1.78, 1, 0.22], [1.78, 0.22, 0.22], 0.011, '#ac8c75')
  ball(win, 1.78, 0.2, 0.22, 0.04, 0.063, 0.04, '#b68457')
  function plant(parent: T.Object3D, x: number, y: number, z: number, s: number, color: string, tall = false) {
    const g = sub(parent, x, y, z)
    g.scale.setScalar(s)
    shade(g, 0, 0.013, 0, 0.94, 0.76, 0.32)
    cyl(g, 0, 0.265, 0, 0.315, 0.23, 0.53, color, 40)
    cyl(g, 0, 0.49, 0, 0.335, 0.329, 0.105, color, 40)
    cyl(g, 0, 0.536, 0, 0.293, 0.293, 0.016, '#745241')
    const count = tall ? 15 : 11
    for (let i = 0; i < count; i++) {
      const angle = i * 2.399,
        rad = (tall ? 0.3 : 0.173) + rand() * 0.28,
        high = 0.56 + (tall ? 0.81 : 0.27) + rand() * (tall ? 0.85 : 0.33),
        x = Math.cos(angle) * rad,
        z = Math.sin(angle) * rad * (tall ? 0.82 : 0.63)
      const col = ['#4b9172', '#72b088', '#2d8063', '#80b477', '#5f9973'][i % 5]!
      rod(g, [Math.cos(angle) * 0.085, 0.514, Math.sin(angle) * 0.085], [x, high, z], 0.022, '#397759')
      const leaf = sub(g, x, high, z)
      leaf.rotation.y = -angle
      const l = ball(leaf, 0.055, 0.012, 0, tall ? 0.34 : 0.24, 0.051, tall ? 0.162 : 0.112, col)
      l.rotation.z = rand() * 0.84 - 0.11
      l.rotation.x = rand() * 0.9 - 0.45
    }
  }
  function stack(g: T.Object3D, x: number, y: number, z: number, s: number, n = 3) {
    const pile = sub(g, x, y, z)
    pile.scale.setScalar(s)
    for (let i = 0; i < n; i++) {
      const b = sub(pile, 0, 0.13 * i, 0)
      b.rotation.y = [-0.11, 0.07, -0.04, 0.2][i % 4]!
      const color = ['#344b8b', '#fbefd7', '#e47a55', '#81a796'][i % 4]!
      box(b, 0, 0.065, 0, 0.83, 0.128, 0.48, color, 0.018)
      box(b, 0.014, 0.066, 0.013, 0.8, 0.087, 0.465, '#f5eace', 0.012)
    }
    return pile
  }

  // Rug, desk and chair. Hide the desk and foreground plants in shelf view.
  const rug = sub(base, -0.25, 0.019, 0.71)
  const rugTex = paint(960, 480, (c, w, h) => {
    c.beginPath()
    c.roundRect(2, 2, 956, 476, 136)
    c.fillStyle = '#faf3e6'
    c.fill()
    c.strokeStyle = '#c2b9ae'
    c.lineWidth = 4
    c.stroke()
    c.beginPath()
    c.roundRect(21, 21, 918, 438, 116)
    c.strokeStyle = '#a1b6dc'
    c.lineWidth = 5
    c.stroke()
    c.clip()
    c.lineWidth = 15
    for (let i = 0; i < 5; i++) {
      c.beginPath()
      c.arc(980, 50, 157 + i * 27, 0, pi * 2)
      c.strokeStyle = '#abbfd7'
      c.stroke()
    }
    for (let i = 0; i < 4; i++) {
      c.beginPath()
      c.arc(-70, 530, 250 + i * 27, 0, pi * 2)
      c.strokeStyle = '#d9b38e'
      c.stroke()
    }
    c.globalAlpha = 0.16
    for (let i = 0; i < 14000; i++) {
      c.fillStyle = i % 2 ? '#ffffff' : '#80674f'
      c.fillRect(rand() * w, rand() * h, 2, 1.5)
    }
  })
  sheet(rug, 0, 0, 0, 5.13, 2.56, new T.MeshStandardMaterial({ map: rugTex, alphaTest: 0.5, roughness: 1 }))
  const foreground = sub(base)
  const desk = sub(foreground, -2.973, 0, 0.32)
  desk.rotation.y = pi / 2
  shade(desk, 0, 0.012, 0, 5.48, 2.42, 0.27)
  box(desk, 0, 1.155, 0, 3.75, 0.142, 1.55, '#e6bb8b', 0.048)
  box(desk, 0, 1.233, 0, 3.77, 0.035, 1.56, '#f1cc9f', 0.017)
  for (const side of [-1, 1])
    for (const s of [-1, 1]) {
      rod(desk, [side * 1.6, 1.11, s * 0.498], [side * 1.76, 0.04, s * 0.611], 0.075, walnut)
      shade(desk, side * 1.76, 0.013, s * 0.611, 0.4, 0.4, 0.29)
    }
  box(desk, 0, 0.961, 0.05, 3.28, 0.25, 1.26, '#c89465', 0.024)
  for (const x of [-0.815, 0.815]) {
    box(desk, x, 0.963, 0.698, 1.6, 0.227, 0.075, '#e8c394', 0.019)
    box(desk, x, 0.985, 0.758, 0.39, 0.042, 0.065, '#967357', 0.013)
  }
  const top = sub(desk, 0, 1.254, 0)
  box(top, -0.15, 0.014, 0.063, 1.86, 0.03, 1.31, '#91a7c6', 0.012)
  const pc = sub(top, -0.108, 0.029, 0.108)
  pc.rotation.y = -0.21
  shade(pc, 0, 0.002, 0, 1.73, 1.325, 0.43)
  box(pc, 0, 0.032, 0, 1.32, 0.064, 0.888, '#d9dce6', 0.026)
  box(pc, 0, 0.066, 0.236, 0.464, 0.008, 0.25, '#a2acbb', 0.003)
  box(pc, 0, 0.07, -0.153, 1.16, 0.018, 0.377, '#46526e', 0.007)
  for (let i = -5; i < 6; i++) box(pc, i * 0.102, 0.083, -0.153, 0.01, 0.006, 0.374, '#bac3cf')
  for (let i = 0; i < 3; i++) box(pc, 0, 0.083, -0.256 + i * 0.104, 1.146, 0.006, 0.012, '#bac3cf')
  const lid = sub(pc, 0, 0.066, -0.39)
  lid.name = 'laptop-lid'
  lid.rotation.x = -0.137
  box(lid, 0, 0.436, 0, 1.33, 0.885, 0.061, '#263453', 0.03)
  const screen = illustration(
    lid,
    0,
    0.438,
    0.032,
    1.24,
    0.773,
    paint(600, 380, (c, w, h) => landscape(c, w, h, true)),
    0.27,
  )
  const lamp = sub(top, -1.468, 0, -0.329)
  cyl(lamp, 0, 0.045, 0, 0.207, 0.227, 0.084, '#d77b52')
  rod(lamp, [0, 0.085, 0], [0, 0.89, 0], 0.035, '#b57149')
  const lampshade = mesh(lamp, new T.SphereGeometry(0.348, 30, 18, 0, pi * 2, 0, pi * 0.49), '#f18b58', 0, 0.765, 0)
  const bulb = ball(lamp, 0, 0.767, 0, 0.28, 0.046, 0.28, '#ffecb6')
  const light = new T.PointLight('#ffbb78', 0.26, 3.8, 1.5)
  light.position.set(0.085, 0.65, 0.12)
  lamp.add(light)
  const mug = sub(top, -1.265, 0, 0.323)
  mug.rotation.y = -0.23
  shade(mug, 0, 0.005, 0, 0.585, 0.52, 0.33)
  cyl(mug, 0, 0.158, 0, 0.161, 0.138, 0.316, '#eef4ff')
  cyl(mug, 0, 0.317, 0, 0.135, 0.135, 0.004, '#764123')
  hoop(mug, -0.141, 0.163, 0, 0.091, 0.028, '#edf5ff')
  const book = stack(top, 1.273, 0.001, 0.265, 1.04, 3)
  book.rotation.y = -0.15
  rod(book, [-0.21, 0.416, 0.132], [0.27, 0.416, -0.146], 0.024, inkBlue)
  const planter = sub(win, 1.59, sill.position.y + sillThickness / 2, 0.234)
  const saucer = cyl(planter, 0, 0.013, 0, 0.162, 0.148, 0.026, '#cc7855', 40)
  saucer.name = 'window-saucer'
  plant(planter, 0, 0.026, 0, 0.5, '#e58d63')
  const seat = sub(foreground, -1.404, 0, 0.658)
  seat.rotation.y = -1.24
  shade(seat, 0, 0.024, 0, 2.129, 1.92, 0.291)
  for (const i of [-1, 1])
    for (const j of [-1, 1]) rod(seat, [0.32 * i, 0.601, 0.28 * j], [0.49 * i, 0.033, 0.446 * j], 0.052, '#a77047')
  box(seat, 0, 0.652, 0, 1.108, 0.231, 1.007, '#7087d7', 0.109)
  box(seat, 0, 0.749, 0.032, 1.032, 0.164, 0.911, '#94a9ec', 0.079)
  for (const i of [-1, 1]) rod(seat, [i * 0.391, 0.676, -0.342], [i * 0.414, 1.251, -0.499], 0.049, '#ba8560')
  box(seat, 0, 1.36, -0.485, 1.172, 0.751, 0.223, '#6179c3', 0.107).rotation.x = -0.15
  box(seat, 0, 1.364, -0.389, 1.118, 0.675, 0.137, '#849fe8', 0.066).rotation.x = -0.15
  const art = sub(foreground, -3.573, 3.13, -2.313)
  art.scale.setScalar(0.527)
  box(art, 0, 0, 0, 1.364, 1.553, 0.099, '#a87a57', 0.027)
  box(art, 0, 0, 0.05, 1.268, 1.455, 0.029, '#fff9ec', 0.012)
  illustration(
    art,
    0,
    0.016,
    0.068,
    1.036,
    1.129,
    paint(480, 534, (c, w, h) => landscape(c, w, h, false, true)),
  )

  // Relics are in the wide display, manuscripts in the narrow wooden bookcase.
  const cupboard = sub(base, 1.59, 0, -1.876)
  const cw = 4.56,
    cz = 0.97
  shade(cupboard, 0, 0.011, 0.029, 6.16, 2.156, 0.347)
  box(cupboard, 0, 1.71, -0.463, cw - 0.08, 3.4, 0.09, '#d7c6af', 0.025)
  box(cupboard, 0, 0.095, 0, cw - 0.22, 0.19, cz - 0.13, '#9b795a', 0.038)
  box(cupboard, 0, 0.604, 0, cw, 0.93, cz, '#ebdfce', 0.025)
  for (let i = -1; i < 2; i++) {
    box(cupboard, i * 1.5, 0.613, 0.49, 1.48, 0.913, 0.091, '#e1b688', 0.027)
    box(cupboard, i * 1.5, 0.86, 0.54, 0.394, 0.045, 0.089, '#9d734d', 0.019)
  }
  for (const i of [-1, 1]) box(cupboard, i * 2.22, 2.244, 0, 0.126, 2.42, cz + 0.03, '#fffaf1', 0.023)
  const tiers = [2.305, 1.165]
  const backshadow = paint(256, 96, (ctx, w, h) => {
    const g = ctx.createLinearGradient(0, 0, 0, h)
    for (const [t, a] of [
      [0, 0.31],
      [0.22, 0.07],
      [0.8, 0.01],
      [1, 0.2],
    ] as const)
      g.addColorStop(t, 'rgba(82,51,30,' + a + ')')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, w, h)
  })
  for (const y of tiers) {
    box(cupboard, 0, y - 0.07, 0, cw, 0.139, cz + 0.063, '#fff8ed', 0.023)
    sheet(
      cupboard,
      0,
      y + 0.505,
      -0.412,
      cw - 0.24,
      1.01,
      new T.MeshBasicMaterial({ map: backshadow, transparent: true, depthWrite: false }),
      0,
    )
  }
  box(cupboard, 0, 3.375, 0, cw + 0.084, 0.136, cz + 0.099, '#edc79b', 0.032)
  for (const x of [-1.092, 0, 1.092]) box(cupboard, x, 2.239, -0.114, 0.077, 2.203, 0.744, '#fcf6ec', 0.019)
  plant(cupboard, -1.79, 3.444, -0.053, 0.652, '#719a9a')
  const trail = sub(cupboard, 1.96, 3.444, 0.034)
  cyl(trail, 0, 0.166, 0, 0.208, 0.172, 0.322, '#fff7e8')
  for (let i = 0; i < 4; i++) {
    let last: [number, number, number] = [0, 0.316, 0]
    for (let j = 1; j <= 6; j++) {
      const a = j / 6,
        pt: [number, number, number] = [
          (i - 1.42) * 0.117 * a + 0.064 * Math.sin(j),
          0.35 + Math.sin(a * pi) * 0.18 - a * a * (0.354 + 0.06 * i),
          0.6 * Math.sin(a * 1.53),
        ]
      rod(trail, last, pt, 0.012, '#397853')
      last = pt
      ball(trail, ...pt, 0.089, 0.048, 0.095, ['#599968', '#79ac7b', '#377957'][j % 3]!).rotation.z = j
    }
  }
  plant(foreground, 3.618, 0.012, 0.714, 0.645, '#f7f4ed', true)
  plant(base, -3.709, 0.001, 2.278, 0.398, '#cb7752', true)

  const library = sub(base, -1.914, 0, -2.016),
    lw = 1.908
  const birch = '#f0c699',
    beech = '#c69067',
    slate = '#6d87aa'
  shade(library, 0, 0.012, 0, 2.83, 1.46, 0.36)
  box(library, 0, 0.11, 0, lw - 0.15, 0.205, 0.58, '#996f52', 0.034)
  box(library, 0, 2, -0.311, lw - 0.06, 3.75, 0.089, '#8ba1bb', 0.02)
  for (const k of [-1, 1]) {
    box(library, (k * (lw - 0.11)) / 2, 2.053, 0, 0.11, 3.846, 0.705, birch, 0.016)
    box(library, k * 0.423, 0.575, 0.293, 0.828, 0.785, 0.114, slate, 0.027)
    ball(library, k * 0.102, 0.726, 0.363, 0.042, 0.042, 0.033, '#efbf77')
  }
  const levels = [2.398, 1.092]
  for (const y of levels) {
    box(library, 0, y - 0.053, 0, lw, 0.106, 0.735, birch, 0.022)
    sheet(
      library,
      0,
      y + 0.6,
      -0.26,
      lw - 0.21,
      1.2,
      new T.MeshBasicMaterial({ map: backshadow, transparent: true, depthWrite: false }),
      0,
    )
    box(library, 0, y + 0.019, 0.277, lw - 0.21, 0.04, 0.05, beech, 0.011)
  }
  box(library, 0, 3.756, 0.271, lw - 0.2, 0.304, 0.16, birch, 0.016)
  box(library, 0, 3.97, 0, lw + 0.064, 0.148, 0.783, birch, 0.031)

  const bounce = new T.PointLight('#ffbb7a', 0, 8, 2)
  bounce.position.set(1.09, 3.8, 1.08)
  scene.add(bounce)
  function applyLighting(mode: RoomMode) {
    foreground.visible = !mode.close
    const night = mode.night
    updateView(mode)
    screen.material.emissiveIntensity = night ? 0.67 : 0.25
    hemi.intensity = night ? 0.98 : 1.845
    hemi.color.set(night ? '#b4c9ff' : '#fff8f1')
    hemi.groundColor.set(night ? '#8a8dba' : '#f6e1d8')
    sun.color.set(night ? '#95b8ff' : '#fff0d6')
    sun.intensity = night ? 0.88 : 1.82
    fill.intensity = night ? 0.47 : 1.01
    light.intensity = mode.lamp ? 4.05 : 0
    bounce.intensity = night ? 8.7 : 0
    bulb.material.emissive.set(mode.lamp ? '#ffd880' : '#000000')
    lampshade.material.emissive.set(mode.lamp ? '#d26529' : '#000000')
  }
  return { sun, pc, book, lamp, library, cupboard, levels, tiers, applyLighting }
}
