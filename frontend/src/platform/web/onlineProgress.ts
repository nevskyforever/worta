import type { V3Descriptor } from '@/api/encryptedSyncV3'
import { canonical, type ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { transitionProgressBranches } from '@/cloud/progressTransition'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { gameActionId, transitionGame, type ProjectGameState } from '@/cloud/gameProjectTransition'
import { localStreakView, priorDayProgress, streakGrowth, type StreakPlan } from './streakGrowth'
import type { AccountGameBase, AccountGameEvent, ProjectGameEvent, StreakBase } from '@/cloud/gameCodec'
import type { BrowserProjectProgress } from './progressApply'
import type { WebStructure } from './webStructure'
import { OnlineGameHistory } from './onlineGameHistory'

export interface OnlineProjectGame {
  event: ProjectGameEvent
  state: ProjectGameState
  displayStreak?: StreakBase
  history: ProjectGameEvent[]
  resolutionPending?: true
}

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
  private plans = new Map<string, { settings: StreakPlan; streak: StreakBase; sequence: number }>()
  actions = new Map<string, ProjectGameEvent>()

  // Capture the stage at delivery time. Counting children before replay allows
  // a late fork without keeping a full copy of every earlier progress chain.
  prepare(event: ProgressEvent | ProjectGameEvent, d: V3Descriptor, metadata: ProjectMetadataEvent, structure?: WebStructure) {
    const stage = structure?.stages.find(value => value.header.entity_id === event.header.stage_id)
    if ('entries' in event)
      for (const id of event.header.parents) this.uses.set(id, (this.uses.get(id) ?? 0) + 1)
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
    if ('action' in event) return this.appendGame(key, event, settings, d.server_sequence)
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
    }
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

  private async appendGame(key: string, event: ProjectGameEvent, settings: StreakPlan, sequence: number) {
    const {header: h, action: a} = event
    const history = this.projectGames.get(key) ?? new OnlineGameHistory<Omit<OnlineProjectGame, 'history'>>()
    if (h.scope !== 'project' || this.actions.has(h.event_id)) reject()
    if (a.kind === 'writing' || a.kind === 'completion') {
      const progress = this.sources.get(a.progress_event_id)
      const tips = this.chains.get(key)
      if (!progress || !tips || progress.header.entity_id !== a.progress_entity_id
        || progress.header.project_id !== h.project_id || progress.header.stage_id !== h.stage_id) reject()
      const chain = tips.get(a.progress_event_id)
      if (a.kind === 'writing') {
        if (progress.header.operation !== 'append' || canonical(progress.entries) !== canonical([a.fact])
          || ![...tips.values()].some(tip => !tip.migration && tip.entries.some(value => canonical(value) === canonical(a.fact)))
          || h.event_id !== await gameActionId(h.account_id, 'writing', [h.project_id,h.stage_id,a.progress_event_id,a.fact.entry_id])) reject()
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
      let displayStreak = prior?.displayStreak
      if (a.kind === 'writing') {
        const previous = this.previous.get(a.progress_event_id)
        if (previous === undefined) reject()
        displayStreak = localStreakView(displayStreak ?? state.streak, settings, a.fact, previous)
        this.plans.set(h.event_id, { settings: { ...settings }, streak: state.streak, sequence })
      }
      return { event, state, displayStreak }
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

  view(project: string) {
    const progress: BrowserProjectProgress[] = []
    for (const tips of this.chains.values()) {
      if (tips.size !== 1) reject()
      const chain = tips.values().next().value!
      if (chain.migration) reject()
      if (chain.project_id === project) progress.push(chain)
    }
    return {
      progressHeads: progress.map(chain => this.sources.get(chain.event_id)!),
      progress,
      games: [...this.projectGames.values()].flatMap(history => {
        const selected = history.view()
        if (!selected || selected.value.event.header.project_id !== project) return []
        return [{ ...selected.value, ...(selected.pending ? { resolutionPending: true as const } : {}),
          history: [...selected.lineage].reverse().map(id => this.actions.get(id)!) }]
      }),
    }
  }
}
