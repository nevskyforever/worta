export type EditorViewState = {
  version: 1
  selection: number
  scrollTop: number
  zoom: number
  typewriterMode: boolean
  versionId?: string
}

export function readEditorViewState(key: string): EditorViewState | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const stored = JSON.parse(raw) as Partial<EditorViewState>
    if (
      typeof stored.selection !== 'number'
      || typeof stored.scrollTop !== 'number'
      || !Number.isFinite(stored.selection)
      || !Number.isFinite(stored.scrollTop)
    ) return null
    const zoom = typeof stored.zoom === 'number'
      && Number.isFinite(stored.zoom)
      && stored.zoom >= 70
      && stored.zoom <= 500
      ? stored.zoom
      : 100
    return {
      version: 1,
      ...(typeof stored.versionId === 'string' && { versionId: stored.versionId }),
      selection: Math.max(1, Math.floor(stored.selection)),
      scrollTop: Math.max(0, stored.scrollTop),
      zoom,
      typewriterMode: typeof stored.typewriterMode === 'boolean' ? stored.typewriterMode : false,
    }
  } catch {
    return null
  }
}

// UI preferences only. Never serialize the editor, document, or session here.
export function writeEditorViewState(key: string, view: Omit<EditorViewState, 'version'>) {
  const { selection, scrollTop, zoom, typewriterMode, versionId } = view
  try {
    localStorage.setItem(key, JSON.stringify({ version: 1, selection, scrollTop, zoom, typewriterMode, versionId } satisfies EditorViewState))
  } catch {
    // Position memory is optional in restricted webviews and browser profiles.
  }
}
