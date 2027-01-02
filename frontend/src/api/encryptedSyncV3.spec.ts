import { describe, expect, it, vi } from 'vitest'
import { encodeV3DocumentPush, encodeV3MapPush, encodeV3MetadataPush, encodeV3ProgressPush, encryptedSyncV3Api, parseV3Pull } from './encryptedSyncV3'

const DEVICE = '123e4567-e89b-42d3-a456-426614174003'
const EVENT = '123e4567-e89b-42d3-a456-426614174010'
const NOW = '2026-09-21T00:00:00.000000Z'
const object = { crypto_version: 1 as const, aad_version: 1 as const,
  nonce: new Uint8Array(24), ciphertext: new Uint8Array(32) }
const descriptor = { event_id: EVENT, device_id: DEVICE, server_sequence: 1, project_id: 'project', entity_id: 'project',
  entity_type: 'project_metadata' as const, operation: 'upsert' as const, revision: 1, updated_at: NOW, deleted_at: null }

describe('mode-3 metadata transport boundary', () => {
  it('keeps v24 CORS compatibility until challenged, then proves both readers on pull, recovery and ACK', async () => {
    const empty = { next_cursor: 0, items: [], has_more: false }
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ detail: { code: 'local_streak_reader_required' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...empty, protocol_version: 3, encrypted_sync_version: 3 }))
      .mockResolvedValueOnce(Response.json({ ...empty, current_cursor: 0, cutover_epoch: 2, delivery_version: 1, writer_transport_version: 3 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    try {
      await encryptedSyncV3Api.pullRaw('token', DEVICE, 0)
      await encryptedSyncV3Api.recoveryRaw('token', 0, 100, 0, 2)
      await encryptedSyncV3Api.ack('token', DEVICE, 0)
      await encryptedSyncV3Api.documentDeltaReader('token', DEVICE)
      const readers = fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get('X-Worta-Game-Reader'))
      expect(fetch.mock.calls[1]![0]).toBe(fetch.mock.calls[0]![0])
      expect(readers).toEqual(['24', '24', '24', '24', null])
      const localReaders = fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get('X-Worta-Local-Streak-Reader'))
      expect(localReaders).toEqual([null, '1', '1', '1', null])
      const accept = fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get('Accept'))
      expect(accept).toEqual([...Array(4).fill('application/json; worta-document-delta=1'), 'application/json'])
      expect(fetch.mock.calls[4]![1]?.body).toBe(JSON.stringify({ device_id: DEVICE, document_delta_v1: true }))
    } finally { fetch.mockRestore() }
  })

  it('does not infer reader readiness from malformed or unsolicited format decisions', async () => {
    const granted = { compression_id1: true, document_delta_v1: true }
    const fetch = vi.spyOn(globalThis, 'fetch')
    try {
      for (const invalid of [{}, { ...granted, extra: true }, { ...granted, compression_id1: false },
        { ...granted, document_delta_v1: 1 }, { ...granted, compression_id1: 'true' }]) {
        fetch.mockResolvedValueOnce(Response.json(invalid))
        await expect(encryptedSyncV3Api.materialWriter('token', DEVICE, true, true)).rejects.toThrow('invalid_encrypted_sync_v3')
      }
      fetch.mockResolvedValueOnce(Response.json(granted)).mockResolvedValueOnce(Response.json(granted))
      await expect(encryptedSyncV3Api.materialWriter('token', DEVICE, true, false)).rejects.toThrow('invalid_encrypted_sync_v3')
      await expect(encryptedSyncV3Api.materialWriter('token', DEVICE, true, true)).resolves.toEqual(granted)
      expect(JSON.parse(String(fetch.mock.calls.at(-1)![1]?.body))).toEqual({
        device_id: DEVICE, scoped_web: true, document_delta_v1: true,
      })
    } finally { fetch.mockRestore() }
  })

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
  it('does not relabel restored Web ciphertext with the build performing the retry', async () => {
    const signal = new AbortController().signal
    const pin = { cursor:1, epoch:2, parentId:DEVICE, unknownProducer:true as const }
    const item = { event: { event_id:EVENT, project_id:'project', entity_id:'project', entity_type:'project_metadata' as const,
      operation:'upsert' as const, revision:2, updated_at:NOW, deleted_at:null }, object }
    const raw = encodeV3ProgressPush(DEVICE, [{ ...item, event: { ...item.event, entity_type:'progress', operation:'event' } }])
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
      protocol_version:3, encrypted_sync_version:3, current_cursor:2, results:[{event_id:EVENT, server_sequence:2, duplicate:true}],
    }))
    try {
      await encryptedSyncV3Api.pushWorkspace('token', DEVICE, [item], pin, signal)
      await encryptedSyncV3Api.pushSealedProgress('token', EVENT, raw, signal, pin)
      await encryptedSyncV3Api.pushMetadata('token', DEVICE, [item], signal, true)
      expect(fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get('X-Worta-Producers'))).toEqual(['-', '-', '-'])
      const metadata = encodeV3MetadataPush(DEVICE, [item])
      expect(fetch.mock.calls.map(([, options]) => options?.body)).toEqual([metadata, raw, metadata])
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

