import type { ProgressChain } from '@/cloud/progressTransition'
import { encryptObjectBytes, decryptObjectBytes, type AccountMasterKey } from '@/crypto'
import { encodeBase64Url, decodeBase64Url } from '@/api/base64url'
import { canonical } from '@/cloud/projectMetadataCodec'
import { BrowserPersistenceError } from './persistence'
import type { ReplaySnapshot } from './replayInventory'
import { REPLAY_LIMITS, replaySame } from './replayRecords'
import { prepareProgressBatch, prepareProgressHistory, snapshotProgressInventory, inspectPreparedProgressEvent, type PreparedProgressEvent } from './progressPrepare'
import type { BrowserPrefixInventory } from './provenPrefixRecords'
import { validateBrowserInboxRecord, type BrowserOutboxRecord, type BrowserUploadReceipt, type BrowserSyncScope, type BrowserSyncTransaction } from './syncDurability'

import { sealProgressPublicationProof, verifyProgressPublicationProof } from './progressOutbound'
import { joinProgressRecords, progressDigest, type ProgressInbox, type ProgressLedger as ProgressGenesisLedger, type ProgressProjection } from './progressRecords'
export type { ProgressLedger as ProgressGenesisLedger, ProgressProjection } from './progressRecords'
const fail = (): never => { throw new BrowserPersistenceError('corrupt_record') }

function publicationRows(inventory: BrowserPrefixInventory, eventId: string) {
  return {
    out: inventory.out.find(row => (row as BrowserOutboxRecord).event_id === eventId) as BrowserOutboxRecord,
    receipt: inventory.receipts.find(row => (row as BrowserUploadReceipt).event_id === eventId) as BrowserUploadReceipt,
    inbox: inventory.rows.find(row => (row as ProgressInbox).event_id === eventId),
  }
}

type ReadProgressInventory = (tx: IDBTransaction, done: (inventory: BrowserPrefixInventory) => void, abort: (error: unknown) => void) => void
export interface ProgressCommitResult { status: 'applied'; progress_sequences: number[] }

async function sealProgressChange(scope: BrowserSyncScope, token: PreparedProgressEvent, expected: BrowserPrefixInventory,
  amk: AccountMasterKey, current: () => boolean, previous?: ProgressProjection) {
  const plan = inspectPreparedProgressEvent(token, scope, expected), h = plan.event.header
  const ledger: ProgressGenesisLedger = { account_id: scope.accountId, device_id: scope.deviceId, project_id: h.project_id,
    entity_id: h.entity_id, event_id: h.event_id, server_sequence: plan.serverSequence, outcome: 'applied', wire_item: plan.wireItem }
  const bytes = new TextEncoder().encode(canonical({ chain: plan.projection, event_id: h.event_id, server_sequence: plan.serverSequence }))
  let projection: ProgressProjection
  try {
    const sealed = await encryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId: h.project_id, entityId: h.entity_id, entityType: 'progress' }, bytes)
    try { projection = { account_id: scope.accountId, device_id: scope.deviceId, project_id: h.project_id, entity_id: h.entity_id, head_event_id: h.event_id,
      envelope: { crypto_version: 1, aad_version: 1, nonce: encodeBase64Url(sealed.nonce), ciphertext: encodeBase64Url(sealed.ciphertext) } } }
    finally { sealed.nonce.fill(0); sealed.ciphertext.fill(0) }
  } finally { bytes.fill(0) }
  // Archive the last delivered projection byte-for-byte, even for a fork
  // whose causal parent is different from the last delivered event.
  if ((previous?.head_event_id ?? null) !== plan.previousEventId) fail()
  if (previous) ledger.previous_projection = previous
  if (h.device_id === scope.deviceId) {
    const { out, receipt, inbox } = publicationRows(expected, h.event_id)
    ledger.publication_proof = await sealProgressPublicationProof(scope, out, receipt, inbox, amk)
  }
  const proof = { record_version: 1 as const, owner_kind: 'progress' as const, outcome: 'applied' as const, ledger_digest: await progressDigest(ledger), projection_digest: await progressDigest(projection) }
  if (!current()) throw new BrowserPersistenceError('closed')
  return { token, ledger, projection, proof }
}

/** Transaction adapter; caller must supply the replay CAS transaction and its inventory reader. */
export async function commitProgressEvent(transaction: BrowserSyncTransaction, scope: BrowserSyncScope,
  token: PreparedProgressEvent, expected: BrowserPrefixInventory, amk: AccountMasterKey,
  current: () => boolean, readInventory: ReadProgressInventory): Promise<'applied' | 'already_applied'> {
  const plan = inspectPreparedProgressEvent(token, scope, expected), h = plan.event.header
  const previous = plan.previousEventId === null ? undefined
    : await transaction<ProgressProjection>(scope, ['progressProjection'], 'readonly', (tx, done, abort) => {
      const read = tx.objectStore('progressProjection').get([scope.accountId, h.project_id, h.entity_id])
      read.onsuccess = () => { try { done(structuredClone(read.result)) } catch (error) { abort(error) } }
    })
  const change = await sealProgressChange(scope, token, expected, amk, current, previous)
  return writeProgressChanges(transaction, scope, [change], current, readInventory, 'applied' as const)
}

