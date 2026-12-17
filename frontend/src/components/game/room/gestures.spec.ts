import { shallowRef } from 'vue'
import { describe, expect, it, vi } from 'vitest'

import { fullFrame, reframe, useRoomGestures } from './gestures'

function controls() {
  const stage = document.createElement('div')
  const captured = new Set<number>()
  stage.hasPointerCapture = id => captured.has(id)
  stage.setPointerCapture = id => captured.add(id)
  stage.getBoundingClientRect = () => new DOMRect(100, 50, 400, 200)
  const view = { ...fullFrame, moving: false, angle: 29, elev: 20, close: false }
  const turn = vi.fn()
  const handlers = useRoomGestures(shallowRef(stage), view, turn)
  function scroll(deltaY: number, ctrlKey = false) {
    const event = new WheelEvent('wheel', { clientX: 400, clientY: 100, deltaY, ctrlKey, cancelable: true })
    handlers.wheel(event)
    return event.defaultPrevented
  }
  return { view, turn, scroll, captured, ...handlers }
}

describe('cabinet camera', () => {
  it('keeps the cursor over the same object and releases ordinary page scrolling at both limits', () => {
    const { view, scroll } = controls()
    expect(scroll(80)).toBe(false)
    expect(scroll(-120)).toBe(true)
    expect(view.panX + .25 / view.scale).toBeCloseTo(.25)
    expect(view.panY - .25 / view.scale).toBeCloseTo(-.25)
    for (let i = 0; i < 10; i++) scroll(-120)
    expect(view.scale).toBe(5)
    expect(scroll(-120)).toBe(false)
    expect(scroll(-120, true)).toBe(true)
    expect(scroll(50, true)).toBe(true)
    expect(view.scale).toBeLessThan(5)
  })

  it('limits panning to the frame and recenters after zooming out', () => {
    const origin = { x: 0, y: 0 }
    const edge = reframe(fullFrame, origin, { x: -1, y: 1 }, 2)
    expect(edge).toEqual({ scale: 2, panX: .25, panY: -.25 })
    expect(reframe(edge, origin, origin, .1)).toEqual(fullFrame)
  })

  it('uses the initial frame for cumulative WebKit pinch values and resumes wheel input on release', () => {
    const { view, gesture, scroll } = controls()
    const send = (type: string, scale: number) => gesture(Object.assign(new Event(type), { scale }))
    send('gesturestart', 1)
    send('gesturechange', 1.4)
    send('gesturechange', 2)
    expect(scroll(-50, true)).toBe(true)
    expect(view).toMatchObject({ scale: 2, panX: 0, panY: 0 })
    send('gestureend', 2)
    expect(scroll(50)).toBe(true)
    expect(view.scale).toBeLessThan(2)
  })

  it('does not rotate or open an item as the last finger leaves a pinch at 1×', () => {
    const { view, turn, pointerDown, pointerMove, pointerEnd, suppressClick, scroll, captured } = controls()
    const pointer = (pointerId: number, clientX: number) =>
      ({ pointerId, clientX, clientY: 150, button: 0 } as PointerEvent)
    pointerDown(pointer(1, 200))
    pointerDown(pointer(2, 400))
    expect([...captured]).toEqual([1, 2])
    pointerMove(pointer(2, 500))
    expect(view.scale).toBe(1.5)
    expect(scroll(24, true)).toBe(true)
    pointerMove(pointer(2, 390))
    pointerEnd(pointer(2, 390))
    pointerMove(pointer(1, 210))
    pointerEnd(pointer(1, 210))
    expect(turn).not.toHaveBeenCalled()
    expect(view).toMatchObject({ ...fullFrame, moving: false })
    expect(suppressClick()).toBe(true)
    pointerDown(pointer(3, 210))
    expect(suppressClick()).toBe(false)
    pointerMove(pointer(3, 240))
    expect(turn).toHaveBeenCalledOnce()
  })
})
