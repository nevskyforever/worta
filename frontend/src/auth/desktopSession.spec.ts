// @vitest-environment node
import { generateAccountMasterKey, wrapAmkWithPassphrase, unwrapAmkWithPassphrase } from '@/crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import type { KeyEncryptionKey } from '@/crypto/types'
import { desktopSession, desktopTrust, forgetDesktopKey } from './desktopSession'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(invoke).mockReset() })

it('restores from the native profile after an update with an empty WebView', async () => {
  vi.stubGlobal('localStorage', undefined)
  vi.mocked(invoke).mockResolvedValueOnce(JSON.stringify({ userId: 'user', token: 'refresh' }))
  expect(await desktopSession.load()).toEqual({ userId: 'user', token: 'refresh' })
  expect(desktopSession.enabled()).toBe(true)
  await desktopSession.save('user','rotated')
  await desktopSession.clear()
  expect(invoke).toHaveBeenLastCalledWith('desktop_session', { action: 'clear' })
  expect(await desktopSession.load()).toBeNull()
})

it('binds trusted unlock to the current password record and invalidates saves on lock', async () => {
  await desktopSession.save('user','refresh')
  const context = 'a'.repeat(64)
  const key = new Uint8Array(32).fill(3) as KeyEncryptionKey
  const writer = desktopTrust('save')(context)
  await writer.save!(key)
  const data = (vi.mocked(invoke).mock.calls.at(-1)![1] as {data:string}).data
  expect(data.startsWith(context)).toBe(true)
  vi.mocked(invoke).mockResolvedValueOnce(data.slice(64))
  expect(await desktopTrust('restore')(context).load!()).toEqual(key)
  await forgetDesktopKey()
  expect(invoke).toHaveBeenLastCalledWith('desktop_session',{action:'forget_key'})
  await expect(writer.save!(key)).rejects.toThrow('device_locked')
  expect(desktopSession.enabled()).toBe(true)
  await desktopSession.clear()
  await expect(desktopTrust('restore')(context).load!()).rejects.toThrow('device_locked')
})

it('reopens the same encrypted account after a restart without saving either password', async () => {
  const master = await generateAccountMasterKey()
  const record = await wrapAmkWithPassphrase(master, 'sample passphrase')
  const context = 'a'.repeat(64)
  await desktopSession.save('user','refresh')
  await unwrapAmkWithPassphrase('sample passphrase', record, desktopTrust('save')(context))
  const data = (vi.mocked(invoke).mock.calls.at(-1)![1] as {data:string}).data
  expect(data).not.toContain('sample passphrase')
  vi.mocked(invoke).mockResolvedValueOnce(data.slice(64))
  expect(await unwrapAmkWithPassphrase('', record, desktopTrust('restore')(context))).toEqual(master)
  await desktopSession.clear()
})
