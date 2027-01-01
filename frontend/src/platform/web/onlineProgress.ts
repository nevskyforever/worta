import type { V3Descriptor } from '@/api/encryptedSyncV3'
import { canonical, type ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { transitionProgressBranches } from '@/cloud/progressTransition'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { gameActionId, transitionGame, type ProjectGameState } from '@/cloud/gameProjectTransition'
import { completionLength, localWritingDay, priorDayActivity, priorDayProgress, projectOwnsStageStreak,
  stageBalance, streakGrowth, withStageBalances, writingGrowth, type StreakPlan } from './streakGrowth'
import type { AccountGameBase, AccountGameEvent, ProjectGameEvent, StreakBase } from '@/cloud/gameCodec'
import type { OnlineGame } from './onlineGame'
import { coveredByPlan, samePlan, type PlanWrite } from './cumulativePlan'
import type { BrowserProjectProgress } from './progressApply'
import type { WebStructure } from './webStructure'
import { OnlineGameHistory } from './onlineGameHistory'

export interface OnlineProjectGame {
  event: ProjectGameEvent
  state: ProjectGameState
  displayStreak?: StreakBase
  writes?: PlanWrite[]
  lastGoalDay?: string
  rewardSeries?: { displayStreak: StreakBase; writes: PlanWrite[]; lastGoalDay?: string }
  history: ProjectGameEvent[]
  resolutionPending?: true
}

type CalendarDay = { day: string; frozen: boolean; head: string }
type Calendar = ReadonlyMap<string, CalendarDay[]>
type ProjectView = { progressHeads: ProgressEvent[]; progress: BrowserProjectProgress[]; games: OnlineProjectGame[] }

function reject(): never { throw new Error('unsupported_progress_history') }

/** Every game branch must prove its own earlier writing facts. */
export class OnlineProgress {
  private chains = new Map<string, Map<string, BrowserProjectProgress>>()
  private snapshots = new Map<string, BrowserProjectProgress>()
  private uses = new Map<string, number>()
  private retainedEntries = 0
  private sources = new Map<string, ProgressEvent>()
  private projectGames = new Map<string, OnlineGameHistory<Omit<OnlineProjectGame, 'history'>>>()
  // Snapshot the earlier day total at the exact progress revision used by
  // Desktop. Later writes and changes of plan cannot justify an earlier bonus.
  private previous = new Map<string, bigint>()
  private activity = new Map<string, bigint>()
  // Keep the requested day totals instead of pinning every historical
  // progress snapshot until the corresponding parent project is read.
  private stageBalances = new Map<string, Map<string, ReturnType<typeof stageBalance> | undefined>>()
  private plans = new Map<string, { settings: StreakPlan; streak: StreakBase; sequence: number; ownedByParent: boolean }>()
  // Keep calendar days on their account branch, outside the immutable project
  // snapshots used to check rewards. The selected parent survives a merge.
  private readonly calendars = new WeakMap<OnlineGame, Calendar>()
  // Keep the pre-writing snapshot only while that credit can have children.
  // Its own XP and local bonus may already have changed the level.
  private readonly writingCredits = new WeakMap<OnlineGame, {
    source: string; before: AccountGameBase; offset: number; pricing?: ReturnType<typeof writingGrowth>
  }>()
  actions = new Map<string, ProjectGameEvent>()

  // Capture the stage at delivery time. Counting children before replay allows
  // a late fork without keeping a full copy of every earlier progress chain.
  prepare(event: ProgressEvent | ProjectGameEvent, d: V3Descriptor, metadata: ProjectMetadataEvent, structure?: WebStructure) {
    const stage = structure?.stages.find(value => value.header.entity_id === event.header.stage_id)
    if ('entries' in event)
      for (const id of event.header.parents) this.uses.set(id, (this.uses.get(id) ?? 0) + 1)
    else if (event.action.kind === 'writing') {
      for (const row of event.action.stage_progress ?? []) {
        if (row.progress_event_id === event.action.progress_event_id) continue
        const days = this.stageBalances.get(row.progress_event_id) ?? new Map()
        days.set(event.action.fact.writing_day, undefined)
        this.stageBalances.set(row.progress_event_id, days)
      }
    }
    return () => this.append(event, d, metadata, stage)
  }

  append(event: ProgressEvent | ProjectGameEvent, d: V3Descriptor, metadata: ProjectMetadataEvent, stage?: WebStructure['stages'][number]) {
    const h = event.header
    if (h.account_id !== metadata.header.account_id || h.project_id !== d.project_id || h.project_id !== metadata.header.project_id
      || d.entity_type !== ('action' in event ? 'project_game' : 'progress') || h.device_id !== d.device_id
      || h.entity_id !== d.entity_id || h.event_id !== d.event_id || h.revision !== d.revision
      || h.bootstrap_id !== metadata.header.bootstrap_id || h.metadata_event_id !== metadata.header.event_id
      || h.updated_at !== canonicalizeSyncTimestamp(d.updated_at) || d.operation !== 'event' || d.deleted_at !== null
      || (h.stage_id === null ? h.stage_event_ids.length !== 0
        : !stage || h.stage_event_ids.length !== 1 || h.stage_event_ids[0] !== stage.header.event_id || h.stage_id !== stage.header.entity_id)) reject()
    const key = canonical([h.project_id, h.stage_id])
    const settings = h.stage_id === null ? metadata.metadata : stage?.stage
    if (!settings) reject()
    if ('action' in event) return this.appendGame(key, event, settings, d.server_sequence,
      !!metadata.metadata && projectOwnsStageStreak(metadata.metadata))
    const parents = new Map<string, BrowserProjectProgress>()
    let revision = 0
    for (const id of h.parents) {
      const parent = this.sources.get(id)?.header
      const snapshot = this.snapshots.get(id)
      if (!snapshot || !parent || parent.account_id !== h.account_id || parent.project_id !== h.project_id
        || parent.stage_id !== h.stage_id || parent.bootstrap_id !== h.bootstrap_id || parent.entity_id !== h.entity_id) reject()
      revision = Math.max(revision, parent.revision)
      parents.set(id, snapshot)
    }
    if (this.sources.has(h.event_id) || event.header.generation !== h.revision || h.revision !== revision + 1
      || event.header.operation === 'append' && event.entries[0]?.unit !== settings.unit) reject()
    const projection = transitionProgressBranches(event, parents)
    const tips = this.chains.get(key) ?? new Map<string, BrowserProjectProgress>()
    let retained = this.retainedEntries + projection.entries.length
    for (const [id, branch] of parents) if (this.uses.get(id) === 1) retained -= branch.entries.length
    if (retained > 131072) throw new Error('progress_resource_limit')
    if (event.header.operation === 'append') {
      this.previous.set(h.event_id, priorDayProgress(parents.get(event.selected_event_id!)!.entries, event.entries[0]!.writing_day))
      this.activity.set(h.event_id, priorDayActivity(projection.entries, event.entries[0]!.writing_day))
    }
    const balances = this.stageBalances.get(h.event_id)
    if (balances) for (const day of balances.keys()) balances.set(day, stageBalance(projection, day))
    for (const id of parents.keys()) {
      tips.delete(id)
      const uses = this.uses.get(id)
      if (uses === 1) this.snapshots.delete(id)
      if (uses) this.uses.set(id, uses - 1)
    }
    this.retainedEntries = retained
    this.sources.set(h.event_id, event)
    const chain = {...projection, project_id: h.project_id, stage_id: h.stage_id, event_id: h.event_id}
    this.snapshots.set(h.event_id, chain)
    tips.set(h.event_id, chain)
    this.chains.set(key, tips)
  }

  private planWrite(action: Extract<ProjectGameEvent['action'], {kind:'writing'}>, settings: StreakPlan): PlanWrite {
    const previous = this.previous.get(action.progress_event_id)
    const activity = this.activity.get(action.progress_event_id)
    if (previous === undefined || activity === undefined) reject()
    const siblings = (action.stage_progress ?? []).filter(row => row.progress_event_id !== action.progress_event_id)
      .map(row => this.stageBalances.get(row.progress_event_id)?.get(action.fact.writing_day) ?? reject())
    return { settings, ...withStageBalances(action.fact, previous, activity, siblings), activityThreshold: action.activity_threshold,
      rewardsEnabled: action.rewards_enabled }
  }

  private async appendGame(key: string, event: ProjectGameEvent, settings: StreakPlan, sequence: number, aggregateOwner: boolean) {
    const {header: h, action: a} = event
    const history = this.projectGames.get(key) ?? new OnlineGameHistory<Omit<OnlineProjectGame, 'history'>>()
    if (h.scope !== 'project' || this.actions.has(h.event_id)) reject()
    if (a.kind === 'writing' || a.kind === 'completion') {
      const progress = this.sources.get(a.progress_event_id)
      if (!progress) reject()
      const aggregate = a.kind === 'writing' && a.stage_progress
      const stageId = aggregate ? progress.header.stage_id : h.stage_id
      const tips = this.chains.get(aggregate ? canonical([h.project_id, stageId]) : key)
      if (!tips || progress.header.entity_id !== a.progress_entity_id
        || progress.header.project_id !== h.project_id || progress.header.stage_id !== stageId) reject()
      const chain = tips.get(a.progress_event_id)
      if (a.kind === 'writing') {
        if (progress.header.operation !== 'append' || canonical(progress.entries) !== canonical([a.fact])
          || ![...tips.values()].some(tip => !tip.migration && tip.entries.some(value => canonical(value) === canonical(a.fact)))
          || h.event_id !== await gameActionId(h.account_id, 'writing', [h.project_id,stageId,a.progress_event_id,a.fact.entry_id])) reject()
        if (aggregate) {
          if (!aggregateOwner || !stageId) reject()
          for (const {stage_id, progress_event_id} of aggregate) {
            const source = this.sources.get(progress_event_id)
            if (!source || source.header.project_id !== h.project_id || source.header.stage_id !== stage_id
              || source.header.account_id !== h.account_id || source.header.bootstrap_id !== h.bootstrap_id) reject()
            if (progress_event_id === a.progress_event_id) continue
            // Direct append (without prepare) still has the referenced snapshot.
            const balances = this.stageBalances.get(progress_event_id) ?? new Map()
            if (!balances.has(a.fact.writing_day)) {
              const prior = this.snapshots.get(progress_event_id)
              if (!prior) reject()
              balances.set(a.fact.writing_day, stageBalance(prior, a.fact.writing_day))
              this.stageBalances.set(progress_event_id, balances)
            }
          }
        }
      } else if (settings.status !== 'завершен' || !chain || chain.migration
        || (chain.entries.at(-1)?.new_total ?? chain.base_total) !== a.total_symbols
        || h.event_id !== await gameActionId(h.account_id, 'completion', [h.project_id,h.stage_id,a.completion_id])) reject()
    } else if (a.kind !== 'genesis' && a.kind !== 'resolution' && a.kind !== 'adopt_local') reject()
    history.append(event, sequence, prior => {
      if (a.kind === 'resolution') {
        if (!prior) reject()
        return { ...prior, event }
      }
      const state = a.kind === 'adopt_local'
        ? { streak: structuredClone(a.base), completion_claimed: a.completion_claimed }
        : transitionGame(event, prior?.state) as ProjectGameState
      if (a.kind === 'writing' || a.kind === 'completion') {
        if (a.kind === 'writing' && !this.previous.has(a.progress_event_id)) reject()
        this.plans.set(h.event_id, { settings: { ...settings }, streak: state.streak, sequence,
          ownedByParent: aggregateOwner && h.stage_id !== null })
      }
      return { event, state }
    })
    this.projectGames.set(key, history)
    this.actions.set(h.event_id, event)
  }

  verifyGrowth(source: ProjectGameEvent, account: AccountGameBase, sequence: number,
    action: Extract<AccountGameEvent['action'], {kind:'global_streak'}>) {
    const plan = this.plans.get(source.header.event_id)
    if (!plan || plan.sequence >= sequence || source.header.rule !== 'native-game-v1' || source.action.kind !== 'writing') reject()
    const previous = this.previous.get(source.action.progress_event_id)
    if (previous === undefined) reject()
    const expected = streakGrowth(plan.settings, source.action.fact, previous, plan.streak, account)
    if (!expected || action.writing_day !== source.action.fact.writing_day ||
      canonical(expected.after) !== canonical(action.after) || canonical(expected.reward) !== canonical(action.reward)) reject()
  }

  // Follow the referenced owner branch, even when a later writing event has
  // already arrived. A decision only carries the selected project's history.
  private series(head: ProjectGameEvent, days: CalendarDay[] = [], forReward = false) {
    const history: ProjectGameEvent[] = []
    const ids = new Set<string>()
    let node: ProjectGameEvent | undefined = head
    let streak: StreakBase | undefined
    while (node) {
      history.push(node)
      ids.add(node.header.event_id)
      const action = node.action
      if (action.kind === 'genesis' || action.kind === 'adopt_local') {
        streak = action.base
        break
      }
      node = this.actions.get(action.kind === 'resolution' ? action.selected_event_id : node.header.parents[0]!)
    }
    if (!streak) reject()
    const credits = days.filter(row => ids.has(row.head)).sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : 0)
    const writes: PlanWrite[] = []
    let index = 0
    // A genuine writing day takes precedence over a freeze for the same date.
    function through(base: StreakBase, until?: string) {
      let rows: StreakBase['history'] | undefined
      while (index < credits.length && (!until || credits[index]!.day < until)) {
        const { day, frozen } = credits[index++]!
        const last = (rows ?? base.history).at(-1)
        if (!base.enabled || !last || Date.parse(day) - Date.parse(last.day) !== 86_400_000) continue
        rows ??= [...base.history]
        rows.push({ day, frozen })
      }
      return rows ? { ...base, history: rows, maximum: Math.max(base.maximum, rows.length),
        freezes: rows.filter(row => row.frozen).length, lost_day: null, lost_length: 0 } : base
    }
    let anchor: PlanWrite | undefined
    let lastGoalDay: string | undefined
    for (const {header, action} of history.reverse()) {
      if (action.kind !== 'writing') continue
      const plan = this.plans.get(header.event_id)
      if (!plan) reject()
      streak = through(streak, action.fact.writing_day)
      // Older Desktop versions reset the plan when writing with tracking off.
      // Keep v22 calendar proofs on their historical rules.
      if (forReward && !plan.settings.streak_enabled && action.activity_threshold === undefined) {
        anchor = undefined
        writes.length = 0
        continue
      }
      const write = this.planWrite(action, plan.settings)
      writes.push(write)
      // The first balance and the current fact suffice. Avoid scanning every
      // preceding entry again for each day of a long project.
      if (!anchor || !samePlan(anchor.settings, plan.settings)) anchor = write
      const result = localWritingDay(streak, [anchor, write], write)
      streak = result.local
      // The game history survives ledger deletions and plan changes. Crossing
      // the same target again must not pay a second daily reward.
      if (result.goalSymbols !== '0.000000' && (!lastGoalDay || lastGoalDay < action.fact.writing_day)) {
        lastGoalDay = action.fact.writing_day
      }
    }
    return { history, writes, displayStreak: through(streak), lastGoalDay }
  }

  private verifyStreakCredit(event: AccountGameEvent, previous: OnlineGame, next: OnlineGame, source: ProjectGameEvent,
    calendar: Calendar | undefined, sequence: number) {
    const { header, action } = event
    const plan = this.plans.get(source.header.event_id)
    if (!plan || (action.kind === 'global_streak' && plan.sequence >= sequence) || this.actions.get(source.header.event_id) !== source
      || source.header.updated_at !== header.updated_at || source.header.rule !== 'native-game-v1') reject()
    if (action.kind !== 'reward' && action.kind !== 'global_streak') reject()
    if (action.kind === 'reward') {
      if (source.action.kind === 'writing') {
        this.writingCredits.set(next, { source: source.header.event_id, before: previous.state, offset: action.utc_offset_minutes! })
      }
      // A zero local award can mean tracking is disabled. Skip re-reading
      // the owner chain on an ordinary write unless a global claim follows.
      if (!action.streak_days && (!action.goal_symbols || action.goal_symbols === '0.000000')) return
    }
    if (event.version === 24 && plan.ownedByParent) reject()
    const priorSeries = () => {
      const parent = this.actions.get(source.header.parents[0]!)
      if (!parent) reject()
      return this.series(parent, calendar?.get(canonical([source.header.project_id, source.header.stage_id])), true)
    }
    if (source.action.kind === 'completion') {
      if (action.kind !== 'reward' || completionLength(plan.settings, priorSeries().displayStreak) !== action.streak_days) reject()
      return
    }
    if (source.action.kind !== 'writing') reject()
    const credit = this.writingCredits.get(action.kind === 'reward' ? next : previous)
    if (!credit || credit.source !== source.header.event_id) reject()
    const fact = source.action.fact
    if (!credit.pricing) {
      const { displayStreak, writes, lastGoalDay } = priorSeries()
      credit.pricing = writingGrowth(writes, displayStreak, this.planWrite(source.action, plan.settings),
        credit.before, header.updated_at, credit.offset, lastGoalDay)
    }
    const { length, growth } = credit.pricing
    if (action.kind === 'reward') {
      if (length !== action.streak_days || (event.version === 24 && action.goal_symbols !== credit.pricing.goalSymbols)) reject()
    } else if (!growth || action.writing_day !== fact.writing_day || action.project_action_ids[0] !== credit.source
      || canonical(growth.after) !== canonical(action.after) || canonical(growth.reward) !== canonical(action.reward)) reject()
  }

  applyAccount(event: AccountGameEvent, previous: OnlineGame | undefined, next: OnlineGame, sequence: number, source?: ProjectGameEvent) {
    const prior = previous && this.calendars.get(previous)
    const {action} = event
    if (event.version === 23 || event.version === 24) {
      if (!previous || !source) reject()
      this.verifyStreakCredit(event, previous, next, source, prior, sequence)
    } else if (action.kind === 'global_streak' && event.version === 1 && previous
      && this.writingCredits.get(previous)?.source === action.project_action_ids[0]) {
      reject()
    }
    if (action.kind !== 'auto_freeze' && action.kind !== 'planned_day') {
      if (prior) this.calendars.set(next, prior)
      return
    }
    const calendar = new Map(prior)
    const day = action.writing_day
    for (const {stage_id, project_event_id} of action.targets) {
      const source = this.actions.get(project_event_id)
      if (!source || source.header.account_id !== event.header.account_id
        || source.header.project_id !== action.project_id || source.header.stage_id !== stage_id) reject()
      const key = canonical([action.project_id, stage_id])
      const days = prior?.get(key) ?? []
      const { displayStreak, writes } = this.series(source, days)
      const last = displayStreak.history.at(-1)
      if (!displayStreak.enabled || !last || Date.parse(day) - Date.parse(last.day) !== 86_400_000
        || (action.kind === 'planned_day' && !coveredByPlan(writes, day))) reject()
      calendar.set(key, [...days, { day, frozen: action.kind === 'auto_freeze', head: project_event_id }])
    }
    this.calendars.set(next, calendar)
  }

  projectViews(account?: OnlineGame) {
    const calendar = account && this.calendars.get(account)
    const projects = new Map<string, ProjectView>()
    function project(id: string) {
      const view = projects.get(id) ?? { progressHeads: [], progress: [], games: [] }
      projects.set(id, view)
      return view
    }
    for (const tips of this.chains.values()) {
      if (tips.size !== 1) reject()
      const chain = tips.values().next().value!
      if (chain.migration) reject()
      const view = project(chain.project_id)
      view.progressHeads.push(this.sources.get(chain.event_id)!)
      view.progress.push(chain)
    }
    for (const [key, history] of this.projectGames) {
      const selected = history.view()
      if (!selected) continue
      const { event } = selected.value
      const days = calendar?.get(key)
      const series = this.series(event, days)
      const reset = series.writes.some(row => !row.settings.streak_enabled && row.activityThreshold === undefined)
      project(event.header.project_id).games.push({
        ...selected.value, ...series,
        ...(reset ? { rewardSeries: this.series(event, days, true) } : {}),
        ...(selected.pending ? { resolutionPending: true as const } : {}),
      })
    }
    return projects
  }

  view(project: string) {
    return this.projectViews().get(project) ?? { progressHeads: [], progress: [], games: [] }
  }
}
