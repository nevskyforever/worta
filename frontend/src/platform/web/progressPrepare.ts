import { transitionProgressBranches, type ProgressChain } from '@/cloud/progressTransition'
import { requireContentStageDependency } from './contentStageDependency'
import type { AccountMasterKey } from '@/crypto'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { decodeBase64Url } from '@/api/base64url'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { openBrowserCanonicalObject } from './canonicalReaders'
import { prepareMetadataPrefix, verifiedMetadataSequences } from './metadataPrefixProof'
import { validateBrowserMetadataHead } from './metadataApplyRecords'
import { validateBrowserProjectBinding } from './projectBindings'
import { BrowserPersistenceError } from './persistence'
import { progressRunLength } from './progressRecords'
import type { BrowserPrefixInventory } from './provenPrefixRecords'
import { immutableWireIdentity, validateBrowserRetainedHistory, type BrowserSyncScope } from './syncDurability'

export interface ProgressGenesisInput { server_sequence: number; wire_item: string }
interface PreparedProgressEventData {
  readonly event: ProgressEvent
  readonly projection: ProgressChain
  readonly serverSequence: number
  readonly wireItem: string
  readonly previousEventId: string | null
  readonly tips: readonly string[]
}
export interface PreparedProgressEvent { readonly progressGenesisToken: unique symbol }
const prepared = new WeakMap<object, { scope: string; inventory: string; current: () => boolean; data: PreparedProgressEventData }>()
function reject(): never { throw new BrowserPersistenceError('unsupported_local_source') }

// Only a detached, recursively frozen copy can reuse its serialized identity.
// Inventories loaded during a transaction always get a fresh comparison.
const identities = new WeakMap<BrowserPrefixInventory, string>()
function identity(inventory: BrowserPrefixInventory) {
  return identities.get(inventory) ?? immutableWireIdentity(inventory)
}
export function snapshotProgressInventory(source: BrowserPrefixInventory) {
  const freeze = (value: unknown) => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  const inventory = structuredClone(source)
  freeze(inventory)
  identities.set(inventory, immutableWireIdentity(inventory))
  return inventory
}

/** One verification pass, without sharing keys or cleartext between operations. */
async function startPass(scope: BrowserSyncScope, source: BrowserPrefixInventory, amk: AccountMasterKey, current: () => boolean) {
  if (!current()) throw new BrowserPersistenceError('closed')
  const inventory = identities.has(source) ? source : snapshotProgressInventory(source)
  const initialScope = immutableWireIdentity(scope)
  const rows = inventory.rows.map(value => {
    const row = value as ProgressGenesisInput & { event_id: string; state: string }
    return { row, event: JSON.parse(row.wire_item).event }
  })
  const dependencies = { ...inventory, rows: rows.filter(({ event }) =>
    ['project_metadata', 'stage', 'stage_order'].includes(event.entity_type)).map(({ row }) => row) }
  const certificate = await prepareMetadataPrefix(scope, dependencies, amk, current, true)
  const verified = verifiedMetadataSequences(certificate, scope, dependencies)
  const check = () => {
    if (!current()) throw new BrowserPersistenceError('closed')
    if (initialScope !== immutableWireIdentity(scope)) throw new BrowserPersistenceError('stale_source')
  }
  check()
  return { inventory, rows, dependencies, certificate, verified, initialScope, check, current,
    chain: new Map<number, PreparedProgressEventData>(), pending: new Set<number>() }
}

async function prepareEvents(scope: BrowserSyncScope, inputs: ProgressGenesisInput[], source: BrowserPrefixInventory,
  amk: AccountMasterKey, current: () => boolean, batch = false) {
  const pass = await startPass(scope, source, amk, current)
  const tokens: PreparedProgressEvent[] = []
  for (const input of inputs) {
    const data = await prepare(scope, input, pass, amk)
    const token = Object.freeze({}) as PreparedProgressEvent
    prepared.set(token, { scope: pass.initialScope, inventory: identity(pass.inventory), current, data })
    tokens.push(token)
    if (batch) pass.pending.add(input.server_sequence)
  }
  pass.check()
  if (identity(source) !== identity(pass.inventory)) throw new BrowserPersistenceError('stale_source')
  return tokens
}

