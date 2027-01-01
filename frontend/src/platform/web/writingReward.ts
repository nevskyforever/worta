import { completionLength, priorDayActivity, priorDayProgress, projectOwnsStageStreak, stageBalance, withStageBalances, writingGrowth } from './streakGrowth'
import { creditRewards } from './streakEffects'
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
  const version = action.kind === 'writing' && action.activity_threshold !== undefined ? 24 : 1
  const source: ProjectGameEvent = { version, header: header(id, prior?.event ?? actions[0]), action }
  const owner = prior?.state ?? transitionGame(actions[0]!)
  transitionGame(source, owner)
  if (!('streak' in owner)) throw new Error('unsupported_game_history')
  const series = prior?.rewardSeries ?? prior
  const streak = series?.displayStreak ?? owner.streak
  actions.push(source)
  const event_id = await gameActionId(account_id, 'reward', id)
  const offset = -new Date(updated_at).getTimezoneOffset()
  function creditFor(length: number, global: boolean, goalSymbols = '0.000000'): AccountGameEvent {
    const header = { ...account.head, event_id, updated_at, device_id, entity_id: 'game:' + event_id,
      rule: 'native-game-v1' as const, revision: account.head.revision + 1, parents: [account.head.event_id] }
    const base = { kind: 'reward' as const, reward_id: 'reward:' + id, project_id, project_action_id: id }
    const total = creditRewards(account.state, source, length, offset, goalSymbols).total
    if (version === 24) return { version, header, action: { ...base,
      reward: total, streak_days: length, utc_offset_minutes: offset, goal_symbols: goalSymbols } }
    // An unchanged result needs no new reader. Never downgrade a changed payout.
    if (!length && !global && canonical(total) === canonical(action.reward)
      && !(action.kind === 'completion' && account.state.specialty?.selected === 'finisher')) {
      return { version: 1, header, action: { ...base, reward: action.reward } }
    }
    return { version: 23, header, action: { ...base, reward: total, streak_days: length, utc_offset_minutes: offset } }
  }
  return { source, actions, creditFor, settings, streak, offset, writes: series?.writes ?? [], lastGoalDay: series?.lastGoalDay }
}

export async function planCompletion(read: BrowserCloudProjectRead, deviceId: string, edit: V3MetadataPushItem['event'], trackStreak = true) {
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
  const { actions, creditFor, source, settings, streak } = await rewardPair(read, account, header, id, {
    kind: 'completion', completion_id, total_symbols, progress_entity_id: tip.header.entity_id,
    progress_event_id: chain.event_id, reward: completionReward(total_symbols, stage_id),
  })
  const credit = creditFor(trackStreak && settings ? completionLength(settings, streak) : 0, false)
  const state = transitionGame(credit, account.state, source)
  return { actions, credit, state, parent: account.head.event_id, progressParent: chain.event_id }
}

export async function planWriting(read: BrowserCloudProjectRead, progress: ProgressEvent, trackGlobalStreak = true,
  threshold?: number, rewardsEnabled = true) {
  const account = read.game
  const fact = progress.entries[0]
  if (!account || !fact || !['genesis','append'].includes(progress.header.operation)) return
  const stage = progress.header.stage_id
  const aggregate = trackGlobalStreak && stage !== null && projectOwnsStageStreak(read.metadata)
  const owner = stage === null || aggregate ? read.metadata : read.structure?.stages.find(row => row.header.entity_id === stage)?.stage
  const tracking = trackGlobalStreak && !!owner?.streak_enabled
  if (!rewardsEnabled && !tracking || Number(fact.delta) <= 0 && (!tracking || threshold === undefined)) return
  const extended = fact.edited_symbols !== undefined || tracking && (threshold !== undefined || !!owner?.deadline
    || !!owner?.personal_goal || !rewardsEnabled)
  const facts = [progress]
  // A starting balance is never a writing action. Use a separate append
  // even when recording the very first words in an empty project.
  if (progress.header.operation === 'genesis') {
    const parent: ProgressEvent = { ...progress, entries: [], migration: { entry_count: 0, final_total: '0.000000' } }
    const h = parent.header
    facts[0] = parent
    progress = prepareProgressAppend({ parent, chain: transitionProgress(parent), deviceId: h.device_id,
      metadataEventId: h.metadata_event_id, stageEventIds: h.stage_event_ids, now: h.updated_at, eventId: crypto.randomUUID() },
    { entryId: fact.entry_id, unit: fact.unit, totalSymbols: fact.new_total, writingDay: fact.writing_day,
      editedSymbols: fact.edited_symbols })
    facts.push(progress)
  }
  const { account_id, project_id, stage_id } = progress.header
  const id = await gameActionId(account_id, 'writing', [project_id, stage_id, progress.header.event_id, fact.entry_id])
  const siblings = aggregate ? (read.progress ?? []).filter(chain => chain.stage_id !== null && chain.stage_id !== stage_id) : []
  if (siblings.some(chain => chain.conflicted || chain.project_id !== project_id)) throw new Error('unsupported_progress_history')
  const stage_progress = aggregate ? [
    { stage_id: stage!, progress_event_id: progress.header.event_id },
    ...siblings.map(row => ({ stage_id: row.stage_id!, progress_event_id: row.event_id })),
  ].sort((a, b) => a.stage_id < b.stage_id ? -1 : a.stage_id > b.stage_id ? 1 : 0) : undefined
  const ownerHeader = aggregate ? { ...progress.header, stage_id: null, stage_event_ids: [], entity_id: 'project' } : progress.header
  const { inspiration, writing_bonus } = account.state
  const action = { kind: 'writing' as const, progress_entity_id: progress.header.entity_id, progress_event_id: progress.header.event_id,
    fact, inspiration, writing_bonus, ...writingCoefficients(account.state), ...(stage_progress ? { stage_progress } : {}),
    ...(extended ? { activity_threshold: tracking ? threshold ?? null : null, rewards_enabled: rewardsEnabled } : {}) }
  const reward = writingReward(action)
  const { source, actions, creditFor, settings, streak, offset, writes, lastGoalDay } =
    await rewardPair(read, account, ownerHeader, id, { ...action, reward })
  const entries = read.progress?.find(chain => chain.stage_id === stage_id)?.entries ?? []
  const previous = priorDayProgress(entries, fact.writing_day)
  const balance = withStageBalances(fact, previous, priorDayActivity(entries, fact.writing_day) + priorDayActivity([fact], fact.writing_day),
    siblings.map(chain => stageBalance(chain, fact.writing_day)))
  const { length, growth, goalSymbols } = tracking && settings
    ? writingGrowth(writes, streak, { settings, ...balance, activityThreshold: action.activity_threshold, rewardsEnabled },
      account.state, source.header.updated_at, offset, lastGoalDay)
    : { length: 0, growth: undefined, goalSymbols: '0.000000' }
  const credit = creditFor(length, !!growth, goalSymbols)
  const credits = [credit]
  let state = transitionGame(credit, account.state, source) as AccountGameBase
  if (growth) {
    const refs = [id]
    const streakId = await gameActionId(account_id, 'global_streak', [fact.writing_day, refs])
    const streak: AccountGameEvent = { version: extended ? 24 : 23, header: { ...credit.header, event_id: streakId,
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
