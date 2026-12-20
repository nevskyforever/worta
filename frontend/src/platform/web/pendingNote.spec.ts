// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { generateAccountMasterKey } from '@/crypto'
import { amk, at, scope } from './bootstrap.testFixture'
import { BrowserContentNoteApplyRuntime } from './contentNoteApply'
import { sealMaterial } from './materialAuthor'
import { contentRow, routeSetup } from './noteTransport.testFixture'
import { inspectPendingNote, unresolvedPublications, type PendingNote } from './pendingNote'
import type { ReplaySnapshot } from './replayInventory'
import { replayAnchor } from './replayRecords'
import { validateBrowserSyncCursor } from './syncDurability'

async function journal(mutation: 'create' | 'update' | 'delete' = 'update', changedOnServer: boolean | 'received' = false) {
  const f = await routeSetup()
  const create = mutation === 'create'
  const noteId = 'content-note'
  if (!create) {
    await contentRow(f, 2, { id: noteId, compressed: true })
    expect(await new BrowserContentNoteApplyRuntime(f.notes).apply(scope, 2)).toBe('applied')
  }
  const cursor = f.db.inbox.length
  const anchor = replayAnchor({ current_cursor: cursor, projects: [{
    project_id: 'p', bootstrap_id: f.b.bootstrap_id, origin_device_id: scope.deviceId,
    state: 'active', initial_event_count: 0, initial_max_server_sequence: 0,
  }] }, { supported_transport_version: 2, writer_transport_version: 3, cutover_epoch: 2 })
  const snapshot: ReplaySnapshot = {
    manifest: { record_version: 6, contract_version: 6, phase: 'received', account_id: scope.accountId,
      canonical_user_id: scope.canonicalUserId, device_id: scope.deviceId, generation: crypto.randomUUID(),
      receive_cursor: cursor, applied_cursor: cursor, ciphertext_bytes: 0, revision: 1, metadata_cursor: 1,
      source_seeds: [], anchor },
    rows: f.db.inbox as ReplaySnapshot['rows'],
    owners: f.db.ownerHeads as ReplaySnapshot['owners'],
    bindings: f.db.projectBindings as ReplaySnapshot['bindings'],
  }
  const edit: PendingNote['edit'] = {
    kind: 'note', projectId: 'p', stageId: null, cursor, editedAt: at, eventId: crypto.randomUUID(),
    noteId, create, remove: mutation === 'delete', title: 'Private draft', pinned: true,
    content: create ? '<b>literal</b>' : '<p>Private changes</p>', archived: false, color: 'default', sortOrder: 3,
    checklist: [{ id: 'item', text: 'Proofread', checked: false }], tags: ['draft'],
  }
  const raw = await sealMaterial(scope, snapshot, edit, amk, () => true)
  if (changedOnServer) {
    // The local ciphertext still points to revision one. Build a verified newer
    // server prefix independently before presenting both to the recovery reader.
    await contentRow(f, 3, { mutation: 'update', parent: snapshot.rows[1]!.event_id })
    if (changedOnServer !== 'received') expect(await new BrowserContentNoteApplyRuntime(f.notes).apply(scope, 3)).toBe('applied')
    snapshot.rows = f.db.inbox as ReplaySnapshot['rows']
    const manifest = snapshot.manifest!
    manifest.receive_cursor = manifest.anchor.registry.current_cursor = 3
    if (changedOnServer !== 'received') manifest.applied_cursor = 3
  }
  const { item } = (await f.sync.enqueue(scope, [raw]))[0]!
  snapshot.checkpoint = validateBrowserSyncCursor(f.db.cursors[0], scope)
  snapshot.author = { out: [item], receipts: [], intents: [] }
  return { snapshot, item, edit }
}

const inspect = (snapshot: ReplaySnapshot) => inspectPendingNote(scope, snapshot, 'p', amk)

