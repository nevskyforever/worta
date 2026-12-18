// @vitest-environment node
import { expect, it } from 'vitest'
import fixtures from '@/cloud/__fixtures__/gameCodecV1.json'
import { frameGameEvent, unframeGameEvent, type AccountGameBase, type AccountGameEvent, type ProjectGameEvent } from '@/cloud/gameCodec'
import { gameActionId, writingCoefficients } from '@/cloud/gameProjectTransition'
import { accountAction, appendOnlineGame, applyOnlineGame, inventoryTrade, missedWritingDay, shopCatalog, spendSkill, type OnlineGame } from './onlineGame'
import { OnlineGameHistory } from './onlineGameHistory'

function profile(patch: Partial<AccountGameBase> = {}): AccountGameEvent {
  const event = structuredClone(fixtures.examples.find(e => e.name === 'account-genesis')!.event) as AccountGameEvent
  if (event.action.kind !== 'genesis') throw Error('fixture')
  Object.assign(event.action.base, patch)
  return event
}

function independentProfile(patch: Partial<AccountGameBase> = {}): AccountGameEvent {
  const event = profile(patch)
  event.header.event_id = crypto.randomUUID()
  event.header.entity_id = 'game:' + event.header.event_id
  event.header.device_id = crypto.randomUUID()
  return event
}

function child(parent: AccountGameEvent, other?: AccountGameEvent): AccountGameEvent['header'] {
  const id = crypto.randomUUID()
  const parents = [parent.header.event_id]
  if (other) parents.push(other.header.event_id)
  return { ...parent.header, rule:'native-game-v1', device_id:crypto.randomUUID(), event_id:id, entity_id:'game:' + id,
    revision:1 + Math.max(parent.header.revision, other?.header.revision ?? 0), parents:parents.sort() }
}

function join(selected: AccountGameEvent, other: AccountGameEvent, version: 1 | 20 | 21 = 20): AccountGameEvent {
  return { version, header:child(selected, other), action:{
    kind:version === 1 ? 'resolution' : 'merge', selected_event_id:selected.header.event_id,
  } }
}

function adopt(parent: AccountGameEvent, game: OnlineGame, patch: Partial<AccountGameBase>): AccountGameEvent {
  return { version:1, header:{...child(parent), rule:'legacy-game-v1'},
    action:{kind:'adopt_local', base:{...game.state, ...patch}} }
}

function history(events?: AccountGameEvent[]) {
  const graph = new OnlineGameHistory<OnlineGame>(events)
  let sequence = 0
  function append(event: AccountGameEvent, source?: ProjectGameEvent) {
    const { header: h } = event
    return appendOnlineGame(graph, event, {
      ...h, canonical_user_id:h.account_id, operation:'upsert', deleted_at:null, server_sequence:++sequence,
    }, h.account_id, source).value
  }
  for (const event of events ?? []) append(event)
  return { graph, append }
}

it('counts parallel purchases once even through overlapping merges, preserves debt and blocks new unfunded purchases', () => {
  const { graph, append } = history()
  const genesis = profile({coins:'58.000000'})
  const game = append(genesis)
  const shared = inventoryTrade(game, crypto.randomUUID(), 0, 'buy')
  const common = append(shared)
  const a = inventoryTrade(common, crypto.randomUUID(), 0, 'buy')
  const b = inventoryTrade(common, crypto.randomUUID(), 0, 'buy')
  const late = inventoryTrade(common, crypto.randomUUID(), 0, 'buy')
  append(a)
  append(b)
  append(late)
  const first = join(a, b), second = join(b, late)
  expect(append(first).state.coins).toBe('-29.000000')
  append(second)
  const combined = join(first, second)
  const merged = append(combined)
  expect(merged.state.coins).toBe('-58.000000')
  expect(merged.state.inventory).toContainEqual({category:'Зелья', item_id:'Микро зелье здоровья', count:4})
  expect(() => inventoryTrade(merged, crypto.randomUUID(), 0, 'buy')).toThrow('trade_unavailable')
  const events = [genesis, shared, a, b, late, first, second, combined]
  expect(history(events).graph.view()).toEqual(graph.view())
  expect(graph.view()!.lineage).toEqual(new Set(events.map(e => e.header.event_id)))
  expect(append(inventoryTrade(merged, crypto.randomUUID(), 0, 'sell')).state.coins).toBe('-36.200000')
})

