// @vitest-environment node
import { expect, it } from 'vitest'
import games from '@/cloud/__fixtures__/gameCodecV1.json'
import facts from '@/cloud/__fixtures__/progressCodecV1.json'
import projects from '@/cloud/__fixtures__/projectMetadataV2.json'
import { gameActionId } from '@/cloud/gameProjectTransition'
import { streakReward } from '@/cloud/gameProjectTransition'
import type { ProjectGameEvent, AccountGameEvent } from '@/cloud/gameCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import type { ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { OnlineProgress } from './onlineProgress'

it('waits for a verified Desktop select across progress histories, then appends to the selected total', async () => {
  const first = structuredClone(facts.examples[0]!.event) as ProgressEvent
  const h = first.header
  const metadata = structuredClone(projects[0]!.event) as ProjectMetadataEvent
  Object.assign(metadata.header, {account_id:h.account_id, project_id:h.project_id, bootstrap_id:h.bootstrap_id, event_id:h.metadata_event_id})
  metadata.metadata!.unit = 'symbols'
  function branch(delta: number): ProgressEvent {
    return {...first, base_total:null, migration:null, selected_event_id:h.event_id,
      header:{...h, event_id:crypto.randomUUID(), revision:2, generation:2, parents:[h.event_id], operation:'append'},
      entries:[{...first.entries[0]!, entry_id:crypto.randomUUID(), new_total:(120 + delta).toFixed(6), delta:delta.toFixed(6)}]}
  }
  const winner = branch(30)
  const sibling = branch(10)
  const select: ProgressEvent = {...winner, entries:[], selected_event_id:winner.header.event_id,
    header:{...h, operation:'select', generation:3, revision:3, event_id:crypto.randomUUID(),
      parents:[winner.header.event_id, sibling.header.event_id].sort()}}
  const next = branch(10)
  Object.assign(next.header, {parents:[select.header.event_id], revision:4, generation:4})
  next.selected_event_id = select.header.event_id
  next.entries[0]!.new_total = '160.000000'
  const view = new OnlineProgress()
  const prepare = (value: ProgressEvent, seq: number) => view.prepare(value, {
    ...value.header, operation:'event', deleted_at:null, server_sequence:seq + 1, entity_type:'progress',
  }, metadata)
  const events = [first, winner, sibling, select, next].map(prepare)
  await events[0]!()
  await events[1]!()
  expect(() => prepare(select, 2)()).toThrow()
  await events[2]!()
  expect(() => view.view(h.project_id)).toThrow()
  expect(() => prepare({...select, header:{...select.header, generation:4, revision:4}}, 3)()).toThrow()
  expect(() => prepare({...select, selected_event_id:h.event_id}, 3)()).toThrow()
  await events[3]!()
  expect(view.view(h.project_id).progressHeads).toEqual([select])
  await events[4]!()
  const result = view.view(h.project_id)
  expect(result.progressHeads).toEqual([next])
  expect(result.progress[0]!.entries.map(entry => entry.new_total)).toEqual(['120.000000','150.000000','160.000000'])
  const forged = branch(20)
  forged.entries[0]!.new_total = '999.000000'
  const invalid = new OnlineProgress()
  const bad = [first,winner,forged].map((value, i) => invalid.prepare(value,
    {...value.header, operation:'event', deleted_at:null, server_sequence:i + 1, entity_type:'progress'}, metadata))
  await bad[0]!()
  await bad[1]!()
  expect(() => bad[2]!()).toThrow('progress_base_inconsistent')
})

