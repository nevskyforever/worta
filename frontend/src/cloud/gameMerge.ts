import { formatGameMicros } from './gameBalance'
import type { Bank } from './gameBank'
import {
  validateAccountProjection, type AccountGameBase, type AccountGameEvent, type ProjectGameEvent,
} from './gameCodec'
import { applyLevels, applyVerifiedReward } from './gameProjectTransition'
import { progressMicros } from './progressCodec'
import { canonical } from './projectMetadataCodec'

type Key = keyof AccountGameBase
type Item = AccountGameBase['inventory'][number]
type Patch = { key: Key; before: unknown; after: unknown }
type Change = {
  kind: AccountGameEvent['action']['kind']
  coins: bigint; experience: bigint; inspiration: bigint; health: bigint
  skills: AccountGameBase['skills']; points: number; levelsEnabled: boolean
  incompatible: boolean
  inventory: Item[]; patches: Patch[]
}
export type AccountDelta = {
  header: AccountGameEvent['header']
  claims: string[]
  bytes: number
} & ({ source: ProjectGameEvent } | { change: Change })
export interface AccountMerge {
  changes: AccountDelta[]
  archived: Set<string>
}

const additive = new Set<Key>(['coins', 'experience', 'inspiration', 'health', 'inventory',
  'completion_claims', 'level', 'skills', 'available_skill_points'])
const preferSelected = new Set<Key>(['productive_actions', 'creative_event_pending', 'global_streak', 'writing_bonus'])
const skillNames = ['productivity', 'profitability', 'endurance'] as const
const utf8 = new TextEncoder()
const byteLength = (text: string) => utf8.encode(text).length
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const itemKey = (item: Item) => item.category + '\0' + item.item_id
const same = (a: unknown, b: unknown) =>
  a === b || (a !== undefined && b !== undefined && canonical(a) === canonical(b))

function conflict(): never { throw new Error('unsupported_game_history') }

function inventoryDifference(before: Item[], after: Item[]) {
  const changes = new Map<string, Item>()
  for (const item of before) if (item.count) changes.set(itemKey(item), { ...item, count: -item.count })
  for (const item of after) {
    const key = itemKey(item)
    const count = (changes.get(key)?.count ?? 0) + item.count
    if (count) changes.set(key, { ...item, count })
    else changes.delete(key)
  }
  return [...changes.values()]
}

/** Only called after the action succeeded on its original, authenticated parent. */
export function accountDelta(event: AccountGameEvent, before: AccountGameBase, after: AccountGameBase,
  source?: ProjectGameEvent): AccountDelta {
  const { header, action } = event
  const existing = new Set(before.completion_claims)
  const claims = after.completion_claims.filter(key => !existing.delete(key))
  if (action.kind === 'reward' && event.version !== 23 && event.version !== 24) {
    if (!source) conflict()
    return { header, claims, source, bytes:byteLength(canonical(source)) }
  }

  const levels = after.level - before.level
  const inventory = inventoryDifference(before.inventory, after.inventory)
  let bytes = 0
  for (const claim of claims) bytes += byteLength(claim)
  for (const item of inventory) bytes += byteLength(item.category) + byteLength(item.item_id) + 8
  const patches: Patch[] = []
  const fields = new Set([...Object.keys(before), ...Object.keys(after)] as Key[])
  for (const key of fields) {
    if (additive.has(key) || (levels && key === 'max_health') || same(before[key], after[key])) continue
    bytes += byteLength(key) + byteLength(canonical(before[key] ?? null)) + byteLength(canonical(after[key] ?? null))
    patches.push({ key, before: before[key], after: after[key] })
  }

  // Recover the earned XP and strip level bonuses, which will be granted once
  // at the actual thresholds reached by the combined account.
  const diff = (key: 'coins' | 'experience' | 'health' | 'inspiration') =>
    progressMicros(after[key]) - progressMicros(before[key])
  let coins = diff('coins'), experience = diff('experience')
  for (let level = before.level; level < after.level; level++) {
    experience += BigInt(8000 * level * level) * 1_000_000n
    coins -= BigInt(level * 250 * (100 + (level - 1) * 15)) * 10_000n
  }
  const skills = { ...after.skills }
  for (const key of skillNames) skills[key] -= before.skills[key]
  return { header, claims, bytes, change: {
    kind: action.kind,
    coins, experience, inspiration: diff('inspiration'), health: levels ? 0n : diff('health'),
    // Calendar and streak credits are bound to the selected account and project histories.
    incompatible: event.version === 23 || event.version === 24 || event.version === 25
      || action.kind === 'auto_freeze' || action.kind === 'planned_day' || existing.size > 0 || levels < 0,
    levelsEnabled: action.kind === 'adopt_local' || action.kind === 'session_finish',
    skills, points: after.available_skill_points - before.available_skill_points - 2 * levels,
    inventory, patches,
  } }
}

function clamp(value: bigint, max: bigint) {
  return formatGameMicros(value < 0n ? 0n : value > max ? max : value)
}