it('preserves v1 resolution semantics and applies independent health losses down to zero', () => {
  const { graph, append } = history()
  const genesis = profile()
  const game = append(genesis)
  const lost = adopt(genesis, game, {health:'40.000000', coins:'240.000000'})
  const ignored = inventoryTrade(game, crypto.randomUUID(), 0, 'buy')
  const sibling = adopt(genesis, game, {health:'45.000000', coins:'235.000000'})
  const decision = join(lost, ignored, 1)
  append(lost)
  append(ignored)
  append(sibling)
  append(decision)
  const next = join(sibling, decision)
  expect(append(next).state).toMatchObject({health:'0.000000', coins:'225.000000', inventory:game.state.inventory})
  expect(graph.view()!.lineage.has(ignored.header.event_id)).toBe(false)
  expect(history([genesis, lost, ignored, sibling, decision, next]).graph.view()).toEqual(graph.view())
})

it('keeps both paid bottles while granting the perfume effect only once', () => {
  const { append } = history()
  const game = append(profile({coins:'1500.000000'}))
  const perfume = shopCatalog.findIndex(item => item[1] === 'Lavender Margins')
  const a = inventoryTrade(game, crypto.randomUUID(), perfume, 'buy')
  const b = inventoryTrade(game, crypto.randomUUID(), perfume, 'buy')
  const single = append(a)
  append(b)
  const combined = append(join(a, b))
  expect(combined.state.coins).toBe('-1500.000000')
  expect(combined.state.inventory).toContainEqual({category:'Парфюм', item_id:'Lavender Margins', count:2})
  expect(writingCoefficients(combined.state)).toEqual(writingCoefficients(single.state))
  expect(append(inventoryTrade(combined, crypto.randomUUID(), perfume, 'sell')).state.coins).toBe('-375.000000')
})

it('matches native UTF-16 ordering for inventory and claims and drops zero stock on a stock change', () => {
  const { append } = history()
  const empty = {category:'Зелья', item_id:'empty', count:0}
  const genesis = profile({inventory:[empty], completion_claims:[]})
  const game = append(genesis)
  const row = (item_id:string) => ({category:'Зелья', item_id, count:1})
  const a = adopt(genesis, game, {inventory:[empty, row('\ue000')], completion_claims:['project:\ue000']})
  const b = adopt(genesis, game, {inventory:[empty, row('🐈')], completion_claims:['project:🐈']})
  append(a)
  append(b)
  const state = append(join(a, b)).state
  expect(state.inventory).toEqual([row('🐈'), row('\ue000')])
  expect(state.completion_claims).toEqual(['project:🐈', 'project:\ue000'])
})

it('orders concurrent effects by revision, then action time before clamping each change', () => {
  const genesis = profile({health:'50.000000'})
  const game = history([genesis]).graph.view()!.value
  const selected = adopt(genesis, game, {health:'95.000000'})
  const heal = adopt(genesis, game, {health:'75.000000'})
  const damage = adopt(genesis, game, {health:'10.000000'})
  heal.header.updated_at = '2026-10-04T12:00:00.000001Z'
  damage.header.updated_at = '2026-10-04T12:00:00.000002Z'
  const decision = join(selected, damage)
  decision.header.parents.push(heal.header.event_id)
  decision.header.parents.sort()
  for (const siblings of [[damage, heal], [heal, damage]]) {
    const graph = history([genesis, selected, ...siblings, decision]).graph
    expect(graph.view()!.value.state.health).toBe('60.000000')
  }
})

