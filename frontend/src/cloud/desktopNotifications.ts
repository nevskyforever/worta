import { gameApi } from '@/api/game'
import type { GameNotifications } from '@/types/game'

// Desktop commands and replay work can finish after cancellation. Stop waiting
// immediately and do not let an old promise publish a late result.
export function untilAborted<T>(signal: AbortSignal, task: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

// One encrypted replay per session while both the notification center and a
// manual sync wait for it. Never cache the result or combine read receipts.
export function sharedNotificationReads() {
  let active: { controller: AbortController, task: Promise<GameNotifications>, readers: number } | undefined
  let replaying = false
  function cancel(reason?: DOMException) {
    active?.controller.abort(reason)
    active = undefined
  }
  async function read(signal: AbortSignal, load: (signal: AbortSignal, onReplay: () => void) => Promise<GameNotifications>) {
    signal.throwIfAborted()
    if (!active) {
      const controller = new AbortController()
      replaying = false
      const task = untilAborted(controller.signal, load(controller.signal, () => {
        if (!controller.signal.aborted) replaying = true
      })).finally(() => {
        if (active?.controller === controller) active = undefined
      })
      active = { controller, task, readers: 0 }
    }
    const request = active
    request.readers++
    try { return await untilAborted(signal, request.task) }
    finally {
      request.readers--
      if (request === active && !request.readers) cancel()
    }
  }
  return { read, cancel, isReplaying: () => !!active && replaying }
}

// Never send native notification identifiers to the server. They may contain
// local domain event keys and belong to the offline profile.
export function desktopNotifications(
  load: (signal: AbortSignal, mark: string[]) => Promise<GameNotifications>,
  previous?: () => GameNotifications,
) {
  return async (signal: AbortSignal, mark: string[] = [], strict = false): Promise<GameNotifications> => {
    const remoteIds = mark.filter(id => id.startsWith('cloud:')).map(id => id.slice(6))
    const localIds = mark.filter(id => !id.startsWith('cloud:')).map(id => id.startsWith('local:') ? id.slice(6) : id)
    const initial = previous?.()
    let local = await gameApi.notifications(signal)
    for (const id of localIds) {
      signal.throwIfAborted()
      if (local.unread.some(item => item.id === id)) local = await gameApi.markNotificationRead(id)
    }
    signal.throwIfAborted()
    let remote: GameNotifications
    try {
      remote = await load(signal, remoteIds)
    } catch (error) {
      if (strict || remoteIds.length || signal.aborted) throw error
      // Offline refresh can still update local entries. Retain the last
      // verified cloud entries from this session until a new read succeeds.
      const snapshot = previous?.()
      const retained = (section: 'read' | 'unread') => (snapshot?.[section] ?? [])
        .filter(item => item.id.startsWith('cloud:')).map(item => ({ ...item, id: item.id.slice(6) }))
      const unread = retained('unread')
      remote = { read: retained('read'), unread, unread_count: unread.length }
    }
    signal.throwIfAborted()
    // Game actions may have replaced the local snapshot while a long replay
    // was loading. Refresh only that part, never the receipts or cloud pages.
    if (previous && previous() !== initial) {
      local = await gameApi.notifications(signal)
      signal.throwIfAborted()
    }
    const merge = (section: 'read' | 'unread') => [
      ...local[section].map(item => ({ ...item, id: 'local:' + item.id })),
      ...remote[section].map(item => ({ ...item, id: 'cloud:' + item.id })),
    ].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    return { read: merge('read'), unread: merge('unread'), unread_count: local.unread_count + remote.unread_count }
  }
}
