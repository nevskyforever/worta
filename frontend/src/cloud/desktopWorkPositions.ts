import { canonical } from './projectMetadataCodec'
import type { DocumentEvent } from './documentCodec'
import type { MapEvent } from './mapCodec'
import { exchangePosition, validPosition, type WorkPosition } from './workPositionTransport'

// Desktop resource windows share view preferences with the main window. Only
// the latter owns a cloud session. Never persist the manuscript or a map here.
export interface MaterialSlot {
  kind: WorkPosition['kind']
  project_id: string
  stage_id: string | null
}

const slotKey = (s: MaterialSlot) => JSON.stringify([s.kind, s.project_id, s.stage_id])
const localKey = (s: MaterialSlot) => 'worta:work-view:' + slotKey(s)
const jobsPrefix = (account: string) => 'worta:work-event:' + JSON.stringify(account) + ':'
const remoteKey = (slot: MaterialSlot) => 'worta:work-received:' + slotKey(slot)

async function fingerprint(content: unknown) {
  const bytes = new TextEncoder().encode(canonical(content))
  try {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
  } finally { bytes.fill(0) }
}

const writing = new Map<string, symbol>()
export async function rememberDesktopPosition(slot: MaterialSlot, content: unknown, position: WorkPosition) {
  const key = localKey(slot)
  const token = Symbol()
  try {
    if (!validPosition(position) || position.kind !== slot.kind) return
    writing.set(key, token)
    const hash = await fingerprint(content)
    if (writing.get(key) === token) localStorage.setItem(key, JSON.stringify({ hash, position }))
  } catch { /* Optional when the WebView does not permit preferences. */ }
  finally { if (writing.get(key) === token) writing.delete(key) }
}

export async function localPosition(slot: MaterialSlot, content: unknown, version?: string) {
  try {
    const saved = JSON.parse(localStorage.getItem(localKey(slot)) ?? 'null')
    if (version && saved?.version && version !== saved.version) return null
    if (validPosition(saved?.position) && saved.position.kind === slot.kind
      && saved.hash === await fingerprint(content)) return saved.position
  } catch { /* Invalid or unavailable preferences are ignored. */ }
  return null
}

export function receivedPosition(slot: MaterialSlot, eventId: string) {
  try {
    const saved = JSON.parse(localStorage.getItem(remoteKey(slot)) ?? 'null')
    if (saved?.eventId === eventId && validPosition(saved.position) && saved.position.kind === slot.kind)
      return saved.position
  } catch { /* Invalid or unavailable preferences are ignored. */ }
  return null
}

// A desktop save can be coalesced with subsequent drafts. Its immediate
// expected_heads still describes the parent. Bind only the exact snapshot
// echoed and applied by the authenticated material reader, never that parent.
export async function positionAfterApply(account: string, device: string, event: DocumentEvent | MapEvent) {
  try {
    const { project_id, stage_id, event_id, device_id } = event.header
    const slot: MaterialSlot = { kind: 'document' in event ? 'document' : 'map', project_id, stage_id }
    const key = jobsPrefix(account) + slotKey(slot)
    if (event.mutation === 'delete') {
      localStorage.removeItem(key)
      localStorage.removeItem(remoteKey(slot))
      localStorage.removeItem(localKey(slot))
      return
    }
    let position: WorkPosition | null = null
    if (device_id === device) {
      const raw = localStorage.getItem(localKey(slot))
      position = await localPosition(slot, 'document' in event ? event.document?.content_json : event.map?.data, event_id)
      if (!position || !raw || localStorage.getItem(localKey(slot)) !== raw) {
        localStorage.removeItem(key)
        return
      }
      // Another device may later restore the very same text at a different
      // cursor. Once confirmed, this local hint belongs to just one event.
      localStorage.setItem(localKey(slot), JSON.stringify({ hash: JSON.parse(raw).hash, position, version: event_id }))
    }
    localStorage.setItem(key, JSON.stringify({ eventId: event_id, position }))
  } catch { /* Never block application or ACK of an authenticated material. */ }
}

type Context = Parameters<typeof exchangePosition>[0]

// One pending attachment per owner, independent of the content outbox.
// The next successful exchange retries failed transfers, including after restart.
export async function syncDesktopPositions(account: string, op: Context, ready: ReadonlySet<string>) {
  try {
    const prefix = jobsPrefix(account)
    const keys = Object.keys(localStorage).filter(key => key.startsWith(prefix))
    async function transfer() {
      while (keys.length && !op.signal.aborted) {
        const key = keys.pop()!
        try {
          const raw = localStorage.getItem(key)
          if (!raw) continue
          const [kind, project_id, stage_id] = JSON.parse(key.slice(prefix.length))
          if (!ready.has(project_id)) continue
          const { eventId, position } = JSON.parse(raw)
          if (!['map', 'document'].includes(kind) || (position && (!validPosition(position) || position.kind !== kind)))
            continue
          const result = await exchangePosition(op, eventId, position ?? undefined)
          op.check()
          if (localStorage.getItem(key) !== raw) continue
          if (!position && result?.kind === kind) {
            localStorage.setItem(remoteKey({ kind, project_id, stage_id }), JSON.stringify({ eventId, position: result }))
          }
          localStorage.removeItem(key)
        } catch {
          // A failed transfer remains queued. Keep other workspaces independent.
          if (op.signal.aborted) return
        }
      }
    }
    await Promise.all([transfer(), transfer(), transfer()])
  } catch { /* A missing view preference never invalidates a successful sync. */ }
}
