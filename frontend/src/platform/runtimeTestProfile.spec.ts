import { afterEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { integrationsApi } from '@/api/integrations'
import { diagnostics } from '@/diagnostics/service'
import { onDataChange } from '@/services/dataChanges'

import { initializePlatformRuntime, isDesktopTestProfile } from './runtime'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

afterEach(() => {
  delete window.__TAURI_INTERNALS__
  delete window.__NFPROGRESS_RUNTIME__
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('desktop test profile boundary', () => {
  it('refreshes project and streak summaries after a background write, even if another source failed', async () => {
    vi.useFakeTimers()
    window.__TAURI_INTERNALS__ = {}
    vi.mocked(invoke).mockResolvedValue({ testProfile: true })
    const journal = vi.spyOn(diagnostics, 'record').mockReturnValue('correlation')
    const refresh = vi.fn()
    const stop = onDataChange(refresh)
    vi.spyOn(integrationsApi, 'runAllSync')
      .mockResolvedValueOnce({ checked: 2, changed: 1, failed: 1, items: [] })
      .mockResolvedValueOnce({ checked: 2, changed: 0, failed: 0, items: [] })
    try {
      await initializePlatformRuntime()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(refresh).toHaveBeenCalledExactlyOnceWith('projects')
      expect(journal).toHaveBeenCalledWith('documents', 'documents_sync', 'sync_result', undefined,
        { count: 2, applied: 1, pending: 1 }, 'warning')
    } finally {
      stop()
    }
  })

  it.each([
    { testProfile: true, expected: true },
    { testProfile: false, expected: false },
    { testProfile: undefined, expected: false },
  ])('recognizes only the explicit native test profile: $testProfile', async ({ testProfile, expected }) => {
    window.__TAURI_INTERNALS__ = {}
    vi.useFakeTimers()
    vi.mocked(invoke).mockResolvedValue({
      version: '1.0.0',
      nativeUpdates: false,
      architecture: 'aarch64',
      development: true,
      developerModeAvailable: true,
      testProfile,
    })

    await initializePlatformRuntime()

    expect(isDesktopTestProfile()).toBe(expected)
  })
})
