// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { decryptObjectBytes, generateAccountMasterKey } from '@/crypto'
import { ApiError } from '@/api/client'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { webMaterialAdmission } from './materialAdmission'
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

it.each(cases)('compresses $kind only for an admitted writer and reopens the authenticated material', async edit => {
  const amk = await generateAccountMasterKey()
  const materials = emptyMaterials()
  const read: BrowserCloudProjectRead = { kind: 'metadata_only', cursor: 1, projectId, metadata: metadata!,
    planHead: { header, epoch: 2 }, materials, ready: false, declarationAllowed: false, writerAuthorized: false }
  const text = 'Несколько строк с пробелами и оформлением 📜. '.repeat(60)
  const large = edit.kind === 'document' ? { ...edit, content: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text }] }] } }
    : edit.kind === 'map' ? { ...edit, data: { nodeData: { id: 'root', topic: 'Private',
      children: Array.from({ length: 60 }, (_, i) => ({ id: 'id' + i, topic: 'Узел ' + i, children: [] })) } } }
    : { ...edit, content: text }
  const { item } = await sealWebMaterial(scope, read, large, amk,
    async () => ({ compression_id1: true, document_delta_v1: false }))
  const raw = await decryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId,
    entityId: item.event.entity_id, entityType: edit.kind }, item.object)
  expect(raw[11]).toBe(1)
  const wire = { ...item.event, device_id: scope.deviceId, server_sequence: 2 }
  await appendWebMaterial(amk, materials, header, undefined, wire, item.object)
  expect(materials.heads).toEqual([wire])
  expect(JSON.stringify(materials)).toContain(edit.kind === 'map' ? 'Узел 59' : text)
})

it('scopes format grants to a batch, preserves unregistered sessions and stays compatible with older servers', async () => {
  const denied = { compression_id1: false, document_delta_v1: false }
  const granted = { compression_id1: true, document_delta_v1: true }
  const writer = vi.spyOn(encryptedSyncV3Api, 'materialWriter').mockResolvedValueOnce(denied)
    .mockResolvedValueOnce(granted).mockResolvedValueOnce(denied)
    .mockRejectedValueOnce(new ApiError(404, 'missing_route', 'Older server'))
    .mockRejectedValueOnce(new ApiError(401, 'unauthorized', 'Expired'))
  const compression = vi.spyOn(encryptedSyncV3Api, 'compressionReaderCapabilities').mockResolvedValueOnce()
    .mockRejectedValueOnce(new ApiError(409, 'sync_device_not_registered', 'Unregistered'))
  const reader = vi.spyOn(encryptedSyncV3Api, 'documentDeltaReader').mockResolvedValueOnce()
  const signal = new AbortController().signal
  const batch = () => webMaterialAdmission(scope.deviceId, send => send('token'), signal)
  try {
    const admit = batch()
    expect(await Promise.all([admit(true), admit(true)])).toEqual([granted, granted])
    expect(writer).toHaveBeenCalledTimes(2)
    expect(writer).toHaveBeenCalledWith('token', scope.deviceId, true, true, signal)
    expect(await batch()(true)).toEqual(denied)
    expect(await batch()(false)).toEqual(denied)
    await expect(batch()(true)).rejects.toMatchObject({ status: 401 })
    expect(compression).toHaveBeenCalledTimes(2)
    expect(reader).toHaveBeenCalledTimes(1)
  } finally { writer.mockRestore(); compression.mockRestore(); reader.mockRestore() }
})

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
