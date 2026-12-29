// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import projects from '@/cloud/__fixtures__/projectMetadataV2.json'
import stages from '@/cloud/__fixtures__/stageCodecV1.json'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import type { StructuralEvent } from '@/cloud/stageCodec'
import { QuickNoteCleanupError } from '@/core/repositories/notes'
import { generateAccountMasterKey } from '@/crypto'
import { BrowserCloudAccountSession } from './cloudAccountSession'
import type { BrowserCloudProjectRead } from './cloudRead'
import type { NativeLegacyNote } from './localAuthorityRecords'
import { mapAnnotationsForSave } from './mapNotes'
import { quickNoteTargets, transferQuickNote } from './quickNoteTransfer'
import { appendWebMaterial, emptyMaterials } from './webMaterials'

const { header, metadata } = projects[0]!.event as ProjectMetadataEvent
const stage = stages.event as StructuralEvent
const projectId = header.project_id
const stageId = stage.header.entity_id
const note = { id: crypto.randomUUID(), content: '  Строка\n<b>текст</b>  ', createdAt: new Date(header.updated_at).toISOString() }
const gate = { document: false, note: true, stage: false, map: false }
afterEach(() => vi.restoreAllMocks())

function setup() {
  const session = new BrowserCloudAccountSession()
  const controller = new AbortController()
  const status = vi.spyOn(session, 'status', 'get').mockReturnValue('unlocked')
  const capabilities = vi.spyOn(session, 'materialCapabilities').mockResolvedValue(gate)
  const view: BrowserCloudProjectRead = {
    kind: 'materials', cursor: 3, projectId, metadata: { ...metadata!, stages_enabled: true },
    planHead: { header, epoch: 2 }, ready: false, writerAuthorized: false, declarationAllowed: false,
    structure: { stages: [stage], order: { ...stage, stage: null, stage_ids: [stageId] } },
    materials: emptyMaterials(),
  }
  const read = vi.spyOn(session, 'readCloudProject').mockResolvedValue(view)
  return { session, controller, signal: controller.signal, status, capabilities, view, read }
}

it.each([null, stageId])('encrypts the project or stage note and recognizes only its verified retry (%s)', async stageId => {
  const { session, signal, view, read } = setup()
  const amk = await generateAccountMasterKey()
  const scope = { accountId: 'local', canonicalUserId: header.account_id, deviceId: crypto.randomUUID() }
  Object.assign(session, {
    unlockedSync: () => ({ scope, signal, check: () => signal.throwIfAborted(),
      lease: { use: (fn: (value: typeof amk) => unknown) => fn(amk) },
      request: (send: (token: string) => Promise<unknown>) => send('test') }),
  })
  const data = { nodeData: { id: 'root', topic: 'Project', children: [] },
    freeNodes: [{ id: 'card', topic: 'Map note', children: [], nfprogressNote: true }] }
  view.materials!.maps.push({ project_id: projectId, stage_id: null, event_id: crypto.randomUUID(),
    data, annotations: await mapAnnotationsForSave(data) })
  const push = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, __, items, pin) => {
    expect(pin).toMatchObject({ cursor: 3, parentId: null })
    expect(items).toHaveLength(1)
    const { event, object } = items[0]!
    expect(event).toMatchObject({ event_id: note.id, entity_id: note.id, project_id: projectId, revision: 1 })
    expect(JSON.stringify(items)).not.toContain('Строка')
    const next = structuredClone(view)
    await appendWebMaterial(amk, next.materials!, header, next.structure,
      { ...event, device_id: scope.deviceId, server_sequence: 4 }, object)
    read.mockResolvedValue({ ...next, cursor: 4 })
    return { protocol_version: 3, encrypted_sync_version: 3, results: [], current_cursor: 4 }
  })
  let inbox: Awaited<ReturnType<typeof encryptedSyncV3Api.quickNotes>> = null
  vi.spyOn(encryptedSyncV3Api, 'quickNotes').mockImplementation(async () => structuredClone(inbox))
  const save = vi.spyOn(encryptedSyncV3Api, 'saveQuickNotes').mockImplementation(async (_, revision, object) => {
    inbox = structuredClone({ revision, object })
  })
  const target = { projectId, stageId }
  await session.saveQuickNote(note, signal)
  save.mockRejectedValueOnce(new Error('disconnected'))
  await expect(session.moveQuickNote(note, target, signal)).rejects.toBeInstanceOf(QuickNoteCleanupError)
  expect(await session.listQuickNotes(signal)).toEqual([note])
  const result = await session.moveQuickNote(note, target, signal)
  expect(await session.listQuickNotes(signal)).toEqual([])
  expect(result?.materials?.notes).toMatchObject([{ id: note.id, stage_id: stageId, title: '',
    content: note.content, content_format: 'plain', sort_order: 1 }])
  expect(new Date(result!.materials!.notes[0]!.created_at).toISOString()).toBe(note.createdAt)
  await expect(transferQuickNote(session, note, target, signal)).resolves.toEqual(result)
  await expect(transferQuickNote(session, { ...note, content: 'changed' }, target, signal)).rejects.toThrow()
  result!.materials!.heads[0]!.event_id = crypto.randomUUID()
  await expect(transferQuickNote(session, note, target, signal)).rejects.toThrow()
  expect(push).toHaveBeenCalledOnce()
})

