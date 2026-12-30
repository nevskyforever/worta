// @vitest-environment node
import { expect, it } from 'vitest'
import { asAccountMasterKey } from '@/crypto'
import { openCatalogEvent, sealCatalogEvent, type CatalogEvent } from '@/cloud/accountCatalogCodec'
import vectors from '@/cloud/__fixtures__/projectMetadataV2.json'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { catalogEditUnchanged, catalogView, readCatalog, sealCatalogEdit, type CatalogEdit } from './webCatalog'

const metadata = vectors[0]!.event as ProjectMetadataEvent
const { account_id: user, device_id: device, project_id: id } = metadata.header
const amk = asAccountMasterKey(new Uint8Array(32))

async function orderHistory() {
  const second = structuredClone(metadata)
  second.header = { ...metadata.header, project_id: 'second', entity_id: 'second',
    event_id: crypto.randomUUID(), bootstrap_id: crypto.randomUUID() }
  const histories = new Map([[id, [metadata]], ['second', [second]]])
  const ids = [id, 'second']
  const {pending} = await sealCatalogEdit(amk, user, device, readCatalog([], histories), {kind:'project_order', ids})
  const initial = pending.at(-1)!
  function order(parents: CatalogEvent[], reversed = false): CatalogEvent {
    const revision = Math.max(...parents.map(parent => parent.header.revision)) + 1
    return { ...initial, payload: {ids: reversed ? [...ids].reverse() : ids}, header: {
      ...initial.header, event_id: crypto.randomUUID(), revision, generation: revision,
      operation: parents.length > 1 ? 'resolution' : 'update',
      parent_event_ids: parents.map(parent => parent.header.event_id).sort(),
    } }
  }
  function read(...changes: CatalogEvent[]) {
    return readCatalog([...pending, ...changes].map((event, index) => {
      const {account_id, device_id, entity_id, entity_type, event_id, updated_at, revision} = event.header
      return { event, descriptor: { scope: 'account', canonical_user_id: account_id, device_id, entity_id,
        entity_type, event_id, updated_at, revision, server_sequence: index + 1,
        operation: event.deleted_at ? 'delete' : 'upsert', deleted_at: event.deleted_at } }
    }), histories)
  }
  const left = order([initial], true), right = order([initial])
  right.header.device_id = crypto.randomUUID()
  return { read, order, ids, initial, left, right, resolved: order([left, right], true) }
}

it('uses the verified Desktop resolution of competing project orders as the next Web parent', async () => {
  const {read, ids, left, right, resolved} = await orderHistory()
  const opened = await openCatalogEvent(amk, user, 'project_order', 'project_order', await sealCatalogEvent(amk, resolved))
  const snapshot = read(left, right, opened)
  expect(catalogView(snapshot).order).toEqual([...ids].reverse())
  const {pending} = await sealCatalogEdit(amk, user, device, snapshot, {kind:'project_order', ids})
  expect(pending).toHaveLength(1)
  expect(pending[0]!.header).toMatchObject({operation:'update', parent_event_ids:[resolved.header.event_id], revision:4, generation:4})
  expect(catalogView(read(left, right, resolved, ...pending)).order).toEqual(ids)
})

it('keeps unresolved orders blocked and validates all resolution parents and dependencies', async () => {
  const {read, order, initial, left, right, resolved, ids} = await orderHistory()
  expect(() => read(left, right)).toThrow()
  expect(() => read(left, right, order([left]))).toThrow()
  expect(() => read(left, resolved, right)).toThrow()
  expect(() => read(left, right, left, resolved)).toThrow()
  for (const change of [
    {operation:'update' as const}, {generation:4}, {revision:4}, {account_id: crypto.randomUUID()},
    {parent_event_ids: [...resolved.header.parent_event_ids, left.header.event_id].sort()},
    {parent_event_ids: [...resolved.header.parent_event_ids, crypto.randomUUID()].sort()},
    {parent_event_ids: [...resolved.header.parent_event_ids, initial.dependencies.memberships[id]![0]!].sort()},
  ]) {
    expect(() => read(left, right, {...resolved, header:{...resolved.header, ...change}})).toThrow()
  }
  const missing = structuredClone(resolved)
  missing.dependencies.memberships[id] = [crypto.randomUUID()]
  expect(() => read(left, right, missing)).toThrow()
  const late = order([initial])
  expect(() => read(left, right, late, resolved)).toThrow()
  expect(catalogView(read(left, right, late, resolved, order([late, resolved]))).order).toEqual(ids)
})

