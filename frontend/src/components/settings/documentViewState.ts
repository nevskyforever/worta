import type { InjectionKey } from 'vue'

export type DocumentViewState = {
  zoom: number
  typewriterMode: boolean
  selection: number
  scrollTop: number
}

// Each unlocked workspace owns its view state. No document IDs in browser storage.
export const documentViewsKey: InjectionKey<Map<string, DocumentViewState>> = Symbol('documentViews')
