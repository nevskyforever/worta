import { onScopeDispose, shallowReactive, watch } from 'vue'
import { isProjectCover } from './library'
import type { BookArtwork } from './types'

// Weight the most frequent hue by its chroma so paper and black lettering don't
// drown out the cover. For monochrome art preserve its actual shade of grey.
export function bindingColor(pixels: Uint8ClampedArray): string {
  const groups = Array.from({ length: 12 }, () => ({ r: 0, g: 0, b: 0, weight: 0 }))
  let grey = 0, samples = 0
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3]! < 128) continue
    const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!
    const high = Math.max(r, g, b), low = Math.min(r, g, b)
    const chroma = high - low, light = (high + low) / 2
    grey += light
    samples++
    if (light < 22 || light > 238 || chroma < 10) continue
    const hue = high === r ? (g - b) / chroma : high === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma
    const group = groups[Math.round(hue * 2 + 12) % 12]!
    const weight = Math.sqrt(chroma)
    group.r += r * weight
    group.g += g * weight
    group.b += b * weight
    group.weight += weight
  }
  const main = groups.reduce((a, b) => a.weight > b.weight ? a : b)
  const rgb = main.weight
    ? [main.r, main.g, main.b].map(n => n / main.weight)
    : [0, 0, 0].map(() => samples ? grey / samples : 128)
  const mean = rgb.reduce((sum, channel) => sum + channel, 0) / 3
  return '#' + rgb.map(c => Math.round(Math.max(0, Math.min(255, mean * .87 + (c - mean) * 1.3)))
    .toString(16).padStart(2, '0')).join('')
}

async function decodeCover(url: string, width: number): Promise<BookArtwork | undefined> {
  if (!isProjectCover(url)) return
  const source = new Image()
  source.src = url
  await source.decode()
  if (!source.naturalWidth || !source.naturalHeight) return
  const image = document.createElement('canvas')
  image.width = width
  image.height = width * 1.5
  const ctx = image.getContext('2d')
  if (!ctx) return
  // The project editor uses a 2:3 crop. Center older, differently sized images.
  const scale = Math.max(width / source.naturalWidth, image.height / source.naturalHeight)
  const w = source.naturalWidth * scale, h = source.naturalHeight * scale
  ctx.drawImage(source, (width - w) / 2, (image.height - h) / 2, w, h)
  const sample = document.createElement('canvas')
  sample.width = 48
  sample.height = 72
  const brush = sample.getContext('2d')
  if (!brush) return
  brush.drawImage(source, 0, 0, sample.width, sample.height)
  return { image, color: bindingColor(brush.getImageData(0, 0, sample.width, sample.height).data) }
}

// Each view owns only its current images. A late decode must not repopulate a
// previous shelf or replace a new project cover after the user edits it.
export function useBookArtwork(sources: () => (string | undefined)[], width = 320) {
  const artwork = shallowReactive(new Map<string, BookArtwork>())
  const pending = new Map<string, Promise<BookArtwork | undefined>>()
  watch(sources, urls => {
    const current = new Set(urls)
    for (const url of pending.keys()) {
      if (current.has(url)) continue
      pending.delete(url)
      artwork.delete(url)
    }
    for (const url of current) {
      if (!url || pending.has(url)) continue
      const task = decodeCover(url, width)
      pending.set(url, task)
      void task.then(value => {
        if (value && pending.get(url) === task) artwork.set(url, value)
      }, () => {
        // Unreadable/expired covers retain the illustrated edition.
        if (pending.get(url) === task) artwork.delete(url)
      })
    }
  }, { immediate: true })
  onScopeDispose(() => {
    pending.clear()
    artwork.clear()
  })
  return (url?: string) => url ? artwork.get(url) : undefined
}
