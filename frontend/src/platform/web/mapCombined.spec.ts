// @vitest-environment node
import { expect, it } from 'vitest'
import { combineMaps } from './mapCombined'
import { rebaseRenderedMap } from './webDraftRebase'
import { validateMap } from '@/cloud/mapCodec'

const project = { nodeData: {id:'root', topic:'Book', children:[]} }
const stages = [{id:'s', name:'Draft', status:'активен'}, {id:'done', name:'End', status:'завершен'}]
const map = { project_id:'p', event_id:'e', stage_id:'s', annotations:{}, data:{
  nodeData:{ id:'root', topic:'Original', children:[{id:'one', topic:'Start', children:[]}] },
  arrows:[{id:'a', from:'root', to:'one'}],
  freeNodes:[{id:'free', topic:'Keep', children:[]}],
}}
it('restores stable stage IDs and preserves separate drawings and floating items', () => {
  const view = combineMaps(project, stages, [map])
  expect(view.emptyCompleted).toBe(true)
  expect(view.changes(view.data)).toEqual([])
  const changed = structuredClone(view.data)
  changed.nodeData.children[0]!.children[0]!.topic = 'Revised'
  const edit = view.changes(changed)[0]!
  expect(edit.stageId).toBe('s')
  expect(edit.data.nodeData.topic).toBe('Original')
  expect(edit.data.nodeData.children[0]).toEqual({id:'one', topic:'Revised', children:[]})
  expect(edit.data.arrows).toEqual(map.data.arrows)
  expect(edit.data.freeNodes).toEqual(map.data.freeNodes)
  expect(validateMap(edit.data, {}).size).toBe(0)
  expect(map.data.nodeData.children[0]?.topic).toBe('Start')
  changed.nodeData.topic = 'New'
  expect(view.changes(changed).map(edit => edit.stageId)).toEqual([null, 's'])
  expect(view.changes(changed, changed)).toEqual([])
})
it('keeps a merged stage change across the next edit from a combined map', () => {
  const baseline = combineMaps(project, stages, [map]).data
  const remote = structuredClone(map)
  remote.data.nodeData.children.push({ id: 'peer', topic: 'Remote', children: [] })
  const view = combineMaps(project, stages, [remote])
  const next = structuredClone(baseline)
  next.nodeData.children[0]!.children[0]!.topic = 'Local'
  const edits = view.changes(next, baseline)
  expect(edits).toHaveLength(1)
  const edit = edits[0]!
  const data = rebaseRenderedMap(edit.baseline!, remote.data, edit.data)
  expect(data.nodeData).toMatchObject({ children: [{ id: 'one', topic: 'Local' }, { id: 'peer', topic: 'Remote' }] })
  expect(data.freeNodes).toEqual(map.data.freeNodes)
})
it('preserves hidden note links but removes references to a deleted stage branch', () => {
  const hidden = {id:'hidden', from:'one', to:'free'}
  const summary = {id:'summary', parent:'free', start:0, end:0, nfprogressFreeSelf:true, label:'Keep'}
  const annotations = { free:{note_id:'note',title:'Keep',color:'',pinned:false,archived:false,sort_order:0,
    created_at:'2026-12-13T04:30:00.000000Z',metadata:{},tags:[],checklist:[]} }
  const source = {...map, annotations, data:{...map.data, freeNodes:[{...map.data.freeNodes[0]!, nfprogressNote:true}],
    arrows:[hidden, ...map.data.arrows], summaries:[summary]}}
  const view = combineMaps(project, stages, [source])
  const changed = structuredClone(view.data)
  changed.arrows = []
  const edited = view.changes(changed)[0]!.data
  expect(edited.arrows).toEqual([hidden])
  expect(edited.summaries).toEqual([summary])
  expect(validateMap(edited, annotations).get('free')).toBe('Keep')
  changed.nodeData.children[0]!.children = []
  const removed = view.changes(changed)[0]!.data
  expect(removed.arrows).toEqual([])
  expect(removed.summaries).toEqual([summary])
  expect(validateMap(removed, annotations).get('free')).toBe('Keep')
})

it('prevents loss of stage roots and edits to completed branches', () => {
  const view = combineMaps(project, stages, [map])
  const changed = structuredClone(view.data)
  changed.nodeData.topic = 'Revised'
  expect(view.changes(changed)[0]?.data.nodeData.children).toEqual([])
  changed.nodeData.topic = 'Book'
  changed.nodeData.children[1]!.children.push({id:'new', topic:'Test', children:[]})
  expect(() => view.changes(changed)).toThrow()
  changed.nodeData.children.pop()
  expect(() => view.changes(changed)).toThrow()
})

it('marks a completed stage empty only when its root has no content beyond layout', () => {
  const root = { id: 'root', topic: 'End', children: [], root: true, expanded: false, direction: 1 }
  const combined = (extra: object) => combineMaps(project, stages, [
    { ...map, stage_id: 'done', data: { nodeData: { ...root, ...extra } } },
  ])
  expect(combined({ style: {} }).emptyCompleted).toBe(true)
  const formatted = combined({ style: { color: '#2299ff' } })
  expect(formatted.emptyCompleted).toBe(false)
  expect(formatted.data.nodeData.children[1]?.nfprogressEmptyStageMap).toBeUndefined()
  expect(formatted.changes(formatted.data)).toEqual([])
  expect(combined({ topic: '✅ End' }).data.nodeData.children[1]?.topic).toBe('End')
})
