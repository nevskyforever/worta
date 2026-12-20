// @vitest-environment node
import { expect, it } from 'vitest'
import { stageSetup, stageRow, scope } from './stageApply.testFixture'
import { amk } from './bootstrap.testFixture'
import { inventory } from './provenPrefix.testFixture'
import golden from '@/cloud/__fixtures__/documentCodecV1.json'
import { frameDocumentEvent, type DocumentEvent } from '@/cloud/documentCodec'
import { selectMaterialFrame } from '@/cloud/materialFrame'
import { authenticateReplayDocuments, commitDocumentEvent } from './documentApply'
import type { ReplaySnapshot } from './replayInventory'
import { encryptObjectBytes } from '@/crypto'
import { encodeBase64Url } from '@/api/base64url'
import { inspectPreparedDocumentGenesis, prepareDocumentGenesis, prepareDocumentEvent } from './documentPrepare'

async function fixture(stageScoped = false) {
  const f = await stageSetup(), event = structuredClone(golden.examples[0]!.event) as DocumentEvent
  const stage = stageScoped ? await stageRow(f, 2) : null
  if (stage) await f.stages.apply(scope, 2)
  const sequence = stage ? 3 : 2
  Object.assign(event.header, { account_id: scope.canonicalUserId, device_id: '44444444-4444-4444-8444-444444444444', project_id: 'p', stage_id: stage ? 's' : null,
    entity_id: 'doc', event_id: crypto.randomUUID(), bootstrap_id: f.metadataEvent.header.bootstrap_id, metadata_event_id: f.metadataEvent.header.event_id,
    stage_event_ids: stage ? [stage.event.header.event_id] : [], parents: [], revision: 1, generation: 1, operation: 'create' })
  Object.assign(event.document!, { id: 'doc', project_id: 'p', stage_id: stage ? 's' : null })
  return { f, event, input: await encryptedInput(sequence, event) }
}

async function encryptedInput(sequence: number, event: DocumentEvent, parent?: DocumentEvent) {
  const original = await frameDocumentEvent(event)
  const frame = parent ? await selectMaterialFrame(original, async () => ({ compression_id1: true, document_delta_v1: true }),
    async () => ({ eventId: parent.header.event_id, revision: parent.header.revision,
      bootstrapId: parent.header.bootstrap_id, document: parent.document! })) : original
  expect([...frame.slice(9, 11)]).toEqual([10, parent ? 2 : 1])
  const object = await encryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId: 'p', entityId: 'doc', entityType: 'document' }, frame)
  const wire = { event: { event_id: event.header.event_id, device_id: event.header.device_id, project_id: 'p', entity_id: 'doc', entity_type: 'document', operation: 'event', revision: event.header.revision, updated_at: event.header.updated_at, deleted_at: null, server_sequence: sequence },
    object: { crypto_version: 1, aad_version: 1, nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext) } }
  original.fill(0); frame.fill(0); object.nonce.fill(0); object.ciphertext.fill(0)
  return { server_sequence: sequence, wire_item: JSON.stringify(wire) }
}
it('prepares genuine encrypted codec10 genesis against authenticated Metadata without writing proofs', async () => {
  const { f, event, input } = await fixture(), before = structuredClone(f.db)
  const plan = await prepareDocumentGenesis(scope, input, inventory(f), amk, () => true)
  const data = inspectPreparedDocumentGenesis(plan, scope, inventory(f))
  expect(data.projection).toEqual(event.document); expect(data.wireItem).toBe(input.wire_item); expect(f.db).toEqual(before)
  const changed = inventory(f); changed.cursor.pull_cursor++
  expect(() => inspectPreparedDocumentGenesis(plan, scope, changed)).toThrow('stale_source')
  expect(() => inspectPreparedDocumentGenesis({} as typeof plan, scope, inventory(f))).toThrow()
})
it('rejects damaged ciphertext, wrong sequence, missing Metadata and revoked sessions', async () => {
  const { f, input } = await fixture(), wire = JSON.parse(input.wire_item), original = wire.object.ciphertext
  wire.object.ciphertext = (original[0] === 'A' ? 'B' : 'A') + original.slice(1)
  await expect(prepareDocumentGenesis(scope, { ...input, wire_item: JSON.stringify(wire) }, inventory(f), amk, () => true)).rejects.toThrow()
  await expect(prepareDocumentGenesis(scope, { ...input, server_sequence: 3 }, inventory(f), amk, () => true)).rejects.toThrow()
  const missing = inventory(f); missing.owners = []
  await expect(prepareDocumentGenesis(scope, input, missing, amk, () => true)).rejects.toThrow()
  await expect(prepareDocumentGenesis(scope, input, inventory(f), amk, () => false)).rejects.toThrow()
})

