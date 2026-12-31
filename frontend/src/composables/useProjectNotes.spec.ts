import { ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { notesApi } from '@/api/notes'
import { mindMapFixture, noteFixture } from '@/test/noteFixtures'

import { useProjectNotes } from './useProjectNotes'

vi.mock('@/api/notes', () => ({
  notesApi: {
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    reorder: vi.fn(),
    mindMap: vi.fn(),
    saveMindMap: vi.fn(),
  },
}))

describe('useProjectNotes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('loads notes and their map together for one project scope', async () => {
    const note = noteFixture()
    const map = mindMapFixture()
    vi.mocked(notesApi.list).mockResolvedValue({
      notes: [note],
      read_only: false,
      context: { hasStages: false, stages: [] },
    })
    vi.mocked(notesApi.mindMap).mockResolvedValue(map)
    const workspace = useProjectNotes(ref('project-id'), ref(null))

    await workspace.load()

    expect(notesApi.list).toHaveBeenCalledWith({ projectId: 'project-id', stageId: null })
    expect(workspace.notes.value).toEqual([note])
    expect(workspace.mindMap.value).toEqual(map)
    expect(workspace.loading.value).toBe(false)
  })

  it('replaces cards from authoritative map synchronization response', async () => {
    const synchronized = noteFixture({
      id: 'mindmap-note',
      source_type: 'mindmap',
      source_node_id: 'node-id',
      content_format: 'plain',
      content: 'Обновлено на карте',
    })
    const response = mindMapFixture({ notes: [synchronized] })
    vi.mocked(notesApi.saveMindMap).mockResolvedValue(response)
    const workspace = useProjectNotes(ref('project-id'), ref(null))

    await workspace.saveMindMap(response.data ?? {})

    expect(workspace.notes.value).toEqual([synchronized])
    expect(workspace.mindMap.value).toEqual(response)
  })

  it('does not apply a late autosave response to a newly selected stage', async () => {
    let finishRequest: ((value: ReturnType<typeof mindMapFixture>) => void) | undefined
    vi.mocked(notesApi.saveMindMap).mockReturnValue(
      new Promise((resolve) => {
        finishRequest = resolve
      }),
    )
    const selectedStage = ref<string | null>('stage-one')
    const workspace = useProjectNotes(ref('project-id'), selectedStage)
    const save = workspace.saveMindMap(
      { nodeData: { id: 'stage-one-root' } },
      { projectId: 'project-id', stageId: 'stage-one' },
    )

    selectedStage.value = 'stage-two'
    finishRequest?.(mindMapFixture({ stage_id: 'stage-one', name: 'Первый этап' }))
    await save

    expect(notesApi.saveMindMap).toHaveBeenCalledWith(
      { projectId: 'project-id', stageId: 'stage-one' },
      { nodeData: { id: 'stage-one-root' } },
    )
    expect(workspace.mindMap.value).toBeNull()
  })

  it('ignores a late note write and map refresh after switching stages', async () => {
    const stage = ref<string | null>('a')
    const workspace = useProjectNotes(ref('project-id'), stage)
    const current = noteFixture({ id: 'b-note', stage_id: 'b' })
    const map = mindMapFixture({ stage_id: 'b', notes: [current] })
    vi.mocked(notesApi.list).mockResolvedValue({
      notes: [], read_only: false, context: { hasStages: true, stages: [] },
    })
    let finishWrite!: (note: ReturnType<typeof noteFixture>) => void
    let finishRefresh!: (map: ReturnType<typeof mindMapFixture>) => void
    vi.mocked(notesApi.update).mockReturnValueOnce(new Promise(resolve => { finishWrite = resolve }))
    vi.mocked(notesApi.mindMap)
      .mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve }))
      .mockResolvedValueOnce(map)
    const writing = workspace.updateNote('a-note', { pinned: true })
    const refreshing = workspace.refreshMindMap()
    stage.value = 'b'
    await workspace.load()
    finishWrite(noteFixture({ id: 'a-note', stage_id: 'a', pinned: true }))
    finishRefresh(mindMapFixture({ stage_id: 'a' }))
    expect(await writing).toBeNull()
    expect(await refreshing).toBeNull()
    expect(workspace.notes.value).toEqual([current])
    expect(workspace.mindMap.value).toEqual(map)
    expect(workspace.mutating.value).toBe(false)
  })

  it('persists an edit to a cloud-applied note and keeps it editable after reload', async () => {
    const received = noteFixture({
      content: '<p>Получено с другого устройства</p>',
      revision: 3,
      read_only: false,
    })
    const edited = noteFixture({
      content: '<p>Изменено после синхронизации</p>',
      revision: 4,
      read_only: false,
    })
    vi.mocked(notesApi.list)
      .mockResolvedValueOnce({
        notes: [received],
        read_only: false,
        context: { hasStages: false, stages: [] },
      })
      .mockResolvedValueOnce({
        notes: [edited],
        read_only: false,
        context: { hasStages: false, stages: [] },
      })
    vi.mocked(notesApi.mindMap).mockResolvedValue(mindMapFixture())
    vi.mocked(notesApi.update).mockResolvedValue(edited)
    const workspace = useProjectNotes(ref('project-id'), ref(null))

    await workspace.load()
    const result = await workspace.updateNote(received.id, { content: edited.content })

    expect(notesApi.update).toHaveBeenCalledWith(
      { projectId: 'project-id', stageId: null },
      received.id,
      { content: edited.content },
    )
    expect(result).toEqual(edited)
    expect(workspace.notes.value[0]?.read_only).toBe(false)

    await workspace.load()
    expect(workspace.notes.value).toEqual([edited])
    expect(workspace.readOnly.value).toBe(false)
  })
})
