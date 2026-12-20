// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { encryptedSyncV3Api, type V3MetadataPushItem } from '@/api/encryptedSyncV3'
import { generateAccountMasterKey } from '@/crypto'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import vectors from '@/cloud/__fixtures__/projectMetadataV2.json'
import { BrowserCloudAccountSession } from './cloudAccountSession'
import type { BrowserCloudProjectRead } from './cloudRead'
import { sealWebMaterial, type MaterialEdit } from './materialAuthor'
import { appendWebMaterial, emptyMaterials } from './webMaterials'
import { canRenameFolder, rebaseProject, rebaseStage } from './webDraftRebase'
import type { WebCatalog } from './webCatalog'
import type { StageEdit } from './stageAuthor'

const {header, metadata} = vectors[0]!.event as ProjectMetadataEvent
const projectId = header.project_id
const scope = { accountId: 'local', canonicalUserId: header.account_id, deviceId: crypto.randomUUID() }
const early = '2026-12-17T17:00:00.000000Z'
const later = '2026-12-17T17:01:00.000000Z'
const last = '2026-12-17T17:02:00.000000Z'
const initial: BrowserCloudProjectRead = {
  kind: 'materials', cursor: 1, projectId, metadata: { ...metadata!, name: 'Initial', unit: 'symbols', goal: 500 },
  planHead: { header, epoch: 2 }, ready: false, writerAuthorized: false, declarationAllowed: false,
  materials: emptyMaterials(),
}
afterEach(() => vi.restoreAllMocks())

async function setup() {
  const amk = await generateAccountMasterKey()
  vi.spyOn(encryptedSyncV3Api, 'materialWriter').mockResolvedValue({ compression_id1: true, document_delta_v1: false })
  const session = new BrowserCloudAccountSession()
  const abort = new AbortController()
  const signal = abort.signal
  let view = structuredClone(initial)
  const read = () => structuredClone(view)
  Object.assign(session, {
    unlockedSync: () => ({ scope, signal, check: () => signal.throwIfAborted(),
      lease: { use: (fn: (value: typeof amk) => unknown) => fn(amk) },
      request: (send: (token: string) => Promise<unknown>) => send('test') }),
    readCloudProject: async () => read(),
    materialCapabilities: async () => ({ note: true, document: true, map: true }),
  })
  async function accept({ event, object }: V3MetadataPushItem) {
    const next = read()
    await appendWebMaterial(amk, next.materials!, header, undefined, {
      ...event, device_id: scope.deviceId, server_sequence: next.cursor + 1,
    }, object)
    view = { ...next, cursor: next.cursor + 1 }
  }
  async function append(edit: MaterialEdit) {
    const sealed = await sealWebMaterial(scope, view, edit, amk)
    await accept(sealed.item)
  }
  const push = vi.spyOn(encryptedSyncV3Api, 'pushWorkspace').mockImplementation(async (_, __, items, pin) => {
    expect(pin.cursor).toBe(view.cursor)
    expect(pin.parentId).toBe(view.materials!.heads[0]?.event_id)
    expect(items).toHaveLength(1)
    await accept(items[0]!)
    return {protocol_version: 3, encrypted_sync_version: 3, results: [], current_cursor: view.cursor}
  })
  return {session, signal, abort, read, append, accept, push}
}

const note: Extract<MaterialEdit, {kind: 'note'}> = {
  kind: 'note', projectId, stageId: null, cursor: 1, eventId: crypto.randomUUID(), create: true,
  noteId: crypto.randomUUID(), title: 'Private', content: 'Draft', checklist: [], pinned: false, tags: [], editedAt: early,
}
const doc: Extract<MaterialEdit, {kind: 'document'}> = {
  kind: 'document', projectId, stageId: null, cursor: 1, eventId: crypto.randomUUID(),
  title: 'Private', content: {type: 'doc', content:[{type:'paragraph'}]}, editedAt: early,
}
const map: Extract<MaterialEdit, {kind: 'map'}> = {
  kind: 'map', projectId, stageId: null, cursor: 1, eventId: crypto.randomUUID(),
  data: { nodeData: { id: 'root', topic: 'Private', children: [] } }, editedAt: early,
}
function change(edit: MaterialEdit, editedAt: string, value: string): MaterialEdit {
  const fields = {cursor: 2, eventId: crypto.randomUUID(), editedAt}
  if (edit.kind === 'note') return {...edit, ...fields, create: false, content: value}
  if (edit.kind === 'map') return {...edit, ...fields, data: {nodeData: {id:'root', topic:value, children:[]}}}
  return {...edit, ...fields, content: {type:'doc', content:[{type:'paragraph', content:[{type:'text', text:value}]}]}}
}

