import type {BankState, BankProductRequest} from '@/types/game'
import type {AccountGameBase} from './gameCodec'
import {timestamp} from './projectMetadataCodec'
import {progressMicros} from './progressCodec'

type Product = {opened:string; principal:number; days:number}
export type Bank = {
  credit:(Product & {paid:number}) | null
  deposit:(Product & {withdraw:boolean}) | null
  history:{at:string;principal:number;interest:number}[]
}
export type BankOperation = 'credit'|'deposit'|'pay'|'top_up'|'withdraw'|'repay'|'process'
export type BankRequest = {kind:'bank'; operation:BankOperation; tenths:number; days:number; flag:boolean}
export type BankAction = BankRequest & {at:string}
const limit = 1e13
function invalid():never {throw new Error('game_invalid_rule')}
function shape(v:unknown,keys:string): asserts v is Record<string,unknown> {
  const fields = keys.split(' ')
  if (!v || typeof v!=='object' || Array.isArray(v) || fields.length !== Object.keys(v).length
      || fields.some(k=>!Object.hasOwn(v,k))) invalid()
}
function date(value:unknown){
  return typeof value==='string' && value.length===20 && value.endsWith('Z') && timestamp(value.slice(0,19)+'.000000Z')
}
const bounded=(value:unknown,min:number,max=limit)=>Number.isSafeInteger(value)&&Number(value)>=min&&Number(value)<=max
export function validateBank(v:unknown) {
  shape(v,'credit deposit history')
  if(!Array.isArray(v.history)||v.history.length>1024||(!v.deposit&&!v.credit&&!v.history.length)) invalid()
  for (const r of v.history) {
    shape(r,'at principal interest')
    if(!date(r.at)||!bounded(r.principal,1)||!bounded(r.interest,0)) invalid()
  }
  for(const key of ['credit','deposit']){
    const product=v[key]
    if(product===null) continue
    shape(product,key==='deposit'?'opened principal days withdraw':'opened principal days paid')
    if (!date(product.opened)||!bounded(product.principal,1)||!bounded(product.days,1,36500)
        || (key==='deposit'?typeof product.withdraw!=='boolean':!bounded(product.paid,0))) invalid()
  }
}
export function validateBankAction(a:Record<string,unknown>){
  shape(a,'kind operation tenths days flag at')
  if (!date(a.at)||typeof a.flag!=='boolean') invalid()
  switch(a.operation) {
    case 'credit': case 'deposit':
      if (!bounded(a.tenths,1)||!bounded(a.days,1,36500)||a.operation==='credit'&&a.flag) invalid()
      break
    case 'pay': case 'top_up':
      if (!bounded(a.tenths,1)||a.days!==0||a.flag) invalid()
      break
    case 'withdraw': case 'process': case 'repay':
      if (a.days!==0||a.tenths!==0||a.operation!=='withdraw'&&a.flag) invalid()
      break
    default: invalid()
  }
}
const money=(n:number)=>Math.sign(n)*Math.round(Math.abs(n)*10)/10
// Use integral exponentiation and the same two rounding steps as game.rs.
function interest(principal:number, days:number, credit:boolean) {
  const rate=credit?0.02:0.01
  let growth=1, power=1+rate
  for(let n=days;n>0;n=Math.floor(n/2)){
    if(n%2) growth*=power
    power*=power
  }
  return credit ? money(money(principal*rate*growth/(growth-1))*days-principal)
    : money(principal*(growth-1))
}
export function previewBank(p:BankProductRequest,coins:number) {
  const credit=p.product_type==='credit'
  const amount=money(p.amount)
  const profit=interest(amount,p.days,credit)
  return {amount,rate:credit?2:1,interest:profit,total:money(amount+profit),limit:credit?coins*10:null}
}
export function bankView(state:AccountGameBase):BankState {
  const saved=state.legacy?.savings
  if (saved && !saved.closed) {
    const [opened,principal,days,rate,interest]=saved.open
    return {credit_score:saved.score,credit_limit:0,max_credit_days:36500,credit_rate:2,deposit_rate:rate/1000,
      can_open_credit:false,can_open_deposit:false,credit:null,credit_history_count:saved.credit.length,
      deposit_history_count:saved.deposits.length,overdue_days_total:0,
      deposit:{legacy:true,principal:principal/10,interest_rate:rate/1000,interest:interest/10,total:(principal+interest)/10,
        available_interest:0,allow_interest_withdrawal:false,status:'OK',opened_at:opened,return_date:new Date(Date.parse(opened)+days*86400000).toISOString().slice(0,10)}}
  }
  const d=state.bank?.deposit,c=state.bank?.credit
  const dep=d?interest(d.principal/10,d.days,false):0
  const fee=c?interest(c.principal/10,c.days,true):0
  const total=c?money(c.principal/10+fee):0
  return {
    credit_score:saved?.score??600,credit_limit:0,max_credit_days:36500,credit_rate:2,deposit_rate:1,
    can_open_credit:state.level>=3&&!c,can_open_deposit:!d&&Number(state.coins)>0,
    credit:c?{principal:c.principal/10,interest_rate:2,interest:fee,total,
      remaining:Math.max(0,total-c.paid/10),daily_payment:money(Math.max(0,total/c.days)),
      status:'OK',opened_at:c.opened,return_date:null,paid_amount:c.paid/10,overdue_days:0}:null,
    deposit:d?{principal:d.principal/10,interest_rate:1,interest:dep,total:money(d.principal/10+dep),
      available_interest:0,allow_interest_withdrawal:d.withdraw,status:'OK',opened_at:d.opened,return_date:new Date(Date.parse(d.opened)+d.days*86400000).toISOString().slice(0,10)}:null,
    credit_history_count:saved?.credit.length??0,deposit_history_count:(saved?saved.deposits.length+1:0)+(state.bank?.history.length??0),overdue_days_total:0,
  }
}
export function applyBank(state:AccountGameBase,a:BankAction,version=9){
  const saved=state.legacy?.savings
  const open=saved && !saved.closed
  if(Boolean(open)!==(version===19)) invalid()
  const bank:Bank=state.bank??{deposit:null,credit:null,history:[]}
  const {tenths:n,days,at,flag}=a
  let delta=0
  if(open){
    if(a.operation!=='process' && a.operation!=='withdraw') invalid()
    const [opened,principal,term,,netInterest]=saved.open
    const elapsed=Date.parse(at)-Date.parse(opened)
    const mature=elapsed>=term*86400000
    if(elapsed<0 || !mature && !flag) invalid()
    // Legacy contracts already deduct each historical withdrawal before compounding.
    delta=principal+(mature?netInterest:0)
    saved.closed=at
  }else switch(a.operation){
    case 'credit':
      if(bank.credit||state.level<3) invalid()
      bank.credit={opened:at,principal:n,days,paid:0}
      delta=n
      break
    case 'deposit':
      if(bank.deposit) invalid()
      bank.deposit={opened:at,principal:n,days,withdraw:flag}
      delta=-n
      break
    case 'pay':
      if(!bank.credit) invalid()
      bank.credit.paid+=n
      delta=-n
      break
    case 'repay': {
      const c=bank.credit
      if(!c) invalid()
      delta=c.paid-c.principal-Math.round(interest(c.principal/10,c.days,true)*10)
      bank.credit=null
      break
    }
    case 'top_up':
      if(!bank.deposit) invalid()
      bank.deposit.principal+=n
      delta=-n
      break
    case 'withdraw': case 'process': {
      const d=bank.deposit
      if(!d||!flag&&Date.parse(at)<Date.parse(d.opened)+d.days*86400000) invalid()
      delta=d.principal
      if(a.operation==='process'){
        const profit=Math.round(interest(d.principal/10,d.days,false)*10)
        bank.history.push({at,principal:d.principal,interest:profit})
        delta+=profit
      }
      bank.deposit=null
      break
    }
  }
  if(!Number.isSafeInteger(delta)) invalid()
  const balance=progressMicros(state.coins)+BigInt(delta)*100000n
  if(balance<0n) invalid()
  state.coins=String(balance/1000000n)+'.'+String(balance%1000000n).padStart(6,'0')
  progressMicros(state.coins)
  if(bank.credit||bank.deposit||bank.history.length){
    validateBank(bank)
    state.bank=bank
  }else delete state.bank
  return state
}
