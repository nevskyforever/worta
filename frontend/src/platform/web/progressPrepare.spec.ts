// @vitest-environment node
import { expect, it } from 'vitest'
import { stageSetup, stageRow, scope } from './stageApply.testFixture'
import { amk } from './bootstrap.testFixture'
import { inventory } from './provenPrefix.testFixture'
import golden from '@/cloud/__fixtures__/progressCodecV1.json'
import { prepareProgressAppend } from '@/cloud/progressAuthor'
import { frameProgressEvent, type ProgressEvent } from '@/cloud/progressCodec'
import { transitionProgress } from '@/cloud/progressTransition'
import { encryptObjectBytes } from '@/crypto'
import { encodeBase64Url } from '@/api/base64url'
import { authenticateReplayProgress, commitProgressBatch } from './progressApply'
import { inspectPreparedProgressEvent, prepareProgressBatch, prepareProgressGenesis } from './progressPrepare'
import { joinProgressRecords, progressDigest, progressRunLength } from './progressRecords'
import { assertReplayOwnerTransition, replayCoverage, type ReplaySnapshot } from './replayInventory'
import { validateReplayManifest } from './replayRecords'
import { readStageInventory } from './stageApply'
import { validateBrowserInboundPageWithSize } from './syncDurability'

async function progressInput(event: ProgressEvent, sequence: number) {
  const h = event.header, frame = await frameProgressEvent(event)
  const object = await encryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId: h.project_id, entityId: h.entity_id, entityType: 'progress' }, frame)
  const wire = { event: { event_id: h.event_id, device_id: h.device_id, project_id: h.project_id, entity_id: h.entity_id, entity_type: 'progress',
    operation: 'event', revision: h.revision, updated_at: h.updated_at, deleted_at: null, server_sequence: sequence },
    object: { crypto_version: 1, aad_version: 1, nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext) } }
  frame.fill(0); object.nonce.fill(0); object.ciphertext.fill(0)
  return { server_sequence: sequence, wire_item: JSON.stringify(wire) }
}

async function fixture(stageScoped = false) {
  const f = await stageSetup(), event = structuredClone(golden.examples[0]!.event) as ProgressEvent
  const stage = stageScoped ? await stageRow(f, 2) : null
  if (stage) await f.stages.apply(scope, 2)
  const sequence = stage ? 3 : 2
  Object.assign(event.header, { account_id: scope.canonicalUserId, device_id: '44444444-4444-4444-8444-444444444444', project_id: 'p', stage_id: stage ? 's' : null,
    entity_id: stage ? 'stage:s' : 'project', event_id: crypto.randomUUID(), bootstrap_id: f.metadataEvent.header.bootstrap_id, metadata_event_id: f.metadataEvent.header.event_id,
    stage_event_ids: stage ? [stage.event.header.event_id] : [], parents: [], revision: 1, generation: 1, operation: 'genesis' })
  return { f, event, input: await progressInput(event, sequence) }
}
it('prepares genuine encrypted codec11 genesis against authenticated Metadata without writing proofs', async () => {
  const { f, event, input } = await fixture(), before = structuredClone(f.db)
  const plan = await prepareProgressGenesis(scope, input, inventory(f), amk, () => true)
  const data = inspectPreparedProgressEvent(plan, scope, inventory(f))
  expect(data.projection).toEqual({ base_total: event.base_total, entries: event.entries }); expect(data.wireItem).toBe(input.wire_item); expect(f.db).toEqual(before)
  const changed = inventory(f); changed.cursor.pull_cursor++
  expect(() => inspectPreparedProgressEvent(plan, scope, changed)).toThrow('stale_source')
  expect(() => inspectPreparedProgressEvent({} as typeof plan, scope, inventory(f))).toThrow()
})
it('rejects source changes while a detached verification pass is running', async () => {
  const { f, input } = await fixture()
  const source = inventory(f)
  const verifying = prepareProgressGenesis(scope, input, source, amk, () => true)
  source.cursor.pull_cursor++
  await expect(verifying).rejects.toThrow('stale_source')
})
it('rejects damaged ciphertext, wrong sequence, missing Metadata and revoked sessions', async () => {
  const { f, input } = await fixture(), wire = JSON.parse(input.wire_item), original = wire.object.ciphertext
  wire.object.ciphertext = (original[0] === 'A' ? 'B' : 'A') + original.slice(1)
  await expect(prepareProgressGenesis(scope, { ...input, wire_item: JSON.stringify(wire) }, inventory(f), amk, () => true)).rejects.toThrow()
  await expect(prepareProgressGenesis(scope, { ...input, server_sequence: 3 }, inventory(f), amk, () => true)).rejects.toThrow()
  const missing = inventory(f); missing.owners = []
  await expect(prepareProgressGenesis(scope, input, missing, amk, () => true)).rejects.toThrow()
  await expect(prepareProgressGenesis(scope, input, inventory(f), amk, () => false)).rejects.toThrow()
})
it.each(['tombstone', 'correct'] as const)('authenticates a Desktop %s after its encrypted parent', async operation => {
  const { f, event, input } = await fixture()
  const snapshot = inventory(f)
  snapshot.rows.push({ state: 'progress_proven', event_id: event.header.event_id, ...input } as never)
  const deletion = structuredClone(event)
  Object.assign(deletion.header, { operation, event_id: crypto.randomUUID(), parents: [event.header.event_id], revision: 2, generation: 2 })
  const original = event.entries[0]!
  const corrected = { ...original, entry_id: 'corrected', new_total: '130.000000', delta: '30.000000' }
  const entries = operation === 'correct' ? [corrected] : []
  Object.assign(deletion, { migration: null, base_total: null, selected_event_id: event.header.event_id,
    target_entry_id: original.entry_id, entries, rebased_from: operation === 'correct' ? [original.entry_id] : [] })
  const frame = await frameProgressEvent(deletion)
  const object = await encryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId: 'p', entityId: 'project', entityType: 'progress' }, frame)
  const wire = JSON.parse(input.wire_item)
  Object.assign(wire.event, { event_id: deletion.header.event_id, revision: 2, server_sequence: 3 })
  wire.object = { crypto_version: 1, aad_version: 1, nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext) }
  const token = await prepareProgressGenesis(scope, { server_sequence: 3, wire_item: JSON.stringify(wire) }, snapshot, amk, () => true)
  expect(inspectPreparedProgressEvent(token, scope, snapshot).projection).toEqual({ base_total: event.base_total, entries })
})

