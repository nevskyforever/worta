import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { ApiResponseTooLargeError } from './client'
import { MAX_ENCRYPTED_SYNC_WIRE_BODY_BYTES } from './encryptedSync'
import { encodeV3DocumentPush, encodeV3MapPush, encodeV3MetadataPush, encodeV3ProgressPush, encryptedSyncV3Api, parseV3Pull } from './encryptedSyncV3'

const DEVICE = '123e4567-e89b-42d3-a456-426614174003'
const EVENT = '123e4567-e89b-42d3-a456-426614174010'
const NOW = '2026-09-21T00:00:00.000000Z'
const object = { crypto_version: 1 as const, aad_version: 1 as const,
  nonce: new Uint8Array(24), ciphertext: new Uint8Array(32) }
const descriptor = { event_id: EVENT, device_id: DEVICE, server_sequence: 1, project_id: 'project', entity_id: 'project',
  entity_type: 'project_metadata' as const, operation: 'upsert' as const, revision: 1, updated_at: NOW, deleted_at: null }

describe('retained recovery pages', () => {
  const user = '123e4567-e89b-42d3-a456-426614174001'
  const item = { event: { ...descriptor, server_sequence: 4, project_id: 'повесть 📘', entity_id: 'повесть 📘' },
    object: { crypto_version: 1, aad_version: 1, nonce: 'A'.repeat(32), ciphertext: 'A'.repeat(43) } }
  const next = { ...item, event: { ...item.event, event_id: DEVICE, server_sequence: 5, revision: 2 } }
  const retained = { canonicalUserId: user, wires: [JSON.stringify(item), JSON.stringify(next)] }
  const page = { delivery_version: 1, current_cursor: 5, cutover_epoch: 2, writer_transport_version: 3,
    next_cursor: 4, has_more: true }
  const read = (source = retained, signal?: AbortSignal) => encryptedSyncV3Api.recoveryRaw('token', 3, 2, 5, 2, signal, source)
  const challenge = (init?: RequestInit) => new Headers(init?.headers).get('X-Worta-Recovery-Challenge')
  // Compute the server response independently of the browser codec.
  const compact = (nonce: string | null, items: unknown[] = [item], metadata = page) => {
    const body = JSON.stringify({ challenge: nonce, canonical_user_id: user, since: 3, limit: 2, ...metadata, items },
      (_, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
    return { ...metadata, items_sha256: createHash('sha256').update(body, 'utf8').digest('hex') }
  }
  it('refreshes the challenge on 429, verifies a short page and rejects replay of its response', async () => {
    vi.useFakeTimers()
    const challenges: (string | null)[] = []
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      challenges.push(challenge(init))
      if (challenges.length === 1) return new Response('{}', { status: 429 })
      return new Response(JSON.stringify(compact(challenges[1]!)))
    })
    try {
      const result = read()
      await vi.advanceTimersByTimeAsync(1000)
      expect(JSON.parse(await result)).toEqual({ protocol_version: 3, encrypted_sync_version: 3,
        items: [item], next_cursor: 4, has_more: true })
      await expect(read()).rejects.toThrow('invalid_encrypted_sync_v3')
      expect(new Set(challenges).size).toBe(3)
      for (const value of challenges) expect(value).toMatch(/^[a-f0-9]{32}$/)
      expect(fetch.mock.calls[0]![0]).toBe(fetch.mock.calls[1]![0])
    } finally { fetch.mockRestore(); vi.useRealTimers() }
  })
  it('supports full responses, sends no challenge without retained wires and rejects unsolicited digests', async () => {
    const full = { ...page, items: [item] }
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(full)))
      .mockResolvedValueOnce(new Response(JSON.stringify(full)))
      .mockResolvedValueOnce(new Response(JSON.stringify(compact('0'.repeat(32)))))
    try {
      await expect(read({ ...retained, wires: [] })).rejects.toThrow('invalid_encrypted_sync_v3')
      expect(fetch).not.toHaveBeenCalled()
      const legacy = () => encryptedSyncV3Api.recoveryRaw('token', 3, 2, 5, 2)
      const wire = await legacy()
      expect(challenge(fetch.mock.calls[0]![1])).toBeNull()
      expect(await read()).toBe(wire)
      expect(challenge(fetch.mock.calls[1]![1])).toMatch(/^[a-f0-9]{32}$/)
      await expect(legacy()).rejects.toThrow('invalid_encrypted_sync_v3')
    } finally { fetch.mockRestore() }
  })
  it('uses the ordinary GET for an external API that may lack CORS support for the header', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://other.example')
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...page, items: [item] })))
    try {
      expect(JSON.parse(await read()).items).toEqual([item])
      expect(challenge(fetch.mock.calls[0]![1])).toBeNull()
    } finally { fetch.mockRestore(); vi.unstubAllEnvs() }
  })
  it('binds the complete ordered ciphertext page to the account and bounds its reconstructed size', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) =>
      new Response(JSON.stringify(compact(challenge(init), [item, next], { ...page, next_cursor: 5, has_more: false }))))
    try {
      expect(JSON.parse(await read()).items).toEqual([item, next])
      await expect(read({ ...retained, canonicalUserId: EVENT })).rejects.toThrow('invalid_encrypted_sync_v3')
      const changed = { ...item, object: { ...item.object, ciphertext: 'B' + 'A'.repeat(42) } }
      await expect(read({ ...retained, wires: [JSON.stringify(changed), JSON.stringify(next)] })).rejects.toThrow('invalid_encrypted_sync_v3')
      await expect(read({ ...retained, wires: [...retained.wires].reverse() })).rejects.toThrow('invalid_encrypted_sync_v3')
      await expect(read({ ...retained, wires: [' '.repeat(MAX_ENCRYPTED_SYNC_WIRE_BODY_BYTES), '{}'] }))
        .rejects.toBeInstanceOf(ApiResponseTooLargeError)
    } finally { fetch.mockRestore() }
  })
  it('requires an exact response and enforces the V3 wire rules even for a matching digest', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    try {
      for (const extra of [{ items: [item] }, { extra: true }, { items_sha256: 'A'.repeat(64) },
        { next_cursor: 3 }, { next_cursor: 4.5 }, { next_cursor: 6 }, { has_more: 1 }, { has_more: false }, { cutover_epoch: 3 }]) {
        fetch.mockImplementationOnce(async (_, init) => new Response(JSON.stringify({ ...compact(challenge(init)), ...extra })))
        await expect(read()).rejects.toThrow('invalid_encrypted_sync_v3')
      }
      const invalid = { ...item, object: { ...item.object, unexpected: true } }
      fetch.mockImplementationOnce(async (_, init) => new Response(JSON.stringify(compact(challenge(init), [invalid]))))
      await expect(read({ ...retained, wires: [JSON.stringify(invalid), JSON.stringify(next)] })).rejects.toThrow('invalid_encrypted_sync_v3')
    } finally { fetch.mockRestore() }
  })
  it('honors cancellation while hashing a matching response', async () => {
    const controller = new AbortController()
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) =>
      new Response(JSON.stringify(compact(challenge(init)))))
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    const hashing = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      const result = await digest(...args)
      controller.abort()
      return result
    })
    try { await expect(read(retained, controller.signal)).rejects.toMatchObject({ name: 'AbortError' }) }
    finally { hashing.mockRestore(); fetch.mockRestore() }
  })
})

