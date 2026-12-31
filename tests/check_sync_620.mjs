// Run the real release or current TypeScript clients without a browser. The
// Python fixture relays only these requests to its in-process ASGI test server.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createServer } from 'vite'

const input = createInterface({ input: process.stdin })
const lines = input[Symbol.asyncIterator]()
const receive = async () => JSON.parse((await lines.next()).value)
const { user, device, high, write, current, retained } = await receive()
const server = await createServer({
  configFile: false, envFile: false, logLevel: 'silent', appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': resolve('src') } },
})
try {
  const { encryptedSyncV3Api: api } = await server.ssrLoadModule('/src/api/encryptedSyncV3.ts')
  const { sealPreferences, openPreferences } = await server.ssrLoadModule('/src/platform/web/webPreferences.ts')
  const { exchangePosition } = await server.ssrLoadModule('/src/cloud/workPositionTransport.ts')
  globalThis.fetch = async (path, { method = 'GET', headers, body }) => {
    const url = new URL(path, 'http://testserver')
    const metadata = Object.fromEntries([...new Headers(headers)].filter(([k]) => k.startsWith('x-worta-') || k === 'accept'))
    console.log(JSON.stringify({ path: url.pathname + url.search, method, metadata, body }))
    const result = await receive()
    return result === null ? new Response(null, {status:204}) : Response.json(result)
  }
  const key = Uint8Array.from({ length: 32 }, (_, i) => i)
  const signal = new AbortController().signal
  const op = { signal, scope: {canonicalUserId: user}, lease: {use: f => f(key)}, request: f => f('test'), check: () => signal.throwIfAborted() }
  const page = await api.pull('test', device, 0, 100, signal, current)
  assert.equal(page.next_cursor, high)
  assert.equal(page.items.length, high)
  assert.equal(!!page.compatibility, current)
  const { openBrowserCanonicalObject } = await server.ssrLoadModule('/src/platform/web/canonicalReaders.ts')
  const { appendInitialDesktopNote } = await server.ssrLoadModule('/src/platform/web/webMaterials.ts')
  for (const { event, object } of page.items) {
    if (event.entity_type === 'note' && event.operation !== 'event') {
      await appendInitialDesktopNote(key, {notes: [], heads: []}, user, event, object)
    } else {
      await openBrowserCanonicalObject(key, {accountId: user, projectId: event.project_id ?? null,
        entityId: event.entity_id, entityType: event.entity_type, eventId: event.event_id}, object)
    }
  }
  if (retained) {
    await editRetained(api, key, signal, page.items[1].event.project_id)
  } else {
    const preferences = {revision: 1, values: {language: 'ru', notification_display_time: 28, game_mode: true}}
    if (write) await api.savePreferences('test', 1, await sealPreferences(key, user, preferences), signal)
    const saved = await api.preferences('test', signal)
    assert.deepEqual(await openPreferences(key, user, saved.revision, saved.object), preferences)
    for (const pos of [
      {kind:'document', selection:42},
      {kind:'map', combined:true, savedAt:100, viewport:{x:1, y:2, scale:1, nodeId:'node', branchId:'branch'}},
    ]) {
      const { event } = page.items.findLast(item => item.event.entity_type === pos.kind)
      assert.deepEqual(await exchangePosition(op, event.event_id, write ? pos : undefined), pos)
    }
  }
} finally {
  input.close()
  await server.close()
}

