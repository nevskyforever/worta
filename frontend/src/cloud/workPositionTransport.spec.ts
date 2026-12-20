// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { decodeBase64Url, encodeBase64Url } from '@/api/base64url'
import { ApiResponseTooLargeError } from '@/api/client'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { generateAccountMasterKey, type AccountMasterKey } from '@/crypto'
import { encryptAccountObject, type AccountObjectEnvelope } from '@/crypto/accountObjectCrypto'
import { exchangePosition, type WorkPosition } from './workPositionTransport'

const user = '123e4567-e89b-42d3-a456-426614174001'
const event = '123e4567-e89b-42d3-a456-426614174002'
const other = '123e4567-e89b-42d3-a456-426614174003'
const token = 'session-token-for-test'
const cursor = { kind: 'document', selection: 34152 } as const
const map = {
  kind: 'map', combined: true, savedAt: 1797704100123,
  viewport: { x: -135.6, y: 987.125, scale: 1.25, nodeId: 'узел-🌍', branchId: 'ветвь-№6' },
} as const
const request = vi.fn<typeof fetch>()
let key: AccountMasterKey

function context(masterKey = key, canonicalUserId = user, signal = new AbortController().signal): Parameters<typeof exchangePosition>[0] {
  return {
    signal, scope: { canonicalUserId },
    lease: { use: operation => operation(masterKey) },
    request: send => send(token),
    check: () => signal.throwIfAborted(),
  }
}

beforeEach(async () => {
  key = await generateAccountMasterKey()
  vi.stubGlobal('fetch', request.mockReset())
})

afterEach(() => {
  key.fill(0)
  vi.unstubAllGlobals()
})

async function save(position: WorkPosition) {
  request.mockImplementationOnce(async (_, init) => new Response(init?.body))
  await expect(exchangePosition(context(), event, position)).resolves.toEqual(position)
  return JSON.parse(String(request.mock.calls.at(-1)![1]!.body)) as {
    nonce: string; ciphertext: string; crypto_version: number; aad_version: number
  }
}

it.each([cursor, map])('round-trips an opaque fixed-size $kind position over authenticated v3 PUT and GET', async position => {
  const wire = await save(position)
  expect(wire).toEqual({
    crypto_version: 2, aad_version: 2, nonce: expect.any(String), ciphertext: expect.any(String),
  })
  expect(decodeBase64Url(wire.nonce)).toHaveLength(24)
  expect(decodeBase64Url(wire.ciphertext)).toHaveLength(2064)
  const serialized = JSON.stringify(wire)
  for (const secret of [token, user, map.viewport.nodeId, map.viewport.branchId, encodeBase64Url(key)]) {
    expect(serialized).not.toContain(secret)
  }
  request.mockResolvedValueOnce(Response.json(wire))
  await expect(exchangePosition(context(), event)).resolves.toEqual(position)
  expect(request).toHaveBeenCalledTimes(2)
  for (const [index, [url, init]] of request.mock.calls.entries()) {
    expect(String(url)).toBe((import.meta.env.VITE_API_BASE_URL ?? '').trim().replace(/\/+$/, '')
      + '/api/v3/sync/encrypted/work-positions/' + event)
    expect(init?.method ?? 'GET').toBe(index ? 'GET' : 'PUT')
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + token)
    expect(init).toMatchObject({ cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })
    if (index) expect(init?.body).toBeUndefined()
  }
})

it('binds the position to the account, key and event, and rejects modified nonce or ciphertext', async () => {
  const wire = await save(map)
  const otherKey = await generateAccountMasterKey()
  try {
    for (const [op, id] of [[context(key, other), event], [context(otherKey), event], [context(), other]] as const) {
      request.mockResolvedValueOnce(Response.json(wire))
      await expect(exchangePosition(op, id)).rejects.toMatchObject({ code: 'decrypt_failed' })
    }
    for (const field of ['nonce', 'ciphertext'] as const) {
      const bytes = decodeBase64Url(wire[field])
      bytes[0] = bytes[0]! ^ 1
      request.mockResolvedValueOnce(Response.json({ ...wire, [field]: encodeBase64Url(bytes) }))
      await expect(exchangePosition(context(), event)).rejects.toMatchObject({ code: 'decrypt_failed' })
    }
  } finally { otherKey.fill(0) }
})

