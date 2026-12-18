// @vitest-environment node
import { expect, it } from 'vitest'
import fixtures from '@/cloud/__fixtures__/gameCodecV1.json'
import { validateGameEvent, frameGameEvent, unframeGameEvent, type AccountGameEvent } from '@/cloud/gameCodec'
import { accountAction, spendSkill, appendOnlineGame, applyOnlineGame, inventoryTrade, shopCatalog, shopOffer, type OnlineGame } from './onlineGame'
import { OnlineGameHistory } from './onlineGameHistory'

const genesis = fixtures.examples.find(item => item.name === 'account-genesis')!.event as AccountGameEvent
const descriptor = ({ header: h }: AccountGameEvent) => ({
  ...h, canonical_user_id: h.account_id, operation: 'upsert' as const, deleted_at: null, server_sequence: h.revision,
})

it('ranks real actions behind nested decisions and validates every parent before changing the view', () => {
  const {account_id, device_id} = genesis.header
  const graph = new OnlineGameHistory<OnlineGame>()
  const append = (event: AccountGameEvent, sequence: number) =>
    appendOnlineGame(graph, event, {...descriptor(event), server_sequence: sequence}, account_id).value
  const game = append(genesis, 1)
  const first = inventoryTrade(game, device_id, 0, 'buy')
  const second = inventoryTrade(game, device_id, 0, 'buy', 2)
  first.header.updated_at = second.header.updated_at = '2026-02-01T10:00:00.000001Z'
  append(first, 2)
  const newer = append(second, 3)
  expect(graph.view()).toMatchObject({pending: true, value: newer})
  const resolution = (selected: AccountGameEvent, other: AccountGameEvent): AccountGameEvent => {
    const id = crypto.randomUUID()
    return { version: 1, header: { ...selected.header, event_id: id, entity_id: 'game:' + id,
      revision: 1 + Math.max(selected.header.revision, other.header.revision),
      parents: [selected.header.event_id, other.header.event_id].sort(), updated_at: '2026-03-01T10:00:00.000000Z' },
      action: {kind: 'resolution', selected_event_id: selected.header.event_id} }
  }
  const merged = resolution(second, first)
  const missing = resolution(second, inventoryTrade(game, device_id, 0, 'buy'))
  expect(() => append(missing, 4)).toThrow()
  expect(() => append({...merged, header: {...merged.header, revision: 4}}, 4)).toThrow()
  expect(() => append({...merged, action: {kind:'resolution', selected_event_id:genesis.header.event_id}}, 4)).toThrow()
  expect(() => appendOnlineGame(graph, merged, {...descriptor(merged), device_id:crypto.randomUUID()}, account_id)).toThrow()
  expect(() => applyOnlineGame(newer, merged, descriptor(merged), account_id)).toThrow()
  expect(graph.view()).toMatchObject({pending: true, value: newer})
  append(merged, 4)
  expect(graph.view()).toMatchObject({pending:false, value:{state:newer.state}})
  expect(graph.view()!.lineage.has(first.header.event_id)).toBe(false)
  const sibling = resolution(second, first)
  append(sibling, 5)
  expect(graph.view()!.value.head.event_id).toBe([merged.header.event_id, sibling.header.event_id].sort()[1])
  const nested = resolution(merged, sibling)
  append(nested, 6)
  const offline = inventoryTrade(game, device_id, 0, 'buy', 3)
  offline.header.updated_at = '2026-02-01T10:00:00.000002Z'
  const fresh = append(offline, 7)
  expect(graph.view()).toMatchObject({pending:true, value:fresh})
  const decision = resolution(offline, nested)
  const adoption: AccountGameEvent = { ...decision,
    header:{...decision.header, rule:'legacy-game-v1'}, action:{kind:'adopt_local', base:game.state} }
  expect(() => append({...adoption, header:{...adoption.header, revision:3}}, 8)).toThrow()
  append(adoption, 8)
  expect(graph.view()).toMatchObject({pending:false, value:{head:adoption.header, state:game.state}})
  expect(() => append(adoption, 9)).toThrow()
})
it.each([[0, 'health'], [6, 'inspiration']] as const)('uses potion %i exactly once and caps %s', (index, field) => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  game.state[field] = '97.000000'
  const buy = inventoryTrade(game, device_id, index, 'buy', 2)
  const bought = applyOnlineGame(game, buy, descriptor(buy), account_id)
  const event = inventoryTrade(bought, device_id, index, 'use', 2)
  const opened = unframeGameEvent(frameGameEvent(event), 'account') as AccountGameEvent
  const next = applyOnlineGame(bought, opened, descriptor(event), account_id)
  expect(next.state[field]).toBe('100.000000')
  expect(next.state.coins).toBe(bought.state.coins)
  expect(next.state.inventory).toEqual(game.state.inventory)
  expect(() => frameGameEvent({...event,version:1})).toThrow()
  expect(() => applyOnlineGame(next, opened, descriptor(event), account_id)).toThrow()
  if (event.action.kind !== 'inventory') throw new Error('expected inventory')
  for (const patch of [{unit_price:'1.000000',coins_delta:'2.000000'}, {category:'Предметы'}, {item_id:'unknown'}]) {
    const invalid = {...event,action:{...event.action,...patch}}
    expect(() => applyOnlineGame(bought, invalid, descriptor(event), account_id)).toThrow()
  }
})