it.each([note, doc, map])('re-pins a newer $kind edit after a refused cursor and requires an authenticated echo', async base => {
  const {session, signal, append, read, push} = await setup()
  await append(base)
  const baseline = read()
  const draft = change(base, last, 'New draft')
  push.mockImplementationOnce(async () => {
    await append(change(base, later, 'Previously uploaded'))
    throw new ApiError(409, 'workspace_snapshot_changed', '')
  })
  const log = vi.spyOn(session.diagnostics, 'record')
  const result = await session.saveWebMaterial(draft, signal, [], baseline)
  expect(push).toHaveBeenCalledTimes(2)
  expect(result.cursor).toBe(4)
  expect(result.materials!.heads[0]).toMatchObject({ event_id: draft.eventId, revision: 3, updated_at: last })
  expect(JSON.stringify(result.materials)).toContain('New draft')
  expect(log.mock.calls.some(row => row[1] === 'conflict_resolution' && row[2] === 'succeeded')).toBe(true)
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/New draft|Previously uploaded|Private/)
  expect(await session.saveWebMaterial(draft, signal, [], baseline)).toEqual(result)
  expect(push).toHaveBeenCalledTimes(2)
})

it.each([note, doc, map])('keeps an older $kind draft and refuses to replace a newer remote edit', async base => {
  const {session, signal, append, read, push} = await setup()
  await append(base)
  const baseline = read(), draft = change(base, later, 'Still editing'), copy = structuredClone(draft)
  await append(change(base, last, 'Current'))
  await expect(session.saveWebMaterial(draft, signal, [], baseline)).rejects.toMatchObject({code: 'server_changed'})
  expect(push).not.toHaveBeenCalled()
  expect(draft).toEqual(copy)
})

it('preserves independent edits to the same note', async () => {
  const {session, signal, append, read} = await setup()
  await append(note)
  const baseline = read()
  await append({...note, cursor:2, create:false, eventId:crypto.randomUUID(), editedAt:last, title:'Renamed remotely'})
  const result = await session.saveWebMaterial(change(note, later, 'Local content'), signal, [], baseline)
  expect(result.materials!.notes[0]).toMatchObject({title:'Renamed remotely', content:'Local content'})
})

it('accepts a lost response only after verifying the exact merged event', async () => {
  const {session, signal, append, read, accept, push} = await setup()
  await append(note)
  const baseline = read()
  await append({...note, cursor:2, create:false, eventId:crypto.randomUUID(), editedAt:later, title:'Updated title'})
  push.mockImplementationOnce(async (_, __, items) => {
    await accept(items[0]!)
    throw new ApiError(0, 'request_timeout', '')
  })
  const result = await session.saveWebMaterial(change(note, last, 'New text'), signal, [], baseline)
  expect(push).toHaveBeenCalledTimes(1)
  expect(result.materials!.notes[0]).toMatchObject({ title: 'Updated title', content: 'New text' })
})