it('projects only the selected stage or project history and rejects a missing second parent', async () => {
  const view = new OnlineProgress()
  const first = structuredClone(games.examples[0]!.event) as ProjectGameEvent
  const h = first.header
  if (first.action.kind !== 'genesis') throw Error('fixture')
  const metadata = structuredClone(projects[0]!.event) as ProjectMetadataEvent
  Object.assign(metadata.header, {account_id:h.account_id, project_id:h.project_id, bootstrap_id:h.bootstrap_id, event_id:h.metadata_event_id})
  const append = (value: ProjectGameEvent, sequence: number) => view.append(value, {
    ...value.header, operation:'event', deleted_at:null, server_sequence:sequence, entity_type:'project_game',
  }, metadata)
  const sibling = (claimed: boolean, at: string): ProjectGameEvent => {
    if (first.action.kind !== 'genesis') throw Error('fixture')
    const id = crypto.randomUUID()
    return {version:1, header:{...h, event_id:id, entity_id:'game:project:'+id, parents:[h.event_id], revision:2, updated_at:at},
      action:{kind:'adopt_local', base:first.action.base, completion_claimed:claimed}}
  }
  const fresh = sibling(true, '2026-03-01T10:00:00.000000Z')
  const stale = sibling(false, '2026-02-01T10:00:00.000000Z')
  const id = crypto.randomUUID()
  const decision: ProjectGameEvent = {version:1, header:{...h, event_id:id, entity_id:'game:project:'+id, rule:'native-game-v1',
    parents:[fresh.header.event_id, stale.header.event_id].sort(), revision:3},
    action:{kind:'resolution', selected_event_id:fresh.header.event_id}}
  await append(first, 1)
  await append(fresh, 2)
  await expect(append(decision, 3)).rejects.toThrow()
  await append(stale, 3)
  expect(view.view(h.project_id).games).toMatchObject([{resolutionPending:true, history:[fresh], state:{completion_claimed:true}}])
  await append(decision, 4)
  const selected = view.view(h.project_id).games[0]!
  expect(selected.resolutionPending).toBeUndefined()
  expect(selected.history).toEqual([fresh, decision])
  expect(selected.state.completion_claimed).toBe(true)
  expect(view.actions.has(stale.header.event_id)).toBe(true)
})

it('requires a verified progress append for each writing action and rejects repeated rewards', async () => {
  const view = new OnlineProgress()
  const game = structuredClone(games.examples[0]!.event) as ProjectGameEvent
  const writing = structuredClone(games.examples[2]!.event) as ProjectGameEvent
  if (writing.action.kind !== 'writing') throw Error('fixture')
  const h = game.header
  const metadata = structuredClone(projects[0]!.event) as ProjectMetadataEvent
  Object.assign(metadata.header, {account_id:h.account_id, project_id:h.project_id, bootstrap_id:h.bootstrap_id, event_id:h.metadata_event_id})
  Object.assign(metadata.metadata!, {unit:'symbols', personal_goal:100, deadline:null,
    status:'активен', infinite:false, streak_enabled:true})
  const first = structuredClone(facts.examples[0]!.event) as ProgressEvent
  Object.assign(first.header, {account_id:h.account_id, project_id:h.project_id, bootstrap_id:h.bootstrap_id, metadata_event_id:h.metadata_event_id})
  const next = structuredClone(first)
  Object.assign(next.header, {operation:'append', event_id:crypto.randomUUID(), parents:[first.header.event_id], revision:2, generation:2})
  const fact = {...writing.action.fact, new_total:'220.000000'}
  Object.assign(next, {migration:null, base_total:null, selected_event_id:first.header.event_id, entries:[fact]})
  Object.assign(writing.action, {progress_event_id:next.header.event_id, fact})
  const id = await gameActionId(h.account_id,'writing',[h.project_id,null,next.header.event_id,fact.entry_id])
  Object.assign(writing.header,{parents:[h.event_id], event_id:id, entity_id:'game:project:'+id})
  const append = (value: ProgressEvent | ProjectGameEvent) => view.append(value, {
    ...value.header, operation:'event', deleted_at:null, server_sequence:1, entity_type:'action' in value ? 'project_game' : 'progress',
  }, metadata)
  await append(game)
  await append(first)
  await expect(append(writing)).rejects.toThrow()
  await append(next)
  await append(writing)
  const account = games.examples.find(row => row.name === 'account-genesis')!.event as AccountGameEvent
  if (account.action.kind !== 'genesis') throw Error('fixture')
  const base = account.action.base
  const after = structuredClone(base.global_streak)
  after.history.push({day: fact.writing_day, frozen: false})
  after.maximum = 2
  after.last_reward_day = fact.writing_day
  const growth = { kind: 'global_streak' as const, before:base.global_streak, after, writing_day:fact.writing_day,
    project_action_ids:[id], reward:streakReward(base,2) }
  metadata.metadata!.personal_goal = 10000
  view.verifyGrowth(writing, base, 2, growth)
  expect(() => view.verifyGrowth(writing, base, 1, growth)).toThrow()
  expect(() => view.verifyGrowth(writing, base, 2, { ...growth, after:{ ...after, maximum: 99 } })).toThrow()
  expect(() => view.verifyGrowth(writing, base, 2, { ...growth, reward:{ ...growth.reward, coins:'999.000000' } })).toThrow()
  const owner = view.view(h.project_id).games[0]!
  expect(owner.displayStreak?.history).toEqual([...owner.state.streak.history, { day: fact.writing_day, frozen: false }])
  expect(owner.state.streak.history).toHaveLength(1)
  expect(owner.history).toHaveLength(2)
  await expect(append(writing)).rejects.toThrow()
})