// Each original state passed the codec. Combining fields from different
// baselines can still violate one of these cross-field rules.
function incompatibleFields(account: AccountGameBase): boolean {
  const { legacy, bank, active_quests, equipment, sessions } = account
  if (bank && legacy?.savings && !Object.hasOwn(legacy.savings, 'closed')) return true
  if (active_quests && legacy && Object.keys(active_quests).some(key => Object.hasOwn(legacy.completed, key))) return true
  return (equipment?.ink ?? 0) > 0 && sessions?.spark !== true
}

// Loan operations are independent of a deposit, but the deposit and its
// settlement history must move together to prevent a second withdrawal.
function mergeBank(account: AccountGameBase, before?: Bank, after?: Bank): boolean {
  const empty: Bank = {credit:null, deposit:null, history:[]}
  const initial = before ?? empty, next = after ?? empty, current = account.bank ?? empty
  const sameDeposit = (a: Bank, b: Bank) => same(a.deposit, b.deposit) && same(a.history, b.history)
  const creditChanged = !same(initial.credit, next.credit)
  const depositChanged = !sameDeposit(initial, next)
  if ((creditChanged && !same(current.credit, initial.credit)) ||
      (depositChanged && !sameDeposit(current, initial))) return false
  const credit = (creditChanged ? next : current).credit
  const {deposit, history} = depositChanged ? next : current
  if (credit || deposit || history.length) account.bank = structuredClone({credit, deposit, history})
  else delete account.bank
  return true
}

// A false result means this already authenticated operation is incompatible
// with the new parent. Codec, resource and arithmetic failures still throw.
function applyChange(account: AccountGameBase, change: Change, fallback: boolean): boolean {
  for (const { key, before, after } of change.patches) {
    if (same(account[key], before)) {
      if (after === undefined) delete account[key]
      else Object.assign(account, { [key]: structuredClone(after) })
    } else if (fallback && change.kind === 'bank' && key === 'bank') {
      if (!mergeBank(account, before as Bank | undefined, after as Bank | undefined)) return false
    } else if (!preferSelected.has(key)) {
      // Even identical after-states may represent two withdrawals of the
      // same deposit. Only v20 accepts that ambiguous second payment.
      if (fallback || !same(account[key], after)) return false
    } else if (fallback && key === 'global_streak' && (change.kind === 'global_streak' || change.kind === 'freeze')) {
      return false
    }
  }
  if (fallback && incompatibleFields(account)) return false
  if (change.inventory.length) {
    const inventory = new Map(account.inventory.map(item => [itemKey(item), item]))
    for (const item of change.inventory) {
      const key = itemKey(item)
      const count = (inventory.get(key)?.count ?? 0) + item.count
      if (count < 0) return false
      if (count) inventory.set(key, { ...item, count })
      else inventory.delete(key)
    }
    account.inventory = [...inventory.values()].filter(item => item.count > 0)
      .sort((a, b) => compare(itemKey(a), itemKey(b)))
  }
  for (const key of skillNames) {
    account.skills[key] += change.skills[key]
    if (account.skills[key] < 0) return false
  }
  account.available_skill_points += change.points
  if (account.available_skill_points < 0) return false
  const experience = progressMicros(account.experience) + change.experience
  if (experience < 0n) return false
  account.coins = formatGameMicros(progressMicros(account.coins) + change.coins)
  account.experience = formatGameMicros(experience)
  account.health = clamp(progressMicros(account.health) + change.health, progressMicros(account.max_health))
  account.inspiration = clamp(progressMicros(account.inspiration) + change.inspiration, 100_000_000n)
  if (change.levelsEnabled && change.experience > 0n) applyLevels(account)
  return true
}

export function mergeGame(selected: AccountGameBase, { changes, archived }: AccountMerge, fallback: boolean): AccountGameBase {
  let account = structuredClone(selected)
  let applied = false
  changes.sort(({ header: a }, { header: b }) => a.revision - b.revision
    || compare(a.updated_at, b.updated_at) || compare(a.event_id, b.event_id))
  for (const delta of changes) {
    if ('change' in delta && delta.change.incompatible) {
      if (!fallback) conflict()
      archived.add(delta.header.event_id)
      continue
    }
    if (delta.claims.some(claim => account.completion_claims.includes(claim))) {
      if (fallback) archived.add(delta.header.event_id)
      else if (delta.claims.length !== 1) conflict()
      continue
    }
    if ('source' in delta) applyVerifiedReward(account, delta.source)
    else {
      // A v21 operation commits atomically. Only skills are mutated in place;
      // inventory, claims and all other changed fields are replaced.
      const candidate = fallback ? { ...account, skills: { ...account.skills } } : account
      if (delta.claims.length) candidate.completion_claims = [...account.completion_claims, ...delta.claims].sort()
      if (!applyChange(candidate, delta.change, fallback)) {
        if (!fallback) conflict()
        archived.add(delta.header.event_id)
        continue
      }
      account = candidate
    }
    validateAccountProjection(account)
    applied = true
  }
  if (!applied) validateAccountProjection(account)
  return account
}