it('replays each verified writing reward, awarding a shared weekly goal and a level only once', async () => {
  const { append } = history()
  const genesis = profile({experience:'7500.000000', health:'25.000000', weekly:{
    key:'symbols', week_start:'2026-09-28', progress:'9900.000000', completed:false, writing_days:[],
  }})
  genesis.version = 10
  append(genesis)
  async function writing() {
    const source = structuredClone(fixtures.examples.find(e => e.name === 'progress-reward-source')!.event) as ProjectGameEvent
    if (source.action.kind !== 'writing') throw Error('fixture')
    const project_action_id = crypto.randomUUID()
    source.header.event_id = project_action_id
    source.header.entity_id = 'game:project:' + project_action_id
    source.action.progress_event_id = crypto.randomUUID()
    source.action.fact.entry_id = crypto.randomUUID()
    const event_id = await gameActionId(genesis.header.account_id, 'reward', project_action_id)
    const event: AccountGameEvent = { version:1, header:{...child(genesis), event_id, entity_id:'game:' + event_id},
      action:{kind:'reward', project_id:source.header.project_id, project_action_id, reward_id:'reward:' + project_action_id,
        reward:source.action.reward} }
    return { event, source }
  }
  const a = await writing(), b = await writing()
  append(a.event, a.source)
  expect(() => append(b.event)).toThrow()
  append(b.event, b.source)
  const merged = append(join(a.event, b.event))
  expect(merged.state).toMatchObject({level:2, experience:'2000.000000', coins:'1020.000000', health:'100.000000',
    available_skill_points:2, inspiration:'20.000000', productive_actions:2,
    weekly:{completed:true, progress:'10000.000000'}})
})

it('normalizes prior level bonuses and skips a repeated completion with its reward', () => {
  const { append } = history()
  const genesis = profile({experience:'7500.000000'})
  const game = append(genesis)
  const completion = (claim:string) => adopt(genesis, game, {
    level:2, experience:'100.000000', coins:'510.000000', available_skill_points:2,
    completion_claims:[...game.state.completion_claims, claim].sort(),
  })
  const a = completion('project:a'), b = completion('project:a'), c = completion('project:c')
  const first = append(a)
  append(b)
  append(c)
  const decision = join(a, b)
  expect(append(decision).state).toEqual(first.state)
  expect(append(join(decision, c)).state).toMatchObject({
    level:2, coins:'520.000000', experience:'700.000000', available_skill_points:2,
    completion_claims:[...game.state.completion_claims, 'project:a', 'project:c'].sort(),
  })
})

it('rejects double sale, overspent skill points, unrelated roots or incompatible snapshots without changing the prior view', () => {
  const { append, graph } = history()
  const genesis = profile({available_skill_points:1})
  const game = append(genesis)
  const bought = append(inventoryTrade(game, crypto.randomUUID(), 0, 'buy'))
  const other = independentProfile()
  append(other)
  expect(() => append(join(genesis, other))).toThrow()
  for (const [a, b] of [
    [inventoryTrade(bought, crypto.randomUUID(), 0, 'sell'), inventoryTrade(bought, crypto.randomUUID(), 0, 'sell')],
    [spendSkill(game, crypto.randomUUID(), 'endurance'), spendSkill(game, crypto.randomUUID(), 'profitability')],
    [adopt(genesis, game, {coin_coefficient:'2.000000'}), adopt(genesis, game, {coin_coefficient:'3.000000'})],
  ] as const) {
    append(a)
    append(b)
    const prior = graph.view()
    expect(() => append(join(a, b))).toThrow()
    expect(graph.view()).toEqual(prior)
  }
})