it('authenticates both Desktop branches and a rebase without choosing a branch by delivery order', async () => {
  const { f, event: root, input } = await fixture()
  const snapshot = inventory(f)
  snapshot.rows.push({ ...input, state: 'progress_proven', event_id: root.header.event_id } as never)
  async function add(event: ProgressEvent, sequence: number) {
    const frame = await frameProgressEvent(event)
    const object = await encryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId: 'p', entityId: 'project', entityType: 'progress' }, frame)
    const wire = JSON.parse(input.wire_item)
    Object.assign(wire.event, { event_id: event.header.event_id, revision: event.header.revision, server_sequence: sequence })
    wire.object = { crypto_version: 1, aad_version: 1, nonce: encodeBase64Url(object.nonce), ciphertext: encodeBase64Url(object.ciphertext) }
    const row = { state: 'progress_proven', event_id: event.header.event_id, server_sequence: sequence, wire_item: JSON.stringify(wire) }
    const token = await prepareProgressGenesis(scope, row, snapshot, amk, () => true)
    const result = inspectPreparedProgressEvent(token, scope, snapshot)
    snapshot.rows.push(row as never)
    return result
  }
  function branch(delta: number, entryId: string): ProgressEvent {
    return { ...root, migration: null, base_total: null, selected_event_id: root.header.event_id,
      header: { ...root.header, operation: 'append', revision: 2, generation: 2,
        parents: [root.header.event_id], event_id: crypto.randomUUID() },
      entries: [{ ...root.entries[0]!, entry_id: entryId, new_total: (120 + delta).toFixed(6), delta: delta.toFixed(6) }] }
  }
  const first = branch(10, 'first'), second = branch(20, 'second')
  expect((await add(first, 3)).tips).toEqual([first.header.event_id])
  expect((await add(second, 4)).tips).toEqual([first.header.event_id, second.header.event_id].sort())
  const resolution: ProgressEvent = {
    ...first, selected_event_id: first.header.event_id, rebased_from: ['second'],
    header: { ...first.header, operation: 'rebase', revision: 3, generation: 3,
      parents: [first.header.event_id, second.header.event_id].sort(), event_id: crypto.randomUUID() },
    entries: [{ ...second.entries[0]!, entry_id: 'transferred', new_total: '150.000000' }],
  }
  await expect(add({ ...resolution, entries: [{ ...resolution.entries[0]!, delta: '19.000000' }] }, 5))
    .rejects.toThrow('progress_rebase_invalid')
  const resolved = await add(resolution, 5)
  expect(resolved.tips).toEqual([resolution.header.event_id])
  expect(resolved.projection.entries.map(entry => entry.new_total)).toEqual(['120.000000', '130.000000', '150.000000'])

  // Replay the same wires together. The second branch extends the root,
  // while its encrypted archive must preserve the first delivered branch.
  const items = snapshot.rows.slice(1).map(row => JSON.parse((row as { wire_item: string }).wire_item))
  await f.sync.commitInboundPage(scope, 1, JSON.stringify({
    protocol_version: 3, encrypted_sync_version: 3, items, next_cursor: 5, has_more: false,
  }))
  const pending = inventory(f)
  const batch = await prepareProgressBatch(scope, pending, 2, 4, amk, () => true)
  const plans = batch.map(token => inspectPreparedProgressEvent(token, scope, pending))
  expect(plans[2]!.previousEventId).toBe(first.header.event_id)
  expect(plans[2]!.tips).toEqual([first.header.event_id, second.header.event_id].sort())
  expect(plans[3]).toEqual(resolved)
})

