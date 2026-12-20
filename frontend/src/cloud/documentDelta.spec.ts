// @vitest-environment node
import { expect, it, vi } from 'vitest'
import fixture from './__fixtures__/documentCodecV1.json'
import { frameDocumentEvent, unframeDocumentEvent, type DocumentEvent } from './documentCodec'
import { isDocumentDelta, openDocumentFrame, type DocumentParent } from './documentDelta'
import { compressCanonicalFrame, COMPRESSION_LIMITS, normalizeAuthenticatedFrame } from './frameCompression'
import { selectMaterialFrame } from './materialFrame'
import { canonical } from './projectMetadataCodec'

function paragraph(i: number) {
  const text = '  Глава ' + i + ' 📜 ' + Array.from({ length: 50 }, (_, j) =>
    String.fromCharCode(0x430 + (Math.imul(i + 11, j ** 3 + i) % 31))).join('') + '  '
  return { type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'bold' }] }] }
}
function base(): DocumentParent {
  const { header, document } = structuredClone(fixture.examples[0]!.event) as DocumentEvent
  document!.content_json.content = Array.from({ length: 96 }, (_, i) => paragraph(i))
  return { document: document!, eventId: header.event_id, revision: 1, bootstrapId: header.bootstrap_id }
}
function edit(parent: DocumentParent, index = 38, remove = 1, insert = 1) {
  const event = structuredClone(fixture.examples[0]!.event) as DocumentEvent
  event.document = structuredClone(parent.document)
  const content = event.document.content_json.content as unknown[]
  content.splice(index, remove, ...Array.from({ length: insert }, (_, i) => paragraph(101 + parent.revision + i)))
  Object.assign(event.header, { operation: 'update', parents: [parent.eventId], event_id: crypto.randomUUID(),
    revision: parent.revision + 1, generation: parent.revision + 1 })
  return event
}
const allow = async () => ({ compression_id1: true, document_delta_v1: true })

it('preserves every full revision through 63 edits and restarts the chain at revision 65', async () => {
  let parent = base()
  let total = 0, full = 0
  for (let revision = 2; revision <= 66; revision++) {
    const event = edit(parent, revision, revision % 3 === 0 ? 0 : 1, revision % 3 === 1 ? 0 : 1)
    const raw = await frameDocumentEvent(event)
    const selected = await selectMaterialFrame(raw, allow, async () => parent)
    const resolve = vi.fn(async () => parent)
    const restored = await openDocumentFrame(selected, resolve)
    expect(isDocumentDelta(selected)).toBe(revision !== 65)
    expect(resolve).toHaveBeenCalledTimes(revision === 65 ? 0 : 1)
    expect(Buffer.from(await frameDocumentEvent(restored)).equals(raw)).toBe(true)
    total += selected.length + 16
    full += compressCanonicalFrame(raw).length + 16
    parent = { ...parent, eventId: restored.header.event_id, revision, document: restored.document! }
  }
  expect(total).toBeLessThan(full / 2)
}, 20000)

it('retains the original or compressed v1 when capability, parent or savings are missing', async () => {
  const parent = base(), original = await frameDocumentEvent(edit(parent))
  const full = compressCanonicalFrame(original)
  expect(full[11]).toBe(1)
  const denied = async () => ({ compression_id1: false, document_delta_v1: false })
  expect(await selectMaterialFrame(original, denied, async () => parent)).toBe(original)
  expect(await selectMaterialFrame(original, async () => ({ compression_id1: true, document_delta_v1: false }),
    async () => parent)).toEqual(full)
  expect(await selectMaterialFrame(original, allow, async () => undefined)).toEqual(full)
  expect(await selectMaterialFrame(original, allow, async () => ({ ...parent, eventId: crypto.randomUUID() }))).toEqual(full)
  const replaced = await frameDocumentEvent(edit(parent, 0, 96, 96))
  expect(await selectMaterialFrame(replaced, allow, async () => parent)).toEqual(compressCanonicalFrame(replaced))
  expect(await openDocumentFrame(original)).toEqual(await openDocumentFrame(full))
})

it('rejects missing and stale parents, invalid splices, bad digests, unknown fields and damaged frames', async () => {
  const parent = base(), raw = await frameDocumentEvent(edit(parent))
  const frame = await selectMaterialFrame(raw, allow, async () => parent)
  await expect(unframeDocumentEvent(frame)).rejects.toThrow('document_codec_unsupported')
  await expect(openDocumentFrame(frame)).rejects.toThrow('document_codec_unsupported')
  await expect(openDocumentFrame(frame, async () => undefined)).rejects.toThrow('document_parent_unknown')
  for (const change of [{ revision: 2 }, { eventId: crypto.randomUUID() }, { bootstrapId: crypto.randomUUID() },
    { document: { ...parent.document, title: 'stale' } }]) {
    await expect(openDocumentFrame(frame, async () => ({ ...parent, ...change }))).rejects.toThrow('document_parent_invalid')
  }
  const normalized = normalizeAuthenticatedFrame(frame, [10], [2], COMPRESSION_LIMITS.bytes)
  const patch = JSON.parse(new TextDecoder().decode(normalized.subarray(20)))
  for (const change of [{ start: -1 }, { start: 0.1 }, { tail: 96 }, { result_digest: patch.parent_digest },
    { parent_digest: patch.result_digest }, { unexpected: 1 }, { version: 3 }]) {
    const body = new TextEncoder().encode(canonical({ ...patch, ...change }))
    const bad = new Uint8Array(body.length + 20)
    bad.set(normalized.subarray(0, 20))
    bad.set(body, 20)
    new DataView(bad.buffer).setUint32(12, body.length)
    new DataView(bad.buffer).setUint32(16, body.length)
    await expect(openDocumentFrame(bad, async () => parent)).rejects.toThrow()
  }
  await expect(openDocumentFrame(frame.slice(0, -1), async () => parent)).rejects.toThrow()
})
