// Offline size experiment. Run with node after installing the frontend dependencies.
// The patch representation is private to this benchmark. No server, profile or saved keys.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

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
const { canonical } = await load('cloud/projectMetadataCodec')
const { compressCanonicalFrame, compressForFrame, decompressBounded, COMPRESSION_LIMITS } = await load('cloud/frameCompression')
const { generateAccountMasterKey, encryptObjectBytes, decryptObjectBytes } = await load('crypto/index')
const key = await generateAccountMasterKey()

// Keep unchanged leading and trailing blocks. A block can include arbitrary Tiptap marks.
// Everything outside the block list (including parent, dependencies and revision) travels
// in the patch. Non-linear history, deletions and unsupported shapes use a full frame.
function follows(a, b) {
  return a?.document && b.document && b.header.operation === 'update'
    && b.header.parents.length === 1 && b.header.parents[0] === a.header.event_id
    && b.header.revision === a.header.revision + 1
    && ['account_id', 'project_id', 'stage_id', 'entity_id'].every(k => a.header[k] === b.header[k])
}

function patch(previous, event) {
  if (!follows(previous, event)) return null
  const before = previous.document.content_json.content
  const { content, ...rootAttrs } = event.document.content_json
  if (!Array.isArray(before) || !Array.isArray(content)) return null
  let start = 0, tail = 0
  const limit = Math.min(before.length, content.length)
  while (start < limit && isDeepStrictEqual(before[start], content[start])) start++
  while (tail < limit - start && isDeepStrictEqual(before.at(-1 - tail), content.at(-1 - tail))) tail++
  if (!start && !tail) return null
  const doc = { ...event.document, content_json: rootAttrs }
  const body = Buffer.from(canonical({
    event: { ...event, document: doc }, start, tail, insert: content.slice(start, content.length - tail),
  }))
  if (body.length > COMPRESSION_LIMITS.bytes) return null
  // Model the existing document compression policy and 20-byte header cost.
  // Deliberately separate magic prevents accidental use as a real sync frame.
  const { algorithm, payload } = compressForFrame(body, 10)
  const prefix = Buffer.alloc(20)
  prefix.write('BENCH-D1')
  prefix[11] = algorithm
  prefix.writeUInt32BE(body.length, 12)
  prefix.writeUInt32BE(payload.length, 16)
  return Buffer.concat([prefix, payload])
}

function restore(previous, opened) {
  const bytes = Buffer.from(opened)
  assert.equal(bytes.subarray(0, 8).toString(), 'BENCH-D1')
  assert.equal(bytes.readUInt32BE(16), bytes.length - 20)
  const body = decompressBounded(bytes[11], bytes.subarray(20), bytes.readUInt32BE(12), COMPRESSION_LIMITS.bytes)
  const { event, start, tail, insert } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  assert.ok(follows(previous, event), 'wrong or missing parent')
  const before = previous.document.content_json.content
  assert.ok([start, tail].every(n => Number.isSafeInteger(n) && n >= 0))
  assert.ok(start + tail <= before.length && Array.isArray(insert))
  event.document.content_json.content = [...before.slice(0, start), ...insert, ...before.slice(before.length - tail)]
  return event
}

// A checkpoint every K versions bounds a linear chain to K-1 patches.
function totals(rows, interval) {
  let bytes = 0, depth = 0, patches = 0
  for (const { full, delta } of rows) {
    if (depth < interval - 1 && delta !== null && delta < full * 0.8) {
      bytes += delta
      patches++
      depth++
    } else {
      bytes += full
      depth = 0
    }
  }
  return { bytes, patches }
}

async function measure(events) {
  const rows = []
  let previous, checkedInvalid = false
  for (const event of events) {
    const h = event.header
    const context = { userId: h.account_id, projectId: h.project_id, entityId: h.entity_id, entityType: 'document' }
    const raw = await frameDocumentEvent(event)
    const compressed = compressCanonicalFrame(raw)
    const diff = patch(previous, event)
    const seal = data => encryptObjectBytes(key, context, data)
    const open = envelope => decryptObjectBytes(key, context, envelope)
    const baseline = await seal(raw)
    const full = await seal(compressed)
    const candidate = diff && await seal(diff)
    const row = { web: baseline.ciphertext.length, full: full.ciphertext.length, delta: candidate?.ciphertext.length ?? null }
    rows.push(row)
    // Verify both possible representations against the full canonical bytes. The next
    // patch is applied to the reconstructed parent, never to the source input.
    const snapshot = await unframeDocumentEvent(await open(full))
    assert.deepEqual(await frameDocumentEvent(snapshot), raw)
    if (candidate) {
      const opened = await open(candidate)
      const rebuilt = restore(previous, opened)
      assert.deepEqual(await frameDocumentEvent(rebuilt), raw)
      if (!checkedInvalid) {
        assert.throws(() => restore(null, opened), /missing parent/)
        assert.throws(() => restore(rebuilt, opened), /wrong or missing parent/)
        assert.throws(() => restore(previous, opened.subarray(0, -1)))
        candidate.ciphertext[0] ^= 1
        await assert.rejects(open(candidate), { code: 'decrypt_failed' })
        checkedInvalid = true
      }
      previous = rebuilt
    } else previous = snapshot
  }
  const web = rows.reduce((n, r) => n + r.web, 0)
  const intervals = [16, 32, 64, 128]
  return { versions: rows.length, web, compressed: totals(rows, 1).bytes,
    checkpoints: Object.fromEntries(intervals.map(k => [k, totals(rows, k)])), first: rows[0], last: rows.at(-1) }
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
      const envelope = await encryptObjectBytes(key, context, compressCanonicalFrame(raw))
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
  assert.equal(growth.checkpoints[64].patches, 147)
  assert.ok(growth.checkpoints[64].bytes < growth.compressed && growth.compressed < growth.web)
  const rewrite = await measure([version(blocks(prose(40000, 1)), 1), version(blocks(prose(40000, 2)), 2)])
  assert.equal(rewrite.checkpoints[64].patches, 0)
  const mixed = blocks(prose(40000, 3))
  const scattered = structuredClone(mixed)
  scattered[1] = blocks(prose(250, 4))[0]
  scattered[scattered.length - 2] = blocks(prose(250, 5))[0]
  const wide = await measure([version(mixed, 1), version(scattered, 2)])
  assert.ok(wide.last.delta > 0)
  assert.equal(wide.checkpoints[64].patches, 0)
  const changed = structuredClone(mixed)
  changed[2].content = [{ type: 'text', text: 'Текст 📝 漢字', marks: [{ type: 'italic' }] }]
  const formatted = await measure([version(mixed, 1), version(changed, 2), version(changed.slice(1), 3)])
  assert.equal(formatted.checkpoints[64].patches, 2)
  console.log(JSON.stringify({ growth, rewrite, wide, formatted }))
  for (const [length, changes, width] of [[10000, 1, 250], [100000, 10, 250], [500000, 64, 250], [1000000, 10, 250],
    [1000000, 1, 100], [1000000, 1, 500]]) {
    console.log(JSON.stringify({ length, changes, width, ...await measure(revise(length, changes, width)) }))
  }
} finally {
  key.fill(0)
  await vite.close()
}
