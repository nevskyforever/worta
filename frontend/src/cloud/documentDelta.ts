import { encodeBase64Url } from '@/api/base64url'
import {
  DocumentCodecError, frameDocumentEvent, unframeDocumentEvent, validateDocumentEvent,
  type DocumentEvent, type DocumentHeader, type PortableDocument,
} from './documentCodec'
import { COMPRESSION_LIMITS, compressCanonicalFrame, normalizeAuthenticatedFrame } from './frameCompression'
import { canonical } from './projectMetadataCodec'

// Codec 10/v2 is a transport representation only. The authenticated result and
// all local projections remain ordinary, complete 10/v1 events.
const CHECKPOINT_INTERVAL = 64
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
export interface DocumentParent {
  eventId: string
  revision: number
  bootstrapId: string
  document: PortableDocument
}
export type ResolveDocumentParent = (header: DocumentHeader) => Promise<DocumentParent | undefined>

interface DocumentDelta {
  version: 2
  event: DocumentEvent
  start: number
  tail: number
  parent_digest: string
  result_digest: string
}

function invalid(code = 'invalid_document_payload'): never { throw new DocumentCodecError(code) }

async function digest(value: Uint8Array) {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(value))))
}

async function documentDigest(doc: PortableDocument) {
  const bytes = encoder.encode(canonical(doc))
  try { return await digest(bytes) } finally { bytes.fill(0) }
}

export function canPatch(h: DocumentHeader): boolean {
  return h.operation === 'update' && h.parents.length === 1 && h.revision > 1
    && (h.revision - 1) % CHECKPOINT_INTERVAL !== 0
}

function follows(h: DocumentHeader, parent: DocumentParent) {
  return canPatch(h) && h.parents[0] === parent.eventId && h.revision === parent.revision + 1
    && h.bootstrap_id === parent.bootstrapId && h.entity_id === parent.document.id
    && h.project_id === parent.document.project_id && h.stage_id === parent.document.stage_id
}

export function isDocumentDelta(frame: Uint8Array) {
  return frame.length >= 20 && frame[9] === 10 && frame[10] === 2
}

/** Call only after AEAD authentication. Validate the fragment before resolving
 * its parent, then apply the same limits and canonicalization as a full write. */
export async function openDocumentFrame(frame: Uint8Array, resolve?: ResolveDocumentParent): Promise<DocumentEvent> {
  if (!isDocumentDelta(frame)) return unframeDocumentEvent(frame)
  if (!resolve || frame.length > COMPRESSION_LIMITS.bytes + 20) invalid('document_codec_unsupported')
  const normalized = normalizeAuthenticatedFrame(frame, [10], [2], COMPRESSION_LIMITS.bytes)
  try {
    const raw = decoder.decode(normalized.subarray(20))
    const patch: DocumentDelta = JSON.parse(raw)
    if (!patch || patch.version !== 2 || Object.keys(patch).length !== 6
      || typeof patch.parent_digest !== 'string' || typeof patch.result_digest !== 'string'
      || ![patch.start, patch.tail].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 50000)
      || patch.start + patch.tail < 1) invalid()
    const event = patch.event
    const root = event?.document?.content_json
    if (!root || !Array.isArray(root.content)) invalid()
    const inserted = root.content
    // Removing whole paragraphs can leave a valid splice with no inserted nodes.
    if (!inserted.length) root.content = [{ type: 'paragraph' }]
    validateDocumentEvent(event)
    root.content = inserted
    if (!canPatch(event.header) || canonical(patch) !== raw) invalid()
    const parent = await resolve(event.header)
    if (!parent) invalid('document_parent_unknown')
    if (!follows(event.header, parent) || await documentDigest(parent.document) !== patch.parent_digest)
      invalid('document_parent_invalid')
    const before = parent.document.content_json.content
    if (!Array.isArray(before) || patch.start + patch.tail > before.length
      || patch.start + patch.tail + inserted.length > 50000) invalid()
    root.content = [...before.slice(0, patch.start), ...inserted, ...before.slice(before.length - patch.tail)]
    const restored = await frameDocumentEvent(event)
    try {
      if (await digest(restored) !== patch.result_digest) invalid()
      return event
    } finally { restored.fill(0) }
  } finally { if (normalized !== frame) normalized.fill(0) }
}

/** Both inputs are verified canonical events. A snapshot wins on a move,
 * conflict, broad rewrite, checkpoint or savings of 20% or less. */
export async function candidateDocumentDelta(event: DocumentEvent, parent: DocumentParent,
  original: Uint8Array, compressedLength: number): Promise<Uint8Array | undefined> {
  if (!event.document || !follows(event.header, parent)) return
  const before = parent.document.content_json.content
  const root = event.document.content_json
  const after = root.content
  if (!Array.isArray(before) || !Array.isArray(after)) return
  const limit = Math.min(before.length, after.length)
  let start = 0, tail = 0
  while (start < limit && canonical(before[start]) === canonical(after[start])) start++
  while (tail < limit - start && canonical(before.at(-tail - 1)) === canonical(after.at(-tail - 1))) tail++
  if (!start && !tail) return
  const document = { ...event.document, content_json: { ...root, content: after.slice(start, after.length - tail) } }
  const patch: DocumentDelta = { version: 2, start, tail, event: { ...event, document },
    parent_digest: await documentDigest(parent.document), result_digest: await digest(original) }
  const body = encoder.encode(canonical(patch))
  if (body.length > COMPRESSION_LIMITS.bytes) { body.fill(0); return }
  const frame = new Uint8Array(20 + body.length)
  frame.set(original.subarray(0, 20))
  frame[10] = 2
  const sizes = new DataView(frame.buffer)
  sizes.setUint32(12, body.length)
  sizes.setUint32(16, body.length)
  frame.set(body, 20)
  body.fill(0)
  const selected = compressCanonicalFrame(frame)
  if (frame !== selected) frame.fill(0)
  if ((selected.length + 16) * 5 >= (compressedLength + 16) * 4) {
    selected.fill(0)
    return
  }
  return selected
}
