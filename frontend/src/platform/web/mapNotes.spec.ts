// @vitest-environment node
import { expect, it } from 'vitest'
import { mapAnnotationsForSave, mapCards, patchMapNote } from './mapNotes'
import { validateMap } from '@/cloud/mapCodec'

it('keeps one Desktop identity across both representations and repairs references on removal', async () => {
  const data = {
    nodeData: { id: 'root', topic: 'Project', children: [] },
    freeNodes: [{ id: 'branch', topic: '', children: [
      { id: 'sticky', topic: 'Draft', nfprogressNote: true, children: [] },
      { id: 'other', topic: 'Other', children: [] },
    ] }],
    nfprogressFloatingItems: [{ id: 'sticky', kind: 'note', text: 'Draft', x: 40, y: 30 }],
    summaries: [{ id: 's', parent: 'branch', start: 0, end: 1, label: '' }],
    arrows: [{ id: 'a', from: 'sticky', to: 'root' }],
  }
  const createdAt = '2026-12-13T04:05:06.000Z'
  const annotations = await mapAnnotationsForSave(data, {}, createdAt)
  expect(await mapAnnotationsForSave(data, {}, createdAt)).toEqual(annotations)
  const map = { project_id: 'p', event_id: 'e', stage_id: 'stage', data, annotations }
  expect(mapCards(map)).toMatchObject([{ id: 'mindmap-964a9431ff491fd7e0d7436ea1ed', content: 'Draft', stage_id: 'stage' }])
  const changed = patchMapNote(map, 'sticky', {content: 'Edited', pinned: true}, {})
  expect(mapCards({...map, ...changed})).toMatchObject([{content: 'Edited', pinned: true}])
  expect(await mapAnnotationsForSave(changed.data, changed.annotations)).toEqual(changed.annotations)
  const removed = patchMapNote(map, 'sticky', {}, {remove:true})
  expect(validateMap(removed.data, removed.annotations).size).toBe(0)
  expect(removed.data.arrows).toEqual([])
  expect(removed.data.summaries).toMatchObject([{start:0, end:0}])
  expect(mapCards(map)[0]?.content).toBe('Draft')
  await expect(mapAnnotationsForSave({...data, nfprogressFloatingItems: [{...data.nfprogressFloatingItems[0], text:'Conflict'}]})).rejects.toThrow()
})
