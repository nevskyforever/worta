// @vitest-environment node
import { expect, it } from 'vitest'
import { asAccountMasterKey } from '@/crypto'
import { openCatalogEvent } from '@/cloud/accountCatalogCodec'
import vectors from '@/cloud/__fixtures__/projectMetadataV2.json'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { catalogEditUnchanged, catalogView, readCatalog, sealCatalogEdit, type CatalogEdit } from './webCatalog'

const metadata = vectors[0]!.event as ProjectMetadataEvent
const { account_id: user, device_id: device, project_id: id } = metadata.header
const amk = asAccountMasterKey(new Uint8Array(32))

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