it('binds the surge to verified inspiration and rejects stacking or replay', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  game.state.inspiration = '29.999999'
  expect(() => accountAction(game, device_id)).toThrow()
  game.state.inspiration = '75.000000'
  const event = accountAction(game, device_id)
  const opened = unframeGameEvent(frameGameEvent(event), 'account') as AccountGameEvent
  const next = applyOnlineGame(game, opened, descriptor(event), account_id)
  expect(next.state.inspiration).toBe('45.000000')
  expect(next.state.writing_bonus).toBe('0.250000')
  expect(() => accountAction(next, device_id)).toThrow()
  expect(() => frameGameEvent({...event,version:1})).toThrow()
  expect(() => applyOnlineGame(next, opened, descriptor(event), account_id)).toThrow()
  game.state.inspiration = '76.000000'
  expect(() => applyOnlineGame(game, opened, descriptor(event), account_id)).toThrow()
})

it('binds a skill spend to one reader version, parent and available balance', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  game.state.available_skill_points = 1
  const event = spendSkill(game, device_id, 'endurance')
  const opened = unframeGameEvent(frameGameEvent(event), 'account') as AccountGameEvent
  const next = applyOnlineGame(game, opened, descriptor(event), account_id)
  expect(next.state.available_skill_points).toBe(0)
  expect(next.state.skills.endurance).toBe(game.state.skills.endurance + 1)
  expect(() => spendSkill(next, device_id, 'endurance')).toThrow()
  expect(() => spendSkill(game, device_id, '__proto__')).toThrow()
  expect(() => frameGameEvent({...event,version:1})).toThrow()
  expect(() => applyOnlineGame(next, opened, descriptor(event), account_id)).toThrow()
  game.state.available_skill_points = 2
  expect(() => applyOnlineGame(game, opened, descriptor(event), account_id)).toThrow()
})
it('round trips a native account through buy and sell, rejects replay and foreign devices', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const buy = inventoryTrade(game, device_id, 0, 'buy')
  const opened = unframeGameEvent(frameGameEvent(buy), 'account') as AccountGameEvent
  const bought = applyOnlineGame(game, opened, descriptor(buy), account_id)
  expect(bought.state.coins).toBe('221.000000')
  expect(() => applyOnlineGame(bought, opened, descriptor(buy), account_id)).toThrow()
  expect(() => applyOnlineGame(game, opened, {...descriptor(buy), device_id: crypto.randomUUID()}, account_id)).toThrow()
  const sale = inventoryTrade(bought, device_id, 0, 'sell')
  const sold = applyOnlineGame(bought, sale, descriptor(sale), account_id)
  expect(sold.state.coins).toBe('242.800000')
  expect(sold.state.inventory).toEqual(game.state.inventory)
  expect(() => inventoryTrade(sold, device_id, 0, 'sell')).toThrow()
})

