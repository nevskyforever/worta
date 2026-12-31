// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { encryptedSyncV3Api, type V3MetadataPushItem } from '@/api/encryptedSyncV3'
import { generateAccountMasterKey } from '@/crypto'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import maps from '@/cloud/__fixtures__/mapCodecV1.json'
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
  // Two insertions into an empty paragraph now coexist. Use a genuine
  // competing replacement here to cover a superseded, unsent draft.
  await append(base.kind === 'document' ? { ...base, content: {
    type:'doc', content:[{type:'paragraph', content:[{type:'text', text:'Draft'}]}],
  }} : base)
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

it('verifies a merged event even after a later independent write without sending it twice', async () => {
  const {session, signal, append, read, accept, push} = await setup()
  await append(note)
  const baseline = read()
  await append({...note, cursor:2, create:false, eventId:crypto.randomUUID(), editedAt:later, title:'Updated title'})
  const draft = change(note, last, 'New text')
  push.mockImplementationOnce(async (_, __, items) => {
    await accept(items[0]!)
    await append({...note, cursor:4, eventId:crypto.randomUUID(), noteId:crypto.randomUUID()})
    throw new ApiError(503, 'unavailable', '')
  })
  const result = await session.saveWebMaterial(draft, signal, [], baseline)
  expect(result.cursor).toBe(5)
  expect(result.materials!.notes.find(n => n.id === note.noteId)).toMatchObject({title:'Updated title', content:'New text'})
  await append({...note, cursor:5, eventId:crypto.randomUUID(), noteId:crypto.randomUUID()})
  expect(await session.saveWebMaterial(draft, signal, [], baseline)).toEqual(read())
  expect(push).toHaveBeenCalledTimes(1)
})

it('re-pins a distinct new note but refuses an occupied id', async () => {
  const {session, signal, append, read, accept, push} = await setup()
  const baseline = read()
  await append(note)
  const draft = {...note, eventId:crypto.randomUUID()}
  await expect(session.saveWebMaterial(draft, signal, [], baseline)).rejects.toMatchObject({code:'server_changed'})
  expect(push).not.toHaveBeenCalled()
  push.mockImplementationOnce(async (_, __, items, pin) => {
    expect(pin).toMatchObject({cursor:2, parentId:null})
    await accept(items[0]!)
    throw new ApiError(0, 'request_timeout', '')
  })
  const result = await session.saveWebMaterial({...draft, noteId:crypto.randomUUID()}, signal, [], baseline)
  expect(result.materials!.notes).toHaveLength(2)
  expect(push).toHaveBeenCalledTimes(1)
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


it('combines insertions at the same caret, rechecks the exact echo and never repeats an upload', async () => {
  const {session, signal, append, read, push} = await setup()
  await append(doc)
  const baseline = read(), draft = change(doc, later, 'Начало. ')
  await append(change(doc, last, 'Конец.'))
  const merged = await session.saveWebMaterial(draft, signal, [], baseline)
  expect(merged.materials!.documents[0]!.content_json).toMatchObject({
    content: [{content:[{text:'Начало. Конец.'}]}],
  })
  expect(await session.saveWebMaterial(structuredClone(draft), signal, [], baseline)).toEqual(merged)
  await expect(session.saveWebMaterial({...draft, title:'not the same draft'} as MaterialEdit, signal, [], baseline))
    .rejects.toMatchObject({code:'server_changed'})
  expect(push).toHaveBeenCalledTimes(1)
})

it('checks annotation-only drafts against the confirmed map without posting a superseded value', async () => {
  const {session, signal, append, read, push} = await setup()
  const data = maps.examples[2]!.event.map!.data
  await append({...map, data})
  const baseline = read()
  const changeColor = (color:string, editedAt:string) => {
    const annotations = structuredClone(baseline.materials!.maps[0]!.annotations)
    const item = annotations['note-1'] as {color:string}
    item.color = color
    return {...map, data, annotations, cursor:baseline.cursor, editedAt, eventId:crypto.randomUUID()}
  }
  await append(changeColor('blue', last))
  await expect(session.saveWebMaterial(changeColor('green', later), signal, [], baseline))
    .rejects.toMatchObject({code:'server_changed'})
  expect(push).not.toHaveBeenCalled()
})

it('preserves a document rename and independently edited paragraphs with an earlier timestamp', async () => {
  const {session, signal, append, read, push} = await setup()
  vi.mocked(encryptedSyncV3Api.materialWriter).mockResolvedValue({compression_id1:true, document_delta_v1:true})
  const p = (text:string) => ({type:'paragraph',content:[{type:'text',text}]})
  const body = (...content:string[]) => ({type:'doc',content:content.map(p)})
  await append({...doc, content:body('old','keep')})
  const baseline = read()
  await append({...doc,cursor:2,eventId:crypto.randomUUID(),editedAt:last,title:'Renamed',content:body('keep')})
  const draft = {...doc,cursor:2,eventId:crypto.randomUUID(),editedAt:later,content:body('old','keep','new')}
  const merged = await session.saveWebMaterial(draft,signal,[],baseline)
  expect(merged.materials!.documents[0]).toMatchObject({title:'Renamed',content_json:body('keep','new')})
  expect(push).toHaveBeenCalledTimes(1)
})