async function editRetained(api, key, signal, projectId) {
  const { readBrowserCloudProject } = await server.ssrLoadModule('/src/platform/web/cloudRead.ts')
  const { frameContentNote } = await server.ssrLoadModule('/src/cloud/contentNoteCodec.ts')
  const { encryptObjectBytes } = await server.ssrLoadModule('/src/crypto/index.ts')
  const { BrowserCloudAccountSession } = await server.ssrLoadModule('/src/platform/web/cloudAccountSession.ts')
  const { NormalUserAuthRuntime } = await server.ssrLoadModule('/src/auth/userAuth.ts')
  const auth = new NormalUserAuthRuntime({
    login: async () => ({access_token:'test', refresh_token:'test', access_expires_in:60}),
    me: async () => ({id:user, username:'writer', email:'test@example.test', email_verified:true,
      role:'user', status:'active', created_at:'now'}),
  })
  await auth.login('writer', 'test')
  const lease = {localAccountId:'local', canonicalUserId:user, authEpoch:auth.requireContext().authEpoch, keyEpoch:1,
    keyContextId:'key', isCurrent: () => true, use: async fn => fn(key)}
  const read = () => readBrowserCloudProject({delivery:'recovery', auth, deviceId:device, projectId,
    signal, current:() => true, lease})
  const h = (await read()).planHead.header
  const note = { id:'original', project_id:projectId, stage_id:null, source_type:'project', source_map_id:null,
    source_node_id:null, title:'', content:'', content_format:'html', color:'', tags:[], pinned:false, archived:false,
    metadata:{}, checklist:[], sort_order:0, created_at:h.updated_at, updated_at:h.updated_at }
  const header = {project_id:projectId, entity_id:note.id, entity_type:'note', updated_at:h.updated_at}
  async function add(event) {
    const frame = frameContentNote({version:1, account_id:user, device_id:device, event,
      dependencies:{bootstrap_id:h.bootstrap_id, metadata_event_id:h.event_id, stage_event_ids:[]}})
    const object = await encryptObjectBytes(key, {userId:user, projectId, entityId:note.id, entityType:'note'}, frame)
    await api.pushNotes('test', device, [{ event:{...header, event_id:event.header.event_id, operation:'event',
      revision:event.header.revision, deleted_at:null}, object }], signal)
  }
  const root = crypto.randomUUID()
  const parents = [crypto.randomUUID(), crypto.randomUUID()].sort()
  await add({version:1, mutation:'create', note, header:{...header, operation:'upsert', event_id:root,
    revision:1, parent_event_id:null, deleted_at:null}})
  for (const id of parents) await add({version:1, mutation:'update', note:{...note, content:id}, header:{
    ...header, operation:'upsert', event_id:id, revision:2, parent_event_id:root, deleted_at:null}})
  await add({version:2, mutation:'resolution', header:{...header, operation:'resolution', revision:3,
    event_id:crypto.randomUUID(), parent_event_id:parents[0], additional_parent_event_ids:parents.slice(1)},
    resolution:{strategy:'keep_both', conflict_group_id:crypto.randomUUID(), conflict_generation:1,
      resolved_event_ids:parents, selected_event_id:parents[0], retained_event_id:parents[1],
      retained_note:{...note, id:'copy', content:parents[1]}},
    result:{operation:'upsert', note:{...note, content:parents[0]}}})

  const baseline = await read()
  const scope = {accountId:'local', canonicalUserId:user, deviceId:device}
  const session = new BrowserCloudAccountSession({auth})
  Object.assign(session, {
    unlockedSync: () => ({scope, signal, lease, request:fn => fn('test'), check:() => signal.throwIfAborted()}),
    readCloudProject:read,
  })
  const save = (view, noteId, content) => session.saveWebMaterial({kind:'note', projectId, stageId:null,
    create:false, cursor:view.cursor, eventId:crypto.randomUUID(), noteId, title:'', content,
    tags:[], pinned:false, checklist:[]}, signal, [], view)
  const first = await save(baseline, 'original', 'Web original')
  assert.equal(first.materials.notes.find(n => n.id === 'copy').content, parents[1])
  const second = await save(baseline, 'copy', 'Web copy')
  assert.equal(second.materials.retainedNoteParents, undefined)
  await save(second, 'copy', 'Web copy again')
  const {materials} = await read()
  assert.equal(materials.notes.find(n => n.id === 'original').content, 'Web original')
  assert.equal(materials.notes.find(n => n.id === 'copy').content, 'Web copy again')
}