it('rechecks perfume ownership, level and price even when replaying a balanced trade', () => {
  const { account_id, device_id } = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const index = shopCatalog.findIndex(item => item[1] === 'Bumblebee Post')
  Object.assign(game.state, { coins: '10000.000000', level: 3, inventory: [] })
  const event = inventoryTrade(game, device_id, index, 'buy')
  const bought = applyOnlineGame(game, event, descriptor(event), account_id)
  expect(bought.state.coins).toBe('5840.000000')
  expect(() => inventoryTrade(bought, device_id, index, 'buy')).toThrow('trade_unavailable')
  const forged = structuredClone(event)
  Object.assign(forged.action, { unit_price: '3200.000000', coins_delta: '-3200.000000' })
  for (const level of [1, 3]) {
    game.state.level = level
    expect(() => applyOnlineGame(game, forged, descriptor(forged), account_id)).toThrow('game_invalid_rule')
  }
  const sale = inventoryTrade(bought, device_id, index, 'sell')
  Object.assign(sale.action, { unit_price: '4160.000000', coins_delta: '4160.000000' })
  expect(() => applyOnlineGame(bought, sale, descriptor(sale), account_id)).toThrow('game_invalid_rule')
})

it('applies Desktop level, inflation and inventory limits to the canonical shop keys', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const perfume = shopCatalog.findIndex(item => item[1] === 'First Cherry')
  const book = shopCatalog.findIndex(item => item[1] === 'Учебник мастерства')
  Object.assign(game.state, {coins:'100000.000000', level:2, inventory:[]})
  expect(() => inventoryTrade(game, device_id, book, 'buy')).toThrow('trade_unavailable')
  expect(shopOffer(game.state, perfume)).toMatchObject({buy:57500, sell:37500, canBuy:true})
  const buy = inventoryTrade(game, device_id, perfume, 'buy')
  const bought = applyOnlineGame(game, buy, descriptor(buy), account_id)
  expect(bought.state.coins).toBe('42500.000000')
  bought.state.coins = '100000.000000'
  expect(() => inventoryTrade(bought, device_id, perfume, 'buy')).toThrow('trade_unavailable')
  const sale = inventoryTrade(bought, device_id, perfume, 'sell')
  expect(applyOnlineGame(bought, sale, descriptor(sale), account_id).state.coins).toBe('137500.000000')
})

it('records a whole quantity in one verified inventory transition', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const initial = structuredClone(game.state)
  for (const count of [0, -1, 1.5, 9, 1001]) {
    expect(() => inventoryTrade(game, device_id, 0, 'buy', count)).toThrow('trade_unavailable')
    expect(game.state).toEqual(initial)
  }
  const buy = inventoryTrade(game, device_id, 0, 'buy', 3)
  expect(buy.action).toMatchObject({ unit_price: shopCatalog[0][2].toFixed(6), coins_delta: '-87.000000' })
  const bought = applyOnlineGame(game, buy, descriptor(buy), account_id)
  expect(bought.state.coins).toBe('163.000000')
  const purchased = structuredClone(bought.state)
  for (const count of [0, -1, 1.5, 4]) {
    expect(() => inventoryTrade(bought, device_id, 0, 'sell', count)).toThrow('trade_unavailable')
    expect(bought.state).toEqual(purchased)
  }
  const sale = inventoryTrade(bought, device_id, 0, 'sell', 3)
  expect(sale.action).toMatchObject({ unit_price: '21.800000', coins_delta: '65.400000' })
  const sold = applyOnlineGame(bought, sale, descriptor(sale), account_id)
  // Re-delivery of an already applied event must never credit the sale twice.
  for (let retry = 0; retry < 100; retry++) {
    expect(() => applyOnlineGame(sold, sale, descriptor(sale), account_id)).toThrow('unsupported_game_history')
  }
  expect(sold.state.coins).toBe('228.400000')
  expect(sold.state.inventory).toEqual(game.state.inventory)
})

it('matches the native calendar loss and cannot charge the same missed day again', async () => {
  const { missedWritingDay } = await import('./onlineGame')
  const { account_id, device_id } = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  expect(await missedWritingDay(game, device_id, '2026-10-02')).toBeUndefined()
  const event = (await missedWritingDay(game, device_id, '2026-10-03'))!
  const retry = (await missedWritingDay(game, crypto.randomUUID(), '2026-10-08'))!
  expect(retry.header.event_id).toBe(event.header.event_id)
  const opened = unframeGameEvent(frameGameEvent(event), 'account') as AccountGameEvent
  const next = applyOnlineGame(game, opened, descriptor(event), account_id)
  expect(next.state.health).toBe('95.000000')
  expect(next.state.global_streak).toMatchObject({ history: [], maximum: 1, lost_length: 1, lost_day: '2026-10-03' })
  expect(await missedWritingDay(next, device_id, '2026-10-04')).toBeUndefined()
  expect(() => applyOnlineGame(next, retry, descriptor(retry), account_id)).toThrow()
})

