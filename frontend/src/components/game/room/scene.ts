import * as T from 'three'
import { furnishRoom } from './furnishings'
import { createPrimitives } from './primitives'
import { createDisplays } from './shelves'
import type { RoomScene, RoomHit, RoomMode } from './types'

// Orthographic framing follows the projected extremes of the miniature or its two cabinets.
const bounds: T.Vector3Tuple[] = [
  [-4.3, 4.432, 2.59],
  [-4.3, 4.5, -2.61],
  [4.3, 4.43, -2.61],
  [-4.3, -0.4, 2.59],
  [4.3, -0.4, 2.59],
  [4.3, -0.4, -2.61],
  [-0.2, 4.32, -2.103],
]
const shelfBounds: T.Vector3Tuple[] = [-0.78, 3.989].flatMap((x) =>
  (
    [
      [-2.418, 3.54],
      [-1.206, 0.64],
      [-1.206, 3.47],
      [-2.418, 0.67],
    ] as const
  ).map(([z, y]): T.Vector3Tuple => [x, y, z]),
)

const libraryBounds: T.Vector3Tuple[] = [-3.02, -0.81].flatMap(x => [
  [x, 4.03, -2.37], [x, 4.03, -1.65], [x, .8, -1.65], [x, .8, -2.37],
] as T.Vector3Tuple[])

function frameRoom(camera: T.OrthographicCamera, mode: RoomMode, width: number, height: number) {
  const angle = T.MathUtils.degToRad(mode.angle),
    elev = T.MathUtils.degToRad(mode.elev)
  camera.position
    .set(Math.sin(angle) * Math.cos(elev), Math.sin(elev), Math.cos(angle) * Math.cos(elev))
    .multiplyScalar(23)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  const corners = mode.library ? libraryBounds : mode.close ? shelfBounds : bounds
  const projected = corners.map((coord) => new T.Vector3(...coord).applyMatrix4(camera.matrixWorldInverse))
  const frame = new T.Box3().setFromPoints(projected)
  const size = frame.getSize(new T.Vector3()),
    center = frame.getCenter(new T.Vector3())
  const units = Math.max(size.y / height, size.x / width) * (mode.close ? 1.028 : 1.049)
  const { scale = 1, panX = 0, panY = 0 } = mode.frame ?? {}
  center.x += panX * width * units
  center.y -= panY * height * units
  const spanX = width * units / scale,
    spanY = height * units / scale
  camera.left = center.x - spanX / 2
  camera.right = center.x + spanX / 2
  camera.top = center.y + spanY / 2
  camera.bottom = center.y - spanY / 2
  camera.updateProjectionMatrix()
  return { spanX, spanY, angle, elev }
}

// Contact shadows use neighbouring depth samples in the orthographic projection.
// This second pass is skipped during dragging and on lower-powered devices.
function contactShadows(renderer: T.WebGLRenderer) {
  const target = new T.WebGLRenderTarget(1, 1, {
    depthTexture: new T.DepthTexture(1, 1, T.UnsignedIntType),
    samples: Math.min(4, renderer.capabilities.maxSamples),
  })
  const quad = new T.Scene(),
    eye = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  const span = new T.Vector2(),
    pixel = new T.Vector2()
  const post = new T.ShaderMaterial({
    uniforms: {
      image: { value: target.texture },
      depth: { value: target.depthTexture },
      span: { value: span },
      pixel: { value: pixel },
    },
    vertexShader: `varying vec2 v;void main(){v=uv;gl_Position=vec4(position.xy,0.,1.);}`,
    fragmentShader: `
    uniform sampler2D image;
    uniform sampler2D depth;
    uniform vec2 span;
    uniform vec2 pixel;
    varying vec2 v;
    float z(vec2 p){return (1.-texture2D(depth,p).r)*79.9;}
    void main(){
      vec4 c=texture2D(image,v);
      float center=z(v);
      if(center>0.001 && c.a>.98){
        vec2 x=vec2(pixel.x,0.), y=vec2(0.,pixel.y);
        float a=z(v+x)-center,b=center-z(v-x),u=z(v+y)-center,h=center-z(v-y);
        vec2 d=vec2(abs(a)<abs(b)?a:b,abs(u)<abs(h)?u:h)/(pixel*span);
        vec3 n=normalize(vec3(-d,1.));
        float shade=0.;
        float angle=6.28*fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
        vec2 dir=vec2(cos(angle),sin(angle));
        for(int i=0;i<32;i++){
          float r=(float(i)+1.)*.03125;
          vec2 offset=dir*(.017+r*r*.51);
          vec3 diff=vec3(offset,z(v+offset/span)-center);
          float len=length(diff);
          shade+=max(0.,dot(n,diff)/len-.064-.003/len)*(1.-smoothstep(.0,.68,len));
          dir=mat2(-.73737,.67549,-.67549,-.73737)*dir;
        }
        c.rgb*=exp(-vec3(.073,.080,.086)*shade);
      }
      gl_FragColor=c;
      #include <colorspace_fragment>
    }`,
  })
  const panel = new T.Mesh(new T.PlaneGeometry(2, 2), post)
  panel.frustumCulled = false
  quad.add(panel)
  function render(scene: T.Scene, camera: T.Camera, spanX: number, spanY: number) {
    const { width, height } = renderer.domElement
    target.setSize(width, height)
    span.set(spanX, spanY)
    pixel.set(1 / width, 1 / height)
    renderer.setRenderTarget(target)
    renderer.render(scene, camera)
    renderer.setRenderTarget(null)
    renderer.render(quad, eye)
  }
  function dispose() {
    panel.geometry.dispose()
    post.dispose()
    target.dispose()
  }
  return { render, dispose }
}

