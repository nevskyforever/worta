import { afterEach, describe, expect, it, vi } from 'vitest'
import { encryptedSyncV3Api as sync, type AccountPushItem } from './encryptedSyncV3'

const device = '123e4567-e89b-42d3-a456-426614174003'
const field = { field: 'body.account.merge_events', type: 'extra_forbidden', message: 'Extra inputs are not permitted' }
const reconcileField = { ...field, field: 'body.account.reconcile_events' }
const freezeField = { ...field, field: 'body.account.auto_freeze_events' }
const streakField = { ...field, field: 'body.account.streak_reward_events' }
const activityField = { ...field, field: 'body.account.activity_events' }
const localField = { ...field, field: 'body.account.local_streak_events' }
const invalid = (fields: unknown, status = 422, code = 'invalid_request') =>
  new Response(JSON.stringify({ detail: { code, fields } }), { status })
const success = () => new Response(null, { status: 204 })
const mockFetch = () => vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
const accountItem = (eventId: string): AccountPushItem => ({
  event: { event_id: eventId, canonical_user_id: device, scope: 'account', entity_id: `game:${eventId}`,
    entity_type: 'account_game', operation: 'upsert', revision: 3, updated_at: '2026-10-04T00:00:00.000000Z', deleted_at: null },
  object: { crypto_version: 2, aad_version: 2, nonce: new Uint8Array(24), ciphertext: new Uint8Array(32) },
})

afterEach(() => { vi.restoreAllMocks() })

