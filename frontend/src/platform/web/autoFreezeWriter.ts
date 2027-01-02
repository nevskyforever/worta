import { freezeAfter, GAME_LIMITS, type AccountGameEvent, type AutoFreezeTarget } from '@/cloud/gameCodec'
import { gameActionId, transitionGame } from '@/cloud/gameProjectTransition'
import { progressMicros } from '@/cloud/progressCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { UNIT_FACTORS } from '@/core/projects/units'
import { activityThreshold } from '@/core/progress/streakPreferences'
import type { SettingsValues } from '@/types/content'
import type { BrowserCloudProjectRead, EmptyCatalogRead } from './cloudRead'
import { coveredByPlan, cumulativePlan } from './cumulativePlan'
import type { OnlineProjectGame } from './onlineProgress'
import { hasStreakPlan, type StreakPlan } from './streakGrowth'

type Read = BrowserCloudProjectRead | EmptyCatalogRead
type Project = NonNullable<BrowserCloudProjectRead['autoFreezeProjects']>[number]
type Action = Extract<AccountGameEvent['action'], { kind: 'auto_freeze' | 'planned_day' | 'freeze' }>
type Candidate = { day: string; project: string; planned: boolean; target: AutoFreezeTarget }
const DAY = 86_400_000
const following = (last: string) => new Date(Date.parse(last) + DAY).toISOString().slice(0, 10)
const active = (p: StreakPlan) => ['active', 'активен'].includes(p.status)
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

// Verify both the balance available on that date and the current balance.
// A later append cannot repair a missed day, and deleted text cannot pay for it.
function covered(project: Project, owner: OnlineProjectGame, settings: StreakPlan, day: string) {
  const writes = owner.writes
  if (!writes || (settings.deadline && day > settings.deadline) || !coveredByPlan(writes, day)) return false
  const plan = cumulativePlan(writes, settings, day)
  const stage = owner.event.header.stage_id
  const chains = project.progress.filter(p => stage === null && project.metadata.stages_enabled
    ? p.stage_id !== null : p.stage_id === stage)
  if (!chains.length || chains.some(chain => chain.conflicted || chain.migration) || !plan || plan.target <= 0) return false
  const total = chains.reduce((sum, chain) => sum + progressMicros(chain.entries.at(-1)?.new_total ?? chain.base_total), 0n)
  const factor = UNIT_FACTORS[settings.unit as keyof typeof UNIT_FACTORS]
  return Number(total) / 1e6 / factor + 1e-9 >= plan.target
}

// An incomplete calendar is not evidence that the global streak has been lost.
// An authenticated empty catalog, however, really has no project sources.
export function calendarAvailable(current: Read): boolean {
  return !!current.game && !current.game.resolutionPending && (current.projectId === null
    || !!current.autoFreezeProjects?.every(p => !p.games.some(g => g.resolutionPending)
      && !p.progress.some(c => c.conflicted)))
}

