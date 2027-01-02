import { expect, it } from 'vitest'
import golden from './__fixtures__/gameCodecV1.json'
import { GAME_LIMITS, type ProjectGameEvent, type AccountGameEvent, type AccountGameBase } from './gameCodec'
import { accountDelta, mergeGame } from './gameMerge'
import { transitionGame, verifyProjectReward, gameOwner, gameActionId, type ProjectGameState } from './gameProjectTransition'
const event=(name:string)=>structuredClone(golden.examples.find(e=>e.name===name)!.event)

function localDay(rewards = true, day = '2026-10-02', offset = 0): AccountGameEvent {
  const { header } = event('linked-reward') as AccountGameEvent
  header.updated_at = day + 'T12:00:00.000000Z'
  return { version: 25, header, action: { kind: 'local_activity_day', writing_day: day,
    utc_offset_minutes: offset, rewards_enabled: rewards } }
}

it('credits a local writing day once at the previous level without another writing reward', () => {
  const account = transitionGame(event('account-genesis') as AccountGameEvent) as AccountGameBase
  account.experience = '7000.000000'
  const after = transitionGame(localDay(), account) as AccountGameBase
  expect(after).toEqual({ ...account, coins: '520.000000', experience: '1000.000000', level: 2, available_skill_points: 2,
    global_streak: { ...account.global_streak, maximum: 2, last_reward_day: '2026-10-02',
      history: [{ day: '2026-10-01', frozen: false }, { day: '2026-10-02', frozen: false }] } })
  expect(account.global_streak.history).toHaveLength(1)
  expect(() => transitionGame(localDay(), after)).toThrow('game_invalid_rule')
  const empty = { ...account, global_streak: { ...account.global_streak, history: [], freezes: 1, lost_day: '2026-10-02', lost_length: 1 } }
  expect(transitionGame(localDay(), empty)).toMatchObject({ coins: '300.000000', experience: account.experience,
    global_streak: { history: [{ day: '2026-10-02', frozen: false }], freezes: 0, lost_day: null, lost_length: 0 } })
})

it('uses the writer clock and offset to price a local day with a legacy buff', () => {
  const account = transitionGame(event('account-genesis') as AccountGameEvent) as AccountGameBase
  account.legacy = { coefficients: ['1.000000', '1.000000', '0.000000'], completed: {}, receipts: {}, savings: null,
    buffs: [['🧪⚡️ Супербустер прибыли', '2026-10-02T14:30:00', '2026-10-02T15:30:00', '10.000000', 60, '']] }
  expect(transitionGame(localDay(), account)).toMatchObject({ coins: '270.000000' })
  expect(transitionGame(localDay(true, '2026-10-02', 180), account)).toMatchObject({ coins: '470.000000' })
})

it('only tracking without rewards may restart after a gap and cannot reopen the same day for a payout', () => {
  const account = transitionGame(event('account-genesis') as AccountGameEvent) as AccountGameBase
  account.global_streak.history.push({ day: '2026-10-02', frozen: true })
  account.global_streak.freezes = 1
  account.global_streak.maximum = 8
  expect(() => transitionGame(localDay(true, '2026-10-04'), account)).toThrow('game_invalid_rule')
  const after = transitionGame(localDay(false, '2026-10-04'), account)
  expect(after).toEqual({ ...account, global_streak: { ...account.global_streak, freezes: 0,
    last_reward_day: '2026-10-04', history: [{ day: '2026-10-04', frozen: false }] } })
  expect(() => transitionGame(localDay(true, '2026-10-04'), after)).toThrow('game_invalid_rule')
})

it('rejects disabled, stale and over-limit local streak claims', () => {
  const account = transitionGame(event('account-genesis') as AccountGameEvent) as AccountGameBase
  const full = Array.from({ length: GAME_LIMITS.days }, (_, i) => ({
    day: new Date(Date.parse('2026-10-02') - (GAME_LIMITS.days - i) * 86_400_000).toISOString().slice(0, 10), frozen: false,
  }))
  for (const patch of [{ enabled: false }, { last_reward_day: '2026-10-02' }, { last_reward_day: '2026-10-03' },
    { lost_day: '2026-10-03' }, { history: [{ day: '2026-10-02', frozen: true }] }, { history: full }]) {
    const state = { ...account, global_streak: { ...account.global_streak, ...patch } }
    expect(() => transitionGame(localDay(), state)).toThrow('game_invalid_rule')
  }
})