it.each([20, 21] as const)('restricts v%i to authenticated native account merges with two or more known parents', version => {
  const { append } = history()
  const genesis = profile()
  const game = append(genesis)
  const a = inventoryTrade(game, crypto.randomUUID(), 0, 'buy')
  const b = inventoryTrade(game, crypto.randomUUID(), 1, 'buy')
  const event = join(a, b, version)
  expect(unframeGameEvent(frameGameEvent(event), 'account')).toEqual(event)
  const { header } = event
  for (const invalid of [
    {...event, version:1}, {...a, version},
    {...event, action:{kind:'resolution', selected_event_id:a.header.event_id}},
    {...event, header:{...header, rule:'python-game-v1' as const}},
    {...event, header:{...header, parents:[a.header.event_id]}},
    {...event, action:{kind:'merge', selected_event_id:genesis.header.event_id}},
    {...event, action:{...event.action, base:game.state}},
  ]) expect(() => frameGameEvent(invalid as AccountGameEvent)).toThrow()
  const prior = append(a)
  expect(() => append(event)).toThrow()
  expect(() => applyOnlineGame(prior, event, {...header, canonical_user_id:header.account_id,
    deleted_at:null, operation:'upsert', server_sequence:3}, header.account_id)).toThrow()
  append(b)
  expect(append(event).state.coins).toBe('163.000000')
})

it('replays only operations from an unrelated history in v21, never adding its initial balance', () => {
  const { graph, append } = history()
  const selected = profile({coins:'29.000000'})
  append(selected)
  const other = independentProfile({coins:'5000.000000', health:'25.000000', experience:'7000.000000'})
  const otherState = append(other)
  const spent = inventoryTrade(otherState, crypto.randomUUID(), 1, 'buy')
  append(spent)
  expect(() => append(join(selected, spent))).toThrow()
  const combined = join(selected, spent, 21)
  const { state } = append(combined)
  expect(state).toMatchObject({coins:'-29.000000', health:'100.000000', experience:'500.000000'})
  expect(state.inventory).toContainEqual({category:'Зелья', item_id:'Малое зелье здоровья', count:1})
  expect(history([selected, other, spent, combined]).graph.view()).toEqual(graph.view())
})

it('treats a multi-parent legacy adoption as another baseline in v21', () => {
  const { append } = history()
  const genesis = profile()
  const game = append(genesis)
  const a = inventoryTrade(game, crypto.randomUUID(), 0, 'buy')
  const b = inventoryTrade(game, crypto.randomUUID(), 1, 'buy')
  append(a)
  append(b)
  const snapshot = adopt(genesis, game, {coins:'5000.000000'})
  snapshot.header = {...child(a, b), rule:'legacy-game-v1'}
  const spent = inventoryTrade(append(snapshot), crypto.randomUUID(), 1, 'buy')
  append(spent)
  const selected = adopt(genesis, game, {coins:'50.000000'})
  append(selected)
  expect(append(join(selected, spent, 21)).state.coins).toBe('-8.000000')
})

it('does not apply an adoption that drops an existing claim or overlaps a claim on another branch', () => {
  const genesis = profile()
  const game = history([genesis]).graph.view()!.value
  const selected = adopt(genesis, game, {completion_claims:[...game.state.completion_claims, 'project:a']})
  for (const claims of [[], [...game.state.completion_claims, 'project:a', 'project:b']]) {
    const other = adopt(genesis, game, {completion_claims:claims, coins:'500.000000'})
    const combined = join(selected, other, 21)
    const state = history([genesis, selected, other, combined]).graph.view()!.value.state
    expect(state.coins).toBe(game.state.coins)
    expect(state.completion_claims).toEqual([...game.state.completion_claims, 'project:a'])
  }
})

