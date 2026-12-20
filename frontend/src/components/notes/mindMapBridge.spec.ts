import { reactive } from 'vue'
import { describe, expect, it } from 'vitest'

import { isMapViewport } from '@/search/mapViewport'
import { parseMindMapData, parseMindMapEvents, safeCloudMapDisplay } from './mindMapBridge'

describe('Mind Elixir bridge adapter', () => {
  it('accepts map objects and rejects invalid or non-object payloads', () => {
    expect(parseMindMapData('{"nodeData":{"id":"root"}}')).toEqual({
      nodeData: { id: 'root' },
    })
    expect(parseMindMapData('[]')).toBeNull()
    expect(parseMindMapData('{broken')).toBeNull()
  })

  it('keeps only recognized, correctly typed editor events', () => {
    const events = parseMindMapEvents(
      JSON.stringify([
        { type: 'ready' },
        { type: 'save', payload: '{"nodeData":{}}' },
        { type: 'save', payload: 42 },
        { type: 'unknown' },
        null,
      ]),
    )

    expect(events).toEqual([
      { type: 'ready' },
      { type: 'save', payload: '{"nodeData":{}}' },
    ])
  })

  it('accepts only bounded positions and keeps the map save if the position is invalid', () => {
    const viewport = { x: 1e8, y: -1e8, scale: 1.4, nodeId: 'я'.repeat(256), branchId: null }
    expect(isMapViewport(viewport)).toBe(true)
    expect(isMapViewport({ ...viewport, scale: 0.2, nodeId: null, branchId: '🌍'.repeat(128) })).toBe(true)
    expect(isMapViewport({ x: 0, y: 0, scale: 1, nodeId: null })).toBe(false)
    for (const change of [
      { x: 1e8 + 1 }, { y: -1e8 - 1 }, { x: NaN }, { y: Infinity }, { x: '1' },
      { scale: 0.19 }, { scale: 1.41 }, { scale: NaN }, { scale: '1' }, { extra: 'unexpected' },
      { nodeId: 'я'.repeat(257) }, { branchId: '🌍'.repeat(129) }, { nodeId: '' },
      { nodeId: '\u0000' }, { branchId: '\uD800' }, { nodeId: 1 }, { branchId: {} },
    ]) expect(isMapViewport({ ...viewport, ...change })).toBe(false)
    const save = { type: 'save', payload: '{"nodeData":{}}' }
    expect(parseMindMapEvents(JSON.stringify([
      { ...save, viewport }, { ...save, viewport: { ...viewport, scale: 0 } },
    ]))).toEqual([{ ...save, viewport }, save])
    expect(parseMindMapEvents(JSON.stringify([
      { type: 'viewport', viewport }, { type: 'viewport', viewport: { ...viewport, data: {} } },
      { type: 'viewport' }, { type: 'viewport', viewport: null },
    ]))).toEqual([{ type: 'viewport', viewport }])
  })
})

it('isolates cloud Map labels/resources without rewriting the authenticated source', () => {
  const source = { nodeData: { id: 'root', topic: '<b>literal user text</b>', children: [], hyperLink: 'javascript:alert(1)', image: { url: 'https://foreign.invalid' }, style: { background: 'url(https://foreign.invalid)' } },
    arrows: [{ label: '<img src=x onerror=alert(1)>' }], theme: { cssVar: { background: 'url(https://foreign.invalid)' } } }
  const original = JSON.stringify(source), view = safeCloudMapDisplay(source)
  expect(JSON.stringify(source)).toBe(original)
  expect((view.nodeData as Record<string, unknown>).topic).toBe('<b>literal user text</b>')
  expect(JSON.stringify(view)).not.toMatch(/javascript:|foreign\.invalid|"style"|"theme"/)
  expect((view.arrows as { label: string }[])[0]!.label).toBe('&lt;img src=x onerror=alert(1)&gt;')
})

it('preserves hidden cloud presentation data without resurrecting deleted branches', async () => {
  const { cloudMapForSave } = await import('./mindMapBridge')
  const original = {
    nodeData: { id: 'root', topic: 'Title', children: [{ id: 'child', topic: 'Deleted', children: [] }],
      hyperLink: 'https://example.org', style: { color: 'red' } },
    arrows: [{ id: 'arrow', label: '<text>' }],
  }
  const visible = safeCloudMapDisplay(original)
  visible.nodeData = { id: 'root', topic: 'Updated' }
  expect(structuredClone(cloudMapForSave(visible, reactive(original)))).toEqual({
    ...original, nodeData: { ...original.nodeData, topic: 'Updated', children: [] },
  })
  expect(visible.nodeData).not.toHaveProperty('hyperLink')
})
