import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event'

const EVENT = 'nfprogress-local-note-write'

/** Only the native local writer publishes this event, after its command succeeds. */
export function announceLocalNoteWrite(projectId: string): void {
  void Promise.resolve().then(() => emit(EVENT, projectId)).catch(() => {
    // A notification failure must not turn a committed local write into a failure.
  })
}

export function announceAccountWrite(): void {
  void Promise.resolve().then(() => emit(EVENT, { accountWrite: true })).catch(() => undefined)
}

export function afterAccountWrite<T>(result: T): T {
  announceAccountWrite()
  return result
}

export function onLocalNoteWrite(listener: (projectId: string) => void, accountWrite?: () => void): Promise<UnlistenFn> {
  return listen<unknown>(EVENT, event => {
    if (event.payload && typeof event.payload === 'object' && 'accountWrite' in event.payload
      && event.payload.accountWrite === true) accountWrite?.()
    if (typeof event.payload === 'string' && event.payload) listener(event.payload)
  })
}

export function afterProjectWrite(projectId: string) {
  return <T>(result: T): T => {
    announceLocalNoteWrite(projectId)
    return result
  }
}
