import { invoke } from '@tauri-apps/api/core'
import { decodeBase64Url, encodeBase64Url } from '@/api/base64url'
import type { KeyEncryptionKey } from '@/crypto/types'

// The native profile survives WebView resets and application replacement.
let remembered = false
let generation = 0
// Tauri dispatches on worker threads. Keep logout and lock ordered after
// earlier refresh/key writes, including when a previous operation failed.
let tail: Promise<void> = Promise.resolve()
function access(action: string, data?: string) {
  const operation = tail.then(() => invoke<string | null>('desktop_session',
    data === undefined ? { action } : { action, data }))
  tail = operation.then(() => undefined, () => undefined)
  return operation
}

export const desktopSession = {
  enabled: () => remembered,
  async load(): Promise<{ userId: string; token: string } | null> {
    const epoch = generation
    const raw = await access('load')
    if (epoch !== generation) return null
    remembered = !!raw
    return raw ? JSON.parse(raw) : null
  },
  async save(userId: string, token: string) {
    const epoch = generation
    await access('save', JSON.stringify({ userId, token }))
    if (epoch === generation) remembered = true
  },
  async clear() {
    generation++
    remembered = false
    await access('clear')
  },
}

export async function forgetDesktopKey() {
  generation++
  if (remembered) await access('forget_key')
}

export function desktopTrust(mode: 'save' | 'restore') {
  const epoch = generation
  function check() {
    if (!remembered || epoch !== generation) throw new Error('device_locked')
  }
  return (context: string) => mode === 'restore' ? {
    async load() {
      check()
      const raw = await access('load_key', context)
      check()
      if (!raw) throw new Error('device_locked')
      return decodeBase64Url(raw, { expectedLength: 32 }) as KeyEncryptionKey
    },
  } : {
    async save(key: KeyEncryptionKey) {
      check()
      await access('save_key', context + encodeBase64Url(key))
      check()
    },
  }
}
