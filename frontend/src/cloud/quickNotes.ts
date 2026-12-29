import { ApiError } from '@/api/client'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { QuickNoteCleanupError, QuickNotesFullError } from '@/core/repositories/notes'
import { decryptAccountObject, encryptAccountObject } from '@/crypto/accountObjectCrypto'
import { QUICK_NOTE_MAX_LENGTH, type QuickNote } from '@/types/notes'
import { canonical } from './projectMetadataCodec'
import type { PreferenceContext } from './sharedPreferences'

type Context = Omit<PreferenceContext, 'changed'>
type Snapshot = { revision: number; notes: QuickNote[] }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function context(op: Context, revision: number) {
  return { userId: op.scope.canonicalUserId, scope: 'account' as const, entityType: 'quick_notes', entityId: 'v1/' + revision }
}

function valid(note: QuickNote): boolean {
  return !!note && Object.keys(note).length === 3 && typeof note.id === 'string' && uuid.test(note.id)
    && typeof note.content === 'string' && note.content.length <= QUICK_NOTE_MAX_LENGTH && !!note.content.trim()
    && !note.content.includes('\0')
    && typeof note.createdAt === 'string' && Number.isFinite(Date.parse(note.createdAt))
    && new Date(note.createdAt).toISOString() === note.createdAt
}

export async function readQuickNotes(op: Context): Promise<Snapshot> {
  const data = await op.request(token => encryptedSyncV3Api.quickNotes(token, op.signal))
  op.check()
  if (!data) return { revision: 0, notes: [] }
  const bytes = await op.lease.use(key => decryptAccountObject(key, context(op, data.revision), data.object))
  try {
    op.check()
    const end = bytes.indexOf(0)
    if (end < 0 || bytes.subarray(end).some(Boolean)) throw new Error('invalid_quick_notes')
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
    const notes: QuickNote[] = JSON.parse(raw)
    if (!Array.isArray(notes) || !notes.every(valid) || new Set(notes.map(note => note.id)).size !== notes.length
      || canonical(notes) !== raw) throw new Error('invalid_quick_notes')
    return { revision: data.revision, notes }
  } finally { bytes.fill(0) }
}

async function commit(op: Context, { revision, notes }: Snapshot) {
  const raw = canonical(notes)
  const payload = new TextEncoder().encode(raw)
  if (payload.length >= 512 * 1024) {
    payload.fill(0)
    throw new QuickNotesFullError()
  }
  const frame = new Uint8Array(Math.ceil((payload.length + 1) / 4096) * 4096)
  frame.set(payload)
  payload.fill(0)
  const envelope = await op.lease.use(key => encryptAccountObject(key, context(op, revision), frame))
    .finally(() => frame.fill(0))
  try {
    op.check()
    try {
      await op.request(token => encryptedSyncV3Api.saveQuickNotes(token, revision, envelope, op.signal))
    } catch (error) {
      op.check()
      // A lost response can follow a successful commit. Never infer success from the PUT alone.
      if (!(error instanceof ApiError) || (error.status !== 0 && error.status < 500)) throw error
    }
    const verified = await readQuickNotes(op)
    if (verified.revision !== revision || canonical(verified.notes) !== raw) throw new Error('quick_notes_changed')
  } finally {
    envelope.nonce.fill(0)
    envelope.ciphertext.fill(0)
  }
}

export async function addQuickNote(op: Context, note: QuickNote) {
  if (!valid(note)) throw new Error('invalid_quick_note')
  const { revision, notes } = await readQuickNotes(op)
  const prior = notes.find(item => item.id === note.id)
  if (prior) {
    if (canonical(prior) !== canonical(note)) throw new Error('quick_notes_changed')
    return
  }
  await commit(op, { revision: revision + 1, notes: [note, ...notes] })
}

export async function removeQuickNote(op: Context, note: QuickNote, transfer?: () => Promise<void>) {
  const { revision, notes } = await readQuickNotes(op)
  const prior = notes.find(item => item.id === note.id)
  if (!prior || canonical(prior) !== canonical(note)) throw new Error('quick_notes_changed')
  if (transfer) await transfer()
  try {
    op.check()
    await commit(op, { revision: revision + 1, notes: notes.filter(item => item.id !== note.id) })
  } catch (error) {
    if (transfer) throw new QuickNoteCleanupError()
    throw error
  }
}
