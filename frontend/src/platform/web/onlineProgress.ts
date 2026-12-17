import type { V3Descriptor } from '@/api/encryptedSyncV3'
import { canonical, type ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import type { ProgressEvent } from '@/cloud/progressCodec'
import { transitionProgress } from '@/cloud/progressTransition'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { gameActionId, transitionGame, type ProjectGameState } from '@/cloud/gameProjectTransition'
import { localStreakView, priorDayProgress, streakGrowth, type StreakPlan } from './streakGrowth'
import type { AccountGameBase, AccountGameEvent, ProjectGameEvent, StreakBase } from '@/cloud/gameCodec'
import type { BrowserProjectProgress } from './progressApply'
import type { WebStructure } from './webStructure'

export interface OnlineProjectGame {
  event: ProjectGameEvent
  state: ProjectGameState
  displayStreak?: StreakBase
  history: ProjectGameEvent[]
}

function reject(): never { throw new Error('unsupported_progress_history') }

/** Only authenticated single-parent histories. A reward also needs its exact earlier writing fact. */
export class OnlineProgress {
  private chains = new Map<string, BrowserProjectProgress>()
  private sources = new Map<string, ProgressEvent>()
  private projectGames = new Map<string, OnlineProjectGame>()
  // Snapshot the earlier day total at the exact progress revision used by
  // Desktop. Later writes and changes of plan cannot justify an earlier bonus.
  private previous = new Map<string, bigint>()
  private plans = new Map<string, { settings: StreakPlan; streak: StreakBase; sequence: number }>()
  actions = new Map<string, ProjectGameEvent>()

  append(event: ProgressEvent | ProjectGameEvent, d: V3Descriptor, metadata: ProjectMetadataEvent, structure?: WebStructure) {
    const h = event.header
    const stage = structure?.stages.find(value => value.header.entity_id === h.stage_id)
    if (h.account_id !== metadata.header.account_id || h.project_id !== d.project_id || h.device_id !== d.device_id
      || h.entity_id !== d.entity_id || h.event_id !== d.event_id || h.revision !== d.revision
      || h.bootstrap_id !== metadata.header.bootstrap_id || h.metadata_event_id !== metadata.header.event_id
      || h.updated_at !== canonicalizeSyncTimestamp(d.updated_at) || d.operation !== 'event' || d.deleted_at !== null
      || (h.stage_id === null ? h.stage_event_ids.length !== 0
        : h.stage_event_ids.length !== 1 || h.stage_event_ids[0] !== stage?.header.event_id)) reject()
    const key = canonical([h.project_id, h.stage_id])
    const settings = h.stage_id === null ? metadata.metadata : stage?.stage
    if (!settings) reject()
    if ('action' in event) return this.appendGame(key, event, settings, d.server_sequence)
    const previous = this.chains.get(key)
    const parent = previous && this.sources.get(previous.event_id)
    if (event.header.generation !== h.revision || h.revision !== (parent?.header.revision ?? 0) + 1
      || h.parents[0] !== previous?.event_id || h.parents.length > 1
      || event.header.operation === 'append' && event.entries[0]?.unit !== settings.unit) reject()
    const projection = transitionProgress(event, previous)
    if (event.header.operation === 'append') {
      this.previous.set(h.event_id, priorDayProgress(previous?.entries ?? [], event.entries[0]!.writing_day))
    }
    this.sources.set(h.event_id, event)
    this.chains.set(key, {...projection, project_id: h.project_id, stage_id: h.stage_id, event_id: h.event_id})
  }

  private async appendGame(key: string, event: ProjectGameEvent, settings: StreakPlan, sequence: number) {
    const {header: h, action: a} = event
    const prior = this.projectGames.get(key)
    if (h.scope !== 'project' || h.parents.length > 1 || h.parents[0] !== prior?.event.header.event_id
      || h.revision !== (prior?.event.header.revision ?? 0) + 1) reject()
    if (a.kind === 'writing' || a.kind === 'completion') {
      const progress = this.sources.get(a.progress_event_id)
      const chain = this.chains.get(key)
      if (!progress || !chain || chain.migration || progress.header.entity_id !== a.progress_entity_id
        || progress.header.project_id !== h.project_id || progress.header.stage_id !== h.stage_id) reject()
      if (a.kind === 'writing') {
        if (progress.header.operation !== 'append' || canonical(progress.entries) !== canonical([a.fact])
          || !chain.entries.some(value => canonical(value) === canonical(a.fact))
          || h.event_id !== await gameActionId(h.account_id, 'writing', [h.project_id,h.stage_id,a.progress_event_id,a.fact.entry_id])) reject()
      } else if (settings.status !== 'завершен' || chain.event_id !== a.progress_event_id
        || (chain.entries.at(-1)?.new_total ?? chain.base_total) !== a.total_symbols
        || h.event_id !== await gameActionId(h.account_id, 'completion', [h.project_id,h.stage_id,a.completion_id])) reject()
    } else if (a.kind !== 'genesis') reject()
    const state = transitionGame(event, prior?.state) as ProjectGameState
    const history = prior?.history ?? []
    history.push(event)
    let displayStreak = prior?.displayStreak
    if (a.kind === 'writing') {
      const previous = this.previous.get(a.progress_event_id)
      if (previous === undefined) reject()
      displayStreak = localStreakView(displayStreak ?? state.streak, settings, a.fact, previous)
      this.plans.set(h.event_id, { settings: { ...settings }, streak: state.streak, sequence })
    }
    this.projectGames.set(key, { event, history, state, displayStreak })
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
    if ([...this.chains.values()].some(value => value.migration)) reject()
    return {
      progressHeads: [...this.chains.values()].filter(chain => chain.project_id === project)
        .map(chain => this.sources.get(chain.event_id)!),
      progress: [...this.chains.values()].filter(value => value.project_id === project),
      games: [...this.projectGames.values()].filter(value => value.event.header.project_id === project),
    }
  }
}