describe('mode-3 metadata transport boundary', () => {
  it('resends the exact sealed Progress body and verifies the receipt identity', async () => {
    const raw = encodeV3ProgressPush(DEVICE, [{ event: { event_id: EVENT, project_id: 'project',
      entity_id: 'project', entity_type: 'progress', operation: 'event', revision: 2, updated_at: NOW, deleted_at: null }, object }])
    const reply = { protocol_version: 3, encrypted_sync_version: 3, current_cursor: 2,
      results: [{ event_id: EVENT, server_sequence: 2, duplicate: true }] }
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(reply)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...reply, results: [{ ...reply.results[0], event_id: DEVICE }] })))
    try {
      const signal = new AbortController().signal
      await expect(encryptedSyncV3Api.pushSealedProgress('token', EVENT, raw, signal)).resolves.toEqual(reply)
      expect(fetch.mock.calls[0]?.[1]?.body).toBe(raw)
      await expect(encryptedSyncV3Api.pushSealedProgress('token', EVENT, raw, signal)).rejects.toThrow('invalid_encrypted_sync_v3')
    } finally { fetch.mockRestore() }
  })
  it('retries a recovery rate refusal with the same pinned snapshot and remains cancellable', async () => {
    vi.useFakeTimers()
    const page = { delivery_version: 1, current_cursor: 0, cutover_epoch: 2, writer_transport_version: 3,
      items: [], next_cursor: 0, has_more: false }
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: { code: 'recovery_rate_limited' } }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(page)))
    try {
      const reading = encryptedSyncV3Api.recoveryRaw('token', 0, 100, 0, 2)
      await vi.advanceTimersByTimeAsync(1000)
      expect(JSON.parse(await reading).items).toEqual([])
      expect(fetch.mock.calls[0]![0]).toBe(fetch.mock.calls[1]![0])
      const controller = new AbortController()
      fetch.mockResolvedValueOnce(new Response('{}', { status: 429 }))
      const cancelled = expect(encryptedSyncV3Api.recoveryRaw('token', 0, 100, 0, 2, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()
      await cancelled
      await vi.advanceTimersByTimeAsync(1000)
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally { fetch.mockRestore(); vi.useRealTimers() }
  })
  it('validates the account recovery snapshot and preserves the encrypted wire', async () => {
    const item = { event: descriptor, object: { crypto_version: 1, aad_version: 1,
      nonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } }
    const page = { delivery_version: 1, current_cursor: 1, cutover_epoch: 2, writer_transport_version: 3,
      items: [item], next_cursor: 1, has_more: false }
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(page)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...page, current_cursor: 2 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...page, items: [{ ...item, event: { ...descriptor, server_sequence: 2 } }] })))
    expect(JSON.parse(await encryptedSyncV3Api.recoveryRaw('token', 0, 1, 1, 2)).items).toEqual([item])
    await expect(encryptedSyncV3Api.recoveryRaw('token', 0, 1, 1, 2)).rejects.toThrow()
    await expect(encryptedSyncV3Api.recoveryRaw('token', 0, 1, 1, 2)).rejects.toThrow()
    fetch.mockRestore()
  })
  it('returns only validated original encrypted wire for replay and propagates cancellation', async () => {
    const page = { protocol_version: 3, encrypted_sync_version: 3, items: [{ event: descriptor, object: {
      crypto_version: 1, aad_version: 1, nonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    } }], next_cursor: 1, has_more: false }
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(page), { status: 200 }))
    const controller = new AbortController()
    expect(JSON.parse(await encryptedSyncV3Api.pullRaw('token', DEVICE, 0, 100, controller.signal))).toEqual(page)
    const cancelled = new AbortController()
    fetch.mockImplementationOnce(async (_url, init) => {
      cancelled.abort()
      expect(init?.signal?.aborted).toBe(true)
      throw new DOMException('cancelled', 'AbortError')
    })
    await expect(encryptedSyncV3Api.pullRaw('token', DEVICE, 0, 100, cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' })
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...page, plaintext: 'DO_NOT_STORE' }), { status: 200 }))
    await expect(encryptedSyncV3Api.pullRaw('token', DEVICE, 0)).rejects.toThrow('invalid_encrypted_sync_v3')
  })
  it('document writer uses opaque stable identity and cannot mix Note/Map/metadata descriptors',()=>{const event={event_id:EVENT,project_id:'project',entity_id:'stable-document',entity_type:'document' as const,operation:'event' as const,revision:1,updated_at:NOW,deleted_at:null};const body=JSON.parse(encodeV3DocumentPush(DEVICE,[{event,object}]));expect(parseV3Pull({protocol_version:3,encrypted_sync_version:3,items:[{event:{...event,device_id:DEVICE,server_sequence:1},object:body.items[0].object}],next_cursor:1,has_more:false},0,8).items[0]!.event.entity_type).toBe('document');for(const change of [{entity_type:'map'},{entity_type:'note'},{operation:'upsert'},{deleted_at:NOW},{title:'plaintext'}])expect(()=>encodeV3DocumentPush(DEVICE,[{event:{...event,...change} as never,object}])).toThrow();expect(()=>encodeV3MapPush(DEVICE,[{event,object}])).toThrow();expect(()=>encodeV3MetadataPush(DEVICE,[{event,object}])).toThrow()})
  it('admits only opaque owning-map descriptors on the separate map writer', () => {
    for (const entity_id of ['project-map', 'stage-map-' + 'a'.repeat(64)]) {
      const event = {event_id:EVENT,project_id:'project',entity_id,entity_type:'map' as const,
        operation:'event' as const,revision:1,updated_at:NOW,deleted_at:null}
      const wire = JSON.parse(encodeV3MapPush(DEVICE,[{event,object}]))
      const page = {protocol_version:3,encrypted_sync_version:3,items:[{
        event:{...event,device_id:DEVICE,server_sequence:1},object:wire.items[0].object
      }],next_cursor:1,has_more:false}
      expect(parseV3Pull(page,0,10).items[0]!.event.entity_type).toBe('map')
      expect(() => encodeV3MetadataPush(DEVICE,[{event,object}])).toThrow()
      for (const change of [{entity_id:'combined-map'},{operation:'upsert'},
        {deleted_at:NOW},{entity_type:'note'},{entity_id:'stage-map-'+'A'.repeat(64)}]) {
        const invalid = {...event,...change}
        expect(() => encodeV3MapPush(DEVICE,[{event:invalid,object}] as never)).toThrow()
        if (change.entity_type !== 'note') expect(() => parseV3Pull({...page,items:[{
          event:{...invalid,device_id:DEVICE,server_sequence:1},object:wire.items[0].object
        }]},0,10)).toThrow()
      }
    }
  })
  it('retains metadata publication and exact project scope', () => {
    const event = { event_id: EVENT, project_id: 'project', entity_id: 'project', entity_type: 'project_metadata' as const,
      operation: 'upsert' as const, revision: 1, updated_at: NOW, deleted_at: null }
    const valid = { event, object }
    const encoded = JSON.parse(encodeV3MetadataPush(DEVICE, [valid]))
    expect(encoded.items[0].event.entity_type).toBe('project_metadata')
    expect(() => encodeV3MetadataPush(DEVICE, [{ ...valid, event: { ...event, entity_type: 'note' } }] as never)).toThrow()
    expect(() => encodeV3MetadataPush(DEVICE, [{ ...valid, event: { ...event, entity_id: 'wrong' } }])).toThrow()
    expect(() => encodeV3MetadataPush(DEVICE, [{ ...valid, event: { ...event, operation: 'delete', deleted_at: null } }] as never)).toThrow()
  })

  it('reads a bounded mixed Note/metadata page and rejects unsupported or mismatched descriptors', () => {
    const wireObject = { crypto_version: 1, aad_version: 1, nonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }
    const note = { ...descriptor, event_id: '123e4567-e89b-42d3-a456-426614174011', server_sequence: 2,
      entity_type: 'note', entity_id: 'note-1' }
    const page = { protocol_version: 3, encrypted_sync_version: 3, items: [
      { event: descriptor, object: wireObject }, { event: note, object: wireObject },
    ], next_cursor: 2, has_more: false }
    expect(parseV3Pull(page, 0, 200).items.map(item => item.event.entity_type)).toEqual(['project_metadata', 'note'])
    expect(() => parseV3Pull({ ...page, items: [{ event: { ...descriptor, entity_id: 'wrong' }, object: wireObject }], next_cursor: 1 }, 0, 200)).toThrow()
    expect(() => parseV3Pull({ ...page, items: [{ event: { ...descriptor, entity_type: 'future' }, object: wireObject }], next_cursor: 1 }, 0, 200)).toThrow()
    expect(() => parseV3Pull({ ...page, items: [{ event: { ...descriptor, server_sequence: 3 }, object: wireObject }], next_cursor: 3 }, 3, 200)).toThrow()
  })
  it('publishes and reads opaque structural descriptors with exact type/operation pairing', () => {
    for (const kind of ['stage', 'stage_order'] as const) {
      const event = {event_id:EVENT,project_id:'project',entity_id:kind==='stage'?'S1':'stage_order',entity_type:kind,operation:'upsert' as const,revision:1,updated_at:NOW,deleted_at:null}
      const wire = JSON.parse(encodeV3MetadataPush(DEVICE,[{event,object}]))
      const parsed = parseV3Pull({protocol_version:3,encrypted_sync_version:3,items:[{event:{...event,device_id:DEVICE,server_sequence:1},object:wire.items[0].object}],next_cursor:1,has_more:false},0,10)
      expect(parsed.items[0]!.event.entity_type).toBe(kind)
      expect(Object.keys(wire.items[0].event)).not.toContain('stage_ids')
      expect(() => encodeV3MetadataPush(DEVICE,[{event:{...event,operation:'resolution',revision:2},object}])).toThrow()
      if (kind==='stage_order') expect(() => encodeV3MetadataPush(DEVICE,[{event:{...event,entity_id:'other'},object}])).toThrow()
    }
  })

})

