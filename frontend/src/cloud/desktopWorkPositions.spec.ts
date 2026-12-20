// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateAccountMasterKey, type AccountMasterKey } from '@/crypto'
import documentFixture from './__fixtures__/documentCodecV1.json'
import mapFixture from './__fixtures__/mapCodecV1.json'
import type { DocumentEvent } from './documentCodec'
import type { MapEvent } from './mapCodec'
import { exchangePosition } from './workPositionTransport'
import { localPosition, positionAfterApply, receivedPosition, rememberDesktopPosition, syncDesktopPositions } from './desktopWorkPositions'

const document = documentFixture.examples[0]!.event as DocumentEvent
const map = mapFixture.examples[0]!.event as MapEvent
const ready = new Set([document.header.project_id, map.header.project_id])
const cursor = { kind: 'document', selection: 4 } as const
const viewport = { kind: 'map', viewport: { x: 7, y: -8, scale: 0.8, branchId: null, nodeId: 'target' },
  combined: false, savedAt: 33 } as const
const network = vi.fn<typeof fetch>()
let key: AccountMasterKey
function context(): Parameters<typeof exchangePosition>[0] {
  return {
    signal: new AbortController().signal, scope: { canonicalUserId: document.header.account_id },
    lease: { use: operation => operation(key) }, request: operation => operation('test'), check: () => undefined,
  }
}
function profile() {
  const values: Record<string, string> = {}
  vi.stubGlobal('localStorage', Object.defineProperties(values, {
    getItem: { value: (k: string) => values[k] ?? null },
    setItem: { value: (k: string, value: string) => { values[k] = value } },
    removeItem: { value: (k: string) => { delete values[k] } },
  }))
  return values
}
beforeEach(async () => {
  key = await generateAccountMasterKey()
  const records = new Map<string, string>()
  vi.stubGlobal('fetch', network.mockReset().mockImplementation(async (url, options) => {
    if (options?.method === 'PUT' && !records.has(String(url))) records.set(String(url), String(options.body))
    return new Response(records.get(String(url)) ?? 'null')
  }))
  profile()
})
afterEach(() => {
  vi.unstubAllGlobals()
  key.fill(0)
})

for (const [event, position, content] of [
  [document, cursor, document.document!.content_json],
  [map, viewport, map.map!.data],
] as const) {
  const { event_id, project_id, stage_id, device_id } = event.header
  const slot = { kind: position.kind, project_id, stage_id }
  it('transfers ' + position.kind + ' between two Desktop profiles and Web only for its applied version', async () => {
    await rememberDesktopPosition(slot, content, position)
    expect(await localPosition(slot, content)).toEqual(position)
    expect(await localPosition(slot, { changed: true })).toBeNull()
    await positionAfterApply('A', device_id, event)
    expect(await localPosition(slot, content, event_id)).toEqual(position)
    expect(await localPosition(slot, content, 'other-event')).toBeNull()
    await syncDesktopPositions('different-account', context(), ready)
    await syncDesktopPositions('A', context(), new Set())
    expect(network).not.toHaveBeenCalled()
    network.mockRejectedValueOnce(new Error('offline'))
    await syncDesktopPositions('A', context(), ready)
    expect(network).toHaveBeenCalledTimes(1)
    await syncDesktopPositions('A', context(), ready)
    await syncDesktopPositions('A', context(), ready)
    expect(network).toHaveBeenCalledTimes(2)
    expect(await exchangePosition(context(), event_id)).toEqual(position)
    profile()
    await positionAfterApply('B', 'another-device', event)
    await syncDesktopPositions('B', context(), ready)
    expect(receivedPosition(slot, event_id)).toEqual(position)
    expect(receivedPosition(slot, 'other-event')).toBeNull()
    expect(receivedPosition({ ...slot, project_id: 'other-project' }, event_id)).toBeNull()
    expect(network.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['PUT', 'PUT', 'GET', 'GET'])
  })
}

it('keeps the newest draft and skips the earlier coalesced echo, deletions and damaged preferences', async () => {
  const { project_id, stage_id, device_id } = document.header
  const slot = { kind: 'document' as const, project_id, stage_id }
  const store = profile()
  await Promise.all([
    rememberDesktopPosition(slot, document.document!.content_json, cursor),
    rememberDesktopPosition(slot, { text: 'private draft' }, { ...cursor, selection: 9 }),
  ])
  expect(JSON.stringify(store)).not.toContain('private draft')
  expect(await localPosition(slot, { text: 'private draft' })).toEqual({ ...cursor, selection: 9 })
  await positionAfterApply('A', device_id, document)
  await syncDesktopPositions('A', context(), ready)
  expect(network).not.toHaveBeenCalled()
  await positionAfterApply('A', device_id, { ...document, document: null, mutation: 'delete' })
  expect(await localPosition(slot, { text: 'private draft' })).toBeNull()
  vi.stubGlobal('localStorage', undefined)
  await positionAfterApply('A', device_id, document)
  await syncDesktopPositions('A', context(), ready)
  expect(network).not.toHaveBeenCalled()
})
