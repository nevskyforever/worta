import { beforeEach, expect, it, vi } from 'vitest'
import { loadDesktopSearch } from './desktop'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
beforeEach(() => invoke.mockReset())

const project = { projectId: 'p', projectName: 'Книга', stageId: null, stageName: null }
const stage = { ...project, stageId: 's', stageName: 'Глава' }
const note = {
  id: 'one', title: 'План', source_type: 'project', content_format: 'html', tags: ['мир'],
  content: '<p>Зима</p><script>hidden</script>', checklist: [{ text: 'Уточнить' }],
}

it('reads all Desktop materials once and uses the note IDs of the destination list', async () => {
  invoke.mockResolvedValue({
    partial: false,
    owners: [
      { scope: project, document: null, notes: [note], map: null },
      {
        scope: stage,
        document: { id: 'd', title: 'Встреча', body: 'Снежинка\n\n' },
        map: {
          nodeData: { id: 'root', topic: 'Глава', children: [{ id: 'child', topic: 'Озеро' }] },
          freeNodes: [{ id: 'card', topic: 'Камыш' }],
        },
        notes: [{
          id: 'two', source_type: 'mindmap', content_format: 'plain', title: '', tags: [],
          source_node_id: 'card', content: 'Камыш', checklist: [],
        }],
      },
    ],
  })
  const { entries, partial } = await loadDesktopSearch(new AbortController().signal)
  expect(invoke).toHaveBeenCalledExactlyOnceWith('load_search_snapshot')
  expect(partial).toBe(false)
  expect(entries).toMatchObject([
    { kind: 'project', title: 'Книга' },
    { kind: 'note', noteId: 'project:p:one', title: 'План', body: expect.stringMatching(/^Зима\s+Уточнить$/), tags: ['мир'] },
    { kind: 'stage', title: 'Глава' },
    { kind: 'document', documentId: 'd', title: 'Книга: Глава · Встреча', body: 'Снежинка' },
    { kind: 'note', noteId: 'two', stageId: 's', title: 'Камыш', tags: ['карта'] },
    { kind: 'map', nodeId: 'root', title: 'Глава' },
    { kind: 'map', nodeId: 'child', title: 'Озеро' },
    { kind: 'map', nodeId: 'card', body: 'Камыш', tags: ['карта'] },
  ])
})

it('preserves partial reads and discards results after the search closes', async () => {
  invoke.mockResolvedValue({ partial: true, owners: [] })
  const controller = new AbortController()
  await expect(loadDesktopSearch(controller.signal)).resolves.toEqual({ partial: true, entries: [] })
  const pending = loadDesktopSearch(controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await expect(loadDesktopSearch(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(invoke).toHaveBeenCalledTimes(2)
})
