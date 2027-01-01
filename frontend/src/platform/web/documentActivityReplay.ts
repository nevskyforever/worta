import type { V3Descriptor } from '@/api/encryptedSyncV3'
import type { PortableDocument } from '@/cloud/documentCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { manuscriptText } from '@/core/progress/documentActivity'
import { convertUnits, UNIT_FACTORS } from '@/core/projects/units'
import { countTextSymbols } from '@/utils/countTextSymbols'
import type { WebMaterials } from './webMaterials'

// The Web editor confirms its document write before appending progress.
// Track only IDs during replay. Recover a comparison point exclusively from
// the bounded, already authenticated parent cache of this online read.
export class DocumentActivityReplay {
  private readonly candidates = new Map<string, { progress: string; version: string; tip: string }>()

  constructor(private readonly deviceId: string) {}

  record(event: ProgressEvent, materials?: WebMaterials) {
    const h = event.header
    const doc = materials?.documents.find(value => value.stage_id === h.stage_id)
    if (!doc) return
    this.candidates.delete(doc.id)
    if (h.device_id !== this.deviceId || event.entries.length !== 1 ||
        h.operation !== 'append' && !(h.operation === 'genesis' && event.base_total === '0.000000' &&
          event.migration?.entry_count === 1)) return
    const head = materials?.heads.find(value => value.entity_type === 'document' && value.entity_id === doc.id)
    if (!head || head.device_id !== this.deviceId || head.operation !== 'event') return
    this.candidates.set(doc.id, { progress: h.event_id, version: head.event_id, tip: head.event_id })
  }

  edit(head: Pick<V3Descriptor, 'entity_id' | 'event_id' | 'device_id' | 'operation'>, parents?: string[]) {
    const item = this.candidates.get(head.entity_id)
    if (!item) return
    // Never attribute another device's changes, a deletion or a merge to
    // the local writer, even if they later type in the same document.
    if (head.device_id !== this.deviceId || head.operation !== 'event' ||
        parents?.length !== 1 || parents[0] !== item.tip) this.candidates.delete(head.entity_id)
    else item.tip = head.event_id
  }

  restore(heads: ProgressEvent[], lookup: (version: string) => PortableDocument | undefined) {
    const texts = new Map<string, string>()
    for (const [id, item] of this.candidates) {
      if (item.version === item.tip) continue
      const doc = lookup(item.version)
      const progress = heads.find(head => head.header.event_id === item.progress)
      if (!doc || doc.id !== id || !progress || progress.header.stage_id !== doc.stage_id) continue
      const fact = progress.entries[0]!
      const count = countTextSymbols(doc.content_json)
      const recorded = fact.unit === 'author_list' ? count : convertUnits(count, 'symbols', fact.unit) * UNIT_FACTORS[fact.unit]
      if (recorded === Number(fact.new_total)) texts.set(id, manuscriptText(doc.content_json))
    }
    return texts.size ? { recordedDocumentText: texts } : {}
  }
}