it('replays personal awards at the current price and rejects stale or excessive trades', () => {
  const {account_id, device_id} = genesis.header
  let game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  game.state.coins = '300.000000'
  game.state.level = 2
  const id = 'custom-1'
  const item = {id, name:'Книга', tenths:1000, inflation:true}
  const submit = (action: import('@/cloud/gameAwards').AwardAction) => {
    const event = accountAction(game, device_id, action)
    expect(() => frameGameEvent({...event,version:1})).toThrow()
    const opened = unframeGameEvent(frameGameEvent(event), 'account') as AccountGameEvent
    game = applyOnlineGame(game, opened, descriptor(event), account_id)
    expect(() => applyOnlineGame(game, opened, descriptor(event), account_id)).toThrow()
  }
  submit({kind:'award', operation:'create', item})
  expect(() => submit({kind:'award',operation:'create',item})).toThrow()
  expect(() => submit({kind:'award',operation:'buy',id,count:3})).toThrow()
  submit({kind:'award',operation:'buy',id,count:2})
  expect(game.state.coins).toBe('70.000000')
  submit({kind:'award',operation:'use',id,count:1})
  expect(() => submit({kind:'award',operation:'sell',id,count:2})).toThrow()
  submit({kind:'award',operation:'sell',id,count:1})
  expect(game.state.coins).toBe('156.300000')
  submit({kind:'award',operation:'delete',id})
  expect(game.state.awards).toEqual({items:[],inventory:[{name:item.name,count:0}]})
})

it('binds a weekly challenge to a Monday and rejects repeat selection or supplied rewards', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const request = {kind:'weekly', key:'symbols'} as const
  const event = accountAction(game, device_id, request)
  const next = applyOnlineGame(game,event,descriptor(event),account_id)
  expect(next.state.weekly?.progress).toBe('0.000000')
  expect(() => accountAction(next, device_id, request)).toThrow()
  expect(() => accountAction(game, device_id, {...request,key:'other'})).toThrow()
  expect(() => frameGameEvent({...event,version:1})).toThrow()
  expect(() => validateGameEvent({...event,action:{...event.action,week_start:'2026-12-13'}})).toThrow()
  expect(() => validateGameEvent({...event,action:{...event.action,reward:999}})).toThrow()
})

it('accepts only a supported quest transition for an eligible account', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  game.state.level = 1
  const action = {kind:'quest', id:'reach_level_2', start:true} as const
  expect(() => accountAction(game, device_id, {...action,id:'unknown'})).toThrow()
  expect(() => accountAction(game, device_id, {...action,id:'keep_health_potion'})).toThrow()
  expect(() => accountAction(game, device_id, {...action,start:false})).toThrow()
  const event = accountAction(game, device_id, action)
  expect(() => frameGameEvent({...event,version:1})).toThrow()
  expect(() => validateGameEvent({...event,action:{...event.action,reward:999}})).toThrow()
  const active = applyOnlineGame(game, event, descriptor(event), account_id)
  expect(active.state.active_quests).toEqual({reach_level_2:event.header.updated_at})
  expect(() => accountAction(active, device_id, action)).toThrow()
  const cancel = accountAction(active, device_id, {...action,start:false})
  expect(applyOnlineGame(active, cancel, descriptor(cancel), account_id).state).toEqual(game.state)
})

it('settles a deposit only after maturity and rejects a repeated return or invented interest', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  game.state.coins = '100.000000'
  const deposit = {kind:'bank',operation:'deposit',days:7,tenths:1000,flag:false} as const
  const opened = accountAction(game, device_id, deposit)
  const funded = applyOnlineGame(game, opened, descriptor(opened), account_id)
  expect(funded.state.coins).toBe('0.000000')
  const process = {...deposit,operation:'process',tenths:0,days:0} as const
  expect(() => accountAction(funded, device_id, process)).toThrow()
  expect(() => accountAction(funded, device_id, deposit)).toThrow()
  expect(() => validateGameEvent({...opened,action:{...opened.action,interest:500}})).toThrow()
  expect(() => frameGameEvent({...opened,version:1})).toThrow()
  funded.state.bank!.deposit!.opened='2020-01-01T00:00:00Z'
  const settle = accountAction(funded,device_id,process)
  const returned = applyOnlineGame(funded,settle,descriptor(settle),account_id)
  expect(returned.state.coins).toBe('107.200000')
  expect(returned.state.bank?.history[0]?.interest).toBe(72)
  expect(() => accountAction(returned, device_id, process)).toThrow()
})