it('bounds retries, keeps reader gates and never replays a deletion over an edit', async () => {
  const {session, signal, append, read, push} = await setup()
  await append(note)
  const baseline = read(), draft = change(note, last, 'Edited')
  push.mockRejectedValue(new ApiError(409, 'workspace_snapshot_changed', ''))
  await expect(session.saveWebMaterial(draft, signal, [], baseline)).rejects.toMatchObject({code: 'workspace_snapshot_changed'})
  expect(push).toHaveBeenCalledTimes(2)
  push.mockRejectedValue(new ApiError(409, 'workspace_readers_not_ready', ''))
  await expect(session.saveWebMaterial(draft, signal, [], baseline)).rejects.toMatchObject({code: 'workspace_readers_not_ready'})
  expect(push).toHaveBeenCalledTimes(3)
  await append(change(note, later, 'A remote edit'))
  await expect(session.saveWebMaterial({...note, eventId:crypto.randomUUID(), cursor:2, create:false, remove:true,
    editedAt:last}, signal, [], baseline)).rejects.toMatchObject({code: 'server_changed'})
  expect(push).toHaveBeenCalledTimes(3)
})

it('does not reissue an ambiguous upload or retry with a revoked session', async () => {
  const {session, signal, append, read, push, abort} = await setup()
  await append(note)
  const draft = change(note, later, 'A draft')
  push.mockRejectedValueOnce(new ApiError(0, 'request_timeout', ''))
  await expect(session.saveWebMaterial(draft, signal, [], read())).rejects.toMatchObject({code: 'request_timeout'})
  expect(push).toHaveBeenCalledTimes(1)
  push.mockImplementationOnce(async () => {
    abort.abort()
    throw new ApiError(409, 'workspace_snapshot_changed', '')
  })
  await expect(session.saveWebMaterial(draft, signal, [], read())).rejects.toThrow()
  expect(push).toHaveBeenCalledTimes(2)
})

it('retains the remote goal during rename and rejects structural changes and cross-owner edits', () => {
  const current = { ...initial, cursor: 2, metadata: { ...initial.metadata, goal: 900 },
    planHead: {epoch:2, header: {...header, revision: header.revision + 1, event_id:crypto.randomUUID(), updated_at:later}} }
  const rename = (snapshot: BrowserCloudProjectRead) => rebaseProject(initial, snapshot, 'New name',
    {unit:'symbols', deadline:null, personal_goal:0, goal:500}, last)
  expect(rename(current)).toMatchObject({name:'New name', plan:{goal:900}})
  expect(() => rename({...current, metadata:{...current.metadata, unit:'pages'}})).toThrow()
  expect(() => rename({...current, planHead:{...current.planHead, epoch:4}})).toThrow()
  expect(() => rename({...current, projectId:'elsewhere'})).toThrow()
})

it('re-pins only compatible stage edits and never revives a deleted stage', () => {
  const stageId = crypto.randomUUID()
  const view = (goal: number, cursor: number) => ({
    ...initial, cursor, structure:{order:null, stages:[{
      header:{ entity_id:stageId, event_id:crypto.randomUUID(), revision:cursor, updated_at:later },
      stage:{name:'Part one', unit:'symbols', status:'активен', deadline:null, goal, personal_goal:0, created_at:early},
    }]},
  } as unknown as BrowserCloudProjectRead)
  const edit: StageEdit = {projectId, stageId, cursor:2, eventId:crypto.randomUUID(), orderEventId:crypto.randomUUID(),
    updatedAt:last, create:false, deadline:null, goal:100, name:'New stage name', personalGoal:0}
  const prior = view(100, 2)
  expect(rebaseStage(prior, view(200, 3), edit)).toMatchObject({cursor:3, goal:200, name:'New stage name'})
  expect(() => rebaseStage(prior, {...initial,cursor:3}, edit)).toThrow()
})

it('allows a later rename of the same live folder only', () => {
  const catalog = (revision: number, deleted = false) => ({heads:new Map([['folder:id', {
    header:{account_id:'owner', revision, updated_at:later}, payload:deleted ? null : {name:'Folder'},
    deleted_at:deleted ? later : null,
  }]])} as unknown as WebCatalog)
  expect(canRenameFolder(catalog(1), catalog(2), 'id', last)).toBe(true)
  expect(canRenameFolder(catalog(1), catalog(2), 'id', early)).toBe(false)
  expect(canRenameFolder(catalog(1), catalog(2,true), 'id', last)).toBe(false)
})
