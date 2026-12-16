// From frontend: node scripts/benchmark-encrypted-sync.mjs [--fallback]
// No network, accounts or persistence. Timings are observations, never assertions.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from 'vite'

if (process.argv.includes('--fallback')) {
  delete Uint8Array.fromBase64
  delete Uint8Array.prototype.toBase64
}
const vite = await createServer({
  configFile: false, logLevel: 'error', resolve: { alias: { '@': resolve('src') } },
  server: { middlewareMode: true, watch: null },
})
try {
  const { encryptObjectBytes, decryptObjectBytes, generateAccountMasterKey } = await vite.ssrLoadModule('/src/crypto/index.ts')
  const { encodeV3NotePush, parseV3Pull } = await vite.ssrLoadModule('/src/api/encryptedSyncV3.ts')
  const { prepareReplayPage } = await vite.ssrLoadModule('/src/platform/web/replayRecords.ts')
  const count = 100
  const deviceId = '12345678-1234-4234-8234-123456789abc'
  const userId = '12345678-1234-4234-8234-123456789def'
  const scope = { canonicalUserId: userId, deviceId, accountId: 'local' }
  const projectId = 'project-1'
  const anchor = { registry: { current_cursor: count, projects: [{ project_id: projectId, state: 'active' }] } }
  const plaintext = Uint8Array.from({ length: 10 * 1024 }, (_, i) => i % 251)
  const amk = await generateAccountMasterKey()
  const contexts = Array.from({ length: count }, (_, i) => ({ userId, projectId, entityType: 'note', entityId: 'note-' + i }))
  const events = contexts.map(({ entityId }, i) => ({
    event_id: 'abcd1234-1234-4234-8234-' + String(i).padStart(12, '0'),
    project_id: projectId, entity_id: entityId, entity_type: 'note', operation: 'event',
    revision: 1, updated_at: '2026-12-16T00:00:00Z', deleted_at: null,
  }))
  const timings = { encrypt: [], push: [], pull: [], decrypt: [], replay: [] }
  // Time many small objects separately, without JSON or Base64URL allocations.
  const small = plaintext.subarray(0, 128)
  const smallTimings = { seal1000: [], open1000: [] }
  for (let i = -3; i < 15; i++) {
    const sealed = []
    const start = performance.now()
    for (let j = 0; j < 1000; j++) sealed.push(await encryptObjectBytes(amk, contexts[j % count], small))
    const middle = performance.now()
    const opened = []
    for (const [j, object] of sealed.entries()) opened.push(await decryptObjectBytes(amk, contexts[j % count], object))
    const end = performance.now()
    for (const bytes of opened) {
      assert.deepEqual(bytes, small)
      bytes.fill(0)
    }
    if (i >= 0) {
      smallTimings.seal1000.push(middle - start)
      smallTimings.open1000.push(end - middle)
    }
  }
  let wireBytes
  for (let i = -3; i < 15; i++) {
    const start = performance.now()
    const items = []
    for (const [j, ctx] of contexts.entries()) {
      items.push({ event: events[j], object: await encryptObjectBytes(amk, ctx, plaintext) })
    }
    const sealed = performance.now()
    const body = encodeV3NotePush(deviceId, items)
    const sent = performance.now()
    // Model the server's envelope without including fixture preparation in either timing.
    const wire = JSON.stringify({
      protocol_version: 3, encrypted_sync_version: 3, next_cursor: count, has_more: false,
      items: JSON.parse(body).items.map(({ event, object }, j) =>
        ({ event: { ...event, device_id: deviceId, server_sequence: j + 1 }, object })),
    })
    wireBytes = Buffer.byteLength(wire)
    const received = performance.now()
    const page = parseV3Pull(JSON.parse(wire), 0, count)
    const parsed = performance.now()
    const opened = []
    for (const [j, item] of page.items.entries()) {
      opened.push(await decryptObjectBytes(amk, contexts[j], item.object))
    }
    const decrypted = performance.now()
    const replay = prepareReplayPage(wire, 0, scope, anchor)
    const validated = performance.now()
    assert.equal(replay.bytes, count * (plaintext.length + 16))
    assert.equal(opened.length, count)
    for (const bytes of opened) {
      assert.deepEqual(bytes, plaintext)
      bytes.fill(0)
    }
    if (i >= 0) {
      timings.encrypt.push(sealed - start)
      timings.push.push(sent - sealed)
      timings.pull.push(parsed - received)
      timings.decrypt.push(decrypted - parsed)
      timings.replay.push(validated - decrypted)
    }
  }
  amk.fill(0)
  const ms = Object.fromEntries(Object.entries({ ...smallTimings, ...timings }).map(([name, values]) =>
    [name, values.map(v => Number(v.toFixed(3)))]))
  const medians = Object.fromEntries(Object.entries(ms).map(([name, values]) =>
    [name, [...values].sort((a, b) => a - b)[7]]))
  console.log(JSON.stringify({ node: process.version, native: !!Uint8Array.fromBase64, count, wireBytes, ms, medians }))
} finally {
  await vite.close()
}