it('requires level three for credit, applies partial payment and settles the remaining loan', () => {
  const {account_id,device_id} = genesis.header
  let game = applyOnlineGame(undefined,genesis,descriptor(genesis),account_id)
  game.state.coins='3.000000'
  game.state.level=2
  const credit = {kind:'bank',operation:'credit',days:2,tenths:1000,flag:false} as const
  expect(() => accountAction(game,device_id,credit)).toThrow()
  game.state.level=3
  for(const request of [credit,{...credit,operation:'pay',tenths:500,days:0},{...credit,operation:'repay',tenths:0,days:0}] as const) {
    const event=accountAction(game,device_id,request)
    game=applyOnlineGame(game,event,descriptor(event),account_id)
  }
  expect(game.state.coins).toBe('0.000000')
  expect(game.state.bank).toBeUndefined()
})

it('binds session rewards to confirmed progress and consumes spark once on success', () => {
  const {account_id, device_id} = genesis.header
  let game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const start = {kind:'session_start', config:{mode:'flow', duration_minutes:25,
    target_symbols:100, intention:'Написать новую сцену'}} as const
  const submit = (action: import('@/cloud/gameCodec').SessionRequest) => {
    const event = accountAction(game, device_id, action)
    game = applyOnlineGame(game, event, descriptor(event), account_id)
    return event
  }
  expect(() => submit({...start, config:{...start.config,mode:'deep'}})).toThrow()
  game.state.inspiration = '50.000000'
  submit({kind:'session_spark'})
  expect(game.state.inspiration).toBe('25.000000')
  expect(() => submit({kind:'session_spark'})).toThrow()
  const event = submit(start)
  expect(() => validateGameEvent({...event, action:{kind:'session_start',
    session:{...start.config,started_at:'2026-12-13T10:00:00Z',progress:'100.000000'}}})).toThrow()
  expect(() => submit(start)).toThrow()
  submit({kind:'session_cancel'})
  expect(game.state.sessions).toMatchObject({spark:true,history:[],active:null})
  submit(start)
  submit({kind:'session_finish'})
  expect(game.state.sessions).toMatchObject({spark:true,history:[{grade:'failed',coins:'0.000000'}]})
  submit(start)
  game.state.sessions!.active!.progress = '100.000000'
  submit({kind:'session_finish'})
  expect(game.state.sessions).toMatchObject({spark:false,streak:1})
  expect(game.state.sessions!.history.at(-1)).toMatchObject({grade:'bronze',coins:'31.300000'})
  expect(() => submit({kind:'session_finish'})).toThrow()
  for (let i=0;i<20;i++) {
    submit(start)
    submit({kind:'session_finish'})
  }
  expect(game.state.sessions!.history).toHaveLength(20)
  expect(game.state.sessions!.streak).toBe(0)
})

it('checks specialization level, ownership, change delay and single-use protection', () => {
  const {account_id, device_id} = genesis.header
  let game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const submit = (action: import('@/cloud/gameCodec').SpecialtyRequest | import('@/cloud/gameCodec').SessionRequest) => {
    const event = accountAction(game, device_id, action)
    game = applyOnlineGame(game, event, descriptor(event), account_id)
  }
  const choose = {kind:'specialization', id:'ritualist', activate:false} as const
  game.state.level = 2
  expect(() => submit(choose)).toThrow()
  game.state.level = 3
  submit(choose)
  expect(() => submit({...choose,id:'editor'})).toThrow()
  expect(() => submit({...choose,id:'editor',activate:true})).toThrow()
  submit({...choose,activate:true})
  expect(() => submit({...choose,activate:true})).toThrow()
  game.state.sessions = {streak:2,active:null,history:[],spark:false}
  for (const streak of [2,0]) {
    submit({kind:'session_start',config:{mode:'flow',duration_minutes:25,target_symbols:200,intention:'Продолжить черновик'}})
    submit({kind:'session_finish'})
    expect(game.state.sessions!.streak).toBe(streak)
    expect(game.state.specialty?.effects.ritualist).toBe(false)
    expect(() => submit({...choose,activate:true})).toThrow()
  }
  const trade = inventoryTrade(game,device_id,0,'buy')
  expect(applyOnlineGame(game,trade,descriptor(trade),account_id).state.specialty).toEqual(game.state.specialty)
})

