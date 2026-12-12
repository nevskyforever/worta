import { expect, it, vi } from 'vitest'
import { gameApi } from '@/api/game'
import { desktopNotifications } from './desktopNotifications'

vi.mock('@/api/game', () => ({ gameApi: { notifications: vi.fn(), markNotificationRead: vi.fn() } }))

const item = { id: 'native', status: 'new' as const, text: 'local', tag: null, created_at: null }
const local = { unread: [item], read: [], unread_count: 1 }
const empty = { unread: [], read: [], unread_count: 0 }

it('routes local and synced read receipts separately', async () => {
  const signal = new AbortController().signal
  vi.mocked(gameApi.notifications).mockResolvedValue(local)
  vi.mocked(gameApi.markNotificationRead).mockResolvedValue(empty)
  const load = vi.fn().mockResolvedValueOnce({ ...local, unread: [{ ...item, id: 'event' }] }).mockResolvedValue(empty)
  const history = desktopNotifications(load)
  const first = await history(signal)
  expect(first.unread_count).toBe(2)
  await history(signal, first.unread.map(item => item.id))
  expect(gameApi.markNotificationRead).toHaveBeenCalledWith('native')
  expect(load).toHaveBeenLastCalledWith(signal, ['event'])
})

it('preserves local access offline and never acknowledges an unavailable cloud write', async () => {
  const signal = new AbortController().signal
  vi.mocked(gameApi.notifications).mockResolvedValue(local)
  const history = desktopNotifications(async () => { throw new Error('offline') })
  expect((await history(signal)).unread[0]?.text).toBe('local')
  await expect(history(signal, ['cloud:event'])).rejects.toThrow('offline')
})
