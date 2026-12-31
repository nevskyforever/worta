// @vitest-environment node
import { expect, it } from 'vitest'
import fixtures from '@/cloud/__fixtures__/mapCodecV1.json'
import { mergeMap } from './webMapChanges'

type Node = { id: string; topic: string; children: Node[]; style?: { color: string; fontSize: number } }
const node = (id: string, children: Node[] = []): Node => ({ id, topic: id, children })
const tree = (...children: Node[]) => ({ data: { nodeData: node('root', children) }, annotations: {} })

it('combines sibling moves, insertions, text and style fields without mutating drafts', () => {
  const end = { ...node('e'), style: { color: 'blue', fontSize: 12 } }
  const base = tree(node('a'), node('b'), node('c'), node('d'), end)
  const left = tree(node('b'), node('a'), node('new-left'), node('c'), node('d'),
    { ...end, style: { color: 'red', fontSize: 12 } })
  const right = tree(node('a'), node('b'), node('d'), node('c'),
    { ...end, style: { color: 'blue', fontSize: 16 } }, node('new-right'))
  left.data.nodeData.topic = 'left root'
  right.data.nodeData.topic = 'root right'
  const original = structuredClone([base, left, right])
  const result = mergeMap(base, [left, right])
  const root = result!.data.nodeData as Node
  expect(root.children.map(n => n.id)).toEqual(['b', 'a', 'new-left', 'd', 'c', 'e', 'new-right'])
  expect(root.children[5]!.style).toEqual({ color: 'red', fontSize: 16 })
  expect(root.topic).toBe('left root right')
  expect([base, left, right]).toEqual(original)
})

it('promotes new descendants of deleted nodes and discards links to missing targets', () => {
  const base = tree(node('a', [node('gone'), node('last')]), node('b'))
  const left = tree(node('a', [node('last')]), node('b'))
  const right = {
    nodeData: node('root', [node('a', [{ ...node('gone', [node('new'), node('another')]), topic: 'still deleted' }, node('last')]), node('b')]),
    arrows: [{ id: 'drop', from: 'gone', to: 'b' }, { id: 'keep', from: 'new', to: 'b' }],
  }
  expect(mergeMap(base, [left, { data: right }])).toEqual({
    data: { nodeData: node('root', [node('a', [node('new'), node('another'), node('last')]), node('b')]), arrows: [right.arrows[1]] },
  })
})

it('breaks competing parent moves without losing an independent edit', () => {
  const base = tree(node('a'), node('b'), node('c'))
  const edited = { ...node('c'), topic: 'kept' }
  const left = tree(node('b', [node('a')]), edited)
  const right = tree(node('a', [node('b')]), node('c'))
  expect(mergeMap(base, [left, right])).toEqual(tree(node('a', [node('b')]), edited))
  expect(mergeMap(base, [right, left])).toEqual(tree(node('b', [node('a')]), edited))
})

it('keeps a summary attached to its range while merging an arrow label and direction', () => {
  const base = { data: {
    nodeData: node('root', [node('a'), node('b')]),
    summaries: [{ id: 's', parent: 'root', start: 0, end: 1, label: 'group' }],
    arrows: [{ id: 'go', from: 'a', to: 'b', label: 'text', bidirectional: false }],
  } }
  const left = structuredClone(base), right = structuredClone(base)
  left.data.nodeData.children.unshift(node('x'))
  Object.assign(left.data.summaries[0]!, { start: 1, end: 2 })
  left.data.arrows[0]!.label = 'left text'
  right.data.summaries[0]!.label = 'new'
  right.data.arrows[0]!.label = 'text right'
  right.data.arrows[0]!.bidirectional = true
  const result = mergeMap(base, [left, right])
  expect(result!.data.summaries).toEqual([{ ...left.data.summaries[0], label: 'new' }])
  expect(result!.data.arrows).toEqual([{ ...right.data.arrows[0], label: 'left text right' }])
})

it('reparents floating items and keeps only links with live typed endpoints', () => {
  const p = { id: 'p', kind: 'node', x: 1, y: 1, text: 'old' }, q = { ...p, id: 'q', parentId: 'p' }
  const link = { id: 'keep', fromType: 'floating', from: 'r', toType: 'node', to: 'a' }
  const base = { data: { nodeData: node('root', [node('a')]), nfprogressFloatingItems: [p, q] } }
  const left = { data: { ...base.data, nfprogressFloatingItems: [{ ...p, x: 20 }] } }
  const right = { data: { ...base.data,
    nfprogressFloatingItems: [{ ...p, text: 'new' }, q, { ...p, id: 'r', parentId: 'q' }],
    nfprogressFloatingLinks: [link, { ...link, id: 'drop', from: 'q' }],
  } }
  expect(mergeMap(base, [left, right])!.data).toEqual({
    nodeData: base.data.nodeData, nfprogressFloatingLinks: [link],
    nfprogressFloatingItems: [{ ...p, x: 20, text: 'new' }, { ...p, id: 'r', parentId: 'p' }],
  })
})

it('merges map card annotations without inventing identities when the editor omits them', () => {
  const base = fixtures.examples[2]!.event.map!
  const left = structuredClone(base), right = structuredClone(base)
  left.data.freeNodes![0]!.topic = 'new note'
  const a = left.annotations['note-1']!, b = right.annotations['note-1']!
  a.checklist[0]!.checked = false
  a.tags.push('a')
  b.title = 'new title'
  b.checklist[0]!.text = 'new task'
  b.tags.push('b')
  const result = mergeMap(base, [left, right])
  expect(result!.data.freeNodes).toEqual(left.data.freeNodes)
  expect(result!.annotations!['note-1']).toEqual({ ...b,
    checklist: [{ id: 'check-1', checked: false, text: 'new task' }], tags: ['tag', 'a', 'b'] })
  expect(mergeMap(base, [{ data: left.data }, right])).toEqual({ data: left.data })
  b.note_id = 'different'
  expect(mergeMap(base, [left, right])).toBeNull()
})

it('leaves incompatible roots, duplicate ids and invalid references unresolved', () => {
  const base = tree(node('a'))
  expect(mergeMap(base, [base, { data: { nodeData: node('other') } }])).toBeNull()
  expect(mergeMap(base, [base, tree(node('a'), node('a'))])).toBeNull()
  expect(mergeMap(base, [base, { data: { ...base.data, arrows: [{ id: 'x', from: 'a', to: 'gone' }] } }])).toBeNull()
})
