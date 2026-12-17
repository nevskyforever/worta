import { describe, expect, it } from 'vitest'
import { bindingColor } from './artwork'

describe('book binding color', () => {
  it('uses the predominant hue while ignoring paper, ink and transparent pixels', () => {
    const blue = [30, 95, 220, 255]
    const pixels = Uint8ClampedArray.of(...blue, ...blue, 215, 72, 15, 255, 0, 0, 0, 255,
      255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0)
    const binding = bindingColor(pixels)
    expect(binding).toEqual(bindingColor(Uint8ClampedArray.from(blue)))
    expect(parseInt(binding.slice(5), 16)).toBeGreaterThan(parseInt(binding.slice(1, 3), 16))
  })

  it('keeps monochrome covers neutral and handles a fully transparent image', () => {
    expect(bindingColor(Uint8ClampedArray.of(100, 100, 100, 255))).toBe('#575757')
    expect(bindingColor(Uint8ClampedArray.of(50, 220, 0, 0))).toBe('#6f6f6f')
  })
})