it('pins only the first retained note write to its shared decision, including inside a reorder', async () => {
  const rows = ['original', 'copy'].map(entity_id => ({
    event: { event_id: crypto.randomUUID(), entity_id, entity_type: 'note' as const, project_id: 'project',
      operation: 'event' as const, revision: 4, updated_at: NOW, deleted_at: null }, object,
  }))
  const receipt = (items: typeof rows) => Response.json({
    protocol_version: 3, encrypted_sync_version: 3, current_cursor: 5 + items.length,
    results: items.map(({event}, i) => ({event_id: event.event_id, server_sequence: 6 + i, duplicate: false})),
  })
  const fetch = vi.spyOn(globalThis, 'fetch')
  const signal = new AbortController().signal
  const send = (retainedNoteIndices?: number[], noteParents = [EVENT, EVENT]) =>
    encryptedSyncV3Api.pushWorkspace('token', DEVICE, rows, {cursor: 5, epoch: 2, parentId: null,
      noteParents, retainedNoteIndices}, signal)
  const copy = [rows[1]!]
  const single = (parentId: string | null, revision = 4) => encryptedSyncV3Api.pushWorkspace('token', DEVICE,
    [{ object, event: { ...copy[0]!.event, revision } }],
    { cursor: 5, epoch: 2, parentId, retainedNoteIndices: [0] }, signal)
  try {
    for (const indices of [[], [-1], [2], [1, 1], [1, 0], [0, 1]]) await expect(send(indices)).rejects.toThrow()
    await expect(single(null)).rejects.toThrow()
    await expect(single(EVENT, 1)).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
    fetch.mockResolvedValueOnce(receipt(rows)).mockResolvedValueOnce(receipt(copy)).mockResolvedValueOnce(receipt(rows))
    await send([1])
    await single(EVENT)
    await send(undefined, [EVENT, crypto.randomUUID()])
    const params = fetch.mock.calls.map(([url]) => new URL(String(url), 'http://testserver').searchParams)
    expect(params[0]!.getAll('retained_note')).toEqual(['1'])
    expect(params[0]!.getAll('note_parent')).toEqual([EVENT, EVENT])
    expect(params[1]!.getAll('retained_note')).toEqual(['0'])
    expect(params[1]!.get('workspace_parent')).toBe(EVENT)
    expect(params[2]!.has('retained_note')).toBe(false)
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

it.each([false, true])('pins v23 to the atomic reward request without disclosing the bonus (completion %s)', async completion => {
  const { device_id, server_sequence, ...metadata } = descriptor
  const fact = { event: completion ? metadata : { ...metadata, entity_type: 'progress' as const, operation: 'event' as const }, object }
  const actionId = crypto.randomUUID(), creditId = crypto.randomUUID()
  const action = { event: { ...metadata, event_id: actionId, entity_id: 'game:project:' + actionId,
    operation: 'event' as const, entity_type: 'project_game' as const }, object }
  const credit = { event: { event_id: creditId, canonical_user_id: device_id, scope: 'account' as const, updated_at: NOW,
    entity_id: 'game:' + creditId, entity_type: 'account_game' as const, operation: 'upsert' as const, revision: 3, deleted_at: null },
    object: { ...object, crypto_version: 2 as const, aad_version: 2 as const } }
  const results = [EVENT, actionId, creditId].map((event_id, i) => ({ event_id, server_sequence: i + 2, duplicate: false }))
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    protocol_version: 3, encrypted_sync_version: 3, current_cursor: 4, results,
  }))
  try {
    await encryptedSyncV3Api.pushReward('token', device_id, [fact], [action], [credit], server_sequence, 2, DEVICE, EVENT,
      new AbortController().signal, completion ? { parentId: DEVICE } : undefined, 23)
    expect(fetch).toHaveBeenCalledOnce()
    const [url, options] = fetch.mock.calls[0]!
    const query = new URL(String(url), 'https://example.test/').searchParams
    expect(query.get('web_game_version')).toBe('23')
    expect(query.get('reward_parent')).toBe(EVENT)
    expect(query.get('workspace_parent')).toBe(completion ? DEVICE : null)
    expect(String(options?.body)).not.toMatch(/streak_days|utc_offset_minutes|coins|experience/)
  } finally { fetch.mockRestore() }
})
