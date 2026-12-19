import { priorDayProgress, streakGrowth } from './streakGrowth'
import { coveredByPlan } from './cumulativePlan'
import { canonical } from '@/cloud/projectMetadataCodec'
import { completionReward, gameActionId, transitionGame, writingCoefficients, writingReward } from '@/cloud/gameProjectTransition'
import { frameGameEvent, type AccountGameEvent, type AccountGameBase, type ProjectGameEvent } from '@/cloud/gameCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { prepareProgressAppend } from '@/cloud/progressAuthor'
import { transitionProgress } from '@/cloud/progressTransition'
import { encryptObjectBytes, type AccountMasterKey } from '@/crypto'
import { encryptAccountObject } from '@/crypto/accountObjectCrypto'
import type { AccountPushItem, V3MetadataPushItem } from '@/api/encryptedSyncV3'
import type { BrowserCloudProjectRead } from './cloudRead'

type RewardSource = Extract<ProjectGameEvent['action'], { kind: 'writing' | 'completion' }>

async function rewardPair(read: BrowserCloudProjectRead, account: NonNullable<BrowserCloudProjectRead['game']>,
  h: ProgressEvent['header'], id: string, action: RewardSource) {
  const { account_id, device_id, project_id, stage_id, bootstrap_id, metadata_event_id, stage_event_ids, updated_at } = h
  const prior = read.games?.find(row => row.event.header.stage_id === stage_id)
  if (account.resolutionPending || prior?.resolutionPending) throw new Error('unsupported_game_history')
  const actions: ProjectGameEvent[] = []
  function header(id: string, parent?: ProjectGameEvent): ProjectGameEvent['header'] {
    return { account_id, device_id, project_id, stage_id, bootstrap_id, metadata_event_id, stage_event_ids, updated_at,
      scope: 'project', rule: parent ? 'native-game-v1' : 'legacy-game-v1', event_id: id,
      entity_id: 'game:' + h.entity_id + ':' + id,
      revision: (parent?.header.revision ?? 0) + 1, parents: parent ? [parent.header.event_id] : [] }
  }
  const settings = stage_id === null ? read.metadata : read.structure?.stages.find(row => row.header.entity_id === stage_id)?.stage
  if (!prior) {
    actions.push({ version: 1, header: header(crypto.randomUUID()), action: { kind: 'genesis', completion_claimed: false,
      base: { history: [], enabled: !!settings?.streak_enabled, maximum: 0, freezes: 0, last_reward_day: null, lost_day: null, lost_length: 0 } } })
  }
  const reward = action.reward
  const source: ProjectGameEvent = { version: 1, header: header(id, prior?.event ?? actions[0]), action }
  const owner = transitionGame(source, prior?.state ?? transitionGame(actions[0]!))
  actions.push(source)
  const event_id = await gameActionId(account_id, 'reward', id)
  const credit: AccountGameEvent = { version: 1, header: { ...account.head, event_id, updated_at, device_id,
    entity_id: 'game:' + event_id, rule: 'native-game-v1', revision: account.head.revision + 1, parents: [account.head.event_id] },
    action: { kind: 'reward', reward_id: 'reward:' + id, project_id, project_action_id: id, reward } }
  return { source, owner, actions, credit, settings }
}

export async function planCompletion(read: BrowserCloudProjectRead, deviceId: string, edit: V3MetadataPushItem['event']) {
  const account = read.game
  const stage_id = edit.entity_type === 'stage' ? edit.entity_id : null
  const chain = read.progress?.find(value => value.stage_id === stage_id)
  const tip = read.progressHeads?.find(value => value.header.stage_id === stage_id)
  if (!account || !chain || !tip || !read.planHead || chain.migration || chain.event_id !== tip.header.event_id) return
  const key = canonical([read.projectId, stage_id])
  const claim = stage_id === null ? 'project:' + read.projectId : 'stage:' + read.projectId + ':' + stage_id
  if (account.state.completion_claims.includes(claim)
    || read.games?.some(row => row.event.header.stage_id === stage_id && row.state.completion_claimed)) return
  const total_symbols = chain.entries.at(-1)?.new_total ?? chain.base_total
  const completion_id = 'completion:' + key
  const id = await gameActionId(account.head.account_id, 'completion', [read.projectId, stage_id, completion_id])
  const header = { ...tip.header, device_id: deviceId, updated_at: edit.updated_at,
    metadata_event_id: stage_id === null ? edit.event_id : read.planHead.header.event_id,
    stage_event_ids: stage_id === null ? [] : [edit.event_id] }
  const { actions, credit, source } = await rewardPair(read, account, header, id, {
    kind: 'completion', completion_id, total_symbols, progress_entity_id: tip.header.entity_id,
    progress_event_id: chain.event_id, reward: completionReward(total_symbols, stage_id),
  })
  const state = transitionGame(credit, account.state, source)
  return { actions, credit, state, parent: account.head.event_id, progressParent: chain.event_id }
}

