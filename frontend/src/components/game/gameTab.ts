export function readSavedGameTab(): string | null {
  try {
    return window.sessionStorage.getItem('nfprogress:game-tab')
  } catch {
    return null
  }
}

export function saveGameTab(value: string): void {
  try {
    window.sessionStorage.setItem('nfprogress:game-tab', value)
  } catch {
    // View state persistence is optional in restricted browser contexts.
  }
}