export async function prepareProgressEvent(scope: BrowserSyncScope, input: ProgressGenesisInput,
  inventory: BrowserPrefixInventory, amk: AccountMasterKey, current: () => boolean): Promise<PreparedProgressEvent> {
  const tokens = await prepareEvents(scope, [{ ...input }], inventory, amk, current)
  return tokens[0]!
}

/** Authenticate all durable sources in delivery order. The caller separately
 * verifies the ledger and encrypted projection for every returned token. */
export function prepareProgressHistory(scope: BrowserSyncScope, inventory: BrowserPrefixInventory,
  amk: AccountMasterKey, current: () => boolean) {
  const rows = inventory.rows.filter(row => (row as { state: string }).state === 'progress_proven') as ProgressGenesisInput[]
  return prepareEvents(scope, rows.map(row => ({ ...row })), inventory, amk, current)
}

/** Pending parents are visible only inside this ordered run, after their
 * own authentication and transition. No proof is written during preparation. */
export async function prepareProgressBatch(scope: BrowserSyncScope, inventory: BrowserPrefixInventory,
  sequence: number, count: number, amk: AccountMasterKey, current: () => boolean) {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !Number.isSafeInteger(count) || count < 2
    || count > progressRunLength(inventory.rows, sequence, scope.deviceId)) reject()
  const rows = inventory.rows.slice(sequence - 1, sequence - 1 + count) as ProgressGenesisInput[]
  return prepareEvents(scope, rows.map(row => ({ ...row })), inventory, amk, current, true)
}

