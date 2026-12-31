import { expect, it, vi } from 'vitest'
import stageFixture from '@/cloud/__fixtures__/stageCodecV1.json'
import type { StructuralEvent } from '@/cloud/stageCodec'
import type { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import type { BrowserCloudProjectRead } from '@/platform/web/cloudRead'
import { mapAnnotationsForSave } from '@/platform/web/mapNotes'
import { loadWebSearch } from './web'

const signal = new AbortController().signal
const read = {
  projectId: 'project', cursor: 15, kind: 'materials', metadata: { name: 'Книга', work_method: 'manual' },
} as BrowserCloudProjectRead
const doc = {
  id: 'draft', project_id: 'project', stage_id: 'S1', title: 'Черновик', created_at: null, extensions: {},
  content_format: 'tiptap-json/v1' as const,
  content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Пролог' }] }] },
}
const native = {
  cursor: 16, project: { id: 'project', name: 'Роман', payload: { work_method: 'app' },
    goal: null, infinite: true, status: 'активен', unit: 'symbols', created_at: null, updated_at: null },
  stages: [], documents: [{ ...doc, stage_id: null }], notes: [], maps: [], progress: [], games: [], accountGame: null,
}
const session = () => ({ status: 'unlocked' as const, readRecoveryProject: vi.fn<BrowserCloudAccountSession['readRecoveryProject']>() })

it('uses only current catalog materials, with the same text ownership and linked notes as the workspace', async () => {
  const stage = structuredClone(stageFixture.event) as StructuralEvent
  stage.stage!.work_method = 'app'
  const data = {
    nodeData: { id: 'root', topic: 'Мир', children: [{ id: 'town', topic: 'Город', children: [] }] },
    freeNodes: [{ id: 'sticky', topic: 'Столица', nfprogressNote: true, children: [] }],
  }
  const annotations = await mapAnnotationsForSave(data)
  const note = {
    id: 'idea', project_id: 'project', stage_id: null, title: 'Детали', content: '<p>Зима</p>',
    tags: ['погода'], checklist: [], content_format: 'html' as const, color: '', revision: 1,
    source_type: 'project' as const, source_map_id: null, source_node_id: null,
    created_at: '', updated_at: '', sort_order: 0, pinned: false, archived: false, metadata: {},
  }
  const project = {
    ...read, structure: { stages: [stage], order: null },
    materials: {
      heads: [], notes: [note], maps: [{ project_id: 'project', stage_id: 'S1', event_id: 'e', data, annotations }],
      documents: [doc, { ...doc, stage_id: null, id: 'hidden' }],
    },
  }
  const reader = session()
  const { entries, partial } = await loadWebSearch(['project'], {
    project, previous: { ...read, projectId: 'previous' },
  }, reader, signal)
  expect(partial).toBeFalsy()
  expect(reader.readRecoveryProject).not.toHaveBeenCalled()
  expect(entries.every(row => row.projectId === 'project')).toBe(true)
  expect(entries.filter(row => row.kind === 'document')).toMatchObject([
    { documentId: 'draft', stageId: 'S1', title: 'Книга: Stage Alpha · Черновик', body: 'Пролог' },
  ])
  expect(entries.filter(row => row.kind === 'note')).toMatchObject([
    { noteId: 'idea', title: 'Детали', body: 'Зима', tags: ['погода'] },
    { stageId: 'S1', body: 'Столица', tags: ['карта'] },
  ])
  expect(entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'project', title: 'Книга' }),
    expect.objectContaining({ kind: 'stage', title: 'Stage Alpha' }),
    expect.objectContaining({ kind: 'map', nodeId: 'town', title: 'Город' }),
    expect.objectContaining({ kind: 'map', nodeId: 'sticky', body: 'Столица' }),
  ]))
  const noNotes = await loadWebSearch(['project'], { project: { ...project, blockedGroups: ['note'] } }, reader, signal)
  expect(noNotes.partial).toBe(true)
  expect(noNotes.entries.some(entry => entry.kind === 'note')).toBe(false)
  expect(noNotes.entries.some(entry => entry.kind === 'map')).toBe(true)
  const noMaps = await loadWebSearch(['project'], { project }, { ...reader, blockedGroups: ['map'] }, signal)
  expect(noMaps.partial).toBe(true)
  expect(noMaps.entries.filter(entry => entry.kind === 'map' || entry.kind === 'note')).toMatchObject([{ noteId: 'idea' }])
})