it('accepts exact mixed account descriptors and rejects cross-scope/version frames',()=>{
  const event={event_id:EVENT,device_id:DEVICE,server_sequence:1,canonical_user_id:DEVICE,scope:'account',entity_id:'каталог/📁',entity_type:'folder',operation:'upsert',revision:1,updated_at:NOW,deleted_at:null}
  const object={crypto_version:2,aad_version:2,nonce:'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',ciphertext:'AAAAAAAAAAAAAAAAAAAAAA'}
  const page={protocol_version:3,encrypted_sync_version:3,items:[{event,object}],next_cursor:1,has_more:false}
  expect(parseV3Pull(page,0,1).items[0]!.object.crypto_version).toBe(2)
  for(const change of [{scope:'project'},{project_id:'fake'},{entity_type:'note'},{canonical_user_id:'other'},{entity_id:'😀'.repeat(129)}]) expect(()=>parseV3Pull({...page,items:[{event:{...event,...change},object}]},0,1)).toThrow()
  for(const change of [{crypto_version:1},{aad_version:1}]) expect(()=>parseV3Pull({...page,items:[{event,object:{...object,...change}}]},0,1)).toThrow()
})

it('routes immutable project and account Game envelopes without accepting cross-domain descriptors',async()=>{
  const {encodeV3GamePush,encodeAccountPush}=await import('./encryptedSyncV3')
  for(const entity_id of [`game:project:${EVENT}`,`game:stage:S1:${EVENT}`]){
    const event={event_id:EVENT,project_id:'project',entity_id,entity_type:'project_game' as const,operation:'event' as const,revision:1,updated_at:NOW,deleted_at:null}
    const wire=JSON.parse(encodeV3GamePush(DEVICE,[{event,object}]))
    expect(parseV3Pull({protocol_version:3,encrypted_sync_version:3,items:[{event:{...event,device_id:DEVICE,server_sequence:1},object:wire.items[0].object}],next_cursor:1,has_more:false},0,8).items[0]!.event.entity_type).toBe('project_game')
    for(const change of [{entity_id:`game:project:${DEVICE}`},{operation:'upsert'},{operation:'delete',deleted_at:NOW},{entity_type:'progress'},{amount:999}])expect(()=>encodeV3GamePush(DEVICE,[{event:{...event,...change} as never,object}])).toThrow()
    expect(()=>encodeV3MetadataPush(DEVICE,[{event,object}])).toThrow()
  }
  const event={event_id:EVENT,canonical_user_id:DEVICE,scope:'account' as const,entity_id:`game:${EVENT}`,entity_type:'account_game' as const,operation:'upsert' as const,revision:1,updated_at:NOW,deleted_at:null}
  const envelope={...object,crypto_version:2 as const,aad_version:2 as const}
  const wire=JSON.parse(encodeAccountPush(DEVICE,[{event,object:envelope}]))
  const page={protocol_version:3,encrypted_sync_version:3,items:[{event:{...event,device_id:DEVICE,server_sequence:1},object:wire.items[0].object}],next_cursor:1,has_more:false}
  expect(parseV3Pull(page,0,8).items[0]!.event.entity_type).toBe('account_game')
  for(const change of [{entity_id:`game:${DEVICE}`},{operation:'delete',deleted_at:NOW},{scope:'project'},{coins:999}]){
    expect(()=>encodeAccountPush(DEVICE,[{event:{...event,...change} as never,object:envelope}])).toThrow()
    expect(()=>parseV3Pull({...page,items:[{...page.items[0],event:{...page.items[0]!.event,...change}}]},0,8)).toThrow()
  }
})

