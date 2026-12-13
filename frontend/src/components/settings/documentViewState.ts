import type { InjectionKey } from 'vue'

import type { EditorViewState } from '@/components/documents/editorViewState'

export type DocumentViewState = Omit<EditorViewState, 'version'>

// In-memory fallback for an unlocked workspace if storage is unavailable.
export const documentViewsKey: InjectionKey<Map<string, DocumentViewState>> = Symbol('documentViews')