it('archives a conflicting skill spend in v21 but continues with a subsequent purchase', () => {
  const { graph, append } = history()
  const genesis = profile({available_skill_points:1})
  const game = append(genesis)
  const a = spendSkill(game, crypto.randomUUID(), 'endurance')
  const b = spendSkill(game, crypto.randomUUID(), 'productivity')
  append(a)
  const purchased = inventoryTrade(append(b), crypto.randomUUID(), 0, 'buy')
  append(purchased)
  expect(() => append(join(a, purchased))).toThrow()
  const combined = join(a, purchased, 21)
  expect(append(combined).state).toMatchObject({coins:'221.000000', available_skill_points:0,
    skills:{endurance:1, productivity:0}})
  expect(history([genesis, a, b, purchased, combined]).graph.view()).toEqual(graph.view())
})

it.each([20, 21] as const)('does not reapply a v21 archive when a later v%i merge has enough skill points', version => {
  const { graph, append } = history()
  const genesis = profile({available_skill_points:1})
  const game = append(genesis)
  const a = spendSkill(game, crypto.randomUUID(), 'endurance')
  const b = spendSkill(game, crypto.randomUUID(), 'productivity')
  append(a)
  const active = append(b)
  const decision = join(a, b, 21)
  append(decision)
  const late = adopt(genesis, game, {available_skill_points:3})
  append(late)
  const outer = join(late, decision, version)
  expect(append(outer).state).toMatchObject({available_skill_points:2, skills:{endurance:1, productivity:0}})
  expect(history([genesis, a, b, late, decision, outer]).graph.view()).toEqual(graph.view())
  // The same id on the selected path is authoritative, even if archived elsewhere.
  expect(append(join(b, decision, 21)).state).toEqual(active.state)
})

it('discards all effects of a conflicting snapshot, including its earlier patches and claims', () => {
  const { append } = history()
  const genesis = profile({available_skill_points:1})
  const game = append(genesis)
  const a = spendSkill(game, crypto.randomUUID(), 'endurance')
  const b = adopt(genesis, game, {available_skill_points:0, skills:{...game.state.skills, productivity:1},
    coin_coefficient:'3.000000', coins:'1000.000000', completion_claims:['bonus', ...game.state.completion_claims],
    inventory:[{category:'Зелья', item_id:'Малое зелье здоровья', count:1}]})
  const selected = append(a)
  append(b)
  expect(append(join(a, b, 21)).state).toEqual(selected.state)
})

it('archives a second sale, keeping later purchases from that device', () => {
  const { append } = history()
  const game = append(profile({inventory:[{category:'Зелья', item_id:'Микро зелье здоровья', count:1}]}))
  const a = inventoryTrade(game, crypto.randomUUID(), 0, 'sell')
  const b = inventoryTrade(game, crypto.randomUUID(), 0, 'sell')
  append(a)
  const later = inventoryTrade(append(b), crypto.randomUUID(), 0, 'buy')
  append(later)
  expect(append(join(a, later, 21)).state).toMatchObject({coins:'242.800000', inventory:game.state.inventory})
})

it('does not pay a second withdrawal even when both branches produce the same empty bank', () => {
  const { append } = history()
  const game = append(profile())
  const deposit = accountAction(game, crypto.randomUUID(), {
    kind:'bank', operation:'deposit', tenths:1000, days:1, flag:false,
  })
  const saved = append(deposit)
  const withdraw = () => accountAction(saved, crypto.randomUUID(), {
    kind:'bank', operation:'withdraw', tenths:0, days:0, flag:true,
  })
  const a = withdraw(), b = withdraw()
  const selected = append(a)
  append(b)
  expect(append(join(a, b, 21)).state).toEqual(selected.state)
})

