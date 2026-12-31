import { invoke } from '@tauri-apps/api/core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectsApi } from './projects'
import { settingsApi } from './settings'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('./settings', () => ({ settingsApi: { get: vi.fn() } }))

beforeEach(() => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
  vi.clearAllMocks()
})
afterEach(() => vi.unstubAllGlobals())

function settings(enabled: boolean) {
  vi.mocked(settingsApi.get).mockResolvedValue({
    values: { global_streak: enabled, game_mode: true },
  } as Awaited<ReturnType<typeof settingsApi.get>>)
}

it('preserves the native writing day, frozen days and exact forecast from one game state read', async () => {
  settings(true)
  const global_streak = {
    status: 'Active', length: 2, max_length: 7, writing_day: '2027-01-02',
    history: [{ day: '2026-12-31', frozen: false }, { day: '2027-01-01', frozen: true }],
    forecast: { kind: 'extend', length: 3, coins: 34.5, experience: 3000 },
  }
  vi.mocked(invoke).mockResolvedValue({ global_streak })
  expect(await projectsApi.globalStreak()).toEqual({ enabled: true, ...global_streak })
  expect(invoke).toHaveBeenCalledExactlyOnceWith('game_state')
})

it('keeps an unavailable reward null and never fabricates historical days for older payloads', async () => {
  settings(true)
  vi.mocked(invoke).mockResolvedValue({ global_streak: { status: 'Go', length: 5, max_length: 6, forecast: null } })
  const view = await projectsApi.globalStreak()
  expect(view.forecast).toBeNull()
  expect(view.history).toBeUndefined()
  expect(view.writing_day).toBeUndefined()
})

it('preserves the pending marker for a native estimate while calendar sync is outstanding', async () => {
  settings(true)
  const forecast = { kind: 'start', length: 1, coins: 50, experience: 0, pending: true }
  vi.mocked(invoke).mockResolvedValue({ global_streak: { status: 'No', length: 0, max_length: 6, forecast } })
  expect((await projectsApi.globalStreak()).forecast).toEqual(forecast)
})

it('does not request a game projection when global streaks are disabled', async () => {
  settings(false)
  expect(await projectsApi.globalStreak()).toEqual({ enabled: false, status: 'Off', length: 0, max_length: 0 })
  expect(invoke).not.toHaveBeenCalled()
})

it('skips the game read if the user closed the dialog while loading settings', async () => {
  settings(true)
  const controller = new AbortController()
  const reading = projectsApi.globalStreak(controller.signal)
  controller.abort()
  await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
  expect(invoke).not.toHaveBeenCalled()
})
