export function displayVersion(version?: string, notes?: string): string {
  if (!version) return '—'
  // The updater compares numeric patch versions. Builds 6.0.0–6.0.9 were betas.
  if (['6.0.10', '6.0.11', '6.0.12'].includes(version)) return '6.0'
  if (import.meta.env.VITE_DESKTOP_BETA === '1') {
    if (notes !== undefined) {
      return /^Обновление (\d+\.\d+ beta \d+)\r?$/m.exec(notes.split('\n', 1)[0] ?? '')?.[1] ?? version
    }
    const beta = /^6\.0\.([2-9])$/.exec(version)
    if (beta) return `6.0 beta ${beta[1]}`
  }
  return version.replace(/^(6\.0)\.0$/, '$1')
}
