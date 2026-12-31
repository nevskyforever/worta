// Run the real release or current TypeScript clients without a browser. The
// Python fixture relays only these requests to its in-process ASGI test server.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createServer } from 'vite'

const input = createInterface({ input: process.stdin })
const lines = input[Symbol.asyncIterator]()
const receive = async () => JSON.parse((await lines.next()).value)
const { user, device, high, write, current } = await receive()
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
    return Response.json(await receive())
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
} finally {
  input.close()
  await server.close()
}