it('archives a competing local day on merge instead of adding its coins or experience twice', () => {
  const account = transitionGame(event('account-genesis') as AccountGameEvent) as AccountGameBase
  const day = localDay()
  const selected = transitionGame(day, account) as AccountGameBase
  const merge = { changes: [accountDelta(day, account, selected)], archived: new Set<string>() }
  expect(() => mergeGame(selected, merge, false)).toThrow('unsupported_game_history')
  expect(mergeGame(selected, merge, true)).toEqual(selected)
  expect(merge.archived).toEqual(new Set([day.header.event_id]))
})
it('credits the native marathon once when the last 100 symbols cross the target', () => {
  const account = transitionGame(event('account-genesis') as AccountGameEvent) as AccountGameBase
  account.weekly = { key:'symbols',week_start:'2026-09-28',progress:'9900.000000',writing_days:[],completed:false }
  const writing = event('progress-reward-source') as ProjectGameEvent
  const reward = event('linked-reward') as AccountGameEvent
  if (reward.action.kind !== 'reward') throw Error('fixture')
  reward.action.project_action_id = writing.header.event_id
  reward.action.reward_id = 'reward:' + writing.header.event_id
  const after = transitionGame(reward,account,writing) as AccountGameBase
  expect(after.weekly).toMatchObject({progress:'10000.000000',completed:true})
  expect(Number(after.coins)-Number(account.coins)).toBe(510)
  expect(Number(after.experience)-Number(account.experience)).toBe(2000)
  expect(after.inspiration).toBe('20.000000')
  const done = transitionGame(reward,{...account,weekly:after.weekly},writing) as AccountGameBase
  expect(Number(done.coins)-Number(account.coins)).toBe(10)
  expect(done.weekly).toEqual(after.weekly)
})
it('retains Native project streak/capture and validates writing reward without granting account resources',()=>{
 const genesis=event('project-genesis') as ProjectGameEvent,before=structuredClone(genesis)
 const state=transitionGame(genesis) as ProjectGameState
 expect(state.streak.history).toHaveLength(1);expect(state.completion_claimed).toBe(true)
 const writing=event('progress-reward-source') as ProjectGameEvent
 expect(transitionGame(writing,state)).toEqual(state);expect(genesis).toEqual(before)
 if(writing.action.kind!=='writing')throw Error('fixture')
 writing.action.reward.coins='11.000000'
 expect(()=>verifyProjectReward(writing)).toThrow('game_invalid_rule')
})
it('matches Native completion and linked account level/coins/skills transition; no duplicate completion',()=>{
 const project=event('project-genesis') as ProjectGameEvent
 if(project.action.kind!=='genesis')throw Error('fixture')
 project.action.completion_claimed=false
 const state=transitionGame(project),completion=event('project-completion') as ProjectGameEvent
 if(completion.action.kind!=='completion')throw Error('fixture')
 completion.action.reward={coins:'200.000000',experience:'20000.000000'}
 const completed=transitionGame(completion,state) as ProjectGameState
 expect(completed.completion_claimed).toBe(true)
 expect(()=>transitionGame(completion,completed)).toThrow('game_invalid_rule')
 const account=event('account-genesis') as AccountGameEvent
 const reward=event('linked-reward') as AccountGameEvent
 if(reward.action.kind!=='reward')throw Error('fixture')
 reward.action.project_action_id=completion.header.event_id;reward.action.reward_id=`reward:${completion.header.event_id}`;reward.action.reward=completion.action.reward
 const next=transitionGame(reward,transitionGame(account),completion) as AccountGameBase
 expect(next).toMatchObject({coins:'700.000000',experience:'12500.000000',level:2,available_skill_points:2,health:'100.000000'})
 expect(next.completion_claims).toContain('project:p')
 expect(()=>transitionGame(reward,transitionGame(account))).toThrow('game_invalid_rule')
})
it('keeps Stage owner identity and stable action IDs scoped by actual source',async()=>{
 const p=event('project-genesis') as ProjectGameEvent,s=event('stage-genesis') as ProjectGameEvent
 expect(gameOwner(p)).not.toBe(gameOwner(s))
 const a=await gameActionId(p.header.account_id,'writing',['p',null,'event','entry'])
 expect(a).toMatch(/^[a-f0-9-]{14}5/)
 expect(await gameActionId(p.header.account_id,'writing',['p',null,'event','entry'])).toBe(a)
 expect(await gameActionId(p.header.account_id,'writing',['p','stage','event','entry'])).not.toBe(a)
})
it('uses Native inventory before/after counts, signed price and canonical post-state; never replays a debit',()=>{
 const account=event('account-genesis') as AccountGameEvent
 const before=transitionGame(account) as AccountGameBase
 const buy=event('inventory-buy') as AccountGameEvent
 if(buy.action.kind!=='inventory')throw Error('fixture')
 const action=buy.action
 action.before_count=before.inventory.find(i=>i.category===action.category&&i.item_id===action.item_id)?.count??0
 buy.action.after_count=buy.action.before_count+buy.action.count
 const next=transitionGame(buy,before) as AccountGameBase
 expect(next.coins).toBe('225.000000')
 expect(next.inventory.find(i=>i.item_id===action.item_id)?.count).toBe(buy.action.after_count)
 expect(()=>transitionGame(buy,next)).toThrow('game_invalid_rule')
 const sell=structuredClone(buy)
 if(sell.action.kind!=='inventory')throw Error('fixture')
 sell.action.operation='sell';sell.action.before_count=buy.action.after_count;sell.action.after_count=buy.action.before_count;sell.action.coins_delta='25.000000'
 expect(transitionGame(sell,next)).toEqual(before)
 const wrong=structuredClone(buy)
 if(wrong.action.kind!=='inventory')throw Error('fixture')
 wrong.action.coins_delta='-24.000000'
 expect(()=>transitionGame(wrong,before)).toThrow('game_invalid_rule')
 expect(()=>transitionGame(buy,{...before,coins:'0.000000'})).toThrow('game_invalid_rule')
 expect(transitionGame(account)).toEqual(before)
})
it('applies Native standalone streak loss once, including health and resurrection inventory',()=>{
 const genesis=event('account-genesis') as AccountGameEvent
 const base=transitionGame(genesis) as AccountGameBase
 const loss=event('global-streak') as AccountGameEvent
 if(loss.action.kind!=='global_streak')throw Error('fixture')
 const before=structuredClone(base.global_streak)
 loss.version=2;loss.action.before=before;loss.action.writing_day='2026-10-03';loss.action.project_action_ids=[]
 loss.action.after={...before,history:[],freezes:0,lost_day:'2026-10-03',lost_length:1,maximum:Math.max(before.maximum,1)}
 loss.action.reward={coins:'0.000000',experience:'0.000000'}
 const after=transitionGame(loss,base) as AccountGameBase
 expect(after.health).toBe('95.000000');expect(after.global_streak).toEqual(loss.action.after)
 expect(()=>transitionGame(loss,after)).toThrow('game_invalid_rule')
 const low={...structuredClone(base),health:'3.000000',inventory:[{category:'Зелья',item_id:'Зелье воскрешения',count:1}]}
 const revived=transitionGame(loss,low) as AccountGameBase
 expect(revived.health).toBe(low.max_health);expect(revived.inventory).toEqual([])
})

