import { afterEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { desktopSession } from './desktopSession'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

afterEach(() => { vi.unstubAllGlobals() })

it('forgets a previous installation marker and keeps only the opt-in flag in the WebView', async () => {
  const flags = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: flags.get.bind(flags), setItem: flags.set.bind(flags), removeItem: flags.delete.bind(flags) })
  localStorage.setItem('worta.desktop.remember', '1')
  vi.mocked(invoke).mockResolvedValueOnce(null)
  expect(await desktopSession.load()).toBeNull()
  expect(desktopSession.enabled()).toBe(false)
  await desktopSession.save('user', 'refresh')
  expect(Array.from(flags)).toEqual([['worta.desktop.remember', '1']])
  vi.mocked(invoke).mockResolvedValueOnce(JSON.stringify({ userId: 'user', token: 'refresh' }))
  expect(await desktopSession.load()).toEqual({ userId: 'user', token: 'refresh' })
  await desktopSession.clear()
  expect(invoke).toHaveBeenLastCalledWith('desktop_session', { action: 'clear' })
  expect(await desktopSession.load()).toBeNull()
})
