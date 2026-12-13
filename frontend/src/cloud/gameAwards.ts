import type { AccountGameBase } from './gameCodec'
import type { CustomAwardsState } from '@/types/game'
import { progressMicros } from './progressCodec'

export interface AwardItem { id: string; name: string; tenths: number; inflation: boolean }
export interface Awards { items: AwardItem[]; inventory: {name: string; count: number}[] }
export type AwardAction =
  | { kind: 'award'; operation: 'create' | 'update'; item: AwardItem }
  | { kind: 'award'; operation: 'delete'; id: string }
  | { kind: 'award'; operation: 'buy' | 'sell' | 'use'; id: string; count: number }

function invalid(): never { throw new Error('game_invalid_rule') }
function record(value: unknown, keys: string): asserts value is Record<string, unknown> {
  const fields = keys.split(' ')
  if (!value || typeof value !== 'object' || Object.keys(value).length !== fields.length
    || !fields.every(k => Object.hasOwn(value, k))) invalid()
}
function name(s: unknown): asserts s is string {
  if (typeof s !== 'string' || !s.trim() || Array.from(s).length > 200 || s.includes('\0') || /[\uD800-\uDFFF]/u.test(s)) invalid()
}
function validateItem(row: unknown): asserts row is AwardItem {
  record(row,'id name tenths inflation')
  name(row.id)
  name(row.name)
  if (typeof row.inflation !== 'boolean' || !Number.isSafeInteger(row.tenths)
    || Number(row.tenths) < 0 || Number(row.tenths) > 1e13) invalid()
}
function compareName(a: string, b: string) {
  // Native inventory rows are ordered by Unicode scalar value.
  const x = Array.from(a), y = Array.from(b)
  for (let i=0; i<Math.min(x.length,y.length); i++) {
    const diff = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!
    if (diff) return diff
  }
  return x.length - y.length
}
export function validateAwards(v: unknown) {
  record(v,'items inventory')
  if (!Array.isArray(v.items) || !Array.isArray(v.inventory) || v.items.length > 512
    || v.inventory.length > 1024 || !v.items.length && !v.inventory.length) invalid()
  const ids = new Set<string>()
  for (const row of v.items) {
    validateItem(row)
    if (ids.has(row.id)) invalid()
    ids.add(row.id)
  }
  let last = ''
  for (const row of v.inventory) {
    record(row,'name count')
    name(row.name)
    if (compareName(last,row.name) >= 0 || !Number.isSafeInteger(row.count)
      || Number(row.count) < 0 || Number(row.count) > 1000000) invalid()
    last = row.name
  }
}
export function validateAwardAction(a: Record<string,unknown>) {
  switch(a.operation) {
    case 'create': case 'update':
      record(a,'kind operation item')
      validateItem(a.item)
      break
    case 'delete':
      record(a,'kind operation id')
      name(a.id)
      break
    case 'buy': case 'sell': case 'use':
      record(a,'kind operation id count')
      name(a.id)
      if (!Number.isSafeInteger(a.count) || Number(a.count)<1 || Number(a.count)>10000) invalid()
      break
    default: invalid()
  }
}
function price(row: AwardItem, level: number) {
  const multiplier = row.inflation ? 1 + (level-1)*0.15 : 1
  return Math.round(row.tenths/10 * multiplier * 10)/10
}
export function nextAwardId(state: AccountGameBase) {
  const items = state.awards?.items ?? []
  let n = items.length+1
  while (items.some(row => row.id === 'custom-'+n)) n++
  return 'custom-'+n
}
export function awardView(state: AccountGameBase): CustomAwardsState {
  return { items:(state.awards?.items ?? []).map(row => {
    const value = price(row,state.level)
    return { id:row.id, name:row.name, description:'Кастомная награда без эффекта',
      base_price:row.tenths/10, apply_inflation:row.inflation, price:value,
      sell_price:Math.round(value*0.75*10)/10, available_in_shop:true, sellable:true, usable:true,
      can_buy:Number(state.coins)>=value, count:state.awards?.inventory.find(i => i.name === row.name)?.count ?? 0 }
  }) }
}
export function applyAward(state: AccountGameBase, a: AwardAction) {
  const awards: Awards = state.awards ?? {items:[],inventory:[]}
  const id = 'item' in a ? a.item.id : a.id
  const i = awards.items.findIndex(row => row.id === id)
  const stock = (key:string) => {
    const existing = awards.inventory.find(row => row.name === key)
    if (existing) return existing
    const row = {name:key,count:0}
    awards.inventory.push(row)
    awards.inventory.sort((x,y) => compareName(x.name,y.name))
    return row
  }
  if (a.operation !== 'create' && i < 0) invalid()
  switch (a.operation) {
    case 'create':
      if (id !== nextAwardId(state)) invalid()
      awards.items.push({...a.item})
      stock(a.item.name)
      break
    case 'update': awards.items[i] = {...a.item}; break
    case 'delete': awards.items.splice(i,1); break
    default: {
      const row = awards.items[i]!
      const cost = price(row,state.level)
      const delta = a.operation === 'buy' ? -Math.round(cost*a.count*10)
        : a.operation === 'sell' ? Math.round(cost*0.75*a.count*10) : 0
      const coins = progressMicros(state.coins) + BigInt(delta)*100000n
      if (coins < 0n) invalid()
      state.coins = String(coins/1000000n)+'.'+String(coins%1000000n).padStart(6,'0')
      progressMicros(state.coins)
      stock(row.name).count += a.operation === 'buy' ? a.count : -a.count
    }
  }
  if (awards.items.length || awards.inventory.length) {
    validateAwards(awards)
    state.awards = awards
  } else delete state.awards
  return state
}