// Choose one atomic account transition. Recompute from the verified server
// snapshot after each commit, including the remaining inventory and all owners.
function decide(current: Read, today: string, gameMode: boolean, preferences?: SettingsValues): Action | undefined {
  const game = current.game
  const projects = current.projectId === null ? [] : current.autoFreezeProjects
  if (!game || !projects || !calendarAvailable(current)) return
  const before = game.state.global_streak
  const globalLast = before.history.at(-1)?.day
  const globalDay = before.enabled && globalLast && following(globalLast)
  const lostDay = before.enabled && !globalLast && before.lost_day
  const count = game.state.inventory.find(i => i.category === 'Предметы' && i.item_id === 'Заморозка')?.count ?? 0
  const affordable = (day: string, deadline?: string | null) => {
    const end = deadline && deadline < today ? Date.parse(deadline) + DAY : Date.parse(today)
    return gameMode && day < today && (end - Date.parse(day)) / DAY <= count
  }
  let hasGlobalSource = false
  const rows: Candidate[] = []
  const continuing = new Set<string>()
  for (const project of projects) {
    const parent = project.metadata
    if (!active(parent)) continue
    for (const owner of project.games) {
      const { stage_id, event_id } = owner.event.header
      if (stage_id !== null && (!parent.stages_enabled || hasStreakPlan(parent))) continue
      const settings = stage_id === null ? parent : project.structure?.stages.find(s => s.header.entity_id === stage_id)?.stage
      if (!settings || !active(settings) || !settings.streak_enabled) continue
      const streak = owner.displayStreak ?? owner.state.streak
      const last = streak.history.at(-1)
      if (!streak.enabled || !last || last.day >= today || Date.parse(today) - Date.parse(last.day) > 10_000 * DAY) continue
      const day = following(last.day)
      const plannedOwner = hasStreakPlan(settings)
      if (!plannedOwner && (activityThreshold(preferences, day) === undefined || stage_id === null && parent.stages_enabled)) continue
      if (settings.deadline && day > settings.deadline) continue
      // An opted-out source must never be charged via global-only fallback.
      if (globalDay && ((day >= globalDay && day < today) || (last.frozen && last.day >= globalDay))) hasGlobalSource = true
      const planned = plannedOwner && covered(project, owner, settings, day)
      // Only a proven planned day immediately after the old series can
      // restore it. Earlier days and paid freezes cannot bridge a loss.
      if (lostDay && day < lostDay && (!planned || following(day) !== lostDay)) continue
      // The global history must first be extended, or an earlier loss recorded.
      if (planned && globalDay && day > globalDay) continue
      // When activity mode ended mid-gap, only reserve items for days on
      // which this owner could still extend its streak.
      const boundary = preferences?.streak_change_day
      const end = !plannedOwner && boundary && day <= boundary && boundary < today
        && (!settings.deadline || boundary < settings.deadline) && activityThreshold(preferences, today) === undefined
        ? boundary : settings.deadline
      if (!planned && (!before.enabled || !settings.auto_freeze || !affordable(day, end))) continue
      // Preserve the remaining stock for a multi-day gap already in progress.
      if (!planned && last.frozen) continuing.add(project.projectId)
      rows.push({ day, project: project.projectId, planned, target: { stage_id, project_event_id: event_id } })
    }
  }
  rows.sort((a, b) => compare(a.day, b.day) || Number(b.planned) - Number(a.planned)
    || (!a.planned && Number(continuing.has(b.project)) - Number(continuing.has(a.project)))
    || compare(a.project, b.project) || compare(a.target.stage_id ?? '', b.target.stage_id ?? ''))
  const first = rows[0]
  if (!first && globalDay && !hasGlobalSource && affordable(globalDay)) {
    const after = freezeAfter(before, globalDay)
    if (after) return { kind: 'freeze', writing_day: globalDay, project_id: null, project_action_id: null,
      before, after, before_count: count, after_count: count - 1 }
  }
  if (!first) return
  const targets = rows.filter(r => r.day === first.day && r.project === first.project && r.planned === first.planned)
    .map(r => r.target)
  // Splitting the group would debit the same project twice for one day.
  if (targets.length > GAME_LIMITS.freezeTargets) return
  const group = { writing_day: first.day, project_id: first.project, targets }
  return first.planned ? { kind: 'planned_day', ...group }
    : { kind: 'auto_freeze', ...group, before_count: count, after_count: count - 1 }
}

export function needsAutoFreeze(current: Read, today: string, gameMode = true, preferences?: SettingsValues): boolean {
  return !!decide(current, today, gameMode, preferences)
}

export async function nextAutoFreeze(current: Read, deviceId: string, today: string, gameMode = true,
  preferences?: SettingsValues): Promise<AccountGameEvent | undefined> {
  const game = current.game
  const action = decide(current, today, gameMode, preferences)
  if (!game || !action) return
  const h = game.head
  const id = action.kind === 'freeze'
    ? await gameActionId(h.account_id, 'global_freeze', [action.writing_day, action.before, action.before_count])
    : await gameActionId(h.account_id, action.kind, [h.event_id, action.writing_day, action.project_id, action.targets])
  const event: AccountGameEvent = {
    version: action.kind === 'freeze' ? 1 : 22,
    header: { ...h, event_id: id, entity_id: 'game:' + id, device_id: deviceId, rule: 'native-game-v1',
      revision: h.revision + 1, parents: [h.event_id], updated_at: canonicalizeSyncTimestamp(new Date().toISOString()) },
    action,
  }
  transitionGame(event, game.state)
  return event
}
