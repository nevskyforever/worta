import { priorDayProgress, streakGrowth } from './streakGrowth'
import { gameActionId, transitionGame, writingReward } from '@/cloud/gameProjectTransition'
import { frameGameEvent, type AccountGameEvent, type AccountGameBase, type ProjectGameEvent } from '@/cloud/gameCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { prepareProgressAppend } from '@/cloud/progressAuthor'
import { transitionProgress } from '@/cloud/progressTransition'
import { encryptObjectBytes, type AccountMasterKey } from '@/crypto'
import { encryptAccountObject } from '@/crypto/accountObjectCrypto'
import type { AccountPushItem, V3MetadataPushItem } from '@/api/encryptedSyncV3'
import type { BrowserCloudProjectRead } from './cloudRead'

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
  const { account_id, device_id, project_id, stage_id, bootstrap_id, metadata_event_id, stage_event_ids, updated_at } = progress.header
  const prior = read.games?.find(row => row.event.header.stage_id === stage_id)
  const actions: ProjectGameEvent[] = []
  function header(id: string, parent?: ProjectGameEvent): ProjectGameEvent['header'] {
    return { account_id, device_id, project_id, stage_id, bootstrap_id, metadata_event_id, stage_event_ids, updated_at,
      scope: 'project', rule: parent ? 'native-game-v1' : 'legacy-game-v1', event_id: id,
      entity_id: 'game:' + progress.header.entity_id + ':' + id,
      revision: (parent?.header.revision ?? 0) + 1, parents: parent ? [parent.header.event_id] : [] }
  }
  const settings = stage_id === null ? read.metadata : read.structure?.stages.find(row => row.header.entity_id === stage_id)?.stage
  if (!prior) {
    actions.push({ version: 1, header: header(crypto.randomUUID()), action: { kind: 'genesis', completion_claimed: false,
      base: { history: [], enabled: !!settings?.streak_enabled, maximum: 0, freezes: 0, last_reward_day: null, lost_day: null, lost_length: 0 } } })
  }
  const id = await gameActionId(account_id, 'writing', [project_id, stage_id, progress.header.event_id, fact.entry_id])
  const { inspiration, writing_bonus, coin_coefficient, experience_coefficient } = account.state
  const action = { kind: 'writing' as const, progress_entity_id: progress.header.entity_id, progress_event_id: progress.header.event_id,
    fact, inspiration, writing_bonus, coin_coefficient, experience_coefficient }
  const reward = writingReward(action)
  const source: ProjectGameEvent = { version: 1, header: header(id, prior?.event ?? actions[0]), action: { ...action, reward } }
  const owner = transitionGame(source, prior?.state ?? transitionGame(actions[0]!))
  actions.push(source)
  const event_id = await gameActionId(account_id, 'reward', id)
  const credit: AccountGameEvent = { version: 1, header: { ...account.head, event_id, updated_at, device_id,
    entity_id: 'game:' + event_id, rule: 'native-game-v1', revision: account.head.revision + 1, parents: [account.head.event_id] },
    action: { kind: 'reward', reward_id: 'reward:' + id, project_id, project_action_id: id, reward } }
  const credits = [credit]
  let state = transitionGame(credit, account.state, source) as AccountGameBase
  const entries = read.progress?.find(chain => chain.stage_id === stage_id)?.entries ?? []
  const growth = trackGlobalStreak && settings && 'streak' in owner && streakGrowth(settings, fact, priorDayProgress(entries, fact.writing_day), owner.streak, state)
  if (growth) {
    const refs = [id]
    const streakId = await gameActionId(account_id, 'global_streak', [fact.writing_day, refs])
    const streak: AccountGameEvent = { version: 1, header: { ...credit.header, event_id: streakId,
      entity_id: 'game:' + streakId, revision: credit.header.revision + 1, parents: [event_id] },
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