it('pins a stage creation to the order snapshot and checks both receipt sequences', async () => {
  const { device_id, server_sequence, ...base } = descriptor
  const stage = { event: { ...base, entity_type: 'stage' as const, entity_id: 'S1' }, object }
  const order = { event: { ...base, event_id: crypto.randomUUID(), entity_type: 'stage_order' as const, entity_id: 'stage_order' }, object }
  const rows = [stage, order]
  const receipts = rows.map(({ event }, index) => ({ event_id: event.event_id, server_sequence: index + 2, duplicate: false }))
  const reply = { protocol_version: 3, encrypted_sync_version: 3, current_cursor: 3, results: receipts }
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(reply)))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ...reply, results: [...receipts].reverse() })))
  try {
    const send = (items = rows) => encryptedSyncV3Api.pushWorkspace('token', device_id, items,
      { cursor: server_sequence, epoch: 2, parentId: null }, new AbortController().signal)
    await expect(send([stage])).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
    await expect(send()).resolves.toEqual(reply)
    expect(String(fetch.mock.calls[0]?.[0])).toContain('/workspace/push?expected_cursor=1&expected_epoch=2')
    await expect(send()).rejects.toThrow()
  } finally { fetch.mockRestore() }
})

it('binds combined map owners to ordered parents and verifies every receipt', async () => {
  const { device_id, server_sequence, ...base } = descriptor
  const rows = ['project-map', 'stage-map-' + 'a'.repeat(64)].map((entity_id, index) => ({
    event: {...base, entity_id, entity_type: 'map' as const, operation: 'event' as const,
      revision: 2 - index, event_id: crypto.randomUUID()}, object,
  }))
  const results = rows.map(({event}, index) => ({event_id: event.event_id, server_sequence: index + 2, duplicate: false}))
  const reply = {protocol_version: 3, encrypted_sync_version: 3, current_cursor: 3, results}
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(reply)))
    .mockResolvedValueOnce(new Response(JSON.stringify({...reply, results: [results[0], {...results[1], duplicate: true}]})))
  try {
    const send = (mapParents: (string | null)[], items = rows) => encryptedSyncV3Api.pushWorkspace('token', device_id, items,
      {cursor: server_sequence, epoch: 2, parentId: null, mapParents}, new AbortController().signal)
    await expect(send([EVENT])).rejects.toThrow()
    await expect(send([null, EVENT])).rejects.toThrow()
    await expect(send([EVENT, null], [rows[0]!, {...rows[1]!, event: {...rows[1]!.event, project_id: 'other'}}])).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
    await expect(send([EVENT, null])).resolves.toEqual(reply)
    const query = new URL(String(fetch.mock.calls[0]?.[0]), 'https://test.invalid').searchParams
    expect(query.getAll('map_parent')).toEqual([EVENT, 'new'])
    await expect(send([EVENT, null])).rejects.toThrow()
  } finally { fetch.mockRestore() }
})