it('requires a matching accepted outbox and receipt for a sealed Web Progress echo', async () => {
  const { f, event: parent, input } = await fixture()
  const { sealProgressForOutbox } = await import('./progressOutbound')
  const event = prepareProgressAppend({
    parent, chain: transitionProgress(parent), deviceId: scope.deviceId, now: parent.header.updated_at,
    eventId: crypto.randomUUID(), metadataEventId: parent.header.metadata_event_id, stageEventIds: [],
  }, { entryId: crypto.randomUUID(), totalSymbols: '135.000000', unit: 'symbols', writingDay: '2026-10-03' })
  const raw = await sealProgressForOutbox(scope, event, amk)
  const item = JSON.parse(raw).items[0]
  const row = { record_version: 1 as const, state: 'received' as const, event_id: event.header.event_id,
    server_sequence: 3, protocol_version: 3 as const, account_id: scope.accountId, device_id: scope.deviceId,
    wire_item: JSON.stringify({ ...item, event: { ...item.event, device_id: scope.deviceId, server_sequence: 3 } }) }
  const base = inventory(f)
  base.rows.push({ ...input, state: 'progress_proven', event_id: parent.header.event_id } as never, row as never)
  await expect(prepareProgressGenesis(scope, row, base, amk, () => true)).rejects.toThrow()
  base.out.push({ record_version: 1, state: 'accepted', account_id: scope.accountId, device_id: scope.deviceId,
    event_id: row.event_id, raw_body: raw, local_ordinal: 1, protocol_version: 3 })
  base.receipts.push({ record_version: 1, account_id: scope.accountId, device_id: scope.deviceId,
    event_id: row.event_id, server_sequence: 4, duplicate: false, protocol_version: 3 })
  await expect(prepareProgressGenesis(scope, row, base, amk, () => true)).rejects.toThrow('conflicting_record')
  ;(base.receipts[0] as {server_sequence: number}).server_sequence = 3
  const plan = await prepareProgressGenesis(scope, row, base, amk, () => true)
  expect(inspectPreparedProgressEvent(plan, scope, base).projection.entries.at(-1)?.new_total).toBe('135.000000')
})

function damageCiphertext(ciphertext: string) {
  return (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1)
}

const batchFaults = ['ciphertext', 'delta', 'self', 'mixed', 'abort', 'stale', 'closed'] as const

