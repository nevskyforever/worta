// Offline size experiment. Run with node after installing the frontend dependencies.
// Exercise the production Web/Desktop selector with explicit simulated grants. No server, profile or saved keys.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = new URL('../../frontend/', import.meta.url)
const require = createRequire(new URL('package.json', root))
const { createServer } = await import(pathToFileURL(require.resolve('vite')))
const vite = await createServer({
  root: fileURLToPath(root), configFile: false, envDir: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  resolve: { alias: { '@': fileURLToPath(new URL('src', root)) } },
  optimizeDeps: { noDiscovery: true },
})
const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
const { frameDocumentEvent, unframeDocumentEvent } = await load('cloud/documentCodec')
const { selectMaterialFrame } = await load('cloud/materialFrame')
const { openDocumentFrame, isDocumentDelta } = await load('cloud/documentDelta')
const allow = async () => ({ compression_id1: true, document_delta_v1: true })
const { compressCanonicalFrame } = await load('cloud/frameCompression')
const { generateAccountMasterKey, encryptObjectBytes, decryptObjectBytes } = await load('crypto/index')
const key = await generateAccountMasterKey()

async function measure(events) {
  const rows = []
  let previous, checkedInvalid = false
  for (const event of events) {
    const h = event.header
    const context = { userId: h.account_id, projectId: h.project_id, entityId: h.entity_id, entityType: 'document' }
    const raw = await frameDocumentEvent(event)
    const compressed = compressCanonicalFrame(raw)
    const selected = await selectMaterialFrame(raw, allow, async () => previous)
    const seal = data => encryptObjectBytes(key, context, data)
    const open = envelope => decryptObjectBytes(key, context, envelope)
    const baseline = await seal(raw)
    const full = await seal(compressed)
    const candidate = await seal(selected)
    const row = { web: baseline.ciphertext.length, full: full.ciphertext.length, selected: candidate.ciphertext.length, delta: isDocumentDelta(selected) }
    rows.push(row)
    // Verify both possible representations against the full canonical bytes. The next
    // patch is applied to the reconstructed parent, never to the source input.
    const snapshot = await unframeDocumentEvent(await open(full))
    assert.deepEqual(await frameDocumentEvent(snapshot), raw)
    const opened = await open(candidate)
    const rebuilt = await openDocumentFrame(opened, async () => previous)
    assert.deepEqual(await frameDocumentEvent(rebuilt), raw)
    if (row.delta && !checkedInvalid) {
      await assert.rejects(openDocumentFrame(opened, async () => undefined), { code: 'document_parent_unknown' })
      await assert.rejects(openDocumentFrame(opened, async () => ({ ...previous, eventId: h.event_id })),
        { code: 'document_parent_invalid' })
      await assert.rejects(openDocumentFrame(opened.subarray(0, -1), async () => previous))
      candidate.ciphertext[0] ^= 1
      await assert.rejects(open(candidate), { code: 'decrypt_failed' })
      checkedInvalid = true
    }
    previous = { document: rebuilt.document, eventId: h.event_id, revision: h.revision, bootstrapId: h.bootstrap_id }
  }
  const total = field => rows.reduce((n, r) => n + r[field], 0)
  return { versions: rows.length, web: total('web'), compressed: total('full'),
    optimized: total('selected'), patches: rows.filter(r => r.delta).length, first: rows[0], last: rows.at(-1) }
}

// Stable identifiers and a repeatable, varied word stream. Never use repeated short
// strings as a proxy for the compression ratio of a manuscript.
const words = readFileSync(new URL('../help_content.py', root), 'utf8').match(/[а-яё]+/giu)
function prose(length, seed) {
  let value = ''
  while (value.length < length) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    value += words[seed % words.length] + (seed % 5 === 0 ? ', ' : ' ')
  }
  return value.slice(0, length)
}
function id(index) {
  const h = createHash('sha256').update('sample-' + index).digest('hex')
  return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-')
}
const sample = require('./src/cloud/__fixtures__/documentCodecV1.json').examples[0].event
function version(content, revision) {
  const header = { ...sample.header, project_id: id('p'), entity_id: id('d'), event_id: id(revision),
    revision, generation: revision, operation: revision === 1 ? 'create' : 'update',
    parents: revision === 1 ? [] : [id(revision - 1)] }
  const document = { ...sample.document, project_id: header.project_id, id: header.entity_id,
    content_json: { type: 'doc', content } }
  return { ...sample, header, document }
}
function blocks(text, width = 250) {
  const result = []
  for (let i = 0; i < text.length; i += width) {
    result.push({ type: 'paragraph', attrs: { lineHeight: null, textAlign: null },
      content: [{ type: 'text', text: text.slice(i, i + width) }] })
  }
  return result
}
function* grow() {
  const source = blocks(prose(150000, 42))
  for (let r = 1; r <= 150; r++) yield version(source.slice(0, r * 4), r)
}
function* revise(length, changes, width = 250) {
  const source = blocks(prose(length, 42), width)
  yield version(source, 1)
  for (let r = 1; r <= changes; r++) {
    source[r * 97 % source.length] = blocks(prose(width, r + 100), width)[0]
    yield version(source, r + 1)
  }
}

