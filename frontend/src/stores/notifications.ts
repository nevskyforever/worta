import { computed, reactive, ref } from 'vue'
import { defineStore } from 'pinia'

import type { GameNotifications } from '@/types/game'

export type NotificationKind = 'success' | 'error' | 'warning' | 'info'

export interface AppNotification {
  id: string
  kind: NotificationKind
  message: string
  syncPhase?: 'files' | 'cloud' | 'refresh' | 'finished'
}

const DEFAULT_DURATION_SECONDS = 10
const MIN_DURATION_SECONDS = 1
const MAX_DURATION_SECONDS = 3600

function emptyGameHistory(): GameNotifications {
  return { unread: [], read: [], unread_count: 0 }
}

function normalizedDuration(value: unknown): number {
  if (
    typeof value !== 'number'
    || !Number.isFinite(value)
    || !Number.isInteger(value)
  ) {
    return DEFAULT_DURATION_SECONDS
  }
  return Math.min(MAX_DURATION_SECONDS, Math.max(MIN_DURATION_SECONDS, value))
}

export const useNotificationsStore = defineStore('notifications', () => {
  const notifications = ref<AppNotification[]>([])
  const activeSync = computed(() => notifications.value.find(item => item.syncPhase && item.syncPhase !== 'finished'))
  const gameHistory = ref<GameNotifications>(emptyGameHistory())
  const durationSeconds = ref(DEFAULT_DURATION_SECONDS)
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let sequence = 0

  function setDurationSeconds(value: unknown): void {
    durationSeconds.value = normalizedDuration(value)
  }

  function setGameHistory(value: GameNotifications): void {
    gameHistory.value = {
      unread: [...value.unread],
      read: [...value.read],
      unread_count: value.unread_count,
    }
  }

  function dismiss(id: string): void {
    if (activeSync.value?.id === id) return
    const timer = timers.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(id)
    }
    notifications.value = notifications.value.filter((notification) => notification.id !== id)
  }

  function makeRoom(): void {
    if (notifications.value.length < 5) return
    const oldest = notifications.value.find(item => !item.syncPhase)
    if (oldest) dismiss(oldest.id)
  }

  function beginSync(): AppNotification | null {
    if (activeSync.value) return null
    const previous = notifications.value.find(item => item.syncPhase)
    if (previous) dismiss(previous.id)
    makeRoom()
    const notice = reactive<AppNotification>({
      id: `sync-${sequence++}`, kind: 'info', message: '', syncPhase: 'files',
    })
    notifications.value.push(notice)
    return notice
  }

  function show(message: string, kind: NotificationKind = 'info'): string | null {
    const normalizedMessage = message.trim()
    if (!normalizedMessage) return null

    const duplicate = notifications.value.find(
      (notification) => !notification.syncPhase && notification.kind === kind && notification.message === normalizedMessage,
    )
    if (duplicate) dismiss(duplicate.id)

    const id = `notice-${Date.now()}-${sequence++}`
    makeRoom()
    notifications.value = [
      ...notifications.value,
      { id, kind, message: normalizedMessage },
    ]
    const timer = setTimeout(() => dismiss(id), durationSeconds.value * 1000)
    timers.set(id, timer)
    return id
  }

  function success(message: string): string | null {
    return show(message, 'success')
  }

  function error(message: string): string | null {
    return show(message, 'error')
  }

  function warning(message: string): string | null {
    return show(message, 'warning')
  }

  function clear(): void {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    // The cloud history component remounts when connection status changes.
    notifications.value = notifications.value.filter(item => item.syncPhase)
  }

  return {
    notifications,
    activeSync,
    gameHistory,
    durationSeconds,
    setDurationSeconds,
    setGameHistory,
    dismiss,
    beginSync,
    show,
    success,
    error,
    warning,
    clear,
  }
})
