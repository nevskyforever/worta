// @vitest-environment node
import { invoke } from '@tauri-apps/api/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { version as webVersion } from '../../src-tauri/tauri.conf.json'
import { BROWSER_CANONICAL_READERS } from '@/platform/web/canonicalReaders'
import { encodeBase64Url } from './base64url'
import { encryptedSyncApi } from './encryptedSync'
import { encryptedSyncV2Api } from './encryptedSyncV2'
import { encodeV3MetadataPush, encryptedSyncV3Api as v3, parseV3Pull } from './encryptedSyncV3'
import { canWriteGroup, postEncryptedBatch, readCompatibility, snapshotHeaders, syncGroup, SYNC_PROFILE } from './syncCompatibility'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.mocked(invoke).mockReset()
})

const device = '123e4567-e89b-42d3-a456-426614174001'
const account = '123e4567-e89b-42d3-a456-426614174002'
const event = { event_id:'123e4567-e89b-42d3-a456-426614174003', revision:1, updated_at:'2026-09-21T00:00:00.000000Z', deleted_at:null }
const object = { crypto_version:1 as const, aad_version:1 as const, nonce:new Uint8Array(24), ciphertext:new Uint8Array(32) }
const wire = { ...object, nonce:encodeBase64Url(object.nonce), ciphertext:encodeBase64Url(object.ciphertext) }
const metadata = { event:{ ...event, project_id:'p', entity_id:'p', entity_type:'project_metadata' as const, operation:'upsert' as const }, object }

function desktop() {
  vi.stubGlobal('window', { __TAURI_INTERNALS__:{}, __NFPROGRESS_RUNTIME__:{ version:'6.3.0' } })
}

function receipt(protocol: number) {
  return Response.json({ protocol_version:protocol, encrypted_sync_version:protocol, current_cursor:1,
    results:[{event_id:event.event_id, server_sequence:1, duplicate:false}] })
}

// Standalone frame versions only. Document deltas additionally require a
// verified parent, and account game actions have their own payload versions.
const baseline = [
  ['project_metadata', [1,2], undefined], ['stage', [1,2], undefined], ['stage_order', [1,2], undefined],
  ['folder', [1], undefined], ['folder_order', [1], undefined], ['folder_membership', [1], undefined],
  ['project_order', [1], undefined], ['note', [1], 'note'], ['map', [1], 'map'], ['document', [1], 'document'],
  ['progress', [1], 'activity'], ['project_game', [1], 'activity'], ['account_game', [1], 'activity'],
] as const

