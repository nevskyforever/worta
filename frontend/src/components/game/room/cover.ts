import type { BookArtwork } from './types'

export const bindingColors = ['#265897', '#197871', '#b75239', '#62469a'] as const

// The same front cover is drawn on the shelf texture and in the manuscript dialog.
const palettes = [
  ['#143b79', '#469ccc', '#fff3b7'],
  ['#12625f', '#60beb0', '#ecf5cf'],
  ['#872e48', '#f58a5c', '#ffe494'],
  ['#453070', '#9582da', '#fff3c9'],
] as const

function drawTitle(ctx: CanvasRenderingContext2D, title: string) {
  ctx.fillStyle = '#fffbec'
  ctx.textAlign = 'center'
  ctx.font = 'bold 34px sans-serif'
  const chars = Array.from(title.slice(0, 256).trim().replace(/\s+/gu, ' '))
  // Keep the full title in the accessible name and details. Fit at most three lines on the cover.
  for (let line = 0; chars.length && line < 3; line++) {
    let count = 1
    while (count < chars.length && ctx.measureText(chars.slice(0, count + 1).join('')).width <= 274) count++
    if (count < chars.length && line < 2) {
      const breakAt = chars.lastIndexOf(' ', count)
      if (breakAt > 0) count = breakAt + 1
    }
    const text = chars.splice(0, count).join('').trim()
    ctx.fillText(text + (line === 2 && chars.length ? '…' : ''), 166, 108 + line * 38, 274)
  }
}

export function drawBookCover(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  index: number,
  title: string,
  artwork?: BookArtwork,
) {
  if (artwork) {
    ctx.fillStyle = artwork.color
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(artwork.image, 0, 0, width, height)
    return
  }
  const pattern = index % palettes.length
  const [ink, sky, sun] = palettes[pattern] ?? palettes[0]
  ctx.save()
  ctx.scale(width / 325, height / 445)
  const gradient = ctx.createLinearGradient(0, 0, 0, 445)
  gradient.addColorStop(0, ink)
  gradient.addColorStop(1, sky)
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, 325, 445)
  ctx.fillStyle = sun
  ctx.beginPath()
  ctx.arc(pattern === 0 ? 237 : 146, 245, 68, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = ink
  if (pattern === 0) {
    for (let i = 0; i < 10; i++) {
      const y = 245 + 107 * Math.abs(Math.sin(i * 3.83))
      ctx.fillRect(i * 32.5, y, 36, 445 - y)
    }
    ctx.fillStyle = sky
    ctx.fillRect(0, 356, 325, 89)
    ctx.fillStyle = sun
    ctx.fillRect(130, 380, 97, 4)
  } else if (pattern === 1) {
    for (let i = 0; i < 7; i++) {
      const x = (325 * i) / 6
      ctx.beginPath()
      ctx.moveTo(x - 84, 445)
      ctx.lineTo(x, 187 + 178 * Math.abs(Math.sin(i)))
      ctx.lineTo(x + 84, 445)
      ctx.fill()
    }
  } else if (pattern === 2) {
    for (let i = 0; i < 12; i++) {
      ctx.beginPath()
      ctx.arc(179 + Math.sin(i) * 88, 378 + Math.cos(i) * 88, 46, 0, Math.PI * 2)
      ctx.fill()
    }
  } else {
    for (let i = 0; i < 4; i++) {
      ctx.beginPath()
      ctx.moveTo(0, 318 + 24 * i)
      ctx.bezierCurveTo(120, 239 + 24 * i, 194, 360 + 24 * i, 325, 261 + 24 * i)
      ctx.lineTo(325, 445)
      ctx.lineTo(0, 445)
      ctx.fillStyle = i % 2 ? ink : sky
      ctx.fill()
    }
  }
  drawTitle(ctx, title)
  ctx.fillStyle = '#06132027'
  ctx.fillRect(14, 0, 6, 445)
  ctx.restore()
}