it.each([undefined, 22] as const)('keeps the Web account freeze version and pinned snapshot on rejection (%s)', async version => {
  const item = {
    event: { event_id: EVENT, canonical_user_id: DEVICE, scope: 'account' as const, entity_id: `game:${EVENT}`,
      entity_type: 'account_game' as const, operation: 'upsert' as const, revision: 2, updated_at: NOW, deleted_at: null },
    object: { ...object, crypto_version: 2 as const, aad_version: 2 as const },
  }
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, {status: 422}))
  try {
    await expect(encryptedSyncV3Api.tradeGame('token', DEVICE, item, 3, 2, DEVICE, new AbortController().signal, version))
      .rejects.toMatchObject({ status: 422 })
    expect(fetch).toHaveBeenCalledTimes(1)
    const query = new URL(String(fetch.mock.calls[0]?.[0]), 'https://test.invalid').searchParams
    expect(Object.fromEntries(query)).toEqual({
      web_game_version: String(version ?? 1), expected_cursor: '3', expected_epoch: '2', game_parent: DEVICE,
    })
  } finally { fetch.mockRestore() }
})

it('accepts cursor zero only for the first account game event and checks its receipt', async () => {
  const item = {
    event: { event_id: EVENT, canonical_user_id: DEVICE, scope: 'account' as const, entity_id: `game:${EVENT}`,
      entity_type: 'account_game' as const, operation: 'upsert' as const, revision: 1, updated_at: NOW, deleted_at: null },
    object: { ...object, crypto_version: 2 as const, aad_version: 2 as const },
  }
  const receipt = (sequence: number) => new Response(JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, current_cursor: sequence,
    results: [{ event_id: EVENT, server_sequence: sequence, duplicate: false }],
  }))
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(receipt(1)).mockResolvedValueOnce(receipt(2))
  const send = (parent: string | null) => encryptedSyncV3Api.tradeGame('token', DEVICE, item, 0, 1, parent, new AbortController().signal)
  try {
    await expect(send(DEVICE)).rejects.toThrow('invalid_encrypted_sync_v3')
    expect(fetch).not.toHaveBeenCalled()
    await send(null)
    expect(String(fetch.mock.calls[0]?.[0])).toContain('web_game_version=2&expected_cursor=0')
    await expect(send(null)).rejects.toThrow('invalid_encrypted_sync_v3')
  } finally { fetch.mockRestore() }
})