describe('worta 6.2.0 compatibility profile', () => {
  it('pins the thirteen existing readers and their independent groups', () => {
    expect(SYNC_PROFILE).toBe(1)
    expect(BROWSER_CANONICAL_READERS.map(({ id, family, versions }) => [id, family, versions, syncGroup(family)]))
      .toEqual(baseline.map((row, i) => [i+1, ...row]))
    const writable = (blocked: Parameters<typeof canWriteGroup>[0]) =>
      baseline.map(([family]) => family).filter(family => canWriteGroup(blocked, family))
    expect(writable([])).toHaveLength(13)
    expect(writable(['map'])).toEqual(['document', 'progress', 'project_game', 'account_game'])
    expect(writable(['note'])).toEqual(writable(['map']))
    expect(writable(['activity'])).toEqual(['note','map','document'])
    expect(writable(['document'])).toEqual(['note','map'])
    expect(writable(['document','note'])).toEqual([])
  })

  it.each(baseline)('looks up the original Desktop producer for %s before upload', async family => {
    desktop()
    vi.mocked(invoke).mockResolvedValue(['6.2.0'])
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(receipt(3))
    if (family === 'account_game' || family === 'folder' || family === 'folder_order'
      || family === 'folder_membership' || family === 'project_order') {
      await v3.pushAccount('token', device, [{ event:{ ...event, canonical_user_id:account, scope:'account', operation:'upsert',
        entity_type:family, entity_id:family === 'account_game' ? 'game:' + event.event_id : family },
        object:{ ...object, crypto_version:2, aad_version:2 } }])
    } else {
      const upload = { project_metadata:v3.pushMetadata, stage:v3.pushMetadata, stage_order:v3.pushMetadata,
        note:v3.pushNotes, map:v3.pushMaps, document:v3.pushDocuments, progress:v3.pushProgress, project_game:v3.pushGame }[family]
      const id = family === 'project_metadata' ? 'p' : family === 'map' ? 'project-map'
        : family === 'project_game' ? 'game:project:' + event.event_id : family
      await upload('token', device, [{ event:{ ...event, project_id:'p', entity_id:id, entity_type:family,
        operation:syncGroup(family) ? 'event' : 'upsert' }, object }])
    }
    expect(invoke).toHaveBeenCalledExactlyOnceWith('sync_event_source_versions', { deviceId:device, eventIds:[event.event_id] })
    const request = send.mock.calls[0]![1]!
    const headers = new Headers(request.headers)
    expect(headers.get('X-Worta-Sync-Profile')).toBe('1')
    expect(headers.get('X-Worta-Producers')).toBe('6.2.0')
    expect(JSON.parse(String(request.body)).items[0].event.entity_type).toBe(family)
    expect(request.body).not.toContain('6.2.0')
  })

  it('keeps historical Note v1 and resolution v2 descriptors unchanged', async () => {
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(receipt(1)).mockResolvedValueOnce(receipt(2))
    const note = { ...event, project_id:'p', entity_id:'n', entity_type:'note' as const, operation:'upsert' as const }
    const resolution = { ...note, revision:2, operation:'resolution' as const }
    await encryptedSyncApi.push('token', { protocol_version:1, encrypted_sync_version:1, device_id:device, items:[{event:note,object}] })
    await encryptedSyncV2Api.push('token', { protocol_version:2, encrypted_sync_version:2, device_id:device, items:[{event:resolution,object:wire}] })
    for (const [i, [, request]] of send.mock.calls.entries()) {
      expect(new Headers(request?.headers).get('X-Worta-Producers')).toBe(webVersion)
      expect(JSON.parse(String(request?.body)).items).toEqual([{event:i ? resolution : note, object:wire}])
    }
  })

  it('retries only the explicit reader challenge and preserves the exact sealed push and provenance', async () => {
    const conflict = (code: string) => Response.json({ detail: { code } }, { status: 409 })
    const send = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(conflict('game_reader_required'))
      .mockResolvedValueOnce(conflict('local_streak_reader_required'))
      .mockResolvedValueOnce(receipt(3))
      .mockResolvedValueOnce(conflict('local_streak_reader_required'))
    const upload = () => v3.pushMetadata('token', device, [metadata])
    await expect(upload()).rejects.toMatchObject({ code: 'game_reader_required' })
    await upload()
    await expect(upload()).rejects.toMatchObject({ code: 'local_streak_reader_required' })
    expect(send.mock.calls.map(([, request]) => new Headers(request?.headers).get('X-Worta-Local-Streak-Reader')))
      .toEqual([null, null, '1', '1'])
    expect(send.mock.calls[2]![0]).toBe(send.mock.calls[1]![0])
    for (const [, request] of send.mock.calls) {
      expect(request?.body).toBe(encodeV3MetadataPush(device, [metadata]))
      expect(new Headers(request?.headers).get('X-Worta-Producers')).toBe(webVersion)
    }
  })

  it('preserves order, null provenance, and exact sealed bytes through Desktop and Web retries', async () => {
    const second = { ...metadata, event:{ ...metadata.event, event_id:account, entity_type:'stage' as const, entity_id:'s' } }
    const rawBody = encodeV3MetadataPush(device, [metadata,second])
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
    const publish = (unknownProducer?: true) => postEncryptedBatch('/api/v3/sync/encrypted/push',
      { method:'POST', headers:new Headers(), rawBody, unknownProducer })
    await publish()
    await publish(true)
    desktop()
    vi.mocked(invoke).mockResolvedValue(['6.1.0', null])
    await publish()
    expect(invoke).toHaveBeenCalledExactlyOnceWith('sync_event_source_versions', { deviceId:device, eventIds:[event.event_id, account] })
    expect(send.mock.calls.map(([, request]) => new Headers(request?.headers).get('X-Worta-Producers')))
      .toEqual([[webVersion,webVersion].join(','), '-,-', '6.1.0,-'])
    for (const [, request] of send.mock.calls) {
      expect(request?.body).toBe(rawBody)
      expect(request).not.toHaveProperty('unknownProducer')
    }
  })

  it('never sends when the native lookup fails, has the wrong length, or returns malformed versions', async () => {
    desktop()
    const send = vi.spyOn(globalThis, 'fetch')
    const upload = () => v3.pushMetadata('token', device, [metadata])
    for (const value of [null, [], [null,null], [1], ['6.2'], ['06.2.0'], ['6.2.0-beta.1'], ['6.2.0,6.1.0']]) {
      vi.mocked(invoke).mockResolvedValueOnce(value)
      await expect(upload()).rejects.toThrow('invalid_sync_profile')
    }
    vi.mocked(invoke).mockRejectedValueOnce(new Error('unavailable'))
    await expect(upload()).rejects.toThrow('unavailable')
    expect(send).not.toHaveBeenCalled()
  })

  it('labels snapshots only on save and preserves original or unknown cover provenance', () => {
    desktop()
    const producer = (source?: string | null) => snapshotHeaders(new Headers(), true, source).get('X-Worta-Producers')
    expect([producer(),producer('6.2.0'),producer(null)]).toEqual(['6.3.0','6.2.0','-'])
    expect(() => producer('6.2.0\n')).toThrow()
    expect(snapshotHeaders(new Headers(), false).has('X-Worta-Producers')).toBe(false)
  })
})