describe('encrypted Web note recovery', () => {
  it.each(['create', 'update'] as const)('opens a sealed %s without changing or acknowledging the journal', async mutation => {
    const { snapshot, edit } = await journal(mutation)
    const before = structuredClone(snapshot)
    expect(JSON.stringify(snapshot)).not.toContain(edit.title)
    const recovered = { unchanged: true, html: mutation === 'update', edit }
    expect(await inspect(snapshot)).toEqual(recovered)
    expect(await inspect(snapshot)).toEqual(recovered)
    expect(snapshot).toEqual(before)
  })

  it('distinguishes a deletion from a blank note and does not expose the prior text', async () => {
    const { snapshot, edit } = await journal('delete')
    expect(await inspect(snapshot)).toMatchObject({
      unchanged: true, html: true, edit: { eventId: edit.eventId, noteId: edit.noteId, create: false,
        remove: true, pinned: false, title: '', content: '', tags: [], checklist: [] },
    })
  })

  it('never offers an edit for a different project, device, local account or signed-in user', async () => {
    const { snapshot } = await journal()
    expect(await inspectPendingNote(scope, snapshot, 'other', amk)).toBeNull()
    for (const key of ['deviceId', 'accountId', 'canonicalUserId']) {
      expect(await inspectPendingNote({ ...scope, [key]: crypto.randomUUID() }, snapshot, 'p', amk)).toBeNull()
    }
  })

  it('refuses mismatched ciphertext, encrypted identities and wire revisions without touching the journal', async () => {
    const { snapshot, item } = await journal()
    const otherKey = await generateAccountMasterKey()
    try { await expect(inspectPendingNote(scope, snapshot, 'p', otherKey)).rejects.toThrow() }
    finally { otherKey.fill(0) }
    const original = JSON.parse(item.raw_body)
    const changed = structuredClone(original)
    const cipher = changed.items[0].object.ciphertext
    changed.items[0].object.ciphertext = (cipher[0] === 'A' ? 'B' : 'A') + cipher.slice(1)
    item.raw_body = JSON.stringify(changed)
    const before = structuredClone(snapshot)
    await expect(inspect(snapshot)).rejects.toThrow()
    expect(snapshot).toEqual(before)
    original.items[0].event.revision++
    item.raw_body = JSON.stringify(original)
    await expect(inspect(snapshot)).rejects.toMatchObject({ code: 'conflicting_record' })
  })

  it('offers only a preview after another device updated the same note', async () => {
    const { snapshot, edit } = await journal('update', true)
    expect(await inspect(snapshot)).toEqual({ unchanged: false, html: true, edit: { ...edit, cursor: 3 } })
  })

  it('pins an authenticated sibling without allowing a retry or applying the peer implicitly', async () => {
    const { snapshot } = await journal('update', 'received')
    const before = structuredClone(snapshot)
    expect(await inspect(snapshot)).toBeNull()
    const review = () => inspectPendingNote(scope, snapshot, 'p', amk, true)
    expect(await review()).toMatchObject({ unchanged: false, competingEventId: snapshot.rows[2]!.event_id })
    expect(snapshot).toEqual(before)
    const row = snapshot.rows[2]!, raw = JSON.parse(row.wire_item)
    raw.event.device_id = scope.deviceId
    row.wire_item = JSON.stringify(raw)
    expect(await review()).toBeNull()
  })

  it('requires an active binding and the original metadata head for a retry', async () => {
    const { snapshot } = await journal()
    snapshot.owners[0]!.tip_event_ids = [crypto.randomUUID()]
    expect((await inspect(snapshot))?.unchanged).toBe(false)
    const fresh = await journal('create')
    fresh.snapshot.bindings = []
    expect((await inspect(fresh.snapshot))?.unchanged).toBe(false)
  })

  it('never treats receipt, self-echo, incomplete replay or ambiguous pending records as a single sealed edit', async () => {
    const { snapshot, item } = await journal()
    const author = snapshot.author!
    author.receipts.push({ event_id: item.event_id })
    expect(await inspect(snapshot)).toBeNull()
    author.receipts = []
    snapshot.manifest!.applied_cursor = 1
    expect(await inspect(snapshot)).toBeNull()
    snapshot.manifest!.applied_cursor = 2
    author.out.push({ ...item, event_id: crypto.randomUUID(), local_ordinal: 2 })
    expect(await inspect(snapshot)).toBeNull()
    author.out.pop()
    snapshot.rows.push({ ...snapshot.rows[1]!, event_id: item.event_id })
    expect(unresolvedPublications(snapshot)).toEqual([])
    expect(await inspect(snapshot)).toBeNull()
  })
})
