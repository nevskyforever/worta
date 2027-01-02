import { drawTotal } from './gameItemEffects'
import { applyBank } from './gameBank'
import { questCatalog } from './gameQuests'
import { applyAward } from './gameAwards'
import { canonical } from './projectMetadataCodec'
import { progressMicros } from './progressCodec'
import { perfumeBonus, perfumePrices, writingPerfumes } from './perfumes'
import { creditRewards, globalReward } from '@/platform/web/streakEffects'
import { changeGameAmount, decimal, formatGameMicros, tenth } from './gameBalance'
import { freezeAfter, GAME_LIMITS, validateAccountProjection, validateGameEvent, type GameEvent, type ProjectGameEvent, type AccountGameBase, type StreakBase, type GameReward } from './gameCodec'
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
// Keep the signed v1 arithmetic order unchanged. The v23 account action
// uses the pre-writing snapshot and the legacy calculation in streakEffects.
export function streakReward(account: AccountGameBase, length: number): GameReward {
  const coins = amount(account.coin_coefficient), xp = amount(account.experience_coefficient)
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
  if (a.rewards_enabled === false || progressMicros(a.fact.delta) <= 0n) return { coins: '0.000000', experience: '0.000000' }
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
    if(e.version===1 || e.version===23 || e.version===24){
      if(!source||source.header.scope!=='project'||source.action.kind!=='writing'
        || (source.version === 24) !== (e.version === 24))fail()
      const reward=a.reward
      if (source.action.rewards_enabled === false || e.version === 24 && a.before.history.at(-1)?.day === a.writing_day) {
        if (progressMicros(reward.coins) || progressMicros(reward.experience)) fail()
        return account
      }
      changeGameAmount(account, 'coins',progressMicros(reward.coins))
      changeGameAmount(account, 'experience',progressMicros(reward.experience))
      return e.version === 1 ? account : applyLevels(account)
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
  if (a.kind === 'local_activity_day') {
    if (!('global_streak' in state) || source) fail()
    const streak = state.global_streak
    const day = a.writing_day
    const last = streak.history.at(-1)?.day
    if (!streak.enabled || (last && last >= day) || (streak.last_reward_day && streak.last_reward_day >= day)
      || (streak.lost_day && streak.lost_day > day)) fail()
    if (last && Date.parse(day) - Date.parse(last) > 86_400_000) {
      // When rewards are enabled the existing loss action must settle the gap first.
      if (a.rewards_enabled) fail()
      streak.history = []
    }
    if (streak.history.length >= GAME_LIMITS.days) fail()
    const reward = a.rewards_enabled
      ? globalReward(state, streak.history.length + 1, new Date(e.header.updated_at), a.utc_offset_minutes)
      : undefined
    if (!streak.history.length) streak.freezes = 0
    streak.history.push({ day, frozen: false })
    streak.maximum = Math.max(streak.maximum, streak.history.length)
    streak.last_reward_day = day
    streak.lost_day = null
    streak.lost_length = 0
    if (reward) {
      changeGameAmount(state, 'coins', progressMicros(reward.coins))
      changeGameAmount(state, 'experience', progressMicros(reward.experience))
      applyLevels(state)
    }
    validateAccountProjection(state)
    return state
  }
  if (a.kind === 'planned_day') {
    const account = state as AccountGameBase
    const streak = account.global_streak
    const last = streak.history.at(-1)?.day
    if (!streak.enabled || last && last >= a.writing_day) return account
    if (last && Date.parse(a.writing_day) - Date.parse(last) !== 86_400_000 || streak.history.length >= GAME_LIMITS.days) fail()
    streak.history.push({ day: a.writing_day, frozen: false })
    streak.maximum = Math.max(streak.maximum, streak.history.length)
    streak.lost_day = null
    streak.lost_length = 0
    return account
  }
  if (a.kind === 'auto_freeze' || a.kind === 'freeze' && 'project_id' in a) {
    const account=state as AccountGameBase
    const expected = freezeAfter(account.global_streak, a.writing_day)
    if (a.kind === 'freeze') {
      if (e.header.rule !== 'native-game-v1' || a.project_id !== null || !expected
        || canonical(account.global_streak) !== canonical(a.before) || canonical(a.after) !== canonical(expected)) fail()
    }
    const index=account.inventory.findIndex(item=>item.category==='Предметы'&&item.item_id==='Заморозка')
    if(index<0||account.inventory[index]!.count!==a.before_count)fail()
    if(a.after_count===0)account.inventory.splice(index,1);else account.inventory[index]!.count=a.after_count
    if (expected) account.global_streak = expected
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
      const row = sessions.active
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
          changeGameAmount(account, 'coins', progressMicros(coins))
          changeGameAmount(account, 'experience', progressMicros(exp))
          account.inspiration=decimal(Math.min(100,amount(account.inspiration)+10))
          applyLevels(account)
        }
        if (equipment && !Object.values(equipment).some(Boolean)) delete account.equipment
        sessions.history.push({
          mode: row.mode, intention: row.intention, duration_minutes: row.duration_minutes,
          target_symbols: row.target_symbols, progress: row.progress,
          finished_at: a.at, grade, successful, coins, exp,
        })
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
    changeGameAmount(account, 'coins', delta)
    validateAccountProjection(account)
    return account
  }
  if(a.kind!=='reward'||!source||source.header.scope!=='project'||source.header.account_id!==e.header.account_id
    ||source.header.event_id!==a.project_action_id||source.header.project_id!==a.project_id||source.header.rule!==e.header.rule
    ||(source.action.kind!=='writing' && source.action.kind!=='completion'))fail()
  verifyProjectReward(source)
  const account=state as AccountGameBase
  if(source.action.kind==='writing'){
    const expected = writingCoefficients(account)
    if (source.action.inspiration !== account.inspiration || source.action.writing_bonus !== account.writing_bonus
      || source.action.coin_coefficient !== expected.coin_coefficient
      || source.action.experience_coefficient !== expected.experience_coefficient) fail()
  }
  if ((source.version === 24) !== (e.version === 24)) fail()
  if (e.version === 23 || e.version === 24) {
    if (source.header.updated_at !== e.header.updated_at || source.header.rule !== 'native-game-v1') fail()
    const { total } = creditRewards(account, source, a.streak_days!, a.utc_offset_minutes!, a.goal_symbols)
    if (canonical(total) !== canonical(a.reward)) fail()
    const specialty = account.specialty
    if (source.action.kind === 'completion' && specialty?.selected === 'finisher') {
      specialty.mastery.finisher = Math.min(1_000_000_000, (specialty.mastery.finisher ?? 0) + 3)
    }
  } else if (canonical(source.action.reward) !== canonical(a.reward)) fail()
  return applyVerifiedReward(account, source, a.reward)
}

