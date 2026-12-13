import { timestamp } from './projectMetadataCodec'
import { progressMicros } from './progressCodec'
import { questCatalog } from './gameQuests'
import type { GameBuff } from '@/types/game'

type LegacyBonus = [string, string, string|null, string, number|null, string]
export interface LegacyGame {
  buffs: LegacyBonus[]
  coefficients: string[]
  completed: Record<string,[string,string]>
  receipts: Record<string,true|null>
  savings: null | {
    closed?:string
    score:number
    credit:[string,number,number][]
    deposits:[string,number,number,number][]
    open:[string,number,number,number,number,number,string,[string,number][]]
  }
}

function check(condition:unknown): asserts condition {
  if (!condition) throw new TypeError('invalid_game_payload')
}
function keys(value:unknown, names:string) {
  check(value && typeof value==='object' && !Array.isArray(value)
    && Object.keys(value).length===names.split(' ').length && names.split(' ').every(k=>Object.hasOwn(value,k)))
}
function clock(value:string) {
  check(typeof value==='string')
  const s=value.replace(/Z$/,'')
  check(timestamp((s.length===19?s+'.000000':s)+'Z'))
  return Date.parse(s.slice(0,19)+'Z')
}
function amount(value:string) {
  check(typeof value==='string')
  const n=progressMicros(value)
  check(n>=0n)
  return n
}
export function legacyBonus([name,start,end,value,minutes,description]:LegacyBonus):GameBuff {
  const at=clock(start)
  const n=amount(value)
  const quest=name==='⭐️ Квестовая специализация: опыт'
  const coins=name==='🧪⚡️ Супербустер прибыли'
  check(typeof description==='string' && Array.from(description).length<=512 && !description.includes('\0'))
  if(quest) check(end===null && minutes===null && n>0n && n<=1000000000n)
  else {
    check((coins || name==='🧪⚡️ Супер бустер опыта') && minutes===60 && n===10000000n && typeof end==='string')
    const span=clock(end)-at
    check(end.endsWith('Z')===start.endsWith('Z') && span>0 && span<=608400000)
  }
  return {name,description,type:'positive',source:quest?'Квест':null,target:coins?'coins':'exp',
    value:Number(n)/1e6,duration_minutes:minutes,stacks:1,stackable:quest,started_at:start,expires_at:end,remaining_seconds:null}
}
function rows(value:unknown, size:number) {
  check(Array.isArray(value) && value.length<=10000 && value.every(r=>Array.isArray(r)&&r.length===size))
}
function date(value:string) { check(typeof value==='string' && timestamp(value+'T00:00:00.000000Z')) }
function uint(n:number,max=1e13) { check(Number.isSafeInteger(n) && n>=0 && n<=max) }
export function validateLegacy(v:LegacyGame, active:unknown, bank:unknown) {
  keys(v,'buffs coefficients completed receipts savings')
  rows(v.buffs,6)
  v.buffs.forEach(legacyBonus)
  check(Array.isArray(v.coefficients) && v.coefficients.length===3)
  v.coefficients.forEach(amount)
  for(const group of [v.receipts,v.completed]) {
    check(group && typeof group==='object' && !Array.isArray(group))
    for(const id of Object.keys(group)) check(questCatalog.has(id))
  }
  for(const r of Object.values(v.receipts)) check(r===null || r===true)
  for(const [id,pair] of Object.entries(v.completed)) {
    check(!Object.hasOwn(active??{},id) && Array.isArray(pair) && pair.length===2)
    clock(pair[0]); clock(pair[1]); check(pair[0]<=pair[1])
  }
  const b=v.savings
  if(b===null) return
  if (Object.hasOwn(b,'closed')) {
    keys(b,'credit deposits open score closed')
    check(typeof b.closed==='string' && b.closed.length===20 && b.closed.endsWith('Z')
      && timestamp(b.closed.slice(0,19)+'.000000Z') && b.closed.slice(0,10)>=b.open[0])
  } else {
    check(bank===undefined)
    keys(b,'credit deposits open score')
  }
  uint(b.score,1000)
  rows(b.credit,3); rows(b.deposits,4)
  for(const [day,...values] of [...b.credit,...b.deposits]) { date(day); values.forEach(n=>uint(n)) }
  const a=b.open
  check(Array.isArray(a) && a.length===8)
  date(a[0]); uint(a[1]); uint(a[2],36500); check(a[2]>0); uint(a[3],1000000)
  uint(a[4]); uint(a[5]); date(a[6]); rows(a[7],2)
  for(const [day,n] of a[7]) { date(day); uint(n) }
}
