// @vitest-environment node
import { expect, it } from 'vitest'
import stageFixture from '@/cloud/__fixtures__/stageCodecV1.json'
import type { StructuralEvent } from '@/cloud/stageCodec'
import { transitionProgress } from '@/cloud/progressTransition'
import type { BrowserCloudProjectRead } from './cloudRead'
import { projectDaySymbols, writingDate } from './writingDay'
import { symbolTotal, workspaceProgress } from './workspaceProgress'

const id = () => crypto.randomUUID()
const device = id()
function project(): BrowserCloudProjectRead {
  return {
    projectId: id(), metadata: { status: 'активен', unit: 'symbols', work_method: 'manual' },
    planHead: { header: { account_id: id(), bootstrap_id: id(), event_id: id() } },
  } as BrowserCloudProjectRead
}

it('keeps the initial amount outside daily entries and refuses to replace recorded history', () => {
  const read = project(), stage = id()
  const balance = { metadataId: id(), stageEventId: id() }
  const first = workspaceProgress(read, device, stage, { total: 120 }, id(), balance)
  expect(first.header.metadata_event_id).toBe(balance.metadataId)
  expect(first.header.stage_event_ids).toEqual([balance.stageEventId])
  const chain = { ...transitionProgress(first), stage_id: stage, project_id: read.projectId, event_id: first.header.event_id }
  expect(chain.entries).toEqual([])
  const row = structuredClone(stageFixture.event) as StructuralEvent
  Object.assign(row.header, { entity_id: stage, event_id: balance.stageEventId })
  row.stage = { ...read.metadata, created_at: null, completed_at: null }
  const current = { ...read, progress: [chain], progressHeads: [first], structure: { stages: [row], order: null } }
  const next = workspaceProgress(current, device, stage, { total: 99 }, id())
  expect(next.entries[0]?.delta).toBe('-21.000000')
  const recorded = { ...current, progressHeads: [next],
    progress: [{ ...chain, ...transitionProgress(next, chain), event_id: next.header.event_id }] }
  expect(() => workspaceProgress(recorded, device, stage, { total: 0 }, id(), balance)).toThrow()
  expect(() => workspaceProgress(recorded, device, stage, { total: 99 }, id())).toThrow()
})

it('rejects unknown native totals, stale documents and manual writes in app mode', () => {
  const read = project()
  expect(() => workspaceProgress({ ...read, nativeBootstrap: true }, device, null, { total: 12 }, id())).toThrow()
  expect(workspaceProgress(read, device, null, { total: 12 }, id()).entries[0]?.delta).toBe('12.000000')
  const app = { ...read, metadata: { ...read.metadata, work_method: 'app' } }
  expect(() => workspaceProgress(app, device, null, { total: 12 }, id())).toThrow()
  expect(() => workspaceProgress(app, device, null, { total: 12, document: true }, id())).toThrow()
  expect(symbolTotal(1.25, 'author_list')).toBe('50000.000000')
  expect(symbolTotal(1.25, 'A4')).toBe('3600.000000')
  expect(() => symbolTotal(-1, 'symbols')).toThrow()
})

it('accepts a legacy daily project without relaxing unknown work methods', () => {
  const read = project()
  const legacy = { ...read, metadata: { ...read.metadata, work_method: 'по дням' } }
  expect(workspaceProgress(legacy, device, null, { total: 21 }, id()).entries[0]?.delta).toBe('21.000000')
  const other = { ...read, metadata: { ...read.metadata, work_method: 'unknown' } }
  expect(() => workspaceProgress(other, device, null, { total: 21 }, id())).toThrow()
})

it('records a reduction to zero only against a confirmed empty document and prior progress', () => {
  const read = project()
  const first = workspaceProgress(read, device, null, { total: 5 }, id())
  read.metadata.work_method = 'app'
  const materials: NonNullable<BrowserCloudProjectRead['materials']> = { maps: [], heads: [], notes: [], documents: [{
    project_id: read.projectId, stage_id: null, id: id(), title: '', created_at: null,
    content_format: 'tiptap-json/v1', content_json: {type:'doc', content:[{type:'paragraph'}]}, extensions: {},
  }] }
  const action = { total: 0, document: true }
  expect(() => workspaceProgress({ ...read, materials }, device, null, action, id())).toThrow()
  const chain = { ...transitionProgress(first), stage_id: null, project_id: read.projectId, event_id: first.header.event_id }
  const current = { ...read, materials, progress: [chain], progressHeads: [first] }
  const cleared = workspaceProgress(current, device, null, action, id())
  expect(cleared.entries[0]?.delta).toBe('-5.000000')
  materials.documents[0]!.content_json = {type:'doc',content:[{type:'text',text:'a'}]}
  expect(() => workspaceProgress(current, device, null, action, id())).toThrow()
  materials.documents = []
  expect(() => workspaceProgress(current, device, null, action, id())).toThrow()
})

it.each([
  ['symbols', 1], ['A4', 1800], ['ficbook_pages', 4500], ['author_list', 40000],
] as const)('counts %s as symbols on the correct side of the writing day boundary', (unit, factor) => {
  const entries = [new Date(2026, 0, 1, 4, 29, 59), new Date(2026, 0, 1, 4, 30)].map((now, index) => ({
    writing_day: writingDate(now, '04:30:00'), delta: symbolTotal(index + 1, unit),
  }))
  const chains = [{ stage_id: null, entries }]
  expect(projectDaySymbols(chains, [], '2025-12-31')).toBe(BigInt(factor) * 1000000n)
  expect(projectDaySymbols(chains, [], '2026-01-01')).toBe(BigInt(factor) * 2000000n)
})