describe('account game reader compatibility', () => {
  it('declares merge, auto-freeze and streak reward support with one PUT on an updated server', async () => {
    const fetch = mockFetch().mockResolvedValueOnce(success())
    await sync.gameReaderCapabilities('token', device)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, options] = fetch.mock.calls[0]!
    expect(String(url)).toMatch(/\/game-reader-capabilities$/)
    expect(options?.method).toBe('PUT')
    expect(JSON.parse(String(options?.body))).toMatchObject({
      device_id: device, project: { codec_id: 12 },
      account: { codec_id: 13, savings_events: true, merge_events: true, reconcile_events: true, auto_freeze_events: true, streak_reward_events: true, activity_events: true, local_streak_events: true },
    })
  })

  it.each([
    [localField],
    [activityField, localField],
    [streakField, activityField, localField],
    [freezeField, streakField, activityField, localField],
    [reconcileField, freezeField, streakField, activityField, localField],
    [streakField, freezeField, reconcileField, activityField, localField],
    [field, reconcileField, freezeField, streakField, activityField, localField],
    [streakField, freezeField, reconcileField, field, activityField, localField],
  ])('omits only the unsupported reader fields and probes again next cycle %#', async (...fields) => {
    const fetch = mockFetch().mockResolvedValueOnce(invalid(fields))
      .mockResolvedValueOnce(success()).mockResolvedValueOnce(success())
    await sync.gameReaderCapabilities('token', device)
    expect(fetch).toHaveBeenCalledTimes(2)
    const [first, retry] = fetch.mock.calls
    expect(retry![0]).toBe(first![0])
    expect(retry![1]?.method).toBe('PUT')
    const current = JSON.parse(String(first![1]?.body))
    expect(current.account).toMatchObject({ merge_events: true, reconcile_events: true, auto_freeze_events: true, streak_reward_events: true, activity_events: true, local_streak_events: true })
    for (const { field } of fields) delete current.account[field.slice('body.account.'.length)]
    expect(JSON.parse(String(retry![1]?.body))).toEqual(current)
    await sync.gameReaderCapabilities('token', device)
    expect(fetch.mock.calls[2]![1]?.body).toBe(first![1]?.body)
  })

  it('preserves ambiguous, unrelated and authorization errors without retrying', async () => {
    const fetch = mockFetch()
    for (const response of [
      new Response(null, { status: 422 }), invalid(undefined), invalid(null), invalid([]), invalid([null]),
      invalid([activityField]), invalid([localField, localField]), invalid([localField, streakField]),
      invalid([field]), invalid([reconcileField]), invalid([freezeField]), invalid([streakField, reconcileField]), invalid([field, freezeField]), invalid([freezeField, freezeField]),
      invalid([freezeField, reconcileField, reconcileField]), invalid([field, field, reconcileField, freezeField]),
      invalid([freezeField, { ...field, field: 'body.project.merge_events' }]),
      invalid([{ ...freezeField, type: 'bool_type' }]), invalid([freezeField, { ...reconcileField, type: 'bool_type' }]),
      invalid([freezeField], 401), invalid([freezeField], 422, 'other'),
    ]) {
      fetch.mockClear().mockResolvedValueOnce(response)
      await expect(sync.gameReaderCapabilities('token', device)).rejects.toMatchObject({ status: response.status })
      expect(fetch).toHaveBeenCalledTimes(1)
    }
  })

  it('propagates a failed legacy declaration without further retries', async () => {
    const fetch = mockFetch().mockResolvedValueOnce(invalid([localField])).mockResolvedValueOnce(invalid([reconcileField]))
    await expect(sync.gameReaderCapabilities('token', device)).rejects.toMatchObject({ code: 'invalid_request' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each([20, 21, 22, 23, 24] as const)('never retries the version-%i gate or account push as another version', async version => {
    const fetch = mockFetch().mockResolvedValueOnce(invalid([freezeField])).mockResolvedValueOnce(invalid([freezeField]))
    await expect(sync.gameReaderGate('token', version)).rejects.toMatchObject({ status: 422 })
    const eventId = '123e4567-e89b-42d3-a456-426614174010'
    await expect(sync.pushAccount('token', device, [accountItem(eventId)], version)).rejects.toMatchObject({ status: 422 })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(String(fetch.mock.calls[0]![0])).toContain(`game-reader-capabilities?web_game_version=${version}`)
    expect(String(fetch.mock.calls[1]![0])).toContain(`account/push?native_game_version=${version}`)
  })

  it('requires an explicit matching v25 gate even if an old server reports ready', async () => {
    const fetch = mockFetch()
    const ready = { ready: true, missing_devices: 0 }
    fetch.mockResolvedValueOnce(invalid([localField]))
    await expect(sync.gameReaderGate('token', 25)).rejects.toMatchObject({ status: 422 })
    for (const data of [ready, { ...ready, web_game_version: 24 }, { ...ready, web_game_version: 25, missing_devices: 1 }]) {
      fetch.mockResolvedValueOnce(Response.json(data))
      await expect(sync.gameReaderGate('token', 25)).rejects.toThrow('invalid_encrypted_sync_v3')
    }
    for (const data of [ready, { ready: false, missing_devices: 1 }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...data, web_game_version: 25 }))
      await expect(sync.gameReaderGate('token', 25)).resolves.toEqual(data)
    }
    expect(fetch).toHaveBeenCalledTimes(6)
    expect(fetch.mock.calls.every(([url]) => String(url).endsWith('/game-reader-capabilities?web_game_version=25'))).toBe(true)
  })

  it('sends both reader proofs on a confirmed v25 account request and never downgrades a rejected push', async () => {
    const fetch = mockFetch().mockResolvedValueOnce(Response.json({ ready: true, missing_devices: 0, web_game_version: 25 }))
      .mockResolvedValueOnce(invalid([localField]))
    await sync.gameReaderGate('token', 25)
    const item = accountItem('123e4567-e89b-42d3-a456-426614174010')
    await expect(sync.pushAccount('token', device, [item], 25)).rejects.toMatchObject({ status: 422 })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(String(fetch.mock.calls[1]![0])).toContain('account/push?native_game_version=25')
    const headers = new Headers(fetch.mock.calls[1]![1]?.headers)
    expect(headers.get('X-Worta-Game-Reader')).toBe('24')
    expect(headers.get('X-Worta-Local-Streak-Reader')).toBe('1')
  })

  it('only sends one native account game event in a v25 push', async () => {
    const fetch = mockFetch()
    const item = accountItem('123e4567-e89b-42d3-a456-426614174010')
    const other = accountItem('123e4567-e89b-42d3-a456-426614174011')
    await expect(sync.pushAccount('token', device, [item, other], 25)).rejects.toThrow('invalid_encrypted_sync_v3')
    item.event.entity_type = 'folder'
    item.event.entity_id = 'folder'
    await expect(sync.pushAccount('token', device, [item], 25)).rejects.toThrow('invalid_encrypted_sync_v3')
    expect(fetch).not.toHaveBeenCalled()
  })
})
