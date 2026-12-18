// @vitest-environment node
import { expect, it } from 'vitest'
import fixtures from '@/cloud/__fixtures__/gameCodecV1.json'
import { frameGameEvent, unframeGameEvent, type AccountGameBase, type AccountGameEvent, type ProjectGameEvent } from '@/cloud/gameCodec'
import { gameActionId, writingCoefficients } from '@/cloud/gameProjectTransition'
import { appendOnlineGame, applyOnlineGame, inventoryTrade, shopCatalog, spendSkill, type OnlineGame } from './onlineGame'
import { OnlineGameHistory } from './onlineGameHistory'

function profile(patch: Partial<AccountGameBase> = {}): AccountGameEvent {
  const event = structuredClone(fixtures.examples.find(e => e.name === 'account-genesis')!.event) as AccountGameEvent
  if (event.action.kind !== 'genesis') throw Error('fixture')
  Object.assign(event.action.base, patch)
  return event
}

function child(parent: AccountGameEvent, other?: AccountGameEvent): AccountGameEvent['header'] {
  const id = crypto.randomUUID()
  const parents = [parent.header.event_id]
  if (other) parents.push(other.header.event_id)
  return { ...parent.header, rule:'native-game-v1', device_id:crypto.randomUUID(), event_id:id, entity_id:'game:' + id,
    revision:1 + Math.max(parent.header.revision, other?.header.revision ?? 0), parents:parents.sort() }
}

function join(selected: AccountGameEvent, other: AccountGameEvent, version: 1 | 20 = 20): AccountGameEvent {
  return { version, header:child(selected, other), action:{
    kind:version === 20 ? 'merge' : 'resolution', selected_event_id:selected.header.event_id,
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
  const other = profile()
  other.header.event_id = crypto.randomUUID()
  other.header.entity_id = 'game:' + other.header.event_id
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

it('restricts v20 to authenticated native account merges with two or more known parents', () => {
  const { append } = history()
  const genesis = profile()
  const game = append(genesis)
  const a = inventoryTrade(game, crypto.randomUUID(), 0, 'buy')
  const b = inventoryTrade(game, crypto.randomUUID(), 1, 'buy')
  const event = join(a, b)
  expect(unframeGameEvent(frameGameEvent(event), 'account')).toEqual(event)
  const { header } = event
  for (const invalid of [
    {...event, version:1}, {...a, version:20},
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