it('rejects an encrypted codec10 update without an authenticated current parent', async () => {
  const { f, event } = await fixture()
  Object.assign(event.header, { operation: 'update', revision: 2, generation: 2, parents: [crypto.randomUUID()] })
  const frame = await frameDocumentEvent(event)
  const sealed = await encryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId: 'p', entityId: 'doc', entityType: 'document' }, frame)
  try {
    const wire = { event: { event_id: event.header.event_id, device_id: event.header.device_id, project_id: 'p', entity_id: 'doc', entity_type: 'document', operation: 'event', revision: 2, updated_at: event.header.updated_at, deleted_at: null, server_sequence: 3 },
      object: { crypto_version: 1, aad_version: 1, nonce: encodeBase64Url(sealed.nonce), ciphertext: encodeBase64Url(sealed.ciphertext) } }
    const before = structuredClone(f.db)
    await expect(prepareDocumentEvent(scope, { server_sequence: 3, wire_item: JSON.stringify(wire) }, inventory(f), amk, () => true)).rejects.toThrow()
    expect(f.db).toEqual(before)
  } finally { frame.fill(0); sealed.nonce.fill(0); sealed.ciphertext.fill(0) }
})

it('requires genuine Stage owner certification for a Stage-scoped Document', async () => {
  const { f, event, input } = await fixture(true), v = inventory(f)
  const token = await prepareDocumentEvent(scope, input, v, amk, () => true)
  expect(inspectPreparedDocumentGenesis(token, scope, v).projection).toEqual(event.document)
  const missing = inventory(f); missing.owners = missing.owners.filter(value => (value as { owner_kind: string }).owner_kind !== 'stage')
  await expect(prepareDocumentEvent(scope, input, missing, amk, () => true)).rejects.toThrow()
  const corrupted = inventory(f)
  const head = corrupted.owners.find(value => (value as { owner_kind: string }).owner_kind === 'stage') as { history: { wire_digest: string }[] }
  head.history[0]!.wire_digest = '0'.repeat(64)
  await expect(prepareDocumentEvent(scope, input, corrupted, amk, () => true)).rejects.toThrow()
})

async function provenDocumentHistory() {
  const { f, event: parent } = await fixture()
  const paragraphs = Array.from({ length: 128 }, (_, i) =>
    ({ type: 'paragraph', content: [{ type: 'text', text: `Параграф ${i} — ${i ** 4}.` }] }))
  parent.document!.content_json = { type: 'doc', content: paragraphs }
  const first = await encryptedInput(2, parent)
  f.db.documentLedger = []
  f.db.documentProjection = []
  f.db.inbox.push({ ...first, record_version: 1, account_id: scope.accountId, device_id: scope.deviceId,
    protocol_version: 3, state: 'received', event_id: parent.header.event_id })
  Object.assign(f.db.cursors[0]!, { pull_cursor: 2 })
  const before = inventory(f)
  const token = await prepareDocumentEvent(scope, first, before, amk, () => true)
  await commitDocumentEvent(f.transaction, scope, token, before, amk, () => true, (_tx, done) => done(inventory(f)))
  expect(f.db.inbox[1]).toMatchObject({ state: 'document_proven', event_id: parent.header.event_id })
  const event = structuredClone(parent)
  event.header = { ...parent.header, event_id: crypto.randomUUID(), revision: 2, generation: 2,
    operation: 'update', parents: [parent.header.event_id] }
  const revised = structuredClone(paragraphs)
  revised[53]!.content[0]!.text = 'Правка на другом устройстве 🖋'
  event.document!.content_json = { type: 'doc', content: revised }
  const input = await encryptedInput(3, event, parent)
  return { f, parent, event, input }
}

it('opens an encrypted 10/v2 update after reloading the proven 10/v1 document and its projection', async () => {
  const { f, parent, event, input } = await provenDocumentHistory()
  const snapshot = structuredClone({ manifest: null, checkpoint: f.db.cursors[0], rows: f.db.inbox,
    owners: f.db.ownerHeads, bindings: f.db.projectBindings,
    documents: { ledger: f.db.documentLedger, projections: f.db.documentProjection } }) as ReplaySnapshot
  expect(await authenticateReplayDocuments(scope, snapshot, amk, () => true)).toEqual([parent.document])
  const restored = inventory(f)
  const token = await prepareDocumentEvent(scope, input, restored, amk, () => true)
  expect(inspectPreparedDocumentGenesis(token, scope, restored)).toEqual({
    event, projection: event.document, serverSequence: 3, wireItem: input.wire_item,
  })
  expect(inventory(f)).toEqual(restored)
})

it.each([
  ['absent', 'unsupported_local_source'],
  ['unproven', 'unsupported_local_source'],
  ['corrupted', 'decrypt_failed'],
  ['substituted', 'document_parent_invalid'],
])('rejects a 10/v2 update when the parent is %s', async (failure, code) => {
  const { f, parent, input } = await provenDocumentHistory()
  const restored = inventory(f)
  const row = restored.rows[1] as { state: string; wire_item: string }
  if (failure === 'absent') restored.rows.splice(1, 1)
  if (failure === 'unproven') row.state = 'received'
  if (failure === 'corrupted') {
    const wire = JSON.parse(row.wire_item), original = wire.object.ciphertext
    wire.object.ciphertext = (original[0] === 'A' ? 'B' : 'A') + original.slice(1)
    row.wire_item = JSON.stringify(wire)
  }
  if (failure === 'substituted') {
    parent.document!.title = 'Изменено с сохранением идентификатора'
    row.wire_item = (await encryptedInput(2, parent)).wire_item
  }
  const before = structuredClone(restored)
  await expect(prepareDocumentEvent(scope, input, restored, amk, () => true)).rejects.toMatchObject({ code })
  expect(restored).toEqual(before)
})
