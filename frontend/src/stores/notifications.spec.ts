import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useNotificationsStore } from './notifications'

describe('notifications store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('uses the persisted duration and removes timed notifications', () => {
    const store = useNotificationsStore()
    store.setDurationSeconds(2)
    store.success('Готово')

    expect(store.notifications).toHaveLength(1)
    expect(store.durationSeconds).toBe(2)

    vi.advanceTimersByTime(2_000)

    expect(store.notifications).toHaveLength(0)
  })

  it('normalizes invalid duration values and supports manual dismissal', () => {
    const store = useNotificationsStore()
    store.setDurationSeconds(9_000)
    const id = store.error('Ошибка')

    expect(store.durationSeconds).toBe(3600)
    expect(id).not.toBeNull()
    store.dismiss(id ?? '')
    expect(store.notifications).toHaveLength(0)
  })

  it('keeps five simultaneous notifications like the legacy stack', () => {
    const store = useNotificationsStore()
    for (let index = 1; index <= 5; index += 1) {
      store.show(`Событие ${index}`, 'info')
    }

    expect(store.notifications).toHaveLength(5)
  })

  it('keeps one sync result across timers, cloud history remounts and other notices until dismissed', () => {
    const store = useNotificationsStore()
    const sync = store.beginSync()!
    expect(store.activeSync).toBe(sync)
    expect(store.beginSync()).toBeNull()
    store.dismiss(sync.id)
    expect(store.notifications).toEqual([sync])
    for (let i=0; i<7; i++) store.show(String(i))
    vi.advanceTimersByTime(60_000)
    expect(store.notifications).toEqual([sync])
    store.clear()
    sync.syncPhase = 'finished'
    expect(store.activeSync).toBeUndefined()
    sync.kind = 'error'
    sync.message = 'Ошибка'
    store.error('Ошибка')
    vi.advanceTimersByTime(60_000)
    expect(store.notifications).toEqual([sync])
    store.dismiss(sync.id)
    expect(store.notifications).toEqual([])
  })

  it('shares authoritative persistent game history with all UI surfaces', () => {
    const store = useNotificationsStore()
    store.setGameHistory({
      unread: [{
        id: 'streak-notice',
        text: 'Стрик сохранён.',
        tag: 'streak',
        created_at: '2026-08-15T09:30:00',
        status: 'new',
      }],
      read: [],
      unread_count: 1,
    })

    expect(store.gameHistory.unread_count).toBe(1)
    expect(store.gameHistory.unread[0]?.id).toBe('streak-notice')
  })
})