it('allows a missing position on read but a write must return the same authenticated value', async () => {
  request.mockResolvedValueOnce(Response.json(null)).mockResolvedValueOnce(Response.json(null))
  await expect(exchangePosition(context(), event)).resolves.toBeNull()
  await expect(exchangePosition(context(), event, cursor)).rejects.toThrow()
  const prior = await save(cursor)
  // An immutable event can return the original ciphertext on a retry.
  request.mockResolvedValueOnce(Response.json(prior)).mockResolvedValueOnce(Response.json(prior))
  await expect(exchangePosition(context(), event, cursor)).resolves.toEqual(cursor)
  await expect(exchangePosition(context(), event, { ...cursor, selection: 4 })).rejects.toThrow('invalid_work_position')
})

it('rejects invalid event UUIDs and malformed positions without making requests', async () => {
  for (const id of ['', event.toUpperCase(), '../' + event, event + '?extra', '00000000-0000-0000-0000-000000000000']) {
    await expect(encryptedSyncV3Api.workPosition(token, id, context().signal)).rejects.toThrow('invalid_encrypted_sync_v3')
  }
  for (const value of [
    { ...cursor, selection: 0 }, { ...cursor, selection: 1.25 }, { ...cursor, selection: 2 ** 31 },
    { ...cursor, fragment: 'unwanted' }, { ...map, savedAt: -1 }, { ...map, combined: 1 },
    { ...map, viewport: { ...map.viewport, x: Infinity } }, { ...map, viewport: { ...map.viewport, scale: 0 } },
    { ...map, viewport: { ...map.viewport, nodeId: 'я'.repeat(257) } },
  ]) {
    await expect(exchangePosition(context(), event, value as WorkPosition)).rejects.toThrow('invalid_work_position')
  }
  expect(request).not.toHaveBeenCalled()
})

it('blocks outbound metadata, versions and lengths before sending a request', async () => {
  const envelope: AccountObjectEnvelope = {
    crypto_version: 2, aad_version: 2, nonce: new Uint8Array(24), ciphertext: new Uint8Array(2064),
  }
  for (const change of [
    { plaintext: map.viewport.nodeId }, { crypto_version: 1 }, { aad_version: 1 },
    { nonce: new Uint8Array(23) }, { ciphertext: new Uint8Array(2065) },
    { nonce: 'X'.repeat(24) }, { ciphertext: 'X'.repeat(2064) },
  ]) {
    const invalid = { ...envelope, ...change } as AccountObjectEnvelope
    await expect(encryptedSyncV3Api.workPosition(token, event, context().signal, invalid))
      .rejects.toThrow('invalid_encrypted_sync_v3')
  }
  expect(request).not.toHaveBeenCalled()
})

it('refuses incorrect versions, fields, lengths and noncanonical base64url at the API boundary', async () => {
  const wire = await save(cursor)
  for (const change of [
    { crypto_version: 1 }, { aad_version: 1 }, { selection: 1 }, { nonce: wire.nonce + '=' },
    { nonce: wire.nonce.slice(4) }, { ciphertext: wire.ciphertext.slice(4) }, { ciphertext: 0 },
  ]) {
    request.mockResolvedValueOnce(Response.json({ ...wire, ...change }))
    await expect(encryptedSyncV3Api.workPosition(token, event, context().signal)).rejects.toThrow()
  }
  request.mockResolvedValueOnce(new Response(' '.repeat(4096) + 'null'))
  await expect(encryptedSyncV3Api.workPosition(token, event, context().signal)).rejects.toBeInstanceOf(ApiResponseTooLargeError)
})

it('validates canonical JSON, shape and padding even in authenticated frames', async () => {
  const valid = '{"kind":"document","selection":1}'
  for (const raw of [valid + '\0x', '{ "kind":"document","selection":1}', '{"kind":"document","selection":0}']) {
    const frame = new Uint8Array(2048)
    new TextEncoder().encodeInto(raw, frame)
    const sealed = await encryptAccountObject(key, {
      userId: user, scope: 'account', entityType: 'work_position', entityId: 'v1/' + event,
    }, frame)
    request.mockResolvedValueOnce(Response.json({
      ...sealed, nonce: encodeBase64Url(sealed.nonce), ciphertext: encodeBase64Url(sealed.ciphertext),
    }))
    await expect(exchangePosition(context(), event)).rejects.toThrow('invalid_work_position')
  }
})

it('propagates authentication failures and discards results when the session closes', async () => {
  request.mockResolvedValueOnce(Response.json({ detail: { code: 'expired' } }, { status: 401 }))
  await expect(exchangePosition(context(), event)).rejects.toMatchObject({ status: 401, code: 'expired' })
  const controller = new AbortController()
  const op = context(key, user, controller.signal)
  request.mockImplementationOnce(async (_, init) => {
    controller.abort()
    expect(init?.signal?.aborted).toBe(true)
    return Response.json(null)
  })
  await expect(exchangePosition(op, event)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(exchangePosition(op, event, cursor)).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).toHaveBeenCalledTimes(2)
})
