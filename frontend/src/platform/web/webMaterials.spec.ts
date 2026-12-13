// @vitest-environment node
import { expect, it } from 'vitest'
import { generateAccountMasterKey } from '@/crypto'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import vectors from '@/cloud/__fixtures__/projectMetadataV2.json'
import type { BrowserCloudProjectRead } from './cloudRead'
import { sealWebMaterial, type MaterialEdit } from './materialAuthor'
import { appendWebMaterial, emptyMaterials, resourceDates } from './webMaterials'

const {header, metadata} = vectors[0]!.event as ProjectMetadataEvent
const projectId = header.project_id
const scope = { accountId: 'local', canonicalUserId: header.account_id, deviceId: crypto.randomUUID() }
const cases: MaterialEdit[] = [
  {kind: 'note', projectId, stageId: null, cursor: 1, eventId: crypto.randomUUID(), create: true,
    noteId: crypto.randomUUID(), title: 'Private', content: 'Draft', checklist: [], pinned: false, tags: []},
  {kind: 'map', projectId, stageId: null, cursor: 1, eventId: crypto.randomUUID(),
    data: { nodeData: {id: 'root', topic: 'Private', children: []} }},
  {kind: 'document', projectId, stageId: null, cursor: 1, eventId: crypto.randomUUID(),
    title: 'Private', content: {type:'doc', content:[{type:'paragraph'}]}},
]

it.each(cases)('checks dependencies, identity and the exact parent for $kind', async edit => {
  const amk = await generateAccountMasterKey()
  const materials = emptyMaterials()
  const read: BrowserCloudProjectRead = { kind: 'metadata_only', cursor: 1, projectId, metadata: metadata!,
    planHead: { header, epoch: 2 }, materials, ready: false, declarationAllowed: false, writerAuthorized: false }
  const created = await sealWebMaterial(scope, read, edit, amk)
  expect(created.parentId).toBeNull()
  const { event, object } = created.item
  const wire = { ...event, device_id: scope.deviceId, server_sequence: 2 }
  expect(JSON.stringify(wire)).not.toContain('Private')
  await expect(appendWebMaterial(amk, materials, { ...header, event_id: crypto.randomUUID() }, undefined, wire, object)).rejects.toThrow()
  await expect(appendWebMaterial(amk, materials, header, undefined, { ...wire, device_id: crypto.randomUUID() }, object)).rejects.toThrow()
  await expect(appendWebMaterial(amk, materials, header, undefined, { ...wire, revision: 2 }, object)).rejects.toThrow()
  expect(materials.heads).toEqual([])
  await appendWebMaterial(amk, materials, header, undefined, wire, object)
  await expect(appendWebMaterial(amk, materials, header, undefined, wire, object)).rejects.toThrow()
  const next = { ...edit, create: false, archived: true, color: 'red', sortOrder: 3, eventId: crypto.randomUUID(), cursor: 2 }
  await expect(sealWebMaterial(scope, read, next, amk)).rejects.toThrow()
  const updated = await sealWebMaterial(scope, { ...read, cursor: 2 }, next, amk)
  expect(updated.parentId).toBe(edit.eventId)
  const update = { ...updated.item.event, device_id: scope.deviceId, server_sequence: 3 }
  const damaged = structuredClone(updated.item.object)
  damaged.ciphertext[0]! ^= 1
  await expect(appendWebMaterial(amk, materials, header, undefined, update, damaged)).rejects.toThrow()
  expect(materials.heads).toEqual([wire])
  await appendWebMaterial(amk, materials, header, undefined, update, updated.item.object)
  expect(materials.heads).toEqual([update])
  expect(resourceDates(materials.heads)).toEqual({
    notes_updated_at: edit.kind === 'document' ? null : update.updated_at,
    mindmap_updated_at: edit.kind === 'map' ? update.updated_at : null,
  })
  if (next.kind === 'note') {
    expect(materials.notes[0]).toMatchObject({ archived: true, color: 'red', sort_order: 3 })
    const remove = { ...next, cursor: 3, remove: true, eventId: crypto.randomUUID() }
    const deleted = await sealWebMaterial(scope, { ...read, cursor: 3 }, remove, amk)
    const tombstone = { ...deleted.item.event, device_id: scope.deviceId, server_sequence: 4 }
    await appendWebMaterial(amk, materials, header, undefined, tombstone, deleted.item.object)
    expect(materials.notes).toEqual([])
    expect(materials.heads).toEqual([tombstone])
    expect(resourceDates(materials.heads).notes_updated_at).toBe(tombstone.updated_at)
    await expect(sealWebMaterial(scope, { ...read, cursor: 4 }, { ...next, cursor: 4 }, amk)).rejects.toThrow()
  }
})

it('rejects a substituted map note identity before publishing', async () => {
  const materials = emptyMaterials()
  const read: BrowserCloudProjectRead = { kind: 'metadata_only', cursor: 1, projectId, metadata: metadata!,
    planHead: { header, epoch: 2 }, materials, ready: false, declarationAllowed: false, writerAuthorized: false }
  const amk = await generateAccountMasterKey()
  await expect(sealWebMaterial(scope, read, {
    kind: 'map', projectId, stageId: null, cursor: 1, eventId: crypto.randomUUID(),
    data: { nodeData: { id: 'root', topic: 'Root', children: [] },
      freeNodes: [{ id: 'sticky', topic: 'Text', children: [], nfprogressNote: true }] },
    annotations: { sticky: { note_id: 'substituted' } },
  }, amk)).rejects.toMatchObject({code: 'stale_authority'})
})