it('combines concurrent credit and deposit operations in either order only in v21', () => {
  const { append } = history()
  const genesis = profile({level:3})
  const game = append(genesis)
  const credit = () => accountAction(game, crypto.randomUUID(), {
    kind:'bank', operation:'credit', tenths:2000, days:1, flag:false,
  })
  const loan = credit()
  const deposit = accountAction(game, crypto.randomUUID(), {
    kind:'bank', operation:'deposit', tenths:1000, days:1, flag:false,
  })
  const borrowed = append(loan)
  const saved = append(deposit)
  expect(() => append(join(loan, deposit))).toThrow()
  const decision = join(loan, deposit, 21)
  const merged = append(decision)
  expect(merged.state).toMatchObject({coins:'350.000000', bank:{
    credit:borrowed.state.bank!.credit, deposit:saved.state.bank!.deposit, history:[],
  }})
  expect(append(join(deposit, loan, 21)).state).toEqual(merged.state)
  expect(history([genesis, loan, deposit, decision]).graph.view()!.value).toEqual(merged)
  const duplicate = credit()
  append(duplicate)
  expect(append(join(loan, duplicate, 21)).state).toEqual(borrowed.state)
  // Only a bank command can merge individual products, never a replacement snapshot.
  const snapshot = adopt(genesis, saved, {})
  snapshot.version = 9
  append(snapshot)
  expect(append(join(loan, snapshot, 21)).state).toEqual(borrowed.state)
})

it('removes the empty bank after an independent repayment and withdrawal', () => {
  const { append } = history()
  const terms = {opened:'2026-01-01T00:00:00Z', principal:1000, days:1}
  const genesis = profile({level:3, bank:{credit:{...terms, paid:0}, deposit:{...terms, withdraw:false}, history:[]}})
  genesis.version = 9
  const game = append(genesis)
  const repay = accountAction(game, crypto.randomUUID(), {kind:'bank', operation:'repay', tenths:0, days:0, flag:false})
  const withdraw = accountAction(game, crypto.randomUUID(), {kind:'bank', operation:'withdraw', tenths:0, days:0, flag:true})
  append(repay)
  append(withdraw)
  const merged = append(join(repay, withdraw, 21))
  expect(merged.state.coins).toBe('248.000000')
  expect(merged.state).not.toHaveProperty('bank')
  expect(append(join(withdraw, repay, 21)).state).toEqual(merged.state)
})

it('keeps the settled deposit history together while accepting an independent loan', () => {
  const { append } = history()
  const genesis = profile({level:3, bank:{credit:null, history:[], deposit:{
    opened:'2001-01-01T00:00:00Z', principal:1000, days:1, withdraw:false,
  }}})
  genesis.version = 9
  const game = append(genesis)
  const process = accountAction(game, crypto.randomUUID(), {kind:'bank', operation:'process', tenths:0, days:0, flag:false})
  const credit = accountAction(game, crypto.randomUUID(), {kind:'bank', operation:'credit', tenths:500, days:1, flag:false})
  const settled = append(process)
  const loan = append(credit)
  const merged = append(join(credit, process, 21))
  expect(merged.state).toMatchObject({coins:'401.000000', bank:{
    credit:loan.state.bank!.credit, deposit:null, history:settled.state.bank!.history,
  }})
  const withdraw = accountAction(game, crypto.randomUUID(), {kind:'bank', operation:'withdraw', tenths:0, days:0, flag:true})
  const replacement = accountAction(append(withdraw), crypto.randomUUID(),
    {kind:'bank', operation:'deposit', tenths:500, days:1, flag:false})
  append(replacement)
  expect(append(join(process, replacement, 21)).state).toEqual(settled.state)
})