async function batchFixture(stage = false, fault?: typeof batchFaults[number], length = 2) {
  const { f, event: root, input } = await fixture(stage)
  const h = root.header, sequence = input.server_sequence
  const append = prepareProgressAppend({
    parent: root, chain: transitionProgress(root), deviceId: fault === 'self' ? scope.deviceId : h.device_id,
    now: h.updated_at, eventId: crypto.randomUUID(), metadataEventId: h.metadata_event_id, stageEventIds: h.stage_event_ids,
  }, { entryId: crypto.randomUUID(), totalSymbols: '135.000000', unit: 'symbols', writingDay: '2026-10-03' })
  if (fault === 'delta') append.entries[0]!.delta = '16.000000'
  const next = fault === 'mixed' ? structuredClone(root) : append
  if (fault === 'mixed') {
    Object.assign(next.header, { event_id: crypto.randomUUID(), stage_id: null, stage_event_ids: [], entity_id: 'project' })
    next.entries[0]!.entry_id = crypto.randomUUID()
  }
  const second = JSON.parse((await progressInput(next, sequence + 1)).wire_item)
  if (fault === 'ciphertext') second.object.ciphertext = damageCiphertext(second.object.ciphertext)
  const items = [JSON.parse(input.wire_item), second]
  if (length > 2) {
    let parent = append, chain = transitionProgress(parent, transitionProgress(root))
    for (let i = 2; i < length; i++) {
      parent = prepareProgressAppend({ parent, chain, deviceId: h.device_id, now: h.updated_at,
        eventId: crypto.randomUUID(), metadataEventId: h.metadata_event_id, stageEventIds: h.stage_event_ids },
      { entryId: crypto.randomUUID(), totalSymbols: (134 + i).toFixed(6), unit: 'symbols', writingDay: '2026-10-03' })
      chain = transitionProgress(parent, chain)
      items.push(JSON.parse((await progressInput(parent, sequence + i)).wire_item))
    }
  }
  const last = sequence + items.length - 1
  const page = (items: unknown[]) => JSON.stringify({ protocol_version: 3, encrypted_sync_version: 3,
    items, next_cursor: last, has_more: false })
  await f.sync.commitInboundPage(scope, sequence - 1, page(items))
  const all = page(f.db.inbox.map(row => JSON.parse((row as { wire_item: string }).wire_item)))
  const manifest = validateReplayManifest({
    record_version: 6, contract_version: 6, phase: 'received', metadata_cursor: 1, applied_cursor: sequence - 1,
    receive_cursor: last, revision: 1, source_seeds: [], generation: crypto.randomUUID(),
    ciphertext_bytes: validateBrowserInboundPageWithSize(all, 0, scope).ciphertextBytes,
    account_id: scope.accountId, device_id: scope.deviceId, canonical_user_id: scope.canonicalUserId,
    anchor: { registry: { current_cursor: last, projects: [{ project_id: h.project_id, bootstrap_id: h.bootstrap_id,
      origin_device_id: h.device_id, state: 'active', initial_event_count: 0, initial_max_server_sequence: 0 }] },
    transport: { supported_transport_version: 2, writer_transport_version: 3, cutover_epoch: 1 } },
  }, scope)
  f.db.progressLedger = []
  f.db.progressProjection = []
  f.calls.length = 0
  const snapshot = (): ReplaySnapshot => structuredClone({ manifest, rows: f.db.inbox, bindings: f.db.projectBindings,
    owners: f.db.ownerHeads, sources: f.db.localProjects, notes: f.db.localNotes, noteHistory: f.db.legacyNoteHistory,
    checkpoint: f.db.cursors[0], progress: { ledger: f.db.progressLedger, projections: f.db.progressProjection } }) as ReplaySnapshot
  const before = snapshot(), current = () => f.keys.leaseForAccount()?.isCurrent() === true
  if (fault === 'stale') (f.db.cursors[0] as { next_local_ordinal: number }).next_local_ordinal++
  if (fault === 'abort') f.abort()
  const commit = (count = 2, state = before) => commitProgressBatch(f.transaction, scope, state,
    state.manifest!.applied_cursor! + 1, count, amk, current,
    (tx, done, abort) => readStageInventory(tx, scope, data => {
      if (fault === 'closed') f.lock()
      done(data)
    }, abort))
  return { f, root, append, sequence, before, snapshot, current, commit }
}

