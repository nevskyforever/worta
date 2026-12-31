import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn().mockResolvedValue(undefined), listen: vi.fn() }))

import { sqliteQuickNotes, SQLiteNotesRepository } from './notesRepository'
import { diagnostics } from '@/diagnostics/service'

describe('SQLiteNotesRepository', () => {
  const repository = new SQLiteNotesRepository()
  const scope = { projectId: 'project-id', stageId: null }

  beforeEach(() => invoke.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it('uses typed note commands for desktop CRUD and ordering', async () => {
    invoke
      .mockResolvedValueOnce({ notes: [], read_only: false, context: { hasStages: false, stages: [] } })
      .mockResolvedValueOnce({ id: 'note-id' })
      .mockResolvedValueOnce({ id: 'note-id' })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ changed: true, notes: [] })

    await repository.list(scope)
    await repository.create(scope)
    await repository.update(scope, 'note-id', { title: 'Новая' })
    await repository.delete(scope, 'note-id')
    await repository.reorder(scope, ['note-id'])

    expect(invoke).toHaveBeenNthCalledWith(1, 'list_notes', scope)
    expect(invoke).toHaveBeenNthCalledWith(2, 'create_note', scope)
    expect(invoke).toHaveBeenNthCalledWith(3, 'update_note', { ...scope, noteId: 'note-id', patch: { title: 'Новая' } })
    expect(invoke).toHaveBeenNthCalledWith(4, 'delete_note', { ...scope, noteId: 'note-id' })
    expect(invoke).toHaveBeenNthCalledWith(5, 'reorder_notes', { ...scope, noteIds: ['note-id'] })
  })

  it('moves an inbox note in one command without a separate create or delete', async () => {
    const note = { id: crypto.randomUUID(), content: 'Идея', createdAt: new Date().toISOString() }
    invoke.mockResolvedValueOnce(undefined).mockResolvedValueOnce([note])
      .mockRejectedValueOnce(new Error('read_only')).mockResolvedValue(undefined)
    await sqliteQuickNotes.save(note)
    expect(await sqliteQuickNotes.list()).toEqual([note])
    await expect(sqliteQuickNotes.move(note, { projectId: 'p', stageId: 's' })).rejects.toThrow('read_only')
    await sqliteQuickNotes.move(note, { projectId: 'q' })
    expect(invoke.mock.calls).toEqual([
      ['save_quick_note', { note }],
      ['list_quick_notes'],
      ['move_quick_note', { noteId: note.id, projectId: 'p', stageId: 's' }],
      ['move_quick_note', { noteId: note.id, projectId: 'q', stageId: null }],
    ])
  })

  it('creates plain notes through the production typed native command', async () => {
    invoke.mockResolvedValue({ id: 'plain' })
    await repository.create(scope, 'plain')
    expect(invoke).toHaveBeenCalledWith('create_note', { ...scope, contentFormat: 'plain' })
  })

  it('passes map conflict heads inside the native command envelope', async () => {
    const map = { nodeData: { id: 'root', topic: 'Root', children: [] } }
    const expectedHeads = { heads: ['head-1'] }
    invoke.mockResolvedValue({ project_id: 'project-id', stage_id: null, name: 'Root', data: map })
    await repository.saveMindMap(scope, map, expectedHeads)
    expect(invoke).toHaveBeenCalledWith('save_map', {
      command: { ...scope, data: map, expectedHeads },
    })
  })

  it('uses typed Tauri commands for maps and XMind without an API fallback', async () => {
    const map = { nodeData: { id: 'root', topic: 'Root', children: [] } }
    const file = new File([new Uint8Array([1, 2, 3])], 'map.xmind')
    invoke
      .mockResolvedValueOnce({ project_id: 'project-id', stage_id: null, name: 'Root', data: map })
      .mockResolvedValueOnce({ project_id: 'project-id', stage_id: null, name: 'Root', data: map })
      .mockResolvedValueOnce({ sheets: [] })

    await repository.mindMap(scope)
    await repository.saveMindMap(scope, map)
    await repository.importXMind(scope, file)

    expect(invoke).toHaveBeenNthCalledWith(1, 'load_map', scope)
    expect(invoke).toHaveBeenNthCalledWith(2, 'save_map', { command: { ...scope, data: map } })
    expect(invoke).toHaveBeenNthCalledWith(3, 'import_xmind', { command: { ...scope, bytes: [1, 2, 3] } })
  })

  it.each(['echo', 'changed', 'annotation', 'owner', 'read-only', 'changed-again'])(
    'retries map writes once only when all owners still match the iframe (%s)', async scenario => {
      const journal = vi.spyOn(diagnostics, 'record').mockReturnValue('cas')
      const failure = vi.spyOn(diagnostics, 'failure').mockReturnValue('cas')
      const map = { nodeData: { id: 'root', topic: 'Root', children: [] } }
      const head = { heads: ['a'], stage_heads: [], metadata_heads: ['m'], data: map, annotations: {},
        status: 'active', stage_id: null, combine_stage_mindmaps: true }
      const expected = { project: head, stage: { ...head, stage_id: 's' } }
      const fresh = { project: { ...head, heads: ['b'] }, stage: { ...expected.stage, stage_heads: ['new'],
        ...(scenario === 'changed' ? { data: null } : {}), ...(scenario === 'annotation' ? { annotations: { n: 'peer' } } : {}) } }
      const response = { project_id: scenario === 'owner' ? 'other' : scope.projectId,
        stage_id: null, read_only: scenario === 'read-only', data: map, expected_heads: fresh }
      invoke.mockRejectedValueOnce('map_combined_stale_heads').mockResolvedValueOnce(response)
      if (scenario === 'changed-again') invoke.mockRejectedValueOnce('map_combined_stale_heads')
      else invoke.mockResolvedValueOnce(response)
      const write = repository.saveMindMap(scope, map, expected)
      if (scenario === 'echo') await expect(write).resolves.toEqual(response)
      else await expect(write).rejects.toEqual('map_combined_stale_heads')
      expect(invoke).toHaveBeenNthCalledWith(2, 'load_map', scope)
      expect(journal.mock.calls.filter(call => call[2] === 'recovered')).toHaveLength(scenario === 'echo' ? 1 : 0)
      if (scenario === 'echo') expect(failure).not.toHaveBeenCalled()
      else expect(failure).toHaveBeenCalledWith('maps', 'save', 'map_conflict_requires_resolution',
        'cas', { conflicts: 1 }, 'desktop_maps', 'map_combined_stale_heads')
      if (scenario === 'echo' || scenario === 'changed-again') {
        expect(journal).toHaveBeenCalledWith('maps', 'save', 'retrying', 'cas', { step: 1 })
        expect(invoke).toHaveBeenCalledTimes(3)
        expect(invoke).toHaveBeenLastCalledWith('save_map', { command: { ...scope, data: map, expectedHeads: fresh } })
      } else expect(invoke).toHaveBeenCalledTimes(2)
    },
  )
})