it('uses one token for the next offered goal, preserving inspiration', () => {
  const {account_id, device_id}=genesis.header
  const game=applyOnlineGame(undefined,genesis,descriptor(genesis),account_id)
  const choice={option_id:'symbols:normal',date:'2026-12-13',type:'symbols',difficulty:'normal',
    completed:false,target:200,progress:'0.000000',reward_coins:'10.000000',reward_exp:'100.000000'}
  const alternate={...choice,option_id:'editing:normal',type:'editing'}
  game.state.daily={focus:false,current:choice,options:[choice,alternate],history:[]}
  const item_id='Жетон новой цели'
  game.state.inventory=[{category:'Предметы',item_id,count:2}]
  const use=(count=1)=>inventoryTrade(game,device_id,shopCatalog.findIndex(row=>row[1]===item_id),'use',count)
  expect(()=>use(2)).toThrow()
  const event=use()
  expect(event.version).toBe(17)
  const next=applyOnlineGame(game,event,descriptor(event),account_id)
  expect(next.state.daily?.current).toEqual(alternate)
  expect(next.state.inspiration).toBe(game.state.inspiration)
  expect(next.state.inventory[0]?.count).toBe(1)
  game.state.daily.current={...choice,completed:true}
  expect(()=>use()).toThrow()
  game.state.daily.current=choice
  game.state.daily.options=[choice]
  expect(()=>use()).toThrow()
})

it('accepts only offered daily challenges before completion and charges once', () => {
  const {account_id, device_id}=genesis.header
  const game=applyOnlineGame(undefined,genesis,descriptor(genesis),account_id)
  const choice={option_id:'symbols:normal',date:'2026-12-13',type:'symbols',difficulty:'normal',
    completed:false,target:200,progress:'0.000000',reward_coins:'10.000000',reward_exp:'100.000000'}
  const select={kind:'daily',id:choice.option_id} as const
  game.state.daily={focus:false,current:null,options:[choice],history:[]}
  game.state.inspiration='14.000000'
  expect(()=>accountAction(game,device_id,select)).toThrow()
  game.state.inspiration='30.000000'
  expect(()=>accountAction(game,device_id,{...select,id:'editing:easy'})).toThrow()
  const event=accountAction(game,device_id,select)
  expect(()=>validateGameEvent({...event,action:{...select,reward:999}})).toThrow()
  const next=applyOnlineGame(game,event,descriptor(event),account_id)
  expect(next.state.inspiration).toBe('15.000000')
  expect(next.state.daily?.current).toEqual(choice)
  expect(()=>accountAction(next,device_id,select)).toThrow()
  next.state.daily!.current={...choice,completed:true,option_id:'symbols:easy',difficulty:'easy'}
  expect(()=>accountAction(next,device_id,select)).toThrow()
})

it('charges focus only once and keeps the selected challenge', () => {
  const {account_id,device_id}=genesis.header
  const game=applyOnlineGame(undefined,genesis,descriptor(genesis),account_id)
  const action={kind:'challenge_focus'} as const
  game.state.inspiration='39.000000'
  expect(()=>accountAction(game,device_id,action)).toThrow()
  game.state.inspiration='90.000000'
  const event=accountAction(game,device_id,action)
  const next=applyOnlineGame(game,event,descriptor(event),account_id)
  expect(next.state.inspiration).toBe('50.000000')
  expect(next.state.daily).toEqual({current:null,options:[],history:[],focus:true})
  expect(()=>accountAction(next,device_id,action)).toThrow()
})

it('records the outcome of an idea once without rolling again on replay', () => {
  const {account_id,device_id}=genesis.header
  const game=applyOnlineGame(undefined,genesis,descriptor(genesis),account_id)
  const safe={kind:'creative',choice:'safe'} as const
  expect(()=>accountAction(game,device_id,safe)).toThrow()
  game.state.creative_event_pending='unexpected_idea'
  game.state.inspiration='3.000000'
  const event=accountAction(game,device_id,safe)
  const next=applyOnlineGame(game,event,descriptor(event),account_id)
  expect(next.state.inspiration).toBe('13.000000')
  expect(()=>accountAction(next,device_id,safe)).toThrow()
  if (event.action.kind!=='creative') throw Error('fixture')
  expect(()=>validateGameEvent({...event,action:{...event.action,success:false}})).toThrow()
  for (const success of [true,false]) {
    const risk={...event,action:{...event.action,choice:'risk' as const,success}}
    const applied=applyOnlineGame(game,risk,descriptor(risk),account_id)
    expect(applied.state.inspiration).toBe(success ? '8.000000' : '0.000000')
    expect(applied.state.ideas).toMatchObject([{choice:'risk',success}])
  }
})