it.each(['project', 'stage'])('commits remote %s progress together and authenticates both encrypted projections', async target => {
  const { f, root, append, sequence, before, snapshot, current, commit } = await batchFixture(target === 'stage')
  const result = await commit()
  expect(result).toEqual({ status: 'applied', progress_sequences: [sequence, sequence + 1] })
  expect(f.calls.filter(call => call.mode === 'readwrite')).toHaveLength(1)
  const after = snapshot()
  after.manifest = replayCoverage(before.manifest!, after.rows[sequence]!)
  assertReplayOwnerTransition(before, after, sequence, result)
  expect(() => assertReplayOwnerTransition(before, after, sequence, {
    ...result, progress_sequences: [sequence, sequence + 2],
  })).toThrow()
  const advanced = structuredClone(after)
  advanced.checkpoint!.ack_cursor++
  expect(() => assertReplayOwnerTransition(before, advanced, sequence, result)).toThrow()
  const { ledger, projections } = after.progress!
  expect(ledger).toHaveLength(2)
  expect(projections).toMatchObject([{ head_event_id: append.header.event_id }])
  const joined = await Promise.all(after.rows.slice(-2).map(async row => {
    if (row.state !== 'progress_proven') throw Error('missing progress proof')
    const records = joinProgressRecords(scope, row, ledger, projections)
    expect(row.record_version).toBe(13)
    expect(row.progress_proof).toEqual({ record_version: 1, owner_kind: 'progress', outcome: 'applied',
      ledger_digest: await progressDigest(records.ledger), projection_digest: await progressDigest(records.projection) })
    return { ...records, proof: row.progress_proof }
  }))
  const first = joined[0]!, second = joined[1]!
  expect(first.projection.head_event_id).toBe(root.header.event_id)
  expect(second.ledger.previous_projection).toEqual(first.projection)
  await expect(authenticateReplayProgress(scope, after, amk, current)).resolves.toEqual([{
    project_id: 'p', stage_id: root.header.stage_id, event_id: append.header.event_id,
    base_total: root.base_total, entries: [...root.entries, ...append.entries],
  }])

  // Matching hashes cannot authorize a damaged encrypted archive during recovery.
  const envelope = second.ledger.previous_projection!.envelope
  envelope.ciphertext = damageCiphertext(envelope.ciphertext)
  first.proof.projection_digest = await progressDigest(second.ledger.previous_projection)
  second.proof.ledger_digest = await progressDigest(second.ledger)
  await expect(authenticateReplayProgress(scope, after, amk, current)).rejects.toThrow()
})

it.each(batchFaults)('leaves the whole progress batch pending on %s', async fault => {
  const { f, commit } = await batchFixture(fault === 'mixed', fault)
  const unchanged = structuredClone(f.db)
  const errors = { delta: 'progress_base_inconsistent', closed: 'closed', abort: 'storage_failed' }
  if (fault === 'delta' || fault === 'closed' || fault === 'abort') await expect(commit()).rejects.toThrow(errors[fault])
  else await expect(commit()).rejects.toThrow()
  expect(f.db).toEqual(unchanged)
  if (fault === 'abort') {
    f.abort(false)
    await expect(commit()).resolves.toEqual({ status: 'applied', progress_sequences: [2, 3] })
  }
})

it('caps a run at 32 and resumes from its authenticated final projection', async () => {
  const { f, before, sequence, snapshot, current, commit } = await batchFixture(false, undefined, 34)
  const unchanged = structuredClone(f.db)
  expect(progressRunLength(before.rows, sequence, scope.deviceId)).toBe(32)
  for (const count of [1, 33]) await expect(commit(count)).rejects.toThrow()
  expect(f.db).toEqual(unchanged)

  const first = await commit(32), middle = snapshot()
  middle.manifest = replayCoverage(before.manifest!, middle.rows[sequence + 30]!)
  assertReplayOwnerTransition(before, middle, sequence, first)
  expect(middle.rows.slice(-2)).toEqual(before.rows.slice(-2))
  expect(progressRunLength(middle.rows, sequence + 32, scope.deviceId)).toBe(2)
  const second = await commit(2, middle), after = snapshot()
  after.manifest = replayCoverage(middle.manifest, after.rows.at(-1)!)
  assertReplayOwnerTransition(middle, after, sequence + 32, second)
  const chains = await authenticateReplayProgress(scope, after, amk, current)
  expect(chains[0]!.entries).toHaveLength(34)
  expect(after.checkpoint).toEqual(before.checkpoint)
  expect(f.calls.filter(call => call.mode === 'readwrite')).toHaveLength(2)
})
