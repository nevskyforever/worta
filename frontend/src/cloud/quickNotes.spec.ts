// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'

import { generateAccountMasterKey } from '@/crypto'
import { QuickNoteCleanupError } from '@/core/repositories/notes'
import type { PreferenceContext } from './sharedPreferences'
import { addQuickNote, readQuickNotes, removeQuickNote } from './quickNotes'

afterEach(() => vi.unstubAllGlobals())

async function setup() {
  const key = await generateAccountMasterKey()
  const controller = new AbortController()
  const op: Omit<PreferenceContext, 'changed'> = {
    scope: { canonicalUserId: crypto.randomUUID() },
    signal: controller.signal, check: () => controller.signal.throwIfAborted(),
    request: send => send('test'), lease: { use: run => run(key) },
  }
  const note = { id: crypto.randomUUID(), content: '  Секретная идея\n<b>📖</b>  ', createdAt: new Date().toISOString() }
  type Stored = { revision: number; object: { ciphertext: string; nonce: string } }
  const server = { data: null as Stored | null, lost: false, conflict: false, ignore: false }
  const request = vi.fn(async (path: string, init: RequestInit) => {
    expect(path).toMatch(/\/api\/v3\/sync\/encrypted\/quick-notes$/)
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test')
    expect(init.cache).toBe('no-store')
    if (init.method !== 'PUT') return Response.json(server.data)
    const raw = String(init.body)
    expect(raw).not.toContain('Секретная')
    expect(raw).not.toContain(note.id)
    const body = JSON.parse(raw) as Stored
    expect(body.revision).toBe((server.data?.revision ?? 0) + 1)
    if (server.conflict) return Response.json({ detail: { code: 'quick_notes_changed' } }, { status: 409 })
    if (!server.ignore) server.data = body
    if (server.lost) throw new TypeError('network')
    return Response.json(body.revision)
  })
  vi.stubGlobal('fetch', request)
  return { op, server, note, request, controller }
}

it('authenticates the inbox for this account and revision and confirms an uncertain save without duplicates', async () => {
  const { op, server, note, request } = await setup()
  expect(await readQuickNotes(op)).toEqual({ revision: 0, notes: [] })
  server.lost = true
  await addQuickNote(op, note)
  expect(Buffer.from(server.data!.object.ciphertext, 'base64url')).toHaveLength(4112)
  await addQuickNote(op, note)
  expect(request.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(1)
  await expect(addQuickNote(op, { ...note, content: 'changed' })).rejects.toThrow('quick_notes_changed')
  expect(await readQuickNotes(op)).toEqual({ revision: 1, notes: [note] })
  await expect(readQuickNotes({ ...op, scope: { canonicalUserId: 'other' } })).rejects.toThrow()
  server.data!.revision++
  await expect(readQuickNotes(op)).rejects.toThrow()
  server.data!.revision--
  const second = { ...note, id: crypto.randomUUID(), content: '🎬'.repeat(8000) }
  await addQuickNote(op, second)
  expect((await readQuickNotes(op)).notes).toEqual([second, note])
  await removeQuickNote(op, note)
  expect((await readQuickNotes(op)).notes).toEqual([second])
})

it('rejects invalid notes, missing readback, stale snapshots and corrupt envelopes without overwriting data', async () => {
  const { op, server, note, request } = await setup()
  for (const content of [' ', 'abc\0', 'a'.repeat(16_001)]) {
    await expect(addQuickNote(op, { ...note, content })).rejects.toThrow()
  }
  expect(request).not.toHaveBeenCalled()
  server.ignore = true
  await expect(addQuickNote(op, note)).rejects.toThrow('quick_notes_changed')
  server.ignore = false
  await addQuickNote(op, note)
  server.conflict = true
  await expect(removeQuickNote(op, note)).rejects.toMatchObject({ status: 409 })
  expect((await readQuickNotes(op)).notes).toEqual([note])
  const stored = server.data!
  const original = stored.object.ciphertext
  stored.object.ciphertext = (original[0] === 'A' ? 'B' : 'A') + original.slice(1)
  await expect(removeQuickNote(op, note)).rejects.toThrow()
  stored.object.ciphertext = 'AAAA'
  await expect(readQuickNotes(op)).rejects.toThrow('Invalid canonical Base64URL value.')
  stored.object.ciphertext = Buffer.alloc(4113).toString('base64url')
  await expect(readQuickNotes(op)).rejects.toThrow('invalid_encrypted_sync_v3')
})

it('publishes the authenticated source first, retaining it if either confirmation fails', async () => {
  const { op, server, note, controller } = await setup()
  await addQuickNote(op, note)
  const publish = vi.fn().mockRejectedValueOnce(new Error('read_only')).mockResolvedValue(undefined)
  await expect(removeQuickNote(op, { ...note, content: 'different' }, publish)).rejects.toThrow('quick_notes_changed')
  expect(publish).not.toHaveBeenCalled()
  await expect(removeQuickNote(op, note, publish)).rejects.toThrow('read_only')
  server.conflict = true
  await expect(removeQuickNote(op, note, publish)).rejects.toBeInstanceOf(QuickNoteCleanupError)
  expect((await readQuickNotes(op)).notes).toEqual([note])
  server.conflict = false
  await expect(removeQuickNote(op, note, async () => controller.abort())).rejects.toBeInstanceOf(QuickNoteCleanupError)
  expect(server.data?.revision).toBe(1)
})
