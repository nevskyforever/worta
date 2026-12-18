import { afterEach, describe, expect, it, vi } from 'vitest'
import { encryptedSyncV3Api as sync } from './encryptedSyncV3'

const device = '123e4567-e89b-42d3-a456-426614174003'
const field = { field: 'body.account.merge_events', type: 'extra_forbidden', message: 'Extra inputs are not permitted' }
const invalid = (fields: unknown, status = 422, code = 'invalid_request') =>
  new Response(JSON.stringify({ detail: { code, fields } }), { status })
const success = () => new Response(null, { status: 204 })
const mockFetch = () => vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))

afterEach(() => { vi.restoreAllMocks() })

describe('account game merge compatibility', () => {
  it('declares merge support with one PUT on an updated server', async () => {
    const fetch = mockFetch().mockResolvedValueOnce(success())
    await sync.gameReaderCapabilities('token', device)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, options] = fetch.mock.calls[0]!
    expect(String(url)).toMatch(/\/game-reader-capabilities$/)
    expect(options?.method).toBe('PUT')
    expect(JSON.parse(String(options?.body))).toMatchObject({
      device_id: device, project: { codec_id: 12 }, account: { codec_id: 13, savings_events: true, merge_events: true },
    })
  })

  it('omits only the unknown field on a legacy server and checks support again next cycle', async () => {
    const fetch = mockFetch().mockResolvedValueOnce(invalid([field]))
      .mockResolvedValueOnce(success()).mockResolvedValueOnce(success())
    await sync.gameReaderCapabilities('token', device)
    expect(fetch).toHaveBeenCalledTimes(2)
    const [first, retry] = fetch.mock.calls
    expect(retry![0]).toBe(first![0])
    expect(retry![1]?.method).toBe('PUT')
    const current = JSON.parse(String(first![1]?.body))
    expect(current.account.merge_events).toBe(true)
    delete current.account.merge_events
    expect(JSON.parse(String(retry![1]?.body))).toEqual(current)
    await sync.gameReaderCapabilities('token', device)
    expect(fetch.mock.calls[2]![1]?.body).toBe(first![1]?.body)
  })

  it('preserves ambiguous, unrelated and authorization errors without retrying', async () => {
    const fetch = mockFetch()
    for (const response of [
      new Response(null, { status: 422 }), invalid(undefined), invalid(null), invalid([]), invalid([null]),
      invalid([field, field]), invalid([{ ...field, field: 'body.project.merge_events' }]),
      invalid([{ ...field, type: 'bool_type' }]), invalid([field], 401), invalid([field], 422, 'other'),
    ]) {
      fetch.mockClear().mockResolvedValueOnce(response)
      await expect(sync.gameReaderCapabilities('token', device)).rejects.toMatchObject({ status: response.status })
      expect(fetch).toHaveBeenCalledTimes(1)
    }
  })

  it('propagates a failed legacy declaration without further retries', async () => {
    const fetch = mockFetch().mockResolvedValueOnce(invalid([field])).mockResolvedValueOnce(invalid([field]))
    await expect(sync.gameReaderCapabilities('token', device)).rejects.toMatchObject({ code: 'invalid_request' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('never retries the version-20 gate or account push as another version', async () => {
    const fetch = mockFetch().mockResolvedValueOnce(invalid([field])).mockResolvedValueOnce(invalid([field]))
    await expect(sync.gameReaderGate('token', 20)).rejects.toMatchObject({ status: 422 })
    const eventId = '123e4567-e89b-42d3-a456-426614174010'
    await expect(sync.pushAccount('token', device, [{
      event: { event_id: eventId, canonical_user_id: device, scope: 'account', entity_id: `game:${eventId}`,
        entity_type: 'account_game', operation: 'upsert', revision: 3, updated_at: '2026-10-04T00:00:00.000000Z', deleted_at: null },
      object: { crypto_version: 2, aad_version: 2, nonce: new Uint8Array(24), ciphertext: new Uint8Array(32) },
    }], 20)).rejects.toMatchObject({ status: 422 })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(String(fetch.mock.calls[0]![0])).toContain('game-reader-capabilities?web_game_version=20')
    expect(String(fetch.mock.calls[1]![0])).toContain('account/push?native_game_version=20')
  })
})
