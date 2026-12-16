// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { readSyncState, recoveryAtAnchor } from './syncState'
import { replayAnchor } from './replayRecords'
import { ApiResponseTooLargeError } from '@/api/client'

const registry = { current_cursor: 0, projects: [] }
const mode = { supported_transport_version: 2, writer_transport_version: 3, cutover_epoch: 2 }
const send = <T>(load: (token: string) => Promise<T>) => load('fixture')
const read = (signal = new AbortController().signal) => readSyncState(send, signal, true)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const combined = '/api/v1/cloud/projects/bootstrap?sync_state=1'

afterEach(() => vi.restoreAllMocks())

it('negotiates the combined response for this read only', async () => {
  const advertised = json({ registry, mode })
  advertised.headers.set('X-Worta-Recovery-State', '1')
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(advertised).mockResolvedValueOnce(json({ registry, mode }))
  await expect(read()).resolves.toEqual({ registry, mode, combined: true })
  await expect(read()).resolves.toEqual({ registry, mode })
})

const state = { registry, mode }
const tail = { delivery_version: 1, writer_transport_version: 3, current_cursor: 0, cutover_epoch: 2,
  has_more: false, items: [], next_cursor: 0 }
const anchoredRead = () => recoveryAtAnchor('fixture', replayAnchor(registry, mode), 0, 1, new AbortController().signal)

it('checks the empty tail and the registry under the same authorization', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ state, page: tail }))
  expect(JSON.parse(await anchoredRead())).toMatchObject({ items: [], has_more: false, next_cursor: 0 })
  expect(fetch).toHaveBeenCalledOnce()
  const headers = new Headers(fetch.mock.calls[0]![1]?.headers)
  expect(headers.get('X-Worta-Recovery-State')).toBe('1')
  expect(headers.get('Authorization')).toBe('Bearer fixture')
})

it('rejects changed state, invalid tails and downgrades without retrying', async () => {
  const another = { project_id: 'p', state: 'active', bootstrap_id: crypto.randomUUID(),
    origin_device_id: crypto.randomUUID(), initial_event_count: 0, initial_max_server_sequence: 0 }
  const fetch = vi.spyOn(globalThis, 'fetch')
  for (const body of [tail, { state }, { state, page: tail, extra: true }, { state: { ...state, extra: true }, page: tail },
    { state: { registry: { ...registry, projects: [another] }, mode }, page: tail },
    { state: { registry: { ...registry, current_cursor: 1 }, mode }, page: tail },
    { state: { registry, mode: { ...mode, cutover_epoch: 3 } }, page: tail },
    { state, page: { ...tail, has_more: true } }, { state, page: { ...tail, next_cursor: 1 } }]) {
    fetch.mockResolvedValueOnce(json(body))
    await expect(anchoredRead()).rejects.toThrow()
    expect(fetch).toHaveBeenCalledOnce()
    fetch.mockClear()
  }
  fetch.mockResolvedValueOnce(json({ state: ' '.repeat(2 * 1024 * 1024), page: tail }))
  await expect(anchoredRead()).rejects.toBeInstanceOf(ApiResponseTooLargeError)
})

it('uses one fresh authorized GET per recovery boundary, including after a cutover', async () => {
  const changed = { registry: { ...registry, current_cursor: 1 }, mode: { ...mode, cutover_epoch: 3 } }
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({ registry, mode }))
    .mockResolvedValueOnce(json(changed))
  await expect(read()).resolves.toEqual({ registry, mode })
  await expect(read()).resolves.toEqual(changed)
  expect(fetch).toHaveBeenCalledTimes(2)
  for (const [url, options] of fetch.mock.calls) {
    expect(url).toBe(combined)
    expect(options?.method ?? 'GET').toBe('GET')
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture')
    expect(options?.cache).toBe('no-store')
    expect(options?.body).toBeUndefined()
  }
})

it('fetches capabilities separately only when the server returned a valid legacy registry', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(registry)).mockResolvedValueOnce(json(mode))
  await expect(read()).resolves.toEqual({ registry, mode })
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([combined, '/api/v2/sync/encrypted/capabilities'])
})

it('rejects invalid envelopes, registries and capabilities without downgrade', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  for (const body of [null, { mode }, { registry }, { registry, mode, extra: true }, { ...registry, mode },
    { registry, mode: { ...mode, cutover_epoch: -1 } }, { registry, mode: { ...mode, writer_transport_version: 4 } },
    { registry: { ...registry, projects: [{}] }, mode }, { ...registry, current_cursor: -1 }]) {
    fetch.mockResolvedValueOnce(json(body))
    await expect(read()).rejects.toThrow()
    expect(fetch).toHaveBeenCalledOnce()
    fetch.mockClear()
  }
})

it.each([401, 403, 409, 429, 500])('propagates HTTP %i without falling back', async status => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({}, status))
  await expect(read()).rejects.toMatchObject({ status })
  expect(fetch).toHaveBeenCalledOnce()
})

it('keeps the existing registry byte bound', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(' '.repeat(2 * 1024 * 1024)))
  await expect(read()).rejects.toBeInstanceOf(ApiResponseTooLargeError)
  expect(fetch).toHaveBeenCalledOnce()
})

it('stops before the fallback on cancellation', async () => {
  const controller = new AbortController()
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
    controller.abort()
    return json(registry)
  })
  await expect(read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).toHaveBeenCalledOnce()
})