it('accepts a Native freeze only on the next day without increasing maximum or rewarding it', () => {
  const base = transitionGame(event('account-genesis') as AccountGameEvent) as AccountGameBase
  const freeze = event('global-freeze') as AccountGameEvent
  const action = freeze.action
  if (action.kind !== 'freeze' || !action.after) throw Error('fixture')
  base.inventory = [{ category: 'Предметы', item_id: 'Заморозка', count: 2 }]
  // The format fixture has a higher maximum. Native settlement preserves it.
  expect(() => transitionGame(freeze, base)).toThrow('game_invalid_rule')
  action.after.maximum = base.global_streak.maximum
  const next = transitionGame(freeze, base) as AccountGameBase
  expect(next.inventory[0]?.count).toBe(1)
  expect(next.coins).toBe(base.coins)
  expect(next.global_streak).toEqual(action.after)
  expect(() => transitionGame(freeze, next)).toThrow('game_invalid_rule')
  action.writing_day = '2026-10-03'
  action.after.history[1]!.day = action.writing_day
  expect(() => transitionGame(freeze, base)).toThrow('game_invalid_rule')
  expect(base.inventory[0]?.count).toBe(2)
})

it('replays a single-tip recovery and settles a legacy deposit once at its net value',()=>{
  const first=event('account-genesis') as AccountGameEvent
  const account=transitionGame(first) as AccountGameBase
  account.legacy={buffs:[],coefficients:['1.000000','1.000000','0.000000'],completed:{},receipts:{},
    savings:{score:600,credit:[],deposits:[],open:['2026-09-04',5000000,30,548,794992,82651,'2026-09-07',[['2026-09-07',82651]]]}}
  const header={...first.header,rule:'native-game-v1' as const,revision:2,parents:[first.header.event_id],
    event_id:'19ed6b28-fd9c-421b-a5dc-ac74d7ffe476',entity_id:'game:19ed6b28-fd9c-421b-a5dc-ac74d7ffe476'}
  const recovery:AccountGameEvent={version:1,header,action:{kind:'resolution',selected_event_id:first.header.event_id}}
  expect(transitionGame(recovery,account)).toEqual(account)
  const close:AccountGameEvent={version:19,header,action:{kind:'bank',operation:'process',tenths:0,days:0,flag:false,at:'2026-10-04T00:00:00Z'}}
  expect(()=>transitionGame({...close,version:9},account)).toThrow()
  const after=transitionGame(close,account) as AccountGameBase
  expect(Number(after.coins)).toBeCloseTo(Number(account.coins)+579499.2)
  expect(()=>transitionGame(close,after)).toThrow()
  expect(transitionGame({...first,version:19,action:{kind:'genesis',base:after}})).toEqual(after)
  expect(()=>transitionGame({...first,version:18,action:{kind:'genesis',base:after}})).toThrow()
})
