import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { check } from '@tauri-apps/plugin-updater'
import { exit, relaunch } from '@tauri-apps/plugin-process'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import {
  supportsMacUpdateChecks,
  supportsNativeUpdates,
} from '@/platform/runtime'
import { useNotificationsStore } from '@/stores/notifications'

import { useUpdaterStore } from './updater'

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-process', () => ({
  exit: vi.fn(),
  relaunch: vi.fn(),
}))

vi.mock('@tauri-apps/api/app', () => ({
  getVersion: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(),
}))

vi.mock('@/platform/runtime', () => ({
  supportsNativeUpdates: vi.fn(() => true),
  supportsMacUpdateChecks: vi.fn(() => false),
}))

describe('updater store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(check).mockReset()
    vi.mocked(exit).mockReset()
    vi.mocked(relaunch).mockReset()
    vi.mocked(getVersion).mockReset()
    vi.mocked(invoke).mockReset()
    vi.mocked(listen).mockReset()
    vi.mocked(supportsNativeUpdates).mockReset()
    vi.mocked(supportsMacUpdateChecks).mockReset()
    vi.mocked(supportsNativeUpdates).mockReturnValue(true)
    vi.mocked(supportsMacUpdateChecks).mockReturnValue(false)
    vi.mocked(listen).mockResolvedValue(() => undefined)
  })

  it('reports the current version after an explicit check', async () => {
    vi.mocked(check).mockResolvedValue(null)
    const updater = useUpdaterStore()

    await updater.checkForUpdates(true)

    expect(updater.status).toBe('current')
    expect(useNotificationsStore().notifications.at(-1)?.message)
      .toBe('Установлена актуальная версия приложения.')
  })

  it('downloads, installs and relaunches only an update returned by Tauri', async () => {
    const downloadAndInstall = vi.fn(async (onEvent: (event: unknown) => void) => {
      onEvent({ event: 'Started', data: { contentLength: 100 } })
      onEvent({ event: 'Progress', data: { chunkLength: 60 } })
      onEvent({ event: 'Progress', data: { chunkLength: 40 } })
      onEvent({ event: 'Finished' })
    })
    vi.mocked(check).mockResolvedValue({
      version: '4.15.0',
      body: 'Улучшения',
      downloadAndInstall,
    } as never)
    const updater = useUpdaterStore()

    await updater.checkForUpdates()
    expect(updater.status).toBe('available')
    expect(updater.availableVersion).toBe('4.15.0')

    await updater.installUpdate()

    expect(downloadAndInstall).toHaveBeenCalledOnce()
    expect(updater.progressPercent).toBe(100)
    expect(relaunch).toHaveBeenCalledOnce()
    expect(updater.status).toBe('restarting')
  })

  it('does not relaunch when signature verification fails after the download', async () => {
    const downloadAndInstall = vi.fn(async (onEvent: (event: unknown) => void) => {
      onEvent({ event: 'Finished' })
      throw new Error('Signed version mismatch')
    })
    vi.mocked(check).mockResolvedValue({ version: '5.4.0', downloadAndInstall } as never)
    const updater = useUpdaterStore()

    await updater.checkForUpdates()
    await updater.installUpdate()

    expect(downloadAndInstall).toHaveBeenCalledOnce()
    expect(updater.status).toBe('error')
    expect(relaunch).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
  })

  it('does not load the updater API in a local or web build', async () => {
    vi.mocked(supportsNativeUpdates).mockReturnValue(false)
    const updater = useUpdaterStore()

    await updater.checkForUpdates(true)

    expect(check).not.toHaveBeenCalled()
    expect(updater.status).toBe('idle')
  })

  it('offers a newer macOS archive from the compatibility manifest', async () => {
    vi.mocked(supportsNativeUpdates).mockReturnValue(false)
    vi.mocked(supportsMacUpdateChecks).mockReturnValue(true)
    vi.mocked(getVersion).mockResolvedValue('5.0.1')
    vi.mocked(invoke).mockResolvedValue({
      notes: 'Исправления',
      macos_intel: {
        version: '5.1.0',
        url: 'https://nfproject.ru/app/nfprogress-mac-intel-5.1.0.zip',
        sha256: 'a'.repeat(64),
        size: 100,
      },
    })
    const updater = useUpdaterStore()

    await updater.checkForUpdates()

    expect(updater.status).toBe('available')
    expect(updater.availableVersion).toBe('5.1.0')
    expect(invoke).toHaveBeenCalledWith('fetch_update_manifest')
  })

  it.each([
    ['5.6.2', '6.0.10', 'available'],
    ['6.0.9', '6.0.10', 'available'],
    ['6.0.9', '6.0.11', 'available'],
    ['6.0.9', '6.0.12', 'available'],
    ['6.0.11', '6.0.12', 'available'],
    ['6.0.12', '6.0.13', 'available'],
    ['6.0.13', '6.0.14', 'available'],
    ['6.0.10', '6.0.11', 'available'],
    ['6.0.10', '6.0.9', 'current'],
    ['6.0.10', '6.0.10', 'current'],
  ])('compares macOS package versions %s and %s numerically', async (installed, offered, status) => {
    vi.mocked(supportsNativeUpdates).mockReturnValue(false)
    vi.mocked(supportsMacUpdateChecks).mockReturnValue(true)
    vi.mocked(getVersion).mockResolvedValue(installed)
    vi.mocked(invoke).mockResolvedValue({
      macos_intel: {
        version: offered,
        url: `https://worta.ru/app/nfprogress-mac-intel-${offered}.zip`,
        sha256: 'a'.repeat(64),
        size: 100,
      },
    })
    const updater = useUpdaterStore()
    await updater.checkForUpdates()
    expect(updater.status).toBe(status)
    expect(updater.availableVersion).toBe(status === 'available' ? offered : '')
  })

  it('ends a stalled macOS check after ten seconds', async () => {
    vi.useFakeTimers()
    vi.mocked(supportsNativeUpdates).mockReturnValue(false)
    vi.mocked(supportsMacUpdateChecks).mockReturnValue(true)
    vi.mocked(getVersion).mockResolvedValue('5.1.2')
    vi.mocked(invoke).mockImplementation(() => new Promise<never>(() => {}))
    const updater = useUpdaterStore()

    const pendingCheck = updater.checkForUpdates(true)
    await vi.advanceTimersByTimeAsync(10_000)
    await pendingCheck

    expect(updater.status).toBe('error')
    expect(useNotificationsStore().notifications.at(-1)?.message)
      .toBe('Не удалось проверить обновления.')
    vi.useRealTimers()
  })

  it('installs the archive automatically from a Tauri dev app', async () => {
    vi.mocked(supportsNativeUpdates).mockReturnValue(false)
    vi.mocked(supportsMacUpdateChecks).mockReturnValue(true)
    vi.mocked(getVersion).mockResolvedValue('5.0.1')
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        macos_intel: {
          version: '5.1.0',
          url: 'https://nfproject.ru/app/nfprogress-mac-intel-5.1.0.zip',
          sha256: 'a'.repeat(64),
          size: 100,
        },
      })
      .mockResolvedValueOnce(true)
    vi.mocked(listen).mockImplementation(async (_event, handler) => {
      handler({ payload: { downloadedBytes: 60, totalBytes: 100 } } as never)
      handler({ payload: { downloadedBytes: 100, totalBytes: 100 } } as never)
      return () => undefined
    })
    const updater = useUpdaterStore()

    await updater.checkForUpdates()
    await updater.installUpdate()

    expect(invoke).toHaveBeenNthCalledWith(2, 'install_macos_update', {
      url: 'https://nfproject.ru/app/nfprogress-mac-intel-5.1.0.zip',
      sha256: 'a'.repeat(64),
      size: 100,
    })
    expect(exit).toHaveBeenCalledWith(0)
    expect(updater.progressPercent).toBe(100)
  })

  it('reports an installation error instead of opening a browser', async () => {
    vi.mocked(supportsNativeUpdates).mockReturnValue(false)
    vi.mocked(supportsMacUpdateChecks).mockReturnValue(true)
    vi.mocked(getVersion).mockResolvedValue('5.0.1')
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        macos_intel: {
          version: '5.1.0',
          url: 'https://nfproject.ru/app/nfprogress-mac-intel-5.1.0.zip',
          sha256: 'a'.repeat(64),
          size: 100,
        },
      })
      .mockResolvedValueOnce(false)
    const updater = useUpdaterStore()

    await updater.checkForUpdates()
    await updater.installUpdate()

    expect(updater.status).toBe('error')
    expect(useNotificationsStore().notifications.at(-1)?.message)
      .toBe('Не удалось установить обновление.')
    expect(exit).not.toHaveBeenCalled()
  })
})
