import type { Ref } from 'vue'

interface Point { x: number; y: number }
export interface Frame {
  scale: number
  panX: number
  panY: number
}
interface CameraControls extends Frame {
  moving: boolean
  angle: number
  elev: number
  close: boolean
}

export const fullFrame: Frame = { scale: 1, panX: 0, panY: 0 }
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))

// Points are relative to the frame centre, in viewport widths and heights.
// Keep the original point under the fingers, even when their midpoint moves.
export function reframe(from: Frame, start: Point, end: Point, factor: number): Frame {
  const scale = clamp(from.scale * factor, 1, 5)
  if (scale === 1) return fullFrame
  const limit = (1 - 1 / scale) / 2
  return {
    scale,
    panX: clamp(from.panX + start.x / from.scale - end.x / scale, -limit, limit),
    panY: clamp(from.panY + start.y / from.scale - end.y / scale, -limit, limit),
  }
}

export function useRoomGestures(stage: Ref<HTMLElement | undefined>, view: CameraControls, turn: (angle: number) => void) {
  const pointers = new Map<number, Point>()
  let pinching = false
  let suppressed = false
  let start: ReturnType<typeof snapshot> | undefined
  let safari: { frame: Frame; point: Point } | undefined

  function snapshot() {
    const [a, b] = Array.from(pointers.values())
    if (!a) return
    const point = b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : a
    const distance = b ? Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) : 0
    return { point, distance, frame: { ...view } }
  }

  function relative(p: Point) {
    const rect = stage.value!.getBoundingClientRect()
    return { x: (p.x - rect.left) / rect.width - .5, y: (p.y - rect.top) / rect.height - .5 }
  }

  function capture() {
    view.moving = true
    suppressed = true
    for (const id of pointers.keys()) {
      if (stage.value?.hasPointerCapture(id) === false) stage.value.setPointerCapture(id)
    }
  }

  function pointerDown(event: PointerEvent) {
    if (event.button !== 0 || pointers.size >= 2) return
    safari = undefined
    if (!pointers.size) suppressed = false
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    start = snapshot()
    if (pointers.size === 2) {
      pinching = true
      capture()
    }
  }

  function pointerMove(event: PointerEvent) {
    if (!stage.value || !start || !pointers.has(event.pointerId)) return
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const current = snapshot()!
    const dx = current.point.x - start.point.x, dy = current.point.y - start.point.y
    if (!view.moving && Math.abs(dx) + Math.abs(dy) < 5) return
    if (!view.moving) capture()
    if (pinching || start.frame.scale > 1) {
      Object.assign(view, reframe(start.frame, relative(start.point), relative(current.point),
        start.distance ? current.distance / start.distance : 1))
    } else {
      const width = Math.max(1, stage.value.clientWidth)
      turn(start.frame.angle - dx * 100 / width)
      view.elev = clamp(start.frame.elev + dy * 72 / width, view.close ? 3 : 10, view.close ? 16 : 35)
    }
  }

  function pointerEnd(event: PointerEvent) {
    if (!pointers.delete(event.pointerId)) return
    start = snapshot()
    if (!start) {
      pinching = false
      view.moving = false
    }
  }

  function wheel(event: WheelEvent) {
    if (!stage.value || !event.deltaY) return
    if (pointers.size || safari) {
      if (event.ctrlKey) event.preventDefault()
      return
    }
    const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.value.clientHeight : 1
    const delta = event.deltaY * step * (event.ctrlKey ? .01 : .0025)
    const point = relative({ x: event.clientX, y: event.clientY })
    const frame = reframe(view, point, point, Math.exp(-clamp(delta, -1, 1)))
    if (frame.scale === view.scale && !event.ctrlKey) return
    event.preventDefault()
    Object.assign(view, frame)
  }

  // Safari / WKWebView reports trackpad pinch as GestureEvent instead of ctrl+wheel.
  function gesture(event: Event) {
    if (!stage.value) return
    event.preventDefault()
    if (event.type === 'gestureend' || pointers.size) {
      safari = undefined
      return
    }
    const { clientX, clientY, scale } = event as Event & { clientX: number; clientY: number; scale: number }
    const point = Number.isFinite(clientX) && Number.isFinite(clientY)
      ? relative({ x: clientX, y: clientY })
      : safari?.point ?? { x: 0, y: 0 }
    if (event.type === 'gesturestart') safari = { frame: { ...view }, point }
    if (safari && Number.isFinite(scale)) Object.assign(view, reframe(safari.frame, safari.point, point, scale))
  }

  return { pointerDown, pointerMove, pointerEnd, wheel, gesture, suppressClick: () => suppressed }
}
