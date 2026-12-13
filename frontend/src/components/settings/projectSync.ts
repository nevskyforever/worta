import type { InjectionKey } from 'vue'

export interface WebProjectSync {
  enabled(id: string): boolean | undefined
  busy(): boolean
  setEnabled(id: string, enabled: boolean): Promise<void>
}

export const webProjectSyncKey: InjectionKey<WebProjectSync> = Symbol('webProjectSync')