describe('selective encrypted delivery', () => {
  const selection = { profile:1, blocked:['document'], deferred:[5,7], producers:['6.5.0', null] }
  const page = { protocol_version:3, encrypted_sync_version:3, next_cursor:8, has_more:true,
    items:[6,8].map(sequence => ({ event:{ ...metadata.event, event_id:sequence === 6 ? event.event_id : account,
      device_id:device, server_sequence:sequence }, object:wire })), compatibility:selection }

  it('keeps producer labels aligned with visible events, requires opt-in and accepts a fully deferred page', () => {
    expect(parseV3Pull(page, 4, 4, true).compatibility).toEqual(selection)
    expect(() => parseV3Pull(page, 4, 4)).toThrow()
    expect(() => parseV3Pull(page, 4, 3, true)).toThrow()
    expect(parseV3Pull({ ...page, items:[], compatibility:{ ...selection, deferred:[5,6,7,8], producers:[] } }, 4, 4, true).next_cursor).toBe(8)
    expect(() => parseV3Pull({ ...page, items:[], next_cursor:4, compatibility:{ ...selection, deferred:[], producers:[] } }, 4, 4, true)).toThrow()
  })

  it('keeps selective pull and recovery out of the legacy replay path even after a downgrade on the same device', async () => {
    const history = { delivery_version:1, writer_transport_version:3, cutover_epoch:2, current_cursor:9,
      items:page.items, next_cursor:8, has_more:true, compatibility:selection }
    const send = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json(history))
      .mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json(history))
    expect((await v3.pull('token', device, 4, 4, undefined, true)).compatibility).toEqual(selection)
    expect(JSON.parse(await v3.recoveryRaw('token', 4, 4, 9, 2, undefined, true))).toEqual(page)
    await expect(v3.pullRaw('token', device, 4, 4)).rejects.toThrow()
    await expect(v3.recoveryRaw('token', 4, 4, 9, 2)).rejects.toThrow()
    expect(send.mock.calls.map(([, request]) => new Headers(request?.headers).get('X-Worta-Selective')))
      .toEqual(['1','1',null,null])
  })

  it('never promotes an unexplained hole to an ordinary full-history cursor', () => {
    const legacy = { ...page }
    Reflect.deleteProperty(legacy, 'compatibility')
    for (const optIn of [false, true]) {
      expect(() => parseV3Pull(legacy, 4, 4, optIn)).toThrow()
      expect(() => parseV3Pull(legacy, 5, 4, optIn)).toThrow()
      expect(parseV3Pull({ ...legacy, items: legacy.items.slice(1) }, 7, 4, optIn).next_cursor).toBe(8)
    }
  })

  it('rejects unknown profiles, gaps, overlaps, reordered slots, malformed labels and exposed blocked rows', () => {
    for (const change of [{producers:undefined}, {profile:2}, {extra:true}, {blocked:[]}, {blocked:['future']}, {blocked:['note','document']},
      {blocked:['document','document']}, {deferred:[5]}, {deferred:[5,5]}, {deferred:[5,6]}, {deferred:[7,5]},
      {deferred:[4,7]}, {deferred:[5,9]}, {producers:[null]}, {producers:['6.2.0',false]}, {producers:['6.2.0','-']}])
      expect(() => parseV3Pull({ ...page, compatibility:{ ...selection, ...change } }, 4, 4, true)).toThrow()
    const exposed = structuredClone(page)
    Object.assign(exposed.items[0]!.event, { entity_type:'document', operation:'event' })
    expect(() => parseV3Pull(exposed, 4, 4, true)).toThrow('invalid_sync_profile')
  })

  it('negotiates explicitly and recognizes only a missing endpoint as a legacy server', async () => {
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({profile:1,blocked:['activity','note']}))
    await expect(readCompatibility('token')).resolves.toEqual(['activity','note'])
    const headers = new Headers(send.mock.calls[0]![1]?.headers)
    expect(headers.get('X-Worta-Sync-Profile')).toBe('1')
    expect(headers.get('X-Worta-Selective')).toBe('1')
    expect(headers.has('X-Worta-Producers')).toBe(false)
    for (const value of [{profile:2,blocked:[]}, {profile:1,blocked:['unknown']}, {profile:1,blocked:[],extra:true}]) {
      send.mockResolvedValueOnce(Response.json(value))
      await expect(readCompatibility('token')).rejects.toThrow('invalid_sync_profile')
    }
    send.mockResolvedValueOnce(Response.json({}, {status:404})).mockResolvedValueOnce(Response.json({}, {status:503}))
    await expect(readCompatibility('token')).resolves.toBeNull()
    await expect(readCompatibility('token')).rejects.toMatchObject({status:503})
  })
})