it.each([false, true])('keeps only compatible deposits and honors a subsequent purchase with legacy savings closed=%s', closed => {
  const { graph, append } = history()
  const selected = profile({coins:'10.000000', legacy:{
    buffs:[], coefficients:['1.000000','1.000000','0.000000'], completed:{}, receipts:{},
    savings:{score:600, credit:[], deposits:[],
      open:['2026-09-04',5000000,30,548,794992,82651,'2026-09-07',[['2026-09-07',82651]]],
      ...(closed ? {closed:'2026-10-04T00:00:00Z'} : {})},
  }})
  selected.version = closed ? 19 : 18
  const local = append(selected)
  const other = independentProfile()
  const deposit = accountAction(append(other), crypto.randomUUID(), {
    kind:'bank', operation:'deposit', tenths:1000, days:1, flag:false,
  })
  const saved = append(deposit)
  const buy = inventoryTrade(saved, crypto.randomUUID(), 0, 'buy')
  append(buy)
  const combined = join(selected, buy, 21)
  const merged = append(combined)
  expect(merged.state.legacy).toEqual(local.state.legacy)
  expect(merged.state.bank).toEqual(closed ? saved.state.bank : undefined)
  expect(merged.state.coins).toBe(closed ? '-119.000000' : '-19.000000')
  expect(merged.state.inventory).toContainEqual({category:'Зелья', item_id:'Микро зелье здоровья', count:1})
  expect(history([selected, other, deposit, buy, combined]).graph.view()).toEqual(graph.view())
  expect(() => inventoryTrade(merged, crypto.randomUUID(), 0, 'buy')).toThrow('trade_unavailable')
  const sold = append(inventoryTrade(merged, crypto.randomUUID(), 0, 'sell'))
  expect(sold.state.coins).toBe(closed ? '-97.200000' : '2.800000')
})

it('archives a quest that was already completed on the selected profile', () => {
  const { append } = history()
  const selected = profile({legacy:{
    buffs:[], coefficients:['1.000000','1.000000','0.000000'], receipts:{}, savings:null,
    completed:{reach_level_2:['2026-09-01T10:00:00Z','2026-09-02T10:00:00Z']},
  }})
  selected.version = 18
  const local = append(selected)
  const start = accountAction(append(independentProfile()), crypto.randomUUID(),
    {kind:'quest', id:'reach_level_2', start:true})
  append(start)
  expect(append(join(selected, start, 21)).state).toEqual(local.state)
})

it('does not consume ink if the selected account lacks the required session spark', () => {
  const { append } = history()
  const inventory = [{category:'Предметы', item_id:'Чернильница потока', count:1}]
  const selected = profile({inventory})
  const local = append(selected)
  const other = independentProfile({inventory, sessions:{active:null, history:[], streak:0, spark:true}})
  other.version = 11
  const ink = shopCatalog.findIndex(item => item[1] === 'Чернильница потока')
  const use = inventoryTrade(append(other), crypto.randomUUID(), ink, 'use')
  expect(append(use).state.equipment?.ink).toBe(1)
  expect(append(join(selected, use, 21)).state).toEqual(local.state)
})

it('prevents a second streak loss against an already changed calendar in v21', async () => {
  const { append } = history()
  const genesis = profile()
  const game = append(genesis)
  const a = (await missedWritingDay(game, crypto.randomUUID(), '2026-10-04'))!
  const calendar = adopt(genesis, game, {global_streak:{...game.state.global_streak, maximum:2,
    history:[...game.state.global_streak.history, {day:'2026-10-02', frozen:false}]}})
  const b = (await missedWritingDay(append(calendar), crypto.randomUUID(), '2026-10-04'))!
  const selected = append(a)
  append(b)
  expect(append(join(a, b, 21)).state).toEqual(selected.state)
})

it('does not turn corrupt input or resource exhaustion into an archived v21 action', () => {
  const { graph, append } = history()
  const genesis = profile({inventory:[]})
  const game = append(genesis)
  const full = adopt(genesis, game, {inventory:Array.from({length:512}, (_, index) =>
    ({ category:'x', item_id:String(index).padStart(3, '0'), count:1 }))})
  append(full)
  const b = inventoryTrade(game, crypto.randomUUID(), 0, 'buy')
  const combined = join(full, b, 21)
  expect(() => append({...b, header:{...b.header, revision:100}})).toThrow()
  expect(() => append(combined)).toThrow()
  append(b)
  const prior = graph.view()
  expect(() => append(combined)).toThrow('game_resource_limit')
  expect(graph.view()).toEqual(prior)
})