it('omits withheld documents even from an open native project and resumes after full recovery', async () => {
  const reader = session()
  const project = { ...read, cursor: native.cursor }
  const deferred = { ...project, blockedGroups: ['document'] as const }
  const hidden = await loadWebSearch(['project'], { project: deferred }, reader, signal, native)
  expect(hidden).toMatchObject({ partial: true, entries: [{ kind: 'project' }] })
  expect(JSON.stringify(hidden)).not.toContain('Пролог')
  const stale = await loadWebSearch(['project'], { project }, { ...reader, blockedGroups: ['document'] }, signal)
  expect(stale).toMatchObject({ partial: true, entries: [{ kind: 'project' }] })
  expect(reader.readRecoveryProject).not.toHaveBeenCalled()
  const complete = await loadWebSearch(['project'], { project }, reader, signal, native)
  expect(complete.partial).toBeFalsy()
  expect(complete.entries[1]?.body).toBe('Пролог')
})

it('reads native materials once and uses the complete verified version including owner names', async () => {
  const reader = session()
  reader.readRecoveryProject.mockResolvedValue(native)
  const result = await loadWebSearch(['project'], { project: read }, reader, signal)
  expect(reader.readRecoveryProject).toHaveBeenCalledExactlyOnceWith('project', signal)
  expect(result.entries).toMatchObject([
    { kind: 'project', title: 'Роман' }, { kind: 'document', projectName: 'Роман', body: 'Пролог' },
  ])
  expect(result.partial).toBeFalsy()
})

it('respects online owner settings and rejects an older open snapshot after a catalog refresh', async () => {
  const reader = session()
  const workspace = { ...native, project: { ...native.project, payload: {}, work_method: 'app' } }
  const current = await loadWebSearch(['project'], { project: read }, reader, signal, workspace)
  expect(current.entries).toMatchObject([{ title: 'Роман' }, { documentId: 'draft' }])
  const refreshed = { ...read, cursor: 17, kind: 'metadata_only' as const }
  const next = await loadWebSearch(['project'], { project: refreshed }, reader, signal, workspace)
  expect(next.entries).toMatchObject([{ title: 'Книга' }])
  expect(reader.readRecoveryProject).not.toHaveBeenCalled()
})

it('flags missing, mismatched and unavailable projects without inferring access from catalog IDs', async () => {
  const reader = session()
  reader.readRecoveryProject.mockRejectedValue(new Error('unsupported_history'))
  const result = await loadWebSearch(['missing', 'wrong', 'project'], {
    missing: null, wrong: read, project: read,
  }, reader, signal)
  expect(reader.readRecoveryProject).toHaveBeenCalledExactlyOnceWith('project', signal)
  expect(result.partial).toBe(true)
  expect(result.entries).toMatchObject([{ kind: 'project', projectId: 'project' }])
})

it('discards the snapshot when the key is locked or the catalog changes during recovery', async () => {
  const reader = session()
  const catalog = { project: read }
  await expect(loadWebSearch(['project'], catalog, { ...reader, status: 'locked' }, signal)).rejects.toThrow('key_locked')
  expect(reader.readRecoveryProject).not.toHaveBeenCalled()
  const active = new AbortController()
  reader.readRecoveryProject.mockImplementation(async () => {
    active.abort()
    throw new Error('closed')
  })
  await expect(loadWebSearch(['project'], catalog, reader, active.signal)).rejects.toMatchObject({ name: 'AbortError' })
})
