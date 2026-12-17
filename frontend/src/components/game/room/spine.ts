const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null

// Fit the spine only. The button and the dialog retain the full manuscript name.
function titleLines(ctx: CanvasRenderingContext2D, title: string, width: number, limit: number) {
  const clean = title.slice(0, 256).trim().replace(/\s+/gu, ' ')
  const chars = graphemes ? Array.from(graphemes.segment(clean), part => part.segment) : Array.from(clean)
  ctx.font = '600 ' + Math.floor(width * 0.42) + 'px Arial, sans-serif'
  if (chars.length < 16 && ctx.measureText(clean).width <= limit * 1.1) return [clean]

  ctx.font = '600 ' + Math.floor(width * 0.327) + 'px Arial, sans-serif'
  // Balance short lines at a space. For unbroken text split by grapheme, not UTF-16 unit.
  const length = (text: string) => ctx.measureText(text).width
  const target = Math.min(length(clean) / 2, limit)
  let split = 1
  let best = Infinity
  for (let i = 1; i < chars.length; i++) {
    const size = length(chars.slice(0, i).join(''))
    if (size > limit) break
    const score = Math.abs(target - size) + (chars[i] === ' ' ? 0 : target * 0.45)
    if (score < best) {
      best = score
      split = i
    }
  }
  const first = chars.slice(0, split).join('').trim()
  const rest = chars.slice(split)
  const second = rest.join('').trim()
  if (length(second) <= limit) return [first, second]
  let end = 0
  while (end < rest.length && length(rest.slice(0, end + 1).join('') + '…') <= limit) end++
  return [first, rest.slice(0, end).join('').trim() + '…']
}

export function drawSpine(
  ctx: CanvasRenderingContext2D, width: number, height: number, title: string, cloth: string, slot: number,
) {
  const rgb = Number.parseInt(cloth.slice(1), 16)
  const light = 3 * (rgb >> 16) + 6 * ((rgb >> 8) & 255) + (rgb & 255) > 1350
  const foil = light ? '#335556' : '#f6d891'
  ctx.fillStyle = cloth
  ctx.fillRect(0, 0, width, height)
  const fold = ctx.createLinearGradient(0, 0, width, 0)
  fold.addColorStop(0, '#0004')
  fold.addColorStop(0.05, '#0001')
  fold.addColorStop(0.14, '#fff2')
  fold.addColorStop(0.28, '#fff1')
  fold.addColorStop(0.62, '#fff0')
  fold.addColorStop(0.93, '#0001')
  fold.addColorStop(1, '#0004')
  ctx.fillStyle = fold
  ctx.fillRect(0, 0, width, height)

  ctx.save()
  ctx.translate(width * 0.5, height * 0.452)
  ctx.rotate(-Math.PI * 0.5)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = light ? '#102f37' : '#fff4d8'
  const limit = height * 0.668
  const lines = titleLines(ctx, title, width, limit)
  lines.forEach((line, i) => ctx.fillText(line, 0, (i - (lines.length - 1) / 2) * width * 0.36, limit))
  ctx.restore()

  ctx.fillStyle = foil
  for (const y of [0.058, 0.943]) ctx.fillRect(0, y * height, width, Math.round(height * 0.008))
  if (slot % 3 === 0) {
    for (const y of [0.078, 0.927]) ctx.fillRect(0, y * height, width, Math.round(height * 0.003))
  }

  // Stamped mountain and sun from the worta icon.
  ctx.save()
  ctx.translate(width * 0.5, height * 0.858)
  const r = width * 0.147
  ctx.beginPath()
  ctx.arc(0, -r * 0.15, r, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = cloth
  ctx.beginPath()
  ctx.moveTo(-r * 1.35, r)
  ctx.lineTo(0, -r * 0.33)
  ctx.lineTo(r * 1.35, r)
  ctx.fill()
  ctx.fillStyle = foil
  ctx.beginPath()
  ctx.moveTo(-r * 1.6, r * 1.62)
  ctx.lineTo(0, r * 0.03)
  ctx.lineTo(r * 1.6, r * 1.62)
  ctx.fill()
  ctx.restore()
}