// The original transition already checked the source and writing coefficients
// against its own parent. Reuse its exact reward, advancing goals only once.
export function applyVerifiedReward(account: AccountGameBase, source: ProjectGameEvent, verified?: GameReward) {
  if (source.action.kind !== 'writing' && source.action.kind !== 'completion') fail()
  const reward = verified ?? source.action.reward
  if(source.action.kind==='writing'){
    if (source.action.rewards_enabled === false) return account
    if (source.version === 24 && progressMicros(source.action.fact.delta) <= 0n) {
      // Editing may earn a streak. It never consumes a writing boost or
      // advances writing counters, even if an active session is running.
      changeGameAmount(account, 'coins', progressMicros(reward.coins))
      changeGameAmount(account, 'experience', progressMicros(reward.experience))
      return applyLevels(account)
    }
    const balance = amount(account.coins) + amount(reward.coins)
    // Native rounds the resulting balance upward to a tenth. BigInt division
    // truncates toward zero, which gives the ceiling for a negative result.
    account.coins = balance < 0
      ? formatGameMicros((progressMicros(account.coins) + progressMicros(reward.coins)) / 100_000n * 100_000n)
      : decimal(tenth(balance))
    account.writing_bonus='0.000000'
    if(source.header.rule==='native-game-v1'){
      const active=account.sessions?.active
      if (active) active.progress=decimal(amount(active.progress)+amount(source.action.fact.delta))
      const daily=account.daily?.current
      if (daily?.type==='symbols' && !daily.completed) {
        const progress=progressMicros(daily.progress)+progressMicros(source.action.fact.delta)
        daily.progress=decimal(Number(progress)/1e6)
        if (progress>=BigInt(daily.target)*1_000_000n) {
          daily.completed=true
          changeGameAmount(account, 'coins',100_000_000n)
          changeGameAmount(account, 'experience',300_000_000n)
          account.inspiration=decimal(Math.min(100,amount(account.inspiration)+10))
        }
      }
      const weekly = account.weekly
      if (weekly?.key === 'symbols' && !weekly.completed) {
        const progress = progressMicros(weekly.progress) + progressMicros(source.action.fact.delta)
        weekly.progress = decimal(Number(progress) / 1e6)
        if (progress >= 10_000_000_000n) {
          weekly.completed = true
          changeGameAmount(account, 'coins', 500_000_000n)
          changeGameAmount(account, 'experience', 1_500_000_000n)
          account.inspiration = decimal(Math.min(100, amount(account.inspiration) + 20))
        }
      }
      const n=account.productive_actions+1
      if(n>=3&&account.creative_event_pending==='absent'){account.productive_actions=0;account.creative_event_pending='unexpected_idea'}else account.productive_actions=n
    }
  }else if(source.action.kind==='completion'){
    changeGameAmount(account, 'coins',progressMicros(reward.coins))
    const claim=source.header.stage_id===null?`project:${source.header.project_id}`:`stage:${source.header.project_id}:${source.header.stage_id}`
    if(account.completion_claims.includes(claim))fail()
    account.completion_claims.push(claim);account.completion_claims.sort()
  }else fail()
  if(source.header.rule==='python-game-v1'){changeGameAmount(account, 'experience',progressMicros(reward.experience));return account}
  if(source.header.rule!=='native-game-v1')fail()
  changeGameAmount(account, 'experience',progressMicros(decimal(tenth(amount(reward.experience)))))
  return applyLevels(account)
}
export function applyLevels(account: AccountGameBase) {
  while(account.level<99&&progressMicros(account.experience)>=BigInt(8000*account.level*account.level)*1000000n){
    const level=account.level
    changeGameAmount(account, 'experience',-BigInt(8000*level*level)*1000000n)
    changeGameAmount(account, 'coins',BigInt(level*250*(100+(level-1)*15))*10000n)
    account.level++;account.available_skill_points+=2
    account.max_health=decimal(100+Math.floor(level/5)*10);account.health=account.max_health
  }
  return account
}
