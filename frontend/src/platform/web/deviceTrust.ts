import type { KeyEncryptionKey } from '@/crypto/types'

// Only the device-bound wrapping key and a sealed KEK. No account password,
// session token, master key, manuscript or offline workspace is stored here.
interface DeviceRecord {
  key: CryptoKey
  iv: Uint8Array<ArrayBuffer>
  sealed: ArrayBuffer
  expires: number
}

function record(write?: DeviceRecord | null): Promise<DeviceRecord | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('worta-device-trust', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('device')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('device', write === undefined ? 'readonly' : 'readwrite')
      const store = tx.objectStore('device')
      const read = write === undefined ? store.get('current') : undefined
      if (write === null) store.delete('current')
      else if (write) store.put(write, 'current')
      tx.oncomplete = () => resolve(read?.result)
      tx.onabort = () => reject(tx.error)
      db.close()
    }
  })
}

const aad = (context: string, expires: number) => new TextEncoder().encode(JSON.stringify(['worta-device-v1', context, expires]))
let generation = 0

export async function forgetDevice() {
  generation++
  if (typeof indexedDB !== 'undefined') await record(null)
}

export function deviceTrust(restore: boolean) {
  const epoch = generation
  return (context: string) => restore ? {
    async load() {
      const saved = await record()
      if (!saved || saved.expires <= Date.now() || epoch !== generation) throw new Error('device_locked')
      const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv,
        additionalData: aad(context, saved.expires) }, saved.key, saved.sealed)
      return new Uint8Array(bytes) as KeyEncryptionKey
    },
  } : {
    async save(kek: KeyEncryptionKey) {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const expires = Date.now() + 30 * 86400000
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(context, expires) }, key, new Uint8Array(kek))
      if (epoch !== generation) throw new Error('device_locked')
      await record({ key, iv, sealed, expires })
      if (epoch !== generation) await forgetDevice()
    },
  }
}