it('omits completed or read-only destinations and rechecks the selected target before writing', async () => {
  const { session, signal, view } = setup()
  const write = vi.spyOn(session, 'saveWebMaterial')
  expect(quickNoteTargets(view)).toEqual({ id: projectId, name: metadata!.name,
    stages: [{ id: stageId, name: stage.stage!.name }] })
  expect(quickNoteTargets({ ...view, planHead: undefined })).toBeNull()
  view.structure!.stages[0] = { ...stage, stage: { ...stage.stage!, status: 'завершен' } }
  expect(quickNoteTargets(view)?.stages).toEqual([])
  await expect(transferQuickNote(session, note, { projectId, stageId }, signal)).rejects.toThrow()
  await expect(transferQuickNote(session, note, { projectId, stageId: 'missing' }, signal)).rejects.toThrow()
  view.metadata.status = 'завершен'
  expect(quickNoteTargets(view)).toBeNull()
  await expect(transferQuickNote(session, note, { projectId }, signal)).rejects.toThrow()
  expect(write).not.toHaveBeenCalled()
})

it('preserves the source on reader refusal, missing confirmation, cancellation or session lock', async () => {
  const { session, signal, view, capabilities, status, controller } = setup()
  const write = vi.spyOn(session, 'saveWebMaterial').mockResolvedValue(view)
  const move = () => transferQuickNote(session, note, { projectId }, signal)
  capabilities.mockResolvedValueOnce({ ...gate, note: false })
  await expect(move()).rejects.toThrow()
  expect(write).not.toHaveBeenCalled()
  await expect(move()).rejects.toThrow()
  status.mockReturnValueOnce('locked')
  await expect(move()).rejects.toMatchObject({ code: 'key_locked' })
  controller.abort()
  await expect(move()).rejects.toMatchObject({ name: 'AbortError' })
  expect(write).toHaveBeenCalledOnce()
})

it('uses the existing recovery writer and checks the decrypted owner and text before confirming', async () => {
  const { session, signal, view, read } = setup()
  read.mockResolvedValue({ ...view, planHead: undefined, materials: undefined })
  const recovered = { cursor: 5, project: { ...metadata!, id: projectId, created_at: null, updated_at: null, payload: {} },
    stages: [{ id: stageId, name: stage.stage!.name, portable: stage.stage! }], notes: [], maps: [], documents: [],
    games: [], progress: [], accountGame: null }
  vi.spyOn(session, 'readRecoveryProject').mockResolvedValue(recovered)
  const saved: NativeLegacyNote = { id: note.id, project_id: projectId, stage_id: stageId, source_type: 'project',
    source_map_id: null, source_node_id: null, title: '', content: note.content, content_format: 'plain',
    checklist: [], color: 'default', tags: [], pinned: false, archived: false, metadata: {}, sort_order: 0,
    created_at: header.updated_at, updated_at: header.updated_at, revision: 1 }
  const write = vi.spyOn(session, 'saveMaterial')
    .mockResolvedValueOnce({ ...recovered, cursor: 6, notes: [{ ...saved, stage_id: null }] })
    .mockResolvedValue({ ...recovered, cursor: 6, notes: [saved] })
  const move = () => transferQuickNote(session, note, { projectId, stageId }, signal)
  await expect(move()).rejects.toThrow()
  await expect(move()).resolves.toBeUndefined()
  expect(write).toHaveBeenCalledWith(expect.objectContaining({ cursor: 5, kind: 'note', noteId: note.id,
    eventId: note.id, stageId, content: note.content, create: true }), signal)
})