it('bounds concurrent catalog branches even when later resolutions would cover them', async () => {
  const {read, order, initial} = await orderHistory()
  const branches = Array.from({length:64}, () => order([initial]))
  const resolved = order(branches), extra = order([initial])
  expect(() => read(...branches, resolved)).not.toThrow()
  expect(() => read(...branches, extra, resolved, order([extra, resolved]))).toThrow()
})

it('roundtrips encrypted empty folders, membership and deletion without deleting the project', async () => {
  const histories = new Map<string, ProjectMetadataEvent[]>()
  const rows: Parameters<typeof readCatalog>[0] = []
  const read = () => readCatalog(rows, histories)
  async function edit(change: CatalogEdit) {
    const {items, pending} = await sealCatalogEdit(amk, user, device, read(), change)
    for (const [i, {event:d, object}] of items.entries()) {
      const event = await openCatalogEvent(amk, user, d.entity_id, pending[i]!.header.entity_type, object)
      expect(event).toEqual(pending[i])
      rows.push({event, descriptor:{...d, device_id:device, server_sequence:rows.length + 1}})
    }
    return catalogView(read())
  }
  expect((await edit({kind:'folder', id:'F1', name:'Проза'})).order).toEqual([])
  histories.set(id, [metadata])
  expect((await edit({kind:'folder_membership', id, folder:'F1'})).membership.get(id)).toBe('F1')
  await expect(edit({kind:'project_order', ids:[id,id]})).rejects.toThrow()
  await expect(edit({kind:'folder_membership', id, folder:'F2'})).rejects.toThrow()
  expect((await edit({kind:'folder', id:'F1', name:null}))).toEqual({folders:[], membership:new Map(), order:[id]})
  expect(() => readCatalog([...rows, rows[0]!], histories)).toThrow()
  expect(() => readCatalog(rows, new Map())).toThrow()
  rows[0]!.descriptor.canonical_user_id = device
  expect(read).toThrow()
})

it('rebases only independent moves, preserving concurrent folder and project order changes', async () => {
  const snapshot = readCatalog([], new Map([[id, [metadata]]]))
  async function apply(edit: CatalogEdit) {
    const {pending} = await sealCatalogEdit(amk, user, device, snapshot, edit)
    for (const event of pending) snapshot.heads.set(event.header.entity_type + ':' + event.header.entity_id, event)
    return { ...snapshot, heads: new Map(snapshot.heads) }
  }
  await apply({kind:'folder', id:'F1', name:'Проза'})
  const initial = await apply({kind:'folder', id:'F2', name:'Книги'})
  const move = {id, folder:'F1'}
  const reorder: CatalogEdit = {kind:'project_order', ids:[id], move}
  const renamed = await apply({kind:'folder', id:'F2', name:'Планы'})
  expect(catalogEditUnchanged(initial, renamed, reorder)).toBe(true)
  expect(catalogEditUnchanged(initial, renamed, {kind:'folder_membership', id, folder:'F2'})).toBe(false)
  const moved = await apply({kind:'folder_membership', ...move})
  expect(catalogEditUnchanged(initial, moved, reorder)).toBe(false)
  const reordered = await apply({kind:'project_order', ids:[id]})
  expect(catalogEditUnchanged(moved, reordered, reorder)).toBe(false)
  expect(catalogEditUnchanged(moved, reordered, {kind:'folder_membership', id, folder:null})).toBe(true)
  const changedSource = await apply({kind:'folder', id:'F1', name:'Романы'})
  expect(catalogEditUnchanged(moved, changedSource, {kind:'folder_membership', id, folder:null})).toBe(false)
})