async function prepare(scope: BrowserSyncScope, input: ProgressGenesisInput, pass: Awaited<ReturnType<typeof startPass>>,
  amk: AccountMasterKey): Promise<PreparedProgressEventData> {
  pass.check()
  const { inventory, dependencies, certificate, verified, chain } = pass
  const cached = chain.get(input.server_sequence)
  if (cached) {
    if (cached.wireItem !== input.wire_item) reject()
    return cached
  }
  const wire = JSON.parse(input.wire_item), descriptor = wire.event
  if (!Number.isSafeInteger(input.server_sequence) || input.server_sequence < 1 || descriptor.server_sequence !== input.server_sequence
    || descriptor.entity_type !== 'progress' || descriptor.operation !== 'event' || !Number.isSafeInteger(descriptor.revision) || descriptor.revision < 1
    || descriptor.deleted_at !== null) reject()
  if (descriptor.device_id === scope.deviceId) {
    const retained = inventory.rows.find(row => (row as ProgressGenesisInput).server_sequence === input.server_sequence)
    const outbound = inventory.out.find(row => (row as {event_id:string}).event_id === descriptor.event_id)
    const receipt = inventory.receipts.find(row => (row as {event_id:string}).event_id === descriptor.event_id)
    const evidence = validateBrowserRetainedHistory(scope, descriptor, outbound, receipt, retained)
    if (!evidence.outbox || !evidence.inbox || evidence.inbox.wire_item !== input.wire_item || !evidence.receipt) reject()
  }
  const nonce = decodeBase64Url(wire.object.nonce), ciphertext = decodeBase64Url(wire.object.ciphertext)
  let event: ProgressEvent
  try {
    event = await openBrowserCanonicalObject(amk, { accountId: scope.canonicalUserId, projectId: descriptor.project_id,
      entityId: descriptor.entity_id, entityType: 'progress', eventId: descriptor.event_id }, { ...wire.object, nonce, ciphertext }) as ProgressEvent
  } finally { nonce.fill(0); ciphertext.fill(0) }
  const h = event.header
  if (h.account_id !== scope.canonicalUserId || h.device_id !== descriptor.device_id || h.project_id !== descriptor.project_id
    || h.entity_id !== descriptor.entity_id || h.event_id !== descriptor.event_id || h.revision !== descriptor.revision
    || h.updated_at !== canonicalizeSyncTimestamp(descriptor.updated_at) || h.generation !== h.revision) reject()
  const binding = inventory.bindings.map(value => validateBrowserProjectBinding(value, scope)).find(value => value.project_id === h.project_id)
  if (!binding || binding.mode !== 'import_remote' || binding.phase !== 'captured' || binding.remote_state !== 'active' || binding.bootstrap_id !== h.bootstrap_id) reject()
  const raw = inventory.owners.find(value => (value as { owner_kind: string; owner_id: string }).owner_kind === 'project_metadata' && (value as { owner_id: string }).owner_id === h.project_id)
  if (!raw) reject()
  const head = validateBrowserMetadataHead(raw, scope), reference = head.history.find(value => value.event_id === h.metadata_event_id)
  if (!reference || head.bootstrap_id !== h.bootstrap_id || reference.operation === 'delete' || reference.server_sequence >= input.server_sequence
    || !verified.has(reference.server_sequence) || head.tip_event_ids.length !== 1
    || head.history.find(value => value.event_id === head.tip_event_ids[0])?.operation === 'delete') reject()
  await requireContentStageDependency(scope, input, event, dependencies, amk, pass.current, certificate)
  // Parent source is freshly authenticated. Delivery order is distinct from causal order.
  const prior = pass.rows.filter(({ row, event }) =>
    (row.state === 'progress_proven' || (row.state === 'received' && pass.pending.has(row.server_sequence)))
    && row.server_sequence < input.server_sequence && event.project_id === h.project_id && event.entity_id === h.entity_id)
    .map(({ row }) => row).sort((a, b) => a.server_sequence - b.server_sequence)
  const preceding = prior.at(-1)
  const byId = new Map(prior.map(row => [row.event_id, row]))
  const priorTips = preceding ? (await prepare(scope, preceding, pass, amk)).tips : []
  const parents = new Map<string, ProgressChain>()
  let maxRevision = 0
  for (const id of h.parents) {
    const parent = byId.get(id) ?? reject()
    const plan = await prepare(scope, parent, pass, amk)
    const previous = plan.event.header
    if (previous.stage_id !== h.stage_id || previous.entity_id !== h.entity_id || previous.project_id !== h.project_id
      || previous.bootstrap_id !== h.bootstrap_id) reject()
    parents.set(id, plan.projection)
    maxRevision = Math.max(maxRevision, previous.revision)
  }
  if (h.revision !== maxRevision + 1) reject()
  // In sequence order, a covered old tip must be a direct parent: any
  // intermediate descendant would already have replaced it.
  const tips = [...priorTips.filter(id => !parents.has(id)), h.event_id].sort()
  const projection = transitionProgressBranches(event, parents)
  if (h.operation === 'append') {
    for (const referenceId of h.stage_id === null ? [h.metadata_event_id] : h.stage_event_ids) {
    const referenceRow = inventory.rows.find(value => (value as {event_id:string}).event_id === referenceId) as ProgressGenesisInput | undefined
    if (!referenceRow) reject()
    const referenceWire = JSON.parse(referenceRow!.wire_item), e = referenceWire.event
    const n = decodeBase64Url(referenceWire.object.nonce), c = decodeBase64Url(referenceWire.object.ciphertext)
    try {
      const payload = await openBrowserCanonicalObject(amk, { accountId: scope.canonicalUserId, projectId: h.project_id, entityId: e.entity_id, entityType: e.entity_type, eventId: e.event_id }, { ...referenceWire.object, nonce:n, ciphertext:c }) as {metadata?:{unit:string};stage?:{unit:string}}
      if ((h.stage_id === null ? payload.metadata?.unit : payload.stage?.unit) !== event.entries[0]?.unit) reject()
    } finally { n.fill(0); c.fill(0) }
    }
  }
  pass.check()
  const data = { event, projection, serverSequence: input.server_sequence, wireItem: input.wire_item,
    previousEventId: preceding?.event_id ?? null, tips }
  chain.set(input.server_sequence, data)
  return data
}

/** Validate against the freshly loaded inventory before any future owner commit. */
export function inspectPreparedProgressEvent(token: PreparedProgressEvent, scope: BrowserSyncScope, inventory: BrowserPrefixInventory): PreparedProgressEventData {
  const plan = prepared.get(token)
  if (!plan || !plan.current()) throw new BrowserPersistenceError('closed')
  if (plan.scope !== immutableWireIdentity(scope) || plan.inventory !== identity(inventory)) throw new BrowserPersistenceError('stale_source')
  return structuredClone(plan.data)
}

// Retain the accepted genesis preparation entry point for existing callers.
export const prepareProgressGenesis = prepareProgressEvent
