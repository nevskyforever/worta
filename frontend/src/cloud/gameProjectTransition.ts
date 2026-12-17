import { drawTotal } from './gameItemEffects'
import { applyBank } from './gameBank'
import { questCatalog } from './gameQuests'
import { applyAward } from './gameAwards'
import { canonical } from './projectMetadataCodec'
import { progressMicros } from './progressCodec'
import { perfumeBonus, perfumePrices, writingPerfumes } from './perfumes'
import { validateGameEvent, type GameEvent, type ProjectGameEvent, type AccountGameBase, type StreakBase, type GameReward } from './gameCodec'
export interface ProjectGameState { streak: StreakBase; completion_claimed: boolean }
export type GameState = ProjectGameState | AccountGameBase
function fail():never { throw new Error('game_invalid_rule') }
export const gameOwner = (e: GameEvent): string => e.header.scope === 'project' ? canonical([e.header.project_id,e.header.stage_id]) : 'account'
export const gameProject = (e: GameEvent): string => e.header.scope === 'project' ? e.header.project_id : 'account'
export async function gameActionId(account: string, kind: string, source: unknown) {
  const bytes = new TextEncoder().encode(canonical(['WORTA/C18/game/action/1',account,kind,source]))
  try {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)).slice(0,16)
    hash[6] = (hash[6]! & 15) | 80; hash[8] = (hash[8]! & 63) | 128
    const h=Array.from(hash,x=>x.toString(16).padStart(2,'0')).join('')
    return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`
  } finally { bytes.fill(0) }
}
export function nextDailyOption(state: AccountGameBase) {
  const daily = state.daily, current = daily?.current
  if (!daily || !current || current.completed || daily.options.length < 2) return
  const index = daily.options.findIndex(row => row.date === current.date && row.option_id === current.option_id)
  if (index < 0) return
  const next = daily.options[(index + 1) % daily.options.length]!
  if (!next.completed && next.date === current.date && next.option_id !== current.option_id) return next
}

export function equipmentCapacity(state: AccountGameBase, item: string): number {
  const values = state.equipment
  switch (item) {
    case 'Нить ритуала': return 3 - (values?.shields ?? 0)
    case 'Медаль качества': return 1 - (values?.medal ?? 0)
    case 'Чернильница потока': return 4 - Number(!!state.sessions?.spark) - (values?.ink ?? 0)
    case 'Компас рукописи': return 4 - (values?.compass ?? 0)
    case 'Учебник мастерства': return Math.floor((1_000_000 - (values?.mastery ?? 0)) / 2)
    default: return 0
  }
}

function applyEquipment(account: AccountGameBase, item: string, count: number) {
  if (equipmentCapacity(account,item) < count) fail()
  const p = account.equipment ?? {shields:0, medal:0, ink:0, compass:0, mastery:0}
  switch (item) {
    case 'Нить ритуала': p.shields += count; break
    case 'Медаль качества': p.medal += count; break
    case 'Чернильница потока': {
      const sessions = account.sessions ??= {active:null, history:[], streak:0, spark:false}
      p.ink += count - Number(!sessions.spark)
      sessions.spark = true
      break
    }
    case 'Компас рукописи': p.compass += count; break
    case 'Учебник мастерства': p.mastery += 2 * count; break
    default: fail()
  }
  if (Object.values(p).some(Boolean)) account.equipment = p
}

export function consumableEffect(item: string, maximumHealth: number) {
  switch (item) {
    case 'Микро зелье здоровья': return { field: 'health', gain: 5, cap: maximumHealth } as const
    case 'Малое зелье здоровья': return { field: 'health', gain: 10, cap: maximumHealth } as const
    case 'Среднее зелье здоровья': return { field: 'health', gain: 25, cap: maximumHealth } as const
    case 'Большое зелье здоровья': return { field: 'health', gain: 50, cap: maximumHealth } as const
    case 'Зелье воскрешения': return { field: 'health', gain: maximumHealth, cap: maximumHealth } as const
    case 'Зелье вдохновения': return { field: 'inspiration', gain: 25, cap: 100 } as const
    case 'Искра вдохновения': return { field: 'inspiration', gain: 10, cap: 100 } as const
    case 'Большое зелье вдохновения': return { field: 'inspiration', gain: 50, cap: 100 } as const
    case 'Эликсир вдохновения': return { field: 'inspiration', gain: 100, cap: 100 } as const
  }
}

const amount = (value:string) => Number(progressMicros(value))/1e6
const decimal = (value:number):string => {
  if(!Number.isFinite(value)||value<0||value>1e12)fail()
  return value.toFixed(6)
}
const tenth = (value:number) => Math.max(0,Math.ceil((value-1e-9)*10)/10)
export function streakReward(account: AccountGameBase, length: number): GameReward {
  const coins = amount(account.coin_coefficient)
  const xp = amount(account.experience_coefficient)
  return {
    coins: decimal(tenth(length === 1 ? 50 * coins : 10 * length * coins * (1 + (account.level - 1) * 0.15))),
    experience: decimal(tenth(length === 1 ? 0 : 1000 * length * xp)),
  }
}
type Writing = Extract<ProjectGameEvent['action'], {kind:'writing'}>
// Both authoring and replay use the inventory of this exact account revision.
// Add in millionths so the existing decimal format and reward rounding stay intact.
export function writingCoefficients(account: AccountGameBase) {
  function coefficient(base: string, key: 'coins' | 'exp') {
    const bonus = perfumeBonus(key, account.inventory)
    const micros = progressMicros(base) + BigInt(Math.round(bonus * 1_000_000))
    if (micros > 1_000_000_000_000_000_000n) fail()
    return `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`
  }
  return {
    coin_coefficient: coefficient(account.coin_coefficient, 'coins'),
    experience_coefficient: coefficient(account.experience_coefficient, 'exp'),
  }
}

export function writingReward(a: Omit<Writing, 'reward'>): GameReward {
  const multiplier=(1+amount(a.inspiration)/100*0.1)*(1+amount(a.writing_bonus))
  return {coins:decimal(tenth(amount(a.fact.delta)/100*10*amount(a.coin_coefficient)*multiplier)),
    experience:decimal(tenth(amount(a.fact.delta)/100*500*amount(a.experience_coefficient)*multiplier))}
}

export function completionReward(totalSymbols: string, stageId: string | null): GameReward {
  const coins = Math.round(amount(totalSymbols) / 1000 + 0.5) * 100 * (stageId === null ? 1 : 0.25)
  return { coins: decimal(coins), experience: decimal(coins * 100) }
}

/** Frozen Native game_sync::writing_reward. No account balance is granted by a
 * project event: this merely verifies the immutable declared reward. */
export function verifyProjectReward(e:ProjectGameEvent):void {
  const a=e.action
  if(a.kind==='writing'){
    const expected=writingReward(a)
    if(!['native-game-v1','python-game-v1'].includes(e.header.rule)||canonical(a.reward)!==canonical(expected))fail()
  }else if(a.kind==='completion'){
    if(e.header.rule!=='native-game-v1')fail() // Python ties-even completion is not yet qualified.
    if(canonical(a.reward)!==canonical(completionReward(a.total_symbols, e.header.stage_id)))fail()
  }
}
/** Exact admitted Native causal transitions. Deferred Native actions still fail
 * closed; Web reading never runs the Game event consumer or reissues rewards. */
export function transitionGame(e:GameEvent,parent?:GameState,source?:ProjectGameEvent):GameState {
  validateGameEvent(e)
  const a=e.action
  if(a.kind==='genesis'){
    if(parent)fail()
    return e.header.scope==='project'
      ? {streak:structuredClone((a as {base:StreakBase}).base),completion_claimed:(a as {completion_claimed:boolean}).completion_claimed}
      : structuredClone((a as {base:AccountGameBase}).base)
  }
  if(!parent)fail()
  const state=structuredClone(parent)
  if(a.kind==='resolution' && e.header.scope==='account'){
    if(e.header.parents.length!==1 || e.header.parents[0]!==a.selected_event_id) fail()
    return state
  }
  if(e.header.scope==='project'){
    verifyProjectReward(e as ProjectGameEvent)
    if(a.kind==='writing')return state
    if(a.kind==='completion'){
      if((state as ProjectGameState).completion_claimed!==false)fail()
      ;(state as ProjectGameState).completion_claimed=true;return state
    }
    return fail()
  }
  if(a.kind==='global_streak'){
    if(e.header.rule!=='native-game-v1')fail()
    const account=state as AccountGameBase
    if(canonical(account.global_streak)!==canonical(a.before))fail()
    account.global_streak=structuredClone(a.after)
    if(e.version===1){
      if(!source||source.header.scope!=='project'||source.action.kind!=='writing')fail()
      const reward=a.reward
      const change=(key:'coins'|'experience',delta:bigint)=>{const n=progressMicros(account[key])+delta;if(n<0n||n>1000000000000000000n)fail();account[key]=`${n/1000000n}.${(n%1000000n).toString().padStart(6,'0')}`}
      change('coins',progressMicros(reward.coins))
      change('experience',progressMicros(reward.experience))
      return account
    }
    if(e.version!==2)fail()
    const damage=BigInt(a.after.lost_length)*5000000n
    const health=progressMicros(account.health), max=progressMicros(account.max_health)
    const remaining=(health<max?health:max)-damage
    const safe=remaining>0n?remaining:0n
    account.health=`${safe/1000000n}.${(safe%1000000n).toString().padStart(6,'0')}`
    if(safe===0n){
      const index=account.inventory.findIndex(item=>item.category==='Зелья'&&item.item_id==='Зелье воскрешения'&&item.count>0)
      if(index>=0){if(account.inventory[index]!.count===1)account.inventory.splice(index,1);else account.inventory[index]!.count--;account.health=account.max_health}
    }
    return account
  }
  if (a.kind === 'freeze' && 'project_id' in a) {
    if(e.header.rule!=='native-game-v1'||a.project_id!==null||a.before===null||a.after===null)fail()
    const account=state as AccountGameBase
    if(canonical(account.global_streak)!==canonical(a.before))fail()
    // Match game_codec::global_freeze_after before spending the item.
    const history = a.before.history
    const last = history.at(-1)
    if (!a.before.enabled || !last || Date.parse(a.writing_day) - Date.parse(last.day) !== 86_400_000) fail()
    const expected = {
      ...a.before,
      history: [...history, { day: a.writing_day, frozen: true }],
      freezes: history.filter(entry => entry.frozen).length + 1,
    }
    if (canonical(a.after) !== canonical(expected)) fail()
    const index=account.inventory.findIndex(item=>item.category==='Предметы'&&item.item_id==='Заморозка')
    if(index<0||account.inventory[index]!.count!==a.before_count)fail()
    if(a.after_count===0)account.inventory.splice(index,1);else account.inventory[index]!.count=a.after_count
    account.global_streak=structuredClone(a.after)
    return account
  }
  if (a.kind==='creative') {
    const account=state as AccountGameBase
    if (account.creative_event_pending!=='unexpected_idea') fail()
    const delta=a.choice==='safe' ? 10 : a.success ? 5 : -5
    account.inspiration=decimal(Math.max(0,Math.min(100,amount(account.inspiration)+delta)))
    account.creative_event_pending='absent'
    account.ideas ??= []
    account.ideas.push({event:'unexpected_idea',choice:a.choice,success:a.success,resolved_at:a.resolved_at})
    account.ideas=account.ideas.slice(-20)
    return account
  }
  if (a.kind==='challenge_focus') {
    const account=state as AccountGameBase
    if (account.daily?.focus || amount(account.inspiration)<40) fail()
    account.daily ??= {focus:false,current:null,options:[],history:[]}
    account.daily.focus=true
    account.inspiration=decimal(amount(account.inspiration)-40)
    return account
  }
  if (a.kind==='daily') {
    const account=state as AccountGameBase
    const daily=account.daily
    const option=daily?.options.find(v=>v.option_id===a.id)
    if (!daily || !option || daily.current?.completed || daily.current?.option_id===a.id || amount(account.inspiration)<15) fail()
    daily.current={...option}
    account.inspiration=decimal(amount(account.inspiration)-15)
    return account
  }
  if (a.kind === 'specialization') {
    const account=state as AccountGameBase
    const s=account.specialty ??= {selected:null,changed:null,mastery:{},activated:{},effects:{}}
    const at=Date.parse(a.at)
    if (a.activate) {
      const previous=s.activated[a.id]
      if (s.selected!==a.id || s.effects[a.id] || previous && at<Date.parse(previous)+86400000) fail()
      s.effects[a.id]=true
      s.activated[a.id]=a.at
    } else {
      if (account.level<3 || s.selected===a.id || s.changed && at<Date.parse(s.changed)+14*86400000) fail()
      s.selected=a.id
      s.changed=a.at
      s.mastery[a.id] ??= 0
    }
    return state
  }
  if (a.kind === 'session_start' || a.kind === 'session_finish' || a.kind === 'session_cancel' || a.kind === 'session_spark') {
    const account=state as AccountGameBase
    const sessions: import('./gameCodec').GameSessions = account.sessions ?? {active:null, history:[], streak:0, spark:false}
    if (a.kind === 'session_start') {
      if (sessions.active) fail()
      sessions.active = {...a.session}
    } else if (a.kind === 'session_spark') {
      if (sessions.spark || amount(account.inspiration)<25) fail()
      sessions.spark = true
      account.inspiration = decimal(amount(account.inspiration)-25)
    } else {
      if (!sessions.active) fail()
      const {started_at, ...row} = sessions.active
      sessions.active=null
      if (a.kind==='session_finish') {
        const ratio=amount(row.progress)/row.target_symbols
        let grade: 'gold'|'silver'|'bronze'|'failed'=ratio>=1.5?'gold':ratio>=1.25?'silver':ratio>=1?'bronze':'failed'
        const successful=grade!=='failed'
        const specialty=account.specialty
        const selected=specialty?.selected
        const active=selected && specialty?.effects[selected]
        const protectedStreak=!successful && selected==='ritualist' && active
        const boosted=successful && (selected==='ritualist' || selected==='editor') && active
        if (specialty && selected && (protectedStreak || boosted)) specialty.effects[selected]=false
        const equipment=account.equipment
        if (equipment?.medal && successful && grade !== 'gold') {
          grade = grade === 'bronze' ? 'silver' : 'gold'
          equipment.medal = 0
        }
        const shield = !successful && !protectedStreak && !!equipment?.shields
        if (shield && equipment) equipment.shields--
        sessions.streak=successful ? sessions.streak+1 : protectedStreak || shield ? sessions.streak : 0
        if (sessions.streak>1_000_000) fail()
        const mode={sprint:1.15,flow:1,deep:1.25,editing:1.2}[row.mode]
        const factor=(sessions.spark?1.25+0.25*(equipment?.ink ?? 0):1)*mode*{gold:1.30,silver:1.15,bronze:1,failed:0}[grade]
          *(1+Math.min(sessions.streak-1,5)*0.03)*(boosted ? 1.3 : 1)
        const coins=decimal(Math.round(25*factor*10)/10)
        const exp=decimal(Math.round(250*factor))
        if (successful) {
          sessions.spark=false
          if (equipment) equipment.ink=0
          account.coins=decimal(amount(account.coins)+amount(coins))
          account.experience=decimal(amount(account.experience)+amount(exp))
          account.inspiration=decimal(Math.min(100,amount(account.inspiration)+10))
          applyLevels(account)
        }
        if (equipment && !Object.values(equipment).some(Boolean)) delete account.equipment
        sessions.history.push({...row,finished_at:a.at,grade,successful,coins,exp})
        sessions.history=sessions.history.slice(-20)
      }
    }
    if (!sessions.active && !sessions.spark && !sessions.history.length && !sessions.streak) delete account.sessions
    else account.sessions=sessions
    return account
  }
  if (a.kind === 'weekly') {
    const account = state as AccountGameBase
    if (account.weekly) fail()
    account.weekly = {key:a.key, week_start:a.week_start, progress:'0.000000', completed:false, writing_days:[]}
    return account
  }
  if (a.kind === 'bank') return applyBank(state as AccountGameBase,a,e.version)
  if (a.kind === 'quest') {
    const account = state as AccountGameBase
    const quest = questCatalog.get(a.id)
    const active = account.active_quests ?? {}
    if (!quest || account.legacy?.completed[a.id] || Object.hasOwn(active, a.id) === a.start || a.start && account.level < quest.level) fail()
    if (a.start) active[a.id] = a.started_at!
    else delete active[a.id]
    if (Object.keys(active).length) account.active_quests = active
    else delete account.active_quests
    return account
  }
  if (a.kind === 'award') return applyAward(state as AccountGameBase, a)
  if (a.kind === 'creative_surge') {
    const account = state as AccountGameBase
    if (account.inspiration !== a.before_inspiration || amount(account.inspiration) < 30 || amount(account.writing_bonus) !== 0) fail()
    account.inspiration = decimal(amount(account.inspiration) - 30)
    account.writing_bonus = '0.250000'
    return account
  }
  if (a.kind === 'skill') {
    const account = state as AccountGameBase
    if (a.before_available !== account.available_skill_points || a.points > a.before_available
      || account.skills[a.skill_id] + a.points > 1000000) fail()
    account.available_skill_points -= a.points
    account.skills[a.skill_id] += a.points
    return account
  }
  if(a.kind==='inventory'){
    if (e.header.rule !== 'native-game-v1') fail()
    const account=state as AccountGameBase
    const perfume = a.category === 'Парфюм' && writingPerfumes.get(a.item_id)
    if (perfume) {
      const { buy, sell } = perfumePrices(perfume.price, account.level)
      if (a.operation === 'use' || (a.operation === 'buy' && (account.level < perfume.level || a.after_count !== 1))
        || a.unit_price !== decimal(a.operation === 'buy' ? buy : sell)) fail()
    }
    let winnings = 0
    if (e.version === 17) {
      const next = nextDailyOption(account)
      if (!next || progressMicros(a.unit_price) !== 0n) fail()
      account.daily!.current = { ...next }
    } else if (e.version === 16) {
      if (a.operation !== 'use' || progressMicros(a.unit_price) !== 0n || !a.result) fail()
      const effects = account.item_effects ??= { draws: [], potions: [] }
      if (typeof a.result === 'string') {
        for (let i=0; i<a.count; i++) effects.potions.push([a.item_id, a.result])
      } else {
        winnings = drawTotal(a.result)
        effects.draws.push(...a.result)
      }
    } else if (a.operation === 'use' && e.version === 15) {
      if (a.category !== 'Предметы' || progressMicros(a.unit_price) !== 0n) fail()
      applyEquipment(account, a.item_id, a.count)
    } else if (a.operation === 'use') {
      const effect = consumableEffect(a.item_id, amount(account.max_health))
      if (e.version !== 4 || a.category !== 'Зелья' || !effect || progressMicros(a.unit_price) !== 0n) fail()
      account[effect.field] = decimal(Math.min(effect.cap, amount(account[effect.field]) + effect.gain * a.count))
    }
    const delta=BigInt(winnings)*1000000n + progressMicros(a.unit_price)*BigInt(a.count)*(a.operation==='buy'?-1n:1n)
    if(delta!==progressMicros(a.coins_delta))fail()
    const position=account.inventory.findIndex(item=>item.category===a.category&&item.item_id===a.item_id)
    if((position<0?0:account.inventory[position]!.count)!==a.before_count)fail()
    if(position>=0)account.inventory.splice(position,1)
    if(a.after_count!==0)account.inventory.push({category:a.category,item_id:a.item_id,count:a.after_count})
    account.inventory.sort((left,right)=>{const a=`${left.category}\0${left.item_id}`,b=`${right.category}\0${right.item_id}`;return a<b?-1:a>b?1:0})
    const coins=progressMicros(account.coins)+delta
    if(coins<0n||coins>1000000000000000000n)fail()
    account.coins=`${coins/1000000n}.${(coins%1000000n).toString().padStart(6,'0')}`
    // Native revalidates every changed account snapshot as a typed genesis.
    validateGameEvent({...e,version:account.legacy?.savings?.closed ? 19 : account.legacy ? 18 : account.item_effects ? 16 : account.equipment ? 15 : account.ideas ? 14 : account.daily ? 13 : account.specialty ? 12 : account.sessions ? 11 : account.weekly ? 10 : account.bank ? 9 : account.active_quests ? 8 : account.awards ? 7 : account.cabinet ? 5 : 1,header:{...e.header,parents:[],revision:1,rule:'legacy-game-v1'},action:{kind:'genesis',base:account}})
    return account
  }
  if(a.kind!=='reward'||!source||source.header.scope!=='project'||source.header.account_id!==e.header.account_id
    ||source.header.event_id!==a.project_action_id||source.header.project_id!==a.project_id||source.header.rule!==e.header.rule
    ||!('reward' in source.action)||canonical(source.action.reward)!==canonical(a.reward))fail()
  verifyProjectReward(source)
  const account=state as AccountGameBase, reward=(a as {reward:GameReward}).reward
  const change=(key:'coins'|'experience',delta:bigint)=>{const n=progressMicros(account[key])+delta;if(n<0n||n>1000000000000000000n)fail();account[key]=`${n/1000000n}.${(n%1000000n).toString().padStart(6,'0')}`}
  if(source.action.kind==='writing'){
    const expected = writingCoefficients(account)
    if (source.action.inspiration !== account.inspiration || source.action.writing_bonus !== account.writing_bonus
      || source.action.coin_coefficient !== expected.coin_coefficient
      || source.action.experience_coefficient !== expected.experience_coefficient) fail()
    account.coins=decimal(tenth(amount(account.coins)+amount(reward.coins)))
    account.writing_bonus='0.000000'
    if(e.header.rule==='native-game-v1'){
      const active=account.sessions?.active
      if (active) active.progress=decimal(amount(active.progress)+amount(source.action.fact.delta))
      const daily=account.daily?.current
      if (daily?.type==='symbols' && !daily.completed) {
        const progress=progressMicros(daily.progress)+progressMicros(source.action.fact.delta)
        daily.progress=decimal(Number(progress)/1e6)
        if (progress>=BigInt(daily.target)*1_000_000n) {
          daily.completed=true
          change('coins',100_000_000n)
          change('experience',300_000_000n)
          account.inspiration=decimal(Math.min(100,amount(account.inspiration)+10))
        }
      }
      const weekly = account.weekly
      if (weekly?.key === 'symbols' && !weekly.completed) {
        const progress = progressMicros(weekly.progress) + progressMicros(source.action.fact.delta)
        weekly.progress = decimal(Number(progress) / 1e6)
        if (progress >= 10_000_000_000n) {
          weekly.completed = true
          change('coins', 500_000_000n)
          change('experience', 1_500_000_000n)
          account.inspiration = decimal(Math.min(100, amount(account.inspiration) + 20))
        }
      }
      const n=account.productive_actions+1
      if(n>=3&&account.creative_event_pending==='absent'){account.productive_actions=0;account.creative_event_pending='unexpected_idea'}else account.productive_actions=n
    }
  }else if(source.action.kind==='completion'){
    change('coins',progressMicros(reward.coins))
    const claim=source.header.stage_id===null?`project:${source.header.project_id}`:`stage:${source.header.project_id}:${source.header.stage_id}`
    if(account.completion_claims.includes(claim))fail()
    account.completion_claims.push(claim);account.completion_claims.sort()
  }else fail()
  if(e.header.rule==='python-game-v1'){change('experience',progressMicros(reward.experience));return account}
  if(e.header.rule!=='native-game-v1')fail()
  change('experience',progressMicros(decimal(tenth(amount(reward.experience)))))
  return applyLevels(account)
}
function applyLevels(account: AccountGameBase) {
  const change=(key:'coins'|'experience',delta:bigint)=>{
    const value=progressMicros(account[key])+delta
    if(value<0n || value>1000000000000000000n) fail()
    account[key]=value/1000000n+'.'+String(value%1000000n).padStart(6,'0')
  }
  while(account.level<99&&progressMicros(account.experience)>=BigInt(8000*account.level*account.level)*1000000n){
    const level=account.level
    change('experience',-BigInt(8000*level*level)*1000000n)
    change('coins',BigInt(level*250*(100+(level-1)*15))*10000n)
    account.level++;account.available_skill_points+=2
    account.max_health=decimal(100+Math.floor(level/5)*10);account.health=account.max_health
  }
  return account
}
