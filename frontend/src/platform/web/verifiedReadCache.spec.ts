// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { generateAccountMasterKey } from '@/crypto'
import { cachedTransport, clearReadCache } from './verifiedReadCache'

afterEach(() => vi.unstubAllGlobals())

it('shares a pinned page, protects storage, and refetches on damage, account, cursor, epoch or key change', async () => {
  const rows = new Map<string, Response>()
  const cache = {
    match: async (url: string) => rows.get(url)?.clone(),
    keys: async () => [...rows.keys()],
    put: async (url: string, value: Response) => rows.set(url, value),
    delete: async (url: string) => rows.delete(url),
  }
  vi.stubGlobal('caches', { open: async () => cache, delete: async () => rows.clear() })
  vi.stubGlobal('location', { origin: 'https://example.test' })
  const key = await generateAccountMasterKey()
  const load = vi.fn(async () => 'private-wire')
  const read = (user = 'writer', epoch = 2, cursor = 143, amk = key) =>
    cachedTransport(amk, ['history', user, epoch, cursor, 0, 100], new AbortController().signal, load)
  expect(await Promise.all([read(), read(), read(), read()])).toEqual(Array(4).fill('private-wire'))
  expect(await read()).toBe('private-wire')
  expect(load).toHaveBeenCalledTimes(1)
  const [url, value] = [...rows.entries()][0]!
  expect(url).not.toContain('writer')
  expect(await value.clone().text()).not.toContain('private-wire')
  rows.set(url, new Response('damaged'))
  expect(await read()).toBe('private-wire')
  await read('second')
  await read('writer', 3)
  await read('writer', 2, 144)
  await read('writer', 2, 143, await generateAccountMasterKey())
  expect(load).toHaveBeenCalledTimes(6)
  await clearReadCache()
  expect(rows.size).toBe(0)
})

it('preserves network errors if the browser blocks storage', async () => {
  vi.stubGlobal('caches', { open: async () => { throw new Error('denied') } })
  vi.stubGlobal('location', { origin: 'https://example.test' })
  await expect(cachedTransport(await generateAccountMasterKey(), ['cover', 'writer', 'project', 'blob'],
    new AbortController().signal, async () => { throw new Error('offline') })).rejects.toThrow('offline')
})
