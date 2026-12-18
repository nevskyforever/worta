import { formatGameMicros } from './gameBalance'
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
  if (action.kind === 'reward') {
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
    coins, experience, inspiration: diff('inspiration'), health: levels ? 0n : diff('health'),
    incompatible: existing.size > 0 || levels < 0,
    levelsEnabled: action.kind === 'adopt_local' || action.kind === 'session_finish',
    skills, points: after.available_skill_points - before.available_skill_points - 2 * levels,
    inventory, patches,
  } }
}

function clamp(value: bigint, max: bigint) {
  return formatGameMicros(value < 0n ? 0n : value > max ? max : value)
}

function applyChange(account: AccountGameBase, change: Change) {
  for (const { key, before, after } of change.patches) {
    if (same(account[key], before)) {
      if (after === undefined) delete account[key]
      else Object.assign(account, { [key]: structuredClone(after) })
    } else if (!preferSelected.has(key) && !same(account[key], after)) conflict()
  }
  if (change.inventory.length) {
    const inventory = new Map(account.inventory.map(item => [itemKey(item), item]))
    for (const item of change.inventory) {
      const key = itemKey(item)
      const count = (inventory.get(key)?.count ?? 0) + item.count
      if (count < 0) conflict()
      if (count) inventory.set(key, { ...item, count })
      else inventory.delete(key)
    }
    account.inventory = [...inventory.values()].filter(item => item.count > 0)
      .sort((a, b) => compare(itemKey(a), itemKey(b)))
  }
  for (const key of skillNames) account.skills[key] += change.skills[key]
  account.available_skill_points += change.points
  if (account.available_skill_points < 0) conflict()
  account.coins = formatGameMicros(progressMicros(account.coins) + change.coins)
  account.experience = formatGameMicros(progressMicros(account.experience) + change.experience)
  account.health = clamp(progressMicros(account.health) + change.health, progressMicros(account.max_health))
  account.inspiration = clamp(progressMicros(account.inspiration) + change.inspiration, 100_000_000n)
  if (change.levelsEnabled && change.experience > 0n) applyLevels(account)
}

export function mergeGame(selected: AccountGameBase, changes: AccountDelta[]): AccountGameBase {
  const account = structuredClone(selected)
  changes.sort(({ header: a }, { header: b }) => a.revision - b.revision
    || compare(a.updated_at, b.updated_at) || compare(a.event_id, b.event_id))
  for (const delta of changes) {
    if ('change' in delta && delta.change.incompatible) conflict()
    if (delta.claims.some(claim => account.completion_claims.includes(claim))) {
      if (delta.claims.length !== 1) conflict()
      continue
    }
    if ('source' in delta) applyVerifiedReward(account, delta.source)
    else {
      if (delta.claims.length) account.completion_claims = [...account.completion_claims, ...delta.claims].sort()
      applyChange(account, delta.change)
    }
    validateAccountProjection(account)
  }
  if (!changes.length) validateAccountProjection(account)
  return account
}
