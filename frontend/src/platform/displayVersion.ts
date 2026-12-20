export function displayVersion(version?: string, notes?: string): string {
  if (!version) return '—'
  if (import.meta.env.VITE_DESKTOP_BETA === '1') {
    if (notes !== undefined) {
      return /^Обновление (\d+\.\d+ beta \d+)\r?$/m.exec(notes.split('\n', 1)[0] ?? '')?.[1] ?? version
    }
    if (version === '6.0.8') return '6.0 beta 8'
    if (version === '6.0.9') return '6.0 beta 9'
    if (version === '6.0.7') return '6.0 beta 7'
    if (version === '6.0.6') return '6.0 beta 6'
    if (version === '6.0.5') return '6.0 beta 5'
    if (version === '6.0.4') return '6.0 beta 4'
    if (version === '6.0.3') return '6.0 beta 3'
    if (version === '6.0.2') return '6.0 beta 2'
  }
  return version.replace(/^(6\.0)\.0$/, '$1')
}