export async function commitProgressBatch(transaction: BrowserSyncTransaction, scope: BrowserSyncScope,
  snapshot: ReplaySnapshot, sequence: number, count: number, amk: AccountMasterKey,
  current: () => boolean, readInventory: ReadProgressInventory): Promise<ProgressCommitResult> {
  const manifest = snapshot.manifest
  if (manifest?.contract_version !== 6 || manifest.phase !== 'received' || manifest.applied_cursor !== sequence - 1
    || !snapshot.progress) throw new BrowserPersistenceError('stale_cursor')
  const inventory = progressPreparationInventory(snapshot)
  const existing = await authenticateReplayProgress(scope, snapshot, amk, current)
  const tokens = await prepareProgressBatch(scope, inventory, sequence, count, amk, current)
  const first = inspectPreparedProgressEvent(tokens[0]!, scope, inventory).event.header
  const otherIds = new Set(existing.filter(value => value.project_id !== first.project_id || value.stage_id !== first.stage_id)
    .flatMap(value => value.entries.map(entry => entry.entry_id)))
  let previous = (snapshot.progress.projections as ProgressProjection[]).find(value =>
    value.project_id === first.project_id && value.entity_id === first.entity_id)
  const changes = []
  let bytes = 0
  for (const token of tokens) {
    const plan = inspectPreparedProgressEvent(token, scope, inventory)
    if (plan.event.header.stage_id !== first.stage_id || plan.projection.entries.some(entry => otherIds.has(entry.entry_id)))
      throw new BrowserPersistenceError('conflicting_record')
    const change = await sealProgressChange(scope, token, inventory, amk, current, previous)
    bytes += change.projection.envelope.ciphertext.length
    if (bytes > REPLAY_LIMITS.inventoryBytes) fail()
    changes.push(change)
    previous = change.projection
  }
  return writeProgressChanges<ProgressCommitResult>(transaction, scope, changes, current, readInventory,
    { status: 'applied', progress_sequences: changes.map(change => change.ledger.server_sequence) })
}

function writeProgressChanges<T>(transaction: BrowserSyncTransaction, scope: BrowserSyncScope,
  changes: Awaited<ReturnType<typeof sealProgressChange>>[], current: () => boolean, readInventory: ReadProgressInventory, outcome: T): Promise<T> {
  return transaction(scope, ['progressLedger', 'progressProjection', 'inbox', 'cursors', 'ownerHeads', 'projectBindings', 'outbox', 'receipts', 'legacyNoteHistory'], 'readwrite', (tx, result, abort) => {
    readInventory(tx, inventory => {
      try {
        const rows = inventory.rows.map(row => validateBrowserInboxRecord(row, scope))
        const ledgers = tx.objectStore('progressLedger'), projections = tx.objectStore('progressProjection')
        // All tokens bind to the original inventory. IndexedDB orders later
        // reads after the preceding writes within this single transaction.
        const write = (index: number) => {
          const { token, ledger, projection, proof } = changes[index]!
          const plan = inspectPreparedProgressEvent(token, scope, inventory), h = plan.event.header
          const row = rows.find(value => value.server_sequence === plan.serverSequence)
          if (row?.state !== 'received' || row.protocol_version !== 3 || row.event_id !== h.event_id
            || row.wire_item !== plan.wireItem) return fail()
          const old = ledgers.get([scope.accountId, h.event_id])
          const source = projections.get([scope.accountId, h.project_id, h.entity_id])
          source.onsuccess = () => {
            try {
              if (!current()) throw new BrowserPersistenceError('closed')
              if (old.result || (!ledger.previous_projection ? source.result !== undefined
                : !source.result || canonical(source.result) !== canonical(ledger.previous_projection))) fail()
              ledgers.add(ledger)
              if (!ledger.previous_projection) projections.add(projection)
              else projections.put(projection)
              tx.objectStore('inbox').put({ ...row, record_version: 13, state: 'progress_proven', progress_proof: proof } satisfies ProgressInbox)
              if (index + 1 === changes.length) result(outcome)
              else write(index + 1)
            } catch (error) { abort(error) }
          }
        }
        write(0)
      } catch (error) { abort(error) }
    }, abort)
  })
}

