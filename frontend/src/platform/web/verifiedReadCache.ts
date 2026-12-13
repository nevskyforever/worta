import { encodeBase64Url } from '@/api/base64url'
import type { AccountMasterKey } from '@/crypto'

// A disposable copy of encrypted transport bytes. Never persist a decoded
// project, credentials or an authorization decision. The caller pins the
// server snapshot before reading and rechecks it after authenticated replay.
const name = 'worta-web-transport-v1'
const pending = new Map<string, Promise<string>>()
const encoder = new TextEncoder()
let generation = 0

export async function clearReadCache() {
  generation++
  pending.clear()
  try { await globalThis.caches?.delete(name) } catch { /* storage disabled */ }
}

export async function cachedTransport(amk: AccountMasterKey, scope: (string | number)[],
  signal: AbortSignal, load: () => Promise<string>): Promise<string> {
  const started = generation
  let cache: Cache, url: string, key: CryptoKey
  try {
    if (!globalThis.caches) return load()
    const info = encoder.encode(JSON.stringify([name, ...scope]))
    const input = Uint8Array.from(amk)
    const material = await crypto.subtle.importKey('raw', input, 'HKDF', false, ['deriveBits'])
      .finally(() => input.fill(0))
    // Separate the opaque cache locator from the AES key. Both change on
    // account/key rotation, including for concurrent requests in this tab.
    const bits = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(name), info,
    }, material, 512))
    try {
      key = await crypto.subtle.importKey('raw', bits.subarray(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt'])
      url = new URL('/.worta-cache/' + encodeBase64Url(bits.subarray(32)), location.origin).href
    } finally { bits.fill(0) }
    cache = await caches.open(name)
  } catch { return load() }
  signal.throwIfAborted()
  const prior = pending.get(url)
  if (prior) {
    try { return await prior } catch { signal.throwIfAborted() }
  }
  async function read() {
    try {
      const match = await cache.match(url)
      if (match) {
        const bytes = new Uint8Array(await match.arrayBuffer())
        const clear = await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes.subarray(0, 12)}, key, bytes.subarray(12))
        return new TextDecoder().decode(clear)
      }
    } catch { /* missing, evicted or unauthentic entries are fetched again */ }
    signal.throwIfAborted()
    const value = await load()
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const sealed = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, encoder.encode(value))
      const keys = await cache.keys()
      if (started === generation && !signal.aborted) {
        for (const old of keys.slice(0, Math.max(0, keys.length - 63))) await cache.delete(old)
        await cache.put(url, new Response(new Blob([iv, sealed], { type: 'application/octet-stream' })))
      }
    } catch { /* quota and private browsing must not block verified reads */ }
    return value
  }
  const task = read()
  pending.set(url, task)
  try { return await task } finally { if (pending.get(url) === task) pending.delete(url) }
}