// Measure notes and maps as full frames only, with distinct identities and short labels.
async function materials() {
  const { frameMapEvent, unframeMapEvent } = await load('cloud/mapCodec')
  const { frameContentNote, unframeContentNote } = await load('cloud/contentNoteCodec')
  const fixture = name => require('./src/cloud/__fixtures__/' + name + 'CodecV1.json').examples[0].event
  const result = []
  for (const nodes of [0, 10, 100, 500, 1000]) {
    let web = 0, compressed = 0
    const kind = nodes ? 'map' : 'note'
    for (let i = 1; i <= 20; i++) {
      const event = structuredClone(fixture(nodes ? 'map' : 'contentNote'))
      const h = nodes ? event.header : event.event.header
      h.project_id = id('project' + i)
      h.event_id = id('event' + i)
      if (nodes) {
        const node = n => ({ id: id(i + '/' + n).replaceAll('-', '').slice(0, 16),
          topic: prose(30, i * 1000 + n), children: [] })
        const nodeData = node(0)
        nodeData.children = Array.from({ length: nodes - 1 }, (_, j) => node(j + 1))
        event.map = { data: { nodeData }, annotations: {} }
      } else {
        h.entity_id = id('note' + i)
        h.parent_event_id = id('parent' + i)
        h.revision = 2
        event.event.mutation = 'update'
        Object.assign(event.event.note, { project_id: h.project_id, id: h.entity_id, content: prose(1000, i) })
      }
      const raw = nodes ? await frameMapEvent(event) : frameContentNote(event)
      const context = { userId: nodes ? h.account_id : event.account_id, projectId: h.project_id,
        entityId: h.entity_id, entityType: kind }
      const envelope = await encryptObjectBytes(key, context, await selectMaterialFrame(raw, allow))
      const opened = await decryptObjectBytes(key, context, envelope)
      assert.deepEqual(nodes ? await unframeMapEvent(opened) : unframeContentNote(opened), event)
      web += (await encryptObjectBytes(key, context, raw)).ciphertext.length
      compressed += envelope.ciphertext.length
    }
    result.push({ kind, nodes, web: Math.round(web / 20), compressed: Math.round(compressed / 20) })
  }
  return result
}

try {
  console.log(JSON.stringify({ materials: await materials() }))
  const growth = await measure(grow())
  assert.equal(growth.patches, 147)
  assert.ok(growth.optimized < growth.compressed && growth.compressed < growth.web)
  const rewrite = await measure([version(blocks(prose(40000, 1)), 1), version(blocks(prose(40000, 2)), 2)])
  assert.equal(rewrite.patches, 0)
  const mixed = blocks(prose(40000, 3))
  const scattered = structuredClone(mixed)
  scattered[1] = blocks(prose(250, 4))[0]
  scattered[scattered.length - 2] = blocks(prose(250, 5))[0]
  const wide = await measure([version(mixed, 1), version(scattered, 2)])
  assert.equal(wide.patches, 0)
  const changed = structuredClone(mixed)
  changed[2].content = [{ type: 'text', text: 'Текст 📝 漢字', marks: [{ type: 'italic' }] }]
  const formatted = await measure([version(mixed, 1), version(changed, 2), version(changed.slice(1), 3)])
  assert.equal(formatted.patches, 2)
  console.log(JSON.stringify({ growth, rewrite, wide, formatted }))
  for (const [length, changes, width] of [[10000, 1, 250], [100000, 10, 250], [500000, 64, 250], [1000000, 10, 250],
    [1000000, 1, 100], [1000000, 1, 500]]) {
    console.log(JSON.stringify({ length, changes, width, ...await measure(revise(length, changes, width)) }))
  }
} finally {
  key.fill(0)
  await vite.close()
}