it('uses equipment once, enforces caps and consumes session protection and medal at separate outcomes', () => {
  const {account_id, device_id} = genesis.header
  let game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const use = (item: string, count=1) => {
    const index = shopCatalog.findIndex(row => row[1] === item)
    const event = inventoryTrade(game,device_id,index,'use',count)
    expect(event.version).toBe(15)
    const opened = unframeGameEvent(frameGameEvent(event),'account') as AccountGameEvent
    const updated = applyOnlineGame(game,opened,descriptor(event),account_id)
    expect(() => applyOnlineGame(game,{...event,version:4},descriptor(event),account_id)).toThrow()
    game = updated
  }
  game.state.sessions = {active:null,history:[],streak:1,spark:false}
  game.state.inventory = ['Медаль качества','Нить ритуала','Чернильница потока'].map(item_id =>
    ({category:'Предметы',item_id,count:2}))
  use('Медаль качества')
  expect(() => use('Медаль качества')).toThrow()
  use('Нить ритуала')
  use('Чернильница потока',2)
  const finish = (progress: string) => {
    for (const action of [{kind:'session_start', config:{mode:'flow',duration_minutes:25,
      target_symbols:100,intention:'Написать новую сцену'}}, {kind:'session_finish'}] as const) {
      const event = accountAction(game,device_id,action)
      game = applyOnlineGame(game,event,descriptor(event),account_id)
      if (game.state.sessions?.active) game.state.sessions.active.progress=progress
    }
  }
  finish('0.000000')
  expect(game.state.sessions?.streak).toBe(1)
  expect(game.state.equipment).toMatchObject({shields:0,ink:1,medal:1})
  finish('100.000000')
  expect(game.state.sessions?.history.at(-1)).toMatchObject({grade:'silver',coins:'44.400000'})
  expect(game.state.equipment).toBeUndefined()
  expect(game.state.sessions?.spark).toBe(false)
})

it('replays the saved potion time and lottery result and rejects altered draws or prices', () => {
  const {account_id, device_id} = genesis.header
  const game = applyOnlineGame(undefined, genesis, descriptor(genesis), account_id)
  const ticket = 'Лотерейный билет'
  const potion = 'Часовое зелье познания'
  game.state.inventory = [{category:'Зелья',item_id:potion,count:2}, {category:'Предметы',item_id:ticket,count:1}]
  const use = inventoryTrade(game,device_id,shopCatalog.findIndex(row=>row[1]===potion),'use',2)
  expect(use.version).toBe(16)
  const after = applyOnlineGame(game,use,descriptor(use),account_id)
  if (use.action.kind !== 'inventory') throw new Error()
  expect(after.state.item_effects?.potions).toEqual([[potion,use.action.result],[potion,use.action.result]])
  expect(()=>frameGameEvent({...use,action:{...use.action,result:'9999-12-31T23:59:59Z'}} as AccountGameEvent)).toThrow()
  const event = inventoryTrade(after,device_id,shopCatalog.findIndex(row=>row[1]===ticket),'use')
  const opened = unframeGameEvent(frameGameEvent(event),'account') as AccountGameEvent
  const play = (e: AccountGameEvent) => applyOnlineGame(after,e,descriptor(e),account_id)
  const state = play(opened).state
  expect(state).toEqual(play(event).state)
  expect(state.item_effects?.draws).toHaveLength(1)
  const draw = state.item_effects!.draws[0]!
  expect(Number(state.coins)).toBeCloseTo(Number(after.state.coins)+draw.prize)
  for (const patch of [{result:[]},{result:[{...draw,prize:33}]},{result:[{...draw,player_numbers:[1,1,2,3,4]}]},
    {coins_delta:'0.500000'},{unit_price:'1.000000'}]) {
    expect(()=>play({...event,action:{...event.action,...patch}} as AccountGameEvent)).toThrow()
  }
})