export function createRoomScene(canvas: HTMLCanvasElement): RoomScene {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' })
  renderer.setClearColor(0, 0)
  const detailed =
    renderer.extensions.has('EXT_color_buffer_float') &&
    (navigator.hardwareConcurrency || 8) > 4 &&
    canvas.clientWidth > 500
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = detailed ? T.VSMShadowMap : T.PCFShadowMap
  renderer.shadowMap.autoUpdate = false

  const scene = new T.Scene(),
    camera = new T.OrthographicCamera(-5, 5, 4, -4, 0.1, 80)
  const shapes = createPrimitives(renderer)
  let room: ReturnType<typeof furnishRoom>
  let displays: ReturnType<typeof createDisplays>
  let shading: ReturnType<typeof contactShadows> | undefined
  let disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    shading?.dispose()
    room?.sun.shadow.dispose()
    shapes.dispose()
    scene.clear()
    renderer.dispose()
    // Vue detaches the canvas just after beforeUnmount. Reclaim its WebGL context
    // without interfering with a connected canvas awaiting context restoration.
    queueMicrotask(() => {
      if (
        !canvas.isConnected &&
        !renderer.getContext().isContextLost() &&
        renderer.extensions.has('WEBGL_lose_context')
      ) {
        renderer.forceContextLoss()
      }
    })
  }
  try {
    room = furnishRoom(scene, shapes, detailed ? 2048 : 1024)
    displays = createDisplays(room, shapes)
    if (detailed) shading = contactShadows(renderer)
    // Only the camera and visibility change. The room geometry is fixed.
    scene.updateMatrixWorld(true)
    scene.matrixWorldAutoUpdate = false
  } catch (error) {
    dispose()
    throw error
  }

  let previousClose: boolean | undefined
  function render(mode: RoomMode): RoomHit[] {
    const width = canvas.clientWidth,
      height = canvas.clientHeight
    if (disposed || !width || !height) return []
    // Bound texture memory even on very wide HiDPI screens.
    const dpr = Math.min(
      Math.max(window.devicePixelRatio || 1, 1.5),
      2,
      Math.sqrt((detailed ? 1800000 : 850000) / (width * height)),
    )
    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      renderer.setDrawingBufferSize(width, height, dpr)
    }
    room.applyLighting(mode)
    const changed = displays.update(mode)
    renderer.shadowMap.needsUpdate = changed || previousClose !== mode.close
    previousClose = mode.close
    const { spanX, spanY, angle, elev } = frameRoom(camera, mode, width, height)
    if (!mode.moving && shading) shading.render(scene, camera, spanX, spanY)
    else renderer.render(scene, camera)

    const result: RoomHit[] = []
    for (const { key, parent, center, width: w, height: h } of displays.anchors) {
      if (!parent.visible) continue
      const book = key.startsWith('m')
      const onShelf = book || key.startsWith('r')
      if (!onShelf && mode.close) continue
      const projected = center.clone().project(camera)
      const x = (projected.x + 1) / 2,
        y = (1 - projected.y) / 2
      const hitWidth = (w / spanX) * (book ? Math.cos(angle) : onShelf ? Math.min(1.1, 1.117 * Math.cos(angle)) : 1)
      const hitHeight = (h / spanY) * Math.min(1.085, 1.141 * Math.cos(elev))
      if (x + hitWidth / 2 < 0 || x - hitWidth / 2 > 1 || y + hitHeight / 2 < 0 || y - hitHeight / 2 > 1) continue
      result.push({
        key,
        x,
        y,
        width: hitWidth,
        height: hitHeight,
      })
    }
    return result
  }
  return { render, dispose }
}
