// @vitest-environment node
import { expect, it } from 'vitest'
import { asAccountMasterKey } from '@/crypto'
import { openCatalogEvent } from '@/cloud/accountCatalogCodec'
import vectors from '@/cloud/__fixtures__/projectMetadataV2.json'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { catalogView, readCatalog, sealCatalogEdit, type CatalogEdit } from './webCatalog'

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
