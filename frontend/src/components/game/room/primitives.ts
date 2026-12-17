import * as T from 'three'

type Point = [number, number, number]
export type Primitives = ReturnType<typeof createPrimitives>

// All dependencies of an individual room live and die with that room. Shared shapes,
// materials and both day/night textures are disposed exactly once, including hidden ones.
export function createPrimitives(renderer: T.WebGLRenderer) {
  const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
  const materials = new Map<string, T.MeshStandardMaterial>()
  const geometries = new Map<string, T.BufferGeometry>()
  const resources = new Set<{ dispose(): void }>()
  function track<R extends { dispose(): void }>(resource: R) {
    resources.add(resource)
    return resource
  }
  function geometry(key: string, build: () => T.BufferGeometry) {
    let shape = geometries.get(key)
    if (!shape) {
      shape = build()
      geometries.set(key, shape)
    }
    return shape
  }
  function sub(group: T.Object3D, x = 0, y = 0, z = 0) {
    const g = new T.Group()
    g.position.set(x, y, z)
    group.add(g)
    return g
  }
  function surface<M extends T.Material>(
    parent: T.Object3D,
    geometry: T.BufferGeometry,
    material: M,
    x: number,
    y: number,
    z: number,
  ) {
    const object = new T.Mesh(track(geometry), track(material))
    object.position.set(x, y, z)
    object.castShadow = object.receiveShadow = true
    parent.add(object)
    return object
  }
  function mesh(parent: T.Object3D, geometry: T.BufferGeometry, color: string | T.MeshStandardMaterial, x = 0, y = 0, z = 0) {
    // A book's binding is recoloured independently as its project cover loads.
    if (typeof color !== 'string') return surface(parent, geometry, color, x, y, z)
    let material = materials.get(color)
    if (!material) {
      material = new T.MeshStandardMaterial({ color, roughness: 0.79, metalness: 0.015 })
      materials.set(color, material)
    }
    return surface(parent, geometry, material, x, y, z)
  }

  // Face vertices are projected onto the rounded box, keeping the small wooden bevels
  // smooth without tessellating every flat surface in the scene.
  function box(
    g: T.Object3D, x: number, y: number, z: number, w: number, h: number, d: number,
    c: string | T.MeshStandardMaterial, r = 0,
  ) {
    r = Math.min(w / 2 - 0.0001, h / 2 - 0.0001, d / 2 - 0.0001, r)
    if (r <= 0) {
      const b = mesh(
        g,
        geometry('unit', () => new T.BoxGeometry()),
        c,
        x,
        y,
        z,
      )
      b.scale.set(w, h, d)
      return b
    }
    const geo = geometry(['b', w, h, d, r].join('/'), () => {
      const k = new T.BoxGeometry(1, 1, 1, 5, 5, 5),
        v = k.getAttribute('position'),
        n = k.getAttribute('normal'),
        sv = new T.Vector3(),
        a = new T.Vector3(),
        b = new T.Vector3()
      const f = (t: number, s: number) => Math.sign(t) * (s * 0.5 - r + Math.max(0, Math.abs(t) - 0.1) * 2.5 * r)
      for (let i = 0; i < v.count; i++) {
        sv.fromBufferAttribute(v, i)
        a.set(f(sv.x, w), f(sv.y, h), f(sv.z, d))
        b.set(Math.sign(sv.x) * (w * 0.5 - r), Math.sign(sv.y) * (h * 0.5 - r), Math.sign(sv.z) * (d * 0.5 - r))
        a.sub(b).normalize()
        n.setXYZ(i, a.x, a.y, a.z)
        b.addScaledVector(a, r)
        v.setXYZ(i, b.x, b.y, b.z)
      }
      return k
    })
    return mesh(g, geo, c, x, y, z)
  }
  function cyl(g: T.Object3D, x: number, y: number, z: number, t: number, b: number, h: number, c: string, n = 32) {
    return mesh(
      g,
      geometry(['c', t, b, h, n].join('/'), () => new T.CylinderGeometry(t, b, h, n)),
      c,
      x,
      y,
      z,
    )
  }
  function ball(g: T.Object3D, x: number, y: number, z: number, rx: number, ry: number, rz: number, c: string) {
    const o = mesh(
      g,
      geometry('sphere', () => new T.SphereGeometry(1, 24, 16)),
      c,
      x,
      y,
      z,
    )
    o.scale.set(rx, ry, rz)
    return o
  }
  function rod(g: T.Object3D, from: Point, to: Point, r: number, c: string) {
    const a = new T.Vector3(...from),
      b = new T.Vector3(...to),
      m = a.clone().add(b).multiplyScalar(0.5),
      o = cyl(g, m.x, m.y, m.z, r, r, a.distanceTo(b), c, 14)
    o.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), b.sub(a).normalize())
    return o
  }
  function hoop(g: T.Object3D, x: number, y: number, z: number, r: number, d: number, c: string) {
    return mesh(
      g,
      geometry('t' + r + '/' + d, () => new T.TorusGeometry(r, d, 10, 40)),
      c,
      x,
      y,
      z,
    )
  }
  function paint(
    w: number,
    h: number,
    draw?: (ctx: CanvasRenderingContext2D, width: number, height: number) => void,
  ) {
    const cv = document.createElement('canvas')
    cv.width = w
    cv.height = h
    const ctx = cv.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D context unavailable')
    draw?.(ctx, w, h)
    const m = track(new T.CanvasTexture(cv))
    m.colorSpace = T.SRGBColorSpace
    m.anisotropy = anisotropy
    return m
  }
  function sheet<M extends T.Material>(
    g: T.Object3D,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    mat: M,
    rot = -Math.PI / 2,
  ) {
    const o = surface(
      g,
      geometry('plane', () => new T.PlaneGeometry(1, 1)),
      mat,
      x,
      y,
      z,
    )
    o.scale.set(w, h, 1)
    o.rotation.x = rot
    o.castShadow = false
    return o
  }
  const shadeMap = paint(160, 160, (c) => {
    const r = c.createRadialGradient(80, 80, 0, 80, 80, 80)
    r.addColorStop(0, '#1d1723')
    r.addColorStop(0.37, 'rgba(39,26,39,.63)')
    r.addColorStop(0.68, 'rgba(54,34,32,.20)')
    r.addColorStop(1, 'rgba(32,23,19,0)')
    c.fillStyle = r
    c.fillRect(0, 0, 160, 160)
  })
  function shade(g: T.Object3D, x: number, y: number, z: number, w: number, d: number, opacity = 0.28) {
    const o = sheet(
      g,
      x,
      y,
      z,
      w,
      d,
      new T.MeshBasicMaterial({ map: shadeMap, transparent: true, opacity, depthWrite: false }),
    )
    o.receiveShadow = false
    return o
  }
  function illustration(
    g: T.Object3D,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    tex: T.Texture,
    emit = 0,
  ) {
    const mat = new T.MeshStandardMaterial({
      map: tex,
      emissiveMap: tex,
      emissive: 0xffffff,
      emissiveIntensity: emit,
      roughness: 1,
    })
    return sheet(g, x, y, z, w, h, mat, 0)
  }

  function dispose() {
    resources.forEach((resource) => resource.dispose())
    resources.clear()
    materials.clear()
    geometries.clear()
  }
  return { sub, mesh, box, cyl, ball, rod, hoop, paint, sheet, shade, illustration, dispose }
}