export async function planWriting(read: BrowserCloudProjectRead, progress: ProgressEvent, trackGlobalStreak = true) {
  const account = read.game
  const fact = progress.entries[0]
  if (!account || !fact || Number(fact.delta) <= 0 || !['genesis','append'].includes(progress.header.operation)) return
  const facts = [progress]
  // A starting balance is never a writing action. Use a separate append
  // even when recording the very first words in an empty project.
  if (progress.header.operation === 'genesis') {
    const parent: ProgressEvent = { ...progress, entries: [], migration: { entry_count: 0, final_total: '0.000000' } }
    const h = parent.header
    facts[0] = parent
    progress = prepareProgressAppend({ parent, chain: transitionProgress(parent), deviceId: h.device_id,
      metadataEventId: h.metadata_event_id, stageEventIds: h.stage_event_ids, now: h.updated_at, eventId: crypto.randomUUID() },
    { entryId: fact.entry_id, unit: fact.unit, totalSymbols: fact.new_total, writingDay: fact.writing_day })
    facts.push(progress)
  }
  const { account_id, project_id, stage_id } = progress.header
  const id = await gameActionId(account_id, 'writing', [project_id, stage_id, progress.header.event_id, fact.entry_id])
  const { inspiration, writing_bonus } = account.state
  const action = { kind: 'writing' as const, progress_entity_id: progress.header.entity_id, progress_event_id: progress.header.event_id,
    fact, inspiration, writing_bonus, ...writingCoefficients(account.state) }
  const reward = writingReward(action)
  const { source, owner, actions, credit, settings } = await rewardPair(read, account, progress.header, id, { ...action, reward })
  const credits = [credit]
  let state = transitionGame(credit, account.state, source) as AccountGameBase
  const entries = read.progress?.find(chain => chain.stage_id === stage_id)?.entries ?? []
  const previous = priorDayProgress(entries, fact.writing_day)
  const writes = read.games?.find(row => row.event.header.stage_id === stage_id)?.writes ?? []
  // A full daily increment may still fall short of the cumulative target.
  // Apply this check on authoring only to keep existing v1 rewards readable.
  const growth = trackGlobalStreak && settings && 'streak' in owner
    && coveredByPlan([...writes, { settings, fact, previous }], fact.writing_day)
    && streakGrowth(settings, fact, previous, owner.streak, state)
  if (growth) {
    const refs = [id]
    const streakId = await gameActionId(account_id, 'global_streak', [fact.writing_day, refs])
    const streak: AccountGameEvent = { version: 1, header: { ...credit.header, event_id: streakId,
      entity_id: 'game:' + streakId, revision: credit.header.revision + 1, parents: [credit.header.event_id] },
      action: { kind: 'global_streak', writing_day: fact.writing_day, project_action_ids: refs, ...growth } }
    state = transitionGame(streak, state, source) as AccountGameBase
    credits.push(streak)
  }
  return { facts, actions, credits, state, parent: account.head.event_id }
}

export async function sealAction(amk: AccountMasterKey, event: ProjectGameEvent): Promise<V3MetadataPushItem> {
  const { account_id, project_id, entity_id, event_id, updated_at, revision } = event.header
  const frame = frameGameEvent(event)
  try {
    const object = await encryptObjectBytes(amk, { userId: account_id, projectId: project_id, entityType: 'project_game', entityId: entity_id }, frame)
    return { object, event: { project_id, entity_id, event_id, updated_at, revision, entity_type: 'project_game', operation: 'event', deleted_at: null } }
  } finally { frame.fill(0) }
}

export async function sealCredit(amk: AccountMasterKey, event: AccountGameEvent): Promise<AccountPushItem> {
  const { account_id, entity_id, event_id, updated_at, revision } = event.header
  const frame = frameGameEvent(event)
  try {
    const object = await encryptAccountObject(amk, { userId: account_id, scope: 'account', entityType: 'account_game', entityId: entity_id }, frame)
    return { object, event: { canonical_user_id: account_id, scope: 'account', entity_id, event_id, updated_at, revision, entity_type: 'account_game', operation: 'upsert', deleted_at: null } }
  } finally { frame.fill(0) }
}
