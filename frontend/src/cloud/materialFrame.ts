import { canPatch, candidateDocumentDelta, openDocumentFrame, type ResolveDocumentParent } from './documentDelta'
import { unframeDocumentEvent } from './documentCodec'
import { compressCanonicalFrame } from './frameCompression'

export type MaterialAdmission = (delta: boolean) => Promise<{ compression_id1: boolean; document_delta_v1: boolean }>

/** Only for a fresh, validated plaintext. The old full frame remains the
 * source of truth for retries and clients without an affirmative writer gate. */
export async function selectMaterialFrame(original: Uint8Array, admit: MaterialAdmission,
  resolve?: ResolveDocumentParent): Promise<Uint8Array> {
  const full = compressCanonicalFrame(original)
  let delta: Uint8Array | undefined
  let selected = original
  try {
    if (original[9] === 10 && resolve) {
      const event = await unframeDocumentEvent(original)
      const parent = canPatch(event.header) ? await resolve(event.header) : undefined
      if (parent) {
        delta = await candidateDocumentDelta(event, parent, original, full.length)
        // Never publish an edit which fails to recover the exact pending v1 event.
        if (delta) await openDocumentFrame(delta, async () => parent)
      }
    }
    if (delta || full !== original) {
      const gate = await admit(!!delta)
      if (gate.compression_id1 === true) selected = delta && gate.document_delta_v1 === true ? delta : full
    }
    return selected
  } finally {
    if (full !== original && full !== selected) full.fill(0)
    if (delta && delta !== selected) delta.fill(0)
  }
}
