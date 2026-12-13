import type { GameNotification, GameNotifications } from '@/types/game'
import { cloudProjectsApi } from '@/api/cloudProjects'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'

interface Operation {
  signal: AbortSignal
  check(): void
  request<T>(call: (token: string) => Promise<T>): Promise<T>
}
type Load = (id: string, signal: AbortSignal, delivery: 'recovery') => Promise<{ notifications?: GameNotification[] }>

export async function cloudNotifications(operation: Operation, load: Load, mark: string[]): Promise<GameNotifications> {
  const registry = await operation.request(token => cloudProjectsApi.listBootstraps(token, operation.signal))
  const project = registry.projects.find(row => row.state === 'active' && row.initial_event_count === 1)
    ?? registry.projects.find(row => row.state === 'active')
  if (!project) return { unread: [], read: [], unread_count: 0 }
  const feed = await load(project.project_id, operation.signal, 'recovery')
  return notificationStatus(operation, feed.notifications ?? [], mark)
}

export async function notificationStatus(operation: Operation, items: GameNotification[], mark: string[]): Promise<GameNotifications> {
  const receipts = async (ids: string[], write: boolean) => operation.request(token =>
    encryptedSyncV3Api.notificationReceipts(token, ids, write, operation.signal))
  const known = new Set(items.map(item => item.id))
  if (mark.some(id => !known.has(id))) throw new Error('notification_history_changed')
  for (let i = 0; i < mark.length; i += 100) await receipts(mark.slice(i, i + 100), true)
  const read: GameNotification[] = [], unread: GameNotification[] = []
  for (let i = 0; i < items.length; i += 100) {
    const group = items.slice(i, i + 100)
    const seen = new Set(await receipts(group.map(item => item.id), false))
    for (const item of group) {
      if (seen.has(item.id)) read.push({ ...item, status: 'read' })
      else unread.push(item)
    }
  }
  operation.check()
  return { read, unread, unread_count: unread.length }
}
