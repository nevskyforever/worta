export const coverPresets = [
  { color: '#2B4361', label: 'Тёмно-синяя обложка' },
  { color: '#8C634C', label: 'Терракотовая обложка' },
  { color: '#286A60', label: 'Изумрудная обложка' },
  { color: '#5896B5', label: 'Голубая обложка' },
  { color: '#695185', label: 'Фиолетовая обложка' },
  { color: '#883D55', label: 'Бордовая обложка' },
  { color: '#687341', label: 'Оливковая обложка' },
  { color: '#444953', label: 'Графитовая обложка' },
] as const

// Both the small previews and the final JPEG share this 300 × 450 drawing.
export function drawCoverPreset(canvas: HTMLCanvasElement, color: string): void {
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas unavailable')
  context.setTransform(canvas.width / 300, 0, 0, canvas.height / 450, 0, 0)
  context.fillStyle = color
  context.fillRect(0, 0, 300, 450)
  context.fillStyle = 'rgba(255,255,255,0.1)'
  context.beginPath()
  context.moveTo(0, 400)
  context.lineTo(112, 200)
  context.lineTo(200, 250)
  context.lineTo(300, 130)
  context.lineTo(300, 450)
  context.lineTo(0, 450)
  context.closePath()
  context.fill()
  context.fillStyle = '#F3D9AA'
  context.beginPath()
  context.arc(102, 113, 52, 0, 2 * Math.PI)
  context.fill()
}
