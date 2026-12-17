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