/** Verify encrypted projection against a freshly authenticated event token. */
export async function authenticateProgressProjection(scope: BrowserSyncScope, token: PreparedProgressEvent,
  inventory: BrowserPrefixInventory, ledger: ProgressGenesisLedger, projection: ProgressProjection, amk: AccountMasterKey) {
  const plan = inspectPreparedProgressEvent(token, scope, inventory), h = plan.event.header
  if (ledger.account_id !== scope.accountId || ledger.device_id !== scope.deviceId || ledger.project_id !== h.project_id
    || ledger.entity_id !== h.entity_id || ledger.event_id !== h.event_id || ledger.server_sequence !== plan.serverSequence
    || ledger.outcome !== 'applied' || ledger.wire_item !== plan.wireItem || projection.account_id !== scope.accountId
    || projection.device_id !== scope.deviceId || projection.project_id !== h.project_id || projection.entity_id !== h.entity_id || projection.head_event_id !== h.event_id) fail()
  if (h.device_id === scope.deviceId) {
    const { out, receipt, inbox } = publicationRows(inventory, h.event_id)
    if (!ledger.publication_proof) fail()
    await verifyProgressPublicationProof(scope, out, receipt, inbox, ledger.publication_proof!, amk)
  }
  const nonce = decodeBase64Url(projection.envelope.nonce), ciphertext = decodeBase64Url(projection.envelope.ciphertext)
  let bytes: Uint8Array | undefined
  try {
    bytes = await decryptObjectBytes(amk, { userId: scope.canonicalUserId, projectId: h.project_id, entityId: h.entity_id, entityType: 'progress' }, { ...projection.envelope, nonce, ciphertext })
    if (new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== canonical({ chain: plan.projection, event_id: h.event_id, server_sequence: plan.serverSequence })) fail()
    inspectPreparedProgressEvent(token, scope, inventory)
    return structuredClone(plan.projection)
  } finally { nonce.fill(0); ciphertext.fill(0); bytes?.fill(0) }
}

export function progressPreparationInventory(snapshot: import('./replayInventory').ReplaySnapshot): BrowserPrefixInventory {
  const c=snapshot.checkpoint
  if(!c) throw new BrowserPersistenceError('corrupt_record')
  return { rows:snapshot.rows, out:snapshot.author?.out??[], receipts:snapshot.author?.receipts??[], bindings:snapshot.bindings,
    owners:snapshot.owners, history:snapshot.noteHistory??[], cursor:{pull_cursor:c.pull_cursor,ack_cursor:c.ack_cursor,proven_prefix:c.proven_prefix,next_local_ordinal:c.next_local_ordinal} }
}

/** Reauthenticate durable outcomes using the same source/ledger/projection checks
 * for recovery, source reimport and unlocked presentation. Digests alone never
 * authorize a row. The caller retains its full snapshot CAS/lifetime check. */
export async function authenticateReplayProgress(scope: BrowserSyncScope,
  snapshot: import('./replayInventory').ReplaySnapshot, amk: AccountMasterKey, current: () => boolean) {
  if (!current()) throw new BrowserPersistenceError('closed')
  if (!snapshot.rows.some(row => row.state === 'progress_proven')) return []
  const source = progressPreparationInventory(snapshot), inventory = snapshotProgressInventory(source)
  const values: BrowserProjectProgress[] = []
  const tokens = await prepareProgressHistory(scope, inventory, amk, current)
  let index = 0
  for (const row of snapshot.rows) if (row.state === 'progress_proven') {
    if (!current()) throw new BrowserPersistenceError('closed')
    const joined = joinProgressRecords(scope, row, snapshot.progress?.ledger ?? [], snapshot.progress?.projections ?? [])
    if (await progressDigest(joined.ledger) !== row.progress_proof.ledger_digest
      || await progressDigest(joined.projection) !== row.progress_proof.projection_digest) fail()
    const token = tokens[index++]!
    const chain = await authenticateProgressProjection(scope, token, inventory, joined.ledger, joined.projection, amk)
    const plan = inspectPreparedProgressEvent(token, scope, inventory)
    if (snapshot.progress?.projections.some(value => (value as ProgressProjection).head_event_id === row.event_id))
      values.push({ project_id: plan.event.header.project_id, event_id: row.event_id,
        stage_id: plan.event.header.stage_id, ...chain, ...(plan.tips.length > 1 ? { conflicted: true as const } : {}) })
  }
  if (!current()) throw new BrowserPersistenceError('closed')
  // A working copy must never mask a mutation to the caller's source.
  if (index !== tokens.length || !replaySame(inventory, progressPreparationInventory(snapshot))) throw new BrowserPersistenceError('stale_source')
  const ids = new Set<string>()
  for (const value of values) for (const entry of value.entries) {
    if (ids.has(entry.entry_id)) fail()
    ids.add(entry.entry_id)
  }
  return values
}

export interface BrowserProjectProgress extends ProgressChain { project_id: string; event_id: string; stage_id: string | null; conflicted?: true }
export const commitProgressGenesis = commitProgressEvent
