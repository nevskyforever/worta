import * as THREE from 'three'
import type { Primitives } from './primitives'

type Point = [number, number]

export function makeRelic({ sub, mesh, box, cyl, ball, rod }: Primitives, group: THREE.Object3D, id: number) {
  const blue = '#3363d5',
    cobalt = '#224894',
    ink = '#16335f',
    sky = '#6fbeec'
  const cream = '#fff3d8',
    sand = '#efd3a7',
    brass = '#d99836',
    gold = '#ffcb5b'
  const g = sub(group)
  g.rotation.y = [0, 0.18, 0.24, 0.33, 0.57, 0.08, 0.11, 0.13][id] ?? 0
  function cut(p: THREE.Object3D, path: Point[], z: number, depth: number, color: string, bevel = 0.004) {
    const shape = new THREE.Shape(path.map(([x, y]) => new THREE.Vector2(x, y)))
    return mesh(
      p,
      new THREE.ExtrudeGeometry(shape, {
        depth,
        bevelEnabled: bevel > 0,
        bevelSize: bevel,
        bevelThickness: bevel,
        bevelSegments: 2,
      }),
      color,
      0,
      0,
      z,
    )
  }
  function star(p: THREE.Object3D, x: number, y: number, z: number, r: number) {
    cut(
      p,
      Array.from({ length: 10 }, (_, i) => {
        const a = (i * Math.PI) / 5,
          s = i % 2 ? 0.46 * r : r
        return [x + Math.sin(a) * s, y + Math.cos(a) * s]
      }),
      z,
      0.014,
      gold,
      0.003,
    )
  }
  function spun(p: THREE.Object3D, profile: Point[], color: string, from = 0, sweep = Math.PI * 2) {
    return mesh(
      p,
      new THREE.LatheGeometry(
        profile.map(([r, y]) => new THREE.Vector2(r, y)),
        32,
        from,
        sweep,
      ),
      color,
    )
  }
  function fire(p: THREE.Object3D, x: number, y: number, s: number) {
    const f = sub(p, x, y, 0)
    f.scale.setScalar(s)
    const profile: Point[] = [
      [0, 0],
      [0.041, 0.009],
      [0.065, 0.038],
      [0.068, 0.085],
      [0.056, 0.13],
      [0.029, 0.185],
      [0, 0.252],
    ]
    const flame = spun(f, profile, '#ff962e')
    const attr = flame.geometry.getAttribute('position')
    for (let i = 0; i < attr.count; i++) {
      const t = attr.getY(i) / 0.252
      attr.setX(i, attr.getX(i) + 0.047 * Math.sin(5.2 * t) * t)
    }
    flame.geometry.computeVertexNormals()
    ball(f, 0.018, 0.071, 0.047, 0.041, 0.063, 0.033, '#fff193')
  }
  function volume(
    p: THREE.Object3D,
    x: number,
    y: number,
    w: number,
    h: number,
    color: string,
    stripe: string,
    lean = 0,
  ) {
    const b = sub(p, x, y, 0)
    b.rotation.z = lean
    box(b, 0, h / 2, 0, w, h, 0.249, color, 0.014)
    box(b, 0, h / 2 + 0.001, -0.017, w - 0.025, h, 0.177, cream, 0.008)
    for (const q of [0.17, 0.84]) box(b, 0, h * q, 0.119, w, 0.024, 0.021, stripe, 0.005)
    return b
  }
  // Geometry is indexed by the same artwork ID as the inventory icons.
  if (id === 0) {
    // Ink candle
    cyl(g, 0, 0.02, 0, 0.166, 0.14, 0.04, brass)
    cyl(g, 0, 0.056, 0, 0.238, 0.166, 0.042, gold)
    cyl(g, 0, 0.081, 0, 0.235, 0.238, 0.022, brass)
    cyl(g, 0, 0.095, 0, 0.225, 0.232, 0.012, gold)
    cyl(g, 0, 0.108, 0, 0.199, 0.204, 0.016, cobalt)
    cyl(g, 0, 0.265, 0, 0.153, 0.151, 0.32, blue)
    cyl(g, 0, 0.419, 0, 0.161, 0.163, 0.049, '#5180ec')
    cyl(g, 0, 0.444, 0, 0.113, 0.113, 0.006, cobalt)
    for (const [a, h] of [
      [-0.94, 0.069],
      [0.04, 0.111],
      [0.85, 0.049],
      [1.5, 0.091],
    ] as const) {
      ball(g, 0.145 * Math.sin(a), 0.413 - h * 0.56, 0.145 * Math.cos(a), 0.031, h * 0.68, 0.031, '#5180ec')
    }
    mesh(g, new THREE.TorusGeometry(0.065, 0.015, 8, 24), brass, 0.237, 0.129, 0)
    cyl(g, 0, 0.469, 0, 0.009, 0.009, 0.045, ink)
    fire(g, 0, 0.487, 1)
  } else if (id === 1) {
    // Plot map
    const levels = [0.006, 0.067, 0.006, 0.067],
      w = 0.256,
      a = 0.39,
      dz = w * Math.sin(a)
    const panels: THREE.Group[] = []
    for (let i = 0; i < 3; i++) {
      const p = sub(g, (i - 1.5) * w * Math.cos(a), levels[i], (i % 2 ? -0.5 : 0.5) * dz)
      p.rotation.y = i % 2 ? -a : a
      const dy = levels[i + 1]! - levels[i]!
      cut(
        p,
        [
          [0, 0],
          [w, dy],
          [w, 0.537 + dy],
          [0, 0.537],
        ],
        -0.014,
        0.021,
        i === 1 ? sand : cream,
      )
      const base: Point[] = [
        [0, 0.042],
        [w, 0.042 + dy],
      ]
      const peaks: Point[][] = [
        [
          [w, 0.259],
          [0.207, 0.333],
          [0.061, 0.193],
          [0, 0.23],
        ],
        [
          [w, 0.176],
          [0.21, 0.143],
          [0.113, 0.292],
          [0.043, 0.164],
          [0, 0.198],
        ],
        [
          [w, 0.244],
          [0.185, 0.235],
          [0.139, 0.262],
          [0.057, 0.154],
          [0, 0.237],
        ],
      ]
      cut(p, base.concat(peaks[i]!), 0.009, 0.008, i === 1 ? blue : sky, 0.001)
      cut(
        p,
        base.concat([
          [w, 0.124 + dy],
          [0.113, 0.157],
          [0, 0.124],
        ]),
        0.018,
        0.006,
        i === 1 ? cobalt : blue,
        0.001,
      )
      panels.push(p)
    }
    for (const [x, y] of [
      [0.027, 0.325],
      [0.083, 0.371],
      [0.145, 0.394],
      [0.206, 0.39],
    ] as const)
      ball(panels[1]!, x, y, 0.019, 0.016, 0.016, 0.012, cobalt)
    star(panels[2]!, 0.126, 0.428, 0.016, 0.097)
  } else if (id === 2) {
    // Turning quill
    const pot = sub(g, -0.112, 0, 0)
    spun(
      pot,
      [
        [0, 0],
        [0.134, 0],
        [0.171, 0.028],
        [0.184, 0.102],
        [0.162, 0.159],
        [0.094, 0.194],
        [0.093, 0.218],
        [0, 0.218],
      ],
      cobalt,
    )
    cyl(pot, 0, 0.044, 0, 0.178, 0.174, 0.017, blue)
    cyl(pot, 0, 0.214, 0, 0.119, 0.119, 0.045, brass)
    cyl(pot, 0, 0.24, 0, 0.118, 0.119, 0.01, gold)
    cyl(pot, 0, 0.245, 0, 0.081, 0.081, 0.005, ink)
    cut(
      g,
      [
        [-0.072, 0.318],
        [-0.066, 0.432],
        [-0.036, 0.506],
        [0.043, 0.526],
        [0.002, 0.552],
        [0.092, 0.631],
        [0.16, 0.632],
        [0.141, 0.665],
        [0.239, 0.716],
        [0.316, 0.738],
        [0.163, 0.58],
        [0.056, 0.467],
      ],
      -0.019,
      0.034,
      sky,
    )
    cut(
      g,
      [
        [-0.072, 0.317],
        [0.103, 0.524],
        [0.316, 0.738],
        [0.314, 0.665],
        [0.271, 0.568],
        [0.216, 0.561],
        [0.249, 0.529],
        [0.197, 0.456],
        [0.113, 0.438],
        [0.157, 0.403],
        [0.072, 0.36],
      ],
      -0.018,
      0.035,
      blue,
    )
    rod(g, [-0.134, 0.233, 0.021], [0.277, 0.701, 0.021], 0.014, gold)
  } else if (id === 3) {
    // Final lamp
    const lamp = sub(g, -0.035, 0, 0)
    spun(
      lamp,
      [
        [0, 0],
        [0.195, 0],
        [0.197, 0.038],
        [0.173, 0.066],
        [0.078, 0.109],
        [0.081, 0.162],
        [0.18, 0.192],
        [0.202, 0.221],
        [0, 0.221],
      ],
      brass,
    )
    cyl(lamp, 0, 0.033, 0, 0.198, 0.2, 0.018, gold)
    mesh(lamp, new THREE.TorusGeometry(0.094, 0.021, 9, 30), gold, 0.214, 0.173, -0.018)
    cyl(lamp, 0, 0.222, 0, 0.207, 0.209, 0.029, gold)
    const profile: Point[] = [
      [0.174, 0.236],
      [0.214, 0.26],
      [0.235, 0.323],
      [0.213, 0.406],
      [0.115, 0.495],
      [0.095, 0.56],
      [0.103, 0.639],
    ]
    spun(
      lamp,
      profile.concat(
        [...profile].reverse().map(([r, y]): Point => [r - 0.024, y]),
        [profile[0]!],
      ),
      blue,
      1.05,
      Math.PI * 2 - 2.1,
    )
    cyl(lamp, 0, 0.251, 0, 0.052, 0.086, 0.038, ink)
    fire(lamp, 0, 0.266, 1.05)
    cyl(lamp, 0, 0.639, 0, 0.136, 0.14, 0.028, brass)
    cyl(lamp, 0, 0.679, 0, 0.036, 0.129, 0.054, gold)
    ball(lamp, 0, 0.716, 0, 0.027, 0.027, 0.027, brass)
  } else if (id === 4) {
    // First binding
    box(g, 0, 0.327, 0, 0.438, 0.625, 0.166, cream, 0.014)
    for (const z of [-0.099, 0.099]) box(g, 0, 0.327, z, 0.472, 0.654, 0.041, blue, 0.018)
    box(g, -0.219, 0.327, 0, 0.064, 0.654, 0.24, cobalt, 0.029)
    for (const y of [0.109, 0.546]) box(g, -0.221, y, 0, 0.069, 0.032, 0.249, gold, 0.013)
    cyl(g, 0.022, 0.394, 0.128, 0.096, 0.096, 0.018, gold).rotation.x = Math.PI / 2
    cut(
      g,
      [
        [-0.16, 0.197],
        [0.034, 0.417],
        [0.197, 0.197],
      ],
      0.139,
      0.009,
      sky,
    )
    cut(
      g,
      [
        [-0.155, 0.197],
        [0.034, 0.417],
        [0.045, 0.197],
      ],
      0.149,
      0.006,
      cobalt,
    )
    cut(
      g,
      [
        [0.114, 0.635],
        [0.167, 0.635],
        [0.167, 0.534],
        [0.142, 0.552],
        [0.114, 0.534],
      ],
      0.123,
      0.013,
      gold,
      0.002,
    )
  } else if (id === 5) {
    // Chapter shelf
    for (const x of [-0.276, 0.276]) box(g, x, 0.042, 0, 0.07, 0.084, 0.269, brass, 0.012)
    box(g, 0, 0.102, 0, 0.807, 0.064, 0.348, sand, 0.018)
    const b = volume(g, -0.271, 0.134, 0.172, 0.51, cobalt, gold)
    cut(
      b,
      [
        [0, 0.315],
        [0.035, 0.259],
        [0, 0.197],
        [-0.035, 0.259],
      ],
      0.126,
      0.008,
      gold,
    )
    volume(g, -0.109, 0.134, 0.14, 0.483, blue, cream)
    volume(g, 0.031, 0.134, 0.134, 0.425, sky, cream)
    volume(g, 0.267, 0.153, 0.127, 0.427, blue, gold, 0.239)
  } else if (id === 6) {
    // Atlas
    for (const side of [-1, 1]) {
      const leaf = sub(g, side * 0.174, 0.072, 0)
      leaf.rotation.z = -0.176 * side
      box(leaf, 0, -0.021, 0, 0.361, 0.036, 0.38, blue, 0.011)
      box(leaf, 0, 0.025, 0, 0.342, 0.064, 0.348, cream, 0.012)
      for (const z of [0.041, 0.102]) box(leaf, 0, 0.057, z, 0.214, 0.006, 0.014, sand, 0.002)
    }
    cyl(g, 0, 0.149, 0, 0.071, 0.121, 0.062, brass)
    const earth = sub(g, 0, 0.418, 0)
    earth.rotation.z = -0.33
    rod(earth, [0, -0.28, 0], [0, 0.281, 0], 0.014, brass)
    mesh(earth, new THREE.TorusGeometry(0.272, 0.011, 8, 36, Math.PI), gold).rotation.z = Math.PI / 2
    ball(earth, 0, 0, 0, 0.232, 0.232, 0.232, blue)
    const land = (a: number, b: number, u: number, v: number, t: number) => {
      const q = sub(earth)
      q.rotation.order = 'YXZ'
      q.rotation.y = a
      q.rotation.x = b
      ball(q, 0, 0, 0.218, u, v, 0.021, gold).rotation.z = t
    }
    land(-0.51, -0.55, 0.105, 0.06, 0.22)
    land(-0.58, -0.217, 0.061, 0.099, 0.31)
    land(-0.164, 0.286, 0.07, 0.091, 0.07)
    land(-0.223, 0.657, 0.035, 0.092, -0.54)
    land(0.826, -0.444, 0.135, 0.054, 0.116)
    land(0.741, 0.109, 0.081, 0.095, 0.38)
    land(1.206, -0.283, 0.062, 0.083, 0.05)
    land(1.571, 0.546, 0.069, 0.045, 0.112)
  } else if (id === 7) {
    // Finished shelf
    const arch: Point[] = Array.from({ length: 21 }, (_, i) => [
      0.337 * Math.cos((i * Math.PI) / 20),
      0.397 + 0.337 * Math.sin((i * Math.PI) / 20),
    ])
    cut(g, [[-0.337, 0.01], [0.337, 0.01], ...arch], -0.156, 0.073, cobalt, 0.009)
    star(g, 0, 0.638, -0.076, 0.071)
    for (const x of [-0.309, 0.309]) box(g, x, 0.242, 0, 0.056, 0.471, 0.317, sand, 0.01)
    for (const y of [0.031, 0.293, 0.554]) box(g, 0, y, 0, 0.726, 0.061, 0.348, sand, 0.013)
    for (let i = 0; i < 2; i++)
      for (let j = 0; j < 5; j++) {
        const x = (j - 2) * 0.108,
          h = [0.172, 0.145, 0.193, 0.181, 0.156][(j + 3 * i) % 5]!
        const y = 0.061 + 0.261 * i
        box(g, x, y + h * 0.5, 0.014, 0.1, h, 0.219, [blue, sky, ink, cream, blue, cobalt, blue][j + 2 * i]!, 0.013)
        if (j % 2 === 0) box(g, x, y + h * 0.69, 0.124, 0.091, 0.015, 0.008, gold, 0.003)
      }
  }
}
