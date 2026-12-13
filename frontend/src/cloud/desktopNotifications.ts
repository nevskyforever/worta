import { gameApi } from '@/api/game'
import type { GameNotifications } from '@/types/game'

// Never send native notification identifiers to the server. They may contain
// local domain event keys and belong to the offline profile.
export function desktopNotifications(load: (signal: AbortSignal, mark: string[]) => Promise<GameNotifications>) {
  return async (signal: AbortSignal, mark: string[] = [], strict = false): Promise<GameNotifications> => {
    const remoteIds = mark.filter(id => id.startsWith('cloud:')).map(id => id.slice(6))
    const localIds = mark.filter(id => !id.startsWith('cloud:')).map(id => id.startsWith('local:') ? id.slice(6) : id)
    let local = await gameApi.notifications(signal)
    for (const id of localIds) {
      signal.throwIfAborted()
      if (local.unread.some(item => item.id === id)) local = await gameApi.markNotificationRead(id)
    }
    let remote: GameNotifications
    try {
      remote = await load(signal, remoteIds)
    } catch (error) {
      if (strict || remoteIds.length || signal.aborted) throw error
      remote = { read: [], unread: [], unread_count: 0 }
    }
    const merge = (section: 'read' | 'unread') => [
      ...local[section].map(item => ({ ...item, id: 'local:' + item.id })),
      ...remote[section].map(item => ({ ...item, id: 'cloud:' + item.id })),
    ].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    return { read: merge('read'), unread: merge('unread'), unread_count: local.unread_count + remote.unread_count }
  }
}
