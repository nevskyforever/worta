import { validateLegacy, type LegacyGame } from './gameLegacy'
import { drawTotal, timedEffect, type ItemEffects } from './gameItemEffects'
import {validateBank, validateBankAction, type Bank, type BankAction} from './gameBank'
import { questCatalog, type QuestAction } from './gameQuests'
import { validateAwards, validateAwardAction, type Awards, type AwardAction } from './gameAwards'
import cabinetCatalog from './cabinetCatalog.json'
import { normalizeAuthenticatedFrame } from './frameCompression'
import { canonical, timestamp } from './projectMetadataCodec'
import { progressMicros, type ProgressFact } from './progressCodec'

/** Frozen C18.5.06 frames; migration and reader activation belong to the runtime. */
export const GAME_CODEC = { project: 12, account: 13 } as const
export const GAME_LIMITS = { frameBytes: 1024 * 1024, parents: 64, inventory: 512, claims: 4096, days: 4096, freezeTargets: 512 } as const
export type GameRule = 'legacy-game-v1' | 'native-game-v1' | 'python-game-v1'
export interface StreakBase {
  history: Array<{ day: string; frozen: boolean }>
  maximum: number
  freezes: number
  enabled: boolean
  last_reward_day: string | null
  lost_day: string | null
  lost_length: number
}
export interface GameReward { coins: string; experience: string }
export interface AccountGameBase {
  coins: string; experience: string; level: number; available_skill_points: number
  skill_points_awarded_for_level: number
  skills: { productivity: number; profitability: number; endurance: number }
  inspiration: string
  inventory: Array<{ category: string; item_id: string; count: number }>
  completion_claims: string[]
  global_streak: StreakBase
  health: string; max_health: string; coin_coefficient: string; experience_coefficient: string; health_recovery_coefficient: string
  writing_bonus: string; productive_actions: number
  ideas?: IdeaOutcome[]
  daily?: {focus:boolean;current:DailyOption|null;options:DailyOption[];history:string[]}
  specialty?: Specialty
  legacy?: LegacyGame
  item_effects?: ItemEffects
  equipment?: { shields:number; medal:number; ink:number; compass:number; mastery:number }
  sessions?: GameSessions
  weekly?: { key:string; week_start:string; progress:string; completed:boolean; writing_days:string[] }
  bank?: Bank
  active_quests?: Record<string,string>
  awards?: Awards
  cabinet?: { relics: string[]; journeys: {owner: string; milestones: number[]}[] }
  creative_event_pending: 'absent' | 'none' | 'unexpected_idea'
}
export interface GameHeader {
  account_id: string; device_id: string; event_id: string; entity_id: string
  parents: string[]; revision: number; updated_at: string; rule: GameRule
}
export interface ProjectGameHeader extends GameHeader {
  scope: 'project'; project_id: string; stage_id: string | null
  bootstrap_id: string; metadata_event_id: string; stage_event_ids: string[]
}
export interface AccountGameHeader extends GameHeader { scope: 'account'; entity_type: 'account_game' }
export interface StageProgressHead { stage_id: string; progress_event_id: string }
export type ProjectGameAction =
  | { kind: 'genesis' | 'adopt_local'; base: StreakBase; completion_claimed: boolean }
  | { kind: 'writing'; progress_event_id: string; progress_entity_id: string; fact: ProgressFact; activity_threshold?: number | null; rewards_enabled?: boolean
      stage_progress?: StageProgressHead[]
      inspiration: string; writing_bonus: string; coin_coefficient: string; experience_coefficient: string; reward: GameReward }
  | { kind: 'completion'; completion_id: string; progress_event_id: string; progress_entity_id: string; total_symbols: string; reward: GameReward }
  | { kind: 'streak'; writing_day: string; progress_event_ids: string[]; before: StreakBase; after: StreakBase; reward: GameReward }
  | { kind: 'freeze'; writing_day: string; account_action_id: string; before: StreakBase; after: StreakBase }
  | { kind: 'compensation'; target_action_id: string; reward: GameReward }
  | { kind: 'resolution'; selected_event_id: string }
export type AutoFreezeTarget = { stage_id: string | null; project_event_id: string }
export type AccountGameAction =
  | { kind: 'auto_freeze'; writing_day: string; project_id: string; targets: AutoFreezeTarget[]; before_count: number; after_count: number }
  | { kind: 'planned_day'; writing_day: string; project_id: string; targets: AutoFreezeTarget[] }
  | { kind: 'local_activity_day'; writing_day: string; utc_offset_minutes: number; rewards_enabled: boolean }
  | (CreativeRequest & {success:boolean;resolved_at:string})
  | DailyRequest
  | SessionEvent
  | (SpecialtyRequest & {at:string})
  | {kind:'weekly';key:string;week_start:string}
  | BankAction
  | QuestAction & {started_at:string | null}
  | AwardAction
  | { kind: 'genesis' | 'adopt_local'; base: AccountGameBase }
  | { kind: 'reward'; reward_id: string; project_id: string; project_action_id: string; reward: GameReward; streak_days?: number; utc_offset_minutes?: number; goal_symbols?: string }
  | { kind: 'creative_surge'; before_inspiration: string }
  | { kind: 'skill'; skill_id: keyof AccountGameBase['skills']; points: number; before_available: number }
  | { kind: 'inventory'; operation: 'buy' | 'sell' | 'use'; category: string; item_id: string; count: number; unit_price: string; before_count: number; after_count: number; coins_delta: string; result?: string | ItemEffects['draws'] }
  | { kind: 'global_streak'; writing_day: string; project_action_ids: string[]; before: StreakBase; after: StreakBase; reward: GameReward }
  | { kind: 'freeze'; writing_day: string; project_id: string | null; project_action_id: string | null; before_count: number; after_count: number; before: StreakBase | null; after: StreakBase | null }
  | { kind: 'compensation'; target_action_id: string; reward: GameReward }
  | { kind: 'resolution'; selected_event_id: string }
  | { kind: 'merge'; selected_event_id: string }
export interface ProjectGameEvent { version: 1 | 24; header: ProjectGameHeader; action: ProjectGameAction }
export interface AccountGameEvent { version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 | 25; header: AccountGameHeader; action: AccountGameAction }
export type GameEvent = ProjectGameEvent | AccountGameEvent
export class GameCodecError extends Error { constructor(readonly code: string) { super(code) } }
function fail(code = 'invalid_game_payload'): never { throw new GameCodecError(code) }
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true })
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v)
const identity = (v: unknown): v is string => typeof v === 'string' && !!v && encoder.encode(v).length <= 512 && !v.includes('\0') && !/[\uD800-\uDFFF]/u.test(v)
const integer = (v: unknown, max = 1000000): v is number => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= max
function exact(v: unknown, keys: string[]): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail()
  const o = v as Record<string, unknown>
  if (Object.keys(o).length !== keys.length || keys.some(k => !Object.hasOwn(o, k))) fail()
  return o
}
function amount(v: unknown, signed = false): bigint {
  let n: bigint
  try { n = progressMicros(v) } catch { fail() }
  if (!signed && n! < 0n) fail()
  return n!
}
function day(v: unknown): v is string { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && timestamp(`${v}T00:00:00.000000Z`) }
function heads(v: unknown, nonempty = false): asserts v is string[] {
  if (!Array.isArray(v) || v.length > GAME_LIMITS.parents || nonempty && !v.length || v.some((s, i) => !uuid(s) || i > 0 && String(v[i - 1]) >= String(s))) fail()
}
function reward(v: unknown, signed = false) { const r = exact(v, ['coins', 'experience']); amount(r.coins, signed); amount(r.experience, signed) }
// Native global_freeze_after never awards a bonus or changes the global maximum.
export function freezeAfter(before: StreakBase, writingDay: string): StreakBase | undefined {
  const last = before.history.at(-1)
  if (!before.enabled || !last || !day(writingDay) || Date.parse(writingDay) - Date.parse(last.day) !== 86_400_000) return
  if (before.history.length >= GAME_LIMITS.days) fail('game_resource_limit')
  return {
    ...before, history: [...before.history, { day: writingDay, frozen: true }],
    freezes: before.history.filter(entry => entry.frozen).length + 1,
  }
}

function validateCalendarDay(a: Record<string, unknown>, id: string, parent: string) {
  const paid = a.kind === 'auto_freeze'
  exact(a, ['kind', 'writing_day', 'project_id', 'targets', ...(paid ? ['before_count', 'after_count'] : [])])
  if (paid && (!integer(a.before_count, 10000) || a.before_count < 1 || a.after_count !== a.before_count - 1)) fail()
  if (!day(a.writing_day) || !identity(a.project_id)
    || !Array.isArray(a.targets) || !a.targets.length || a.targets.length > GAME_LIMITS.freezeTargets) fail()
  const seen = new Set([id, parent])
  let previous = ''
  for (const target of a.targets) {
    const { stage_id, project_event_id } = exact(target, ['stage_id', 'project_event_id'])
    if (!uuid(project_event_id) || seen.has(project_event_id)) fail()
    seen.add(project_event_id)
    if (stage_id === null) {
      if (a.targets.length !== 1) fail()
    } else {
      if (!identity(stage_id) || stage_id <= previous) fail()
      previous = stage_id
    }
  }
}

export function streakLossAfter(before: StreakBase, writingDay: string): StreakBase | undefined {
  const last = before.history.at(-1)?.day
  if (!last || !before.enabled || !day(writingDay) || (before.lost_day && before.lost_day >= last)) return
  const lost_day = new Date(Date.parse(last + 'T00:00:00Z') + 2 * 86400000).toISOString().slice(0,10)
  if (writingDay < lost_day) return
  return { ...before, history: [], freezes: 0, maximum: Math.max(before.maximum, before.history.length),
    lost_day, lost_length: before.history.length }
}
function validateLoss(a: Record<string, unknown>) {
  const expected = streakLossAfter(a.before as StreakBase, String(a.writing_day))
  if (!expected || (a.project_action_ids as unknown[]).length ||
      canonical(a.reward) !== canonical({coins:'0.000000',experience:'0.000000'}) ||
      canonical(a.after) !== canonical(expected)) fail()
}
function streak(v: unknown) {
  const s = exact(v, ['history', 'maximum', 'freezes', 'enabled', 'last_reward_day', 'lost_day', 'lost_length'])
  if (!Array.isArray(s.history) || s.history.length > GAME_LIMITS.days) fail('game_resource_limit')
  let previous = ''
  for (const entry of s.history) { const e = exact(entry, ['day', 'frozen']); if (!day(e.day) || typeof e.frozen !== 'boolean' || e.day <= previous) fail(); previous = e.day }
  if (!integer(s.maximum) || !integer(s.freezes) || !integer(s.lost_length) || typeof s.enabled !== 'boolean' || s.last_reward_day !== null && !day(s.last_reward_day) || s.lost_day !== null && !day(s.lost_day)) fail()
}
function validateCabinet(value: unknown) {
  const { relics, journeys } = exact(value, ['relics','journeys'])
  if (!Array.isArray(relics) || !Array.isArray(journeys) || journeys.length > 1000
    || relics.length > cabinetCatalog.relics.length || !relics.length && !journeys.length
    || new Set(relics).size !== relics.length || relics.some(key => !cabinetCatalog.relics.some(item => item.key === key))) fail()
  let previous: number[] = []
  for (const row of journeys) {
    const { owner, milestones } = exact(row, ['owner','milestones'])
    if (!identity(owner) || !Array.isArray(milestones) || milestones.length > cabinetCatalog.milestones.length
      || new Set(milestones).size !== milestones.length
      || milestones.some(mark => !cabinetCatalog.milestones.some(item => item.progress === mark))) fail()
    // Rust orders owner keys by Unicode scalar value, not UTF-16 code unit.
    const current = Array.from(owner, c => c.codePointAt(0)!)
    const first = current.findIndex((point, index) => point !== previous[index])
    if (first < 0 || current[first]! < (previous[first] ?? -1)) fail()
    previous = current
  }
}
export type CreativeRequest={kind:'creative';choice:'safe'|'risk'}
type IdeaOutcome={event:'unexpected_idea';choice:'safe'|'risk';success:boolean;resolved_at:string}
function validateIdea(row:Record<string,unknown>) {
  if ((row.choice!=='safe' && row.choice!=='risk') || typeof row.success!=='boolean'
      || (row.choice==='safe' && !row.success) || !sessionTime(row.resolved_at)) fail()
}
export type DailyRequest={kind:'daily';id:string} | {kind:'challenge_focus'}
export interface DailyOption {
  date:string; option_id:string; type:string; difficulty:string; target:number
  progress:string; completed:boolean; reward_coins:string; reward_exp:string
}
function dailyId(v:unknown) {
  return typeof v==='string' && /^(symbols|sessions|editing):(easy|normal|hard)$/.test(v)
}
function dailyOption(value:unknown) {
  const row=exact(value,['date','option_id','type','difficulty','target','progress','completed','reward_coins','reward_exp'])
  if (!day(row.date) || !dailyId(row.option_id) || typeof row.type!=='string' || typeof row.difficulty!=='string'
      || row.option_id!==row.type+':'+row.difficulty || !integer(row.target,1_000_000_000) || !row.target
      || typeof row.completed!=='boolean') fail()
  amount(row.progress)
  amount(row.reward_coins)
  amount(row.reward_exp)
  return row.option_id
}
export type SpecialtyRequest = {kind:'specialization'; id:string; activate:boolean}
export interface Specialty {
  selected:string|null
  changed:string|null
  mastery:Record<string,number>
  activated:Record<string,string>
  effects:Record<string,boolean>
}
function specialtyKey(key:unknown) {
  return typeof key==='string' && ['marathoner','ritualist','finisher','explorer','editor'].includes(key)
}
function validateSpecialty(value:unknown) {
  const s=exact(value,['selected','changed','mastery','activated','effects'])
  if (s.selected!==null && !specialtyKey(s.selected) || s.changed!==null && !sessionTime(s.changed)) fail()
  for (const key of ['mastery','activated','effects']) {
    const fields=s[key]
    if (!fields || typeof fields!=='object' || Array.isArray(fields)) fail()
    for (const [id,v] of Object.entries(fields)) {
      if (!specialtyKey(id) || !(key==='mastery' ? integer(v,1_000_000_000)
        : key==='activated' ? sessionTime(v) : typeof v==='boolean')) fail()
    }
  }
}
type SessionConfig = import('@/types/game').WritingSessionStart
type ActiveSession = SessionConfig & {started_at:string;progress:string}
type SessionResult = SessionConfig & {finished_at:string;progress:string;successful:boolean;grade:string;coins:string;exp:string}
export type GameSessions = {active:ActiveSession|null; streak:number; spark:boolean; history:SessionResult[]}
export type SessionRequest = {kind:'session_start'; config:SessionConfig} | {kind:'session_cancel'} | {kind:'session_finish'} | {kind:'session_spark'}
export type SessionEvent = {kind:'session_start';session:ActiveSession} | {kind:'session_cancel'} | {kind:'session_finish';at:string} | {kind:'session_spark'}
function sessionTime(v:unknown) {
  return typeof v==='string' && v.length===20 && v.endsWith('Z') && timestamp(v.slice(0,19)+'.000000Z')
}
function sessionRow(value:unknown, history=false) {
  const v=exact(value,['mode','intention','duration_minutes','target_symbols','progress',
    ...(history ? ['finished_at','successful','grade','coins','exp'] : ['started_at'])])
  const minutes=v.duration_minutes
  if (typeof minutes!=='number' || ![15,25,45,60].includes(minutes)
      || typeof v.mode!=='string' || !['sprint','flow','deep','editing'].includes(v.mode)
      || !integer(v.target_symbols,100_000_000) || Number(v.target_symbols)<1
      || typeof v.intention!=='string' || Array.from(v.intention).length>200
      || v.mode==='sprint' && minutes!==15 || v.mode==='deep' && minutes<45
      || v.mode==='editing' && v.intention!=='Отредактировать текст') fail()
  amount(v.progress)
  if (history) {
    if (!sessionTime(v.finished_at) || typeof v.successful!=='boolean'
        || typeof v.grade!=='string' || !['bronze','silver','gold','failed'].includes(v.grade)
        || v.successful === (v.grade==='failed')) fail()
    amount(v.coins)
    amount(v.exp)
  } else if (!sessionTime(v.started_at)) fail()
  return v
}
function weekly(v: Record<string,unknown>) {
  if (typeof v.key !== 'string' || !['symbols','days','sessions','editing'].includes(v.key)
    || !day(v.week_start) || new Date(v.week_start).getUTCDay() !== 1) fail()
}
// A replay of already verified actions can produce a debt. Wire snapshots
// (genesis and adopt_local) still require nonnegative starting balances.
export function validateAccountProjection(state: AccountGameBase): void {
  const version = state.legacy?.savings?.closed ? 19 : state.legacy ? 18 : state.item_effects ? 16
    : state.equipment ? 15 : state.ideas ? 14 : state.daily ? 13 : state.specialty ? 12
    : state.sessions ? 11 : state.weekly ? 10 : state.bank ? 9 : state.active_quests ? 8
    : state.awards ? 7 : state.cabinet ? 5 : 1
  base(state, version, true)
}

function base(v: unknown, version: unknown, allowDebt = false) {
  const has = (first:number,key:string) => version===first ||
    typeof version==='number' && version>first && !!v && Object.hasOwn(v,key)
  const hasSpecialty=has(12,'specialty')
  const hasSessions=has(11,'sessions')
  const hasWeek=has(10,'weekly')
  const bank=has(9,'bank')
  const quests=has(8,'active_quests')
  const awards=has(7,'awards')
  const extended=has(5,'cabinet')
  const b = exact(v, ['coins', 'experience', 'level', 'available_skill_points', 'skill_points_awarded_for_level', 'skills', 'inspiration', 'inventory', 'completion_claims', 'global_streak', 'health', 'max_health', 'coin_coefficient', 'experience_coefficient', 'health_recovery_coefficient', 'writing_bonus', 'productive_actions', 'creative_event_pending', ...(extended ? ['cabinet'] : []), ...(awards ? ['awards'] : []), ...(quests ? ['active_quests'] : []), ...(bank ? ['bank'] : []), ...(hasWeek ? ['weekly'] : []), ...(hasSessions ? ['sessions'] : []), ...(hasSpecialty ? ['specialty'] : []), ...(has(13,'daily') ? ['daily'] : []), ...(has(14,'ideas') ? ['ideas'] : []), ...(has(15,'equipment') ? ['equipment'] : []), ...(version===18 || version===19 ? ['legacy'] : []), ...(has(16,'item_effects') ? ['item_effects'] : [])])
  if (awards) validateAwards(b.awards)
  if (bank) validateBank(b.bank)
  if (version===18 || version===19) {
    if ((version===19)!==Object.hasOwn((b.legacy as LegacyGame)?.savings??{}, "closed")) fail()
    try { validateLegacy(b.legacy as LegacyGame,b.active_quests,b.bank) } catch { fail() }
  }
  if (has(16,'item_effects')) {
    const effects = exact(b.item_effects, ['potions','draws'])
    drawTotal(effects.draws)
    if (!Array.isArray(effects.potions) || effects.potions.length > 10000
      || (!effects.potions.length && !(effects.draws as unknown[]).length)
      || effects.potions.some(row => !Array.isArray(row) || row.length !== 2
        || typeof row[0] !== 'string' || !sessionTime(row[1]) || !timedEffect(row[0], row[1]))) fail()
  }
  if (has(15,'equipment')) {
    const p = exact(b.equipment,['shields','medal','ink','compass','mastery'])
    if (!integer(p.shields,3) || !integer(p.medal,1) || !integer(p.ink,3)
      || !integer(p.compass,4) || !integer(p.mastery) || !Object.values(p).some(Boolean)
      || (p.ink > 0 && (b.sessions as GameSessions | undefined)?.spark !== true)) fail()
  }
  if (has(14,'ideas')) {
    if (!Array.isArray(b.ideas) || b.ideas.length>20) fail()
    for (const entry of b.ideas) {
      const row=exact(entry,['event','choice','success','resolved_at'])
      if (row.event!=='unexpected_idea') fail()
      validateIdea(row)
    }
  }
  if (has(13,'daily')) {
    const d=exact(b.daily,['current','options','history','focus'])
    if(typeof d.focus!=='boolean') fail()
    if (d.current!==null) dailyOption(d.current)
    if (!Array.isArray(d.options) || d.options.length>9 || new Set(d.options.map(dailyOption)).size!==d.options.length ||
        !Array.isArray(d.history) || d.history.length>14 || !d.history.every(dailyId)) fail()
  }
  if (hasSpecialty) validateSpecialty(b.specialty)
  if (hasSessions) {
    const s = exact(b.sessions,['active','history','streak','spark'])
    if (!integer(s.streak,1_000_000) || typeof s.spark !== 'boolean'
        || !Array.isArray(s.history) || s.history.length>20) fail()
    if(s.active!==null) sessionRow(s.active)
    for(const row of s.history) sessionRow(row,true)
  }
  if (hasWeek) {
    const row = exact(b.weekly,['key','week_start','progress','completed','writing_days'])
    weekly(row)
    amount(row.progress)
    if (typeof row.completed !== 'boolean' || !Array.isArray(row.writing_days)
      || row.writing_days.length > 7 || !row.writing_days.every(day)) fail()
  }
  if (quests) {
    const active = b.active_quests
    if (!active || typeof active !== 'object' || Array.isArray(active) || !Object.keys(active).length) fail()
    for (const [key, started] of Object.entries(active)) if (!questCatalog.has(key) || !timestamp(started)) fail()
  }
  if (extended) validateCabinet(b.cabinet)
  amount(b.coins, allowDebt); amount(b.experience)
  if (!integer(b.level, 99) || Number(b.level) < 1 || !integer(b.available_skill_points) || !integer(b.skill_points_awarded_for_level, 99) || Number(b.skill_points_awarded_for_level) < 1 || amount(b.inspiration) > 100000000n) fail()
  const skills = exact(b.skills, ['productivity', 'profitability', 'endurance']); if (Object.values(skills).some(v => !integer(v))) fail()
  if (!Array.isArray(b.inventory) || b.inventory.length > GAME_LIMITS.inventory || !Array.isArray(b.completion_claims) || b.completion_claims.length > GAME_LIMITS.claims) fail('game_resource_limit')
  let previous = ''
  for (const item of b.inventory) { const i = exact(item, ['category', 'item_id', 'count']); const key = `${i.category}\0${i.item_id}`; if (!identity(i.category) || !identity(i.item_id) || !integer(i.count, 10000) || key <= previous) fail(); previous = key }
  const claims = b.completion_claims
  if (claims.some((v, i) => !identity(v) || i > 0 && String(claims[i - 1]) >= v)) fail()
  streak(b.global_streak)
  for (const key of ['health', 'max_health', 'coin_coefficient', 'experience_coefficient', 'health_recovery_coefficient', 'writing_bonus']) amount(b[key])
  if (amount(b.health) > amount(b.max_health) || !integer(b.productive_actions) || !['absent', 'none', 'unexpected_idea'].includes(String(b.creative_event_pending))) fail()
}
const COMMON = ['account_id', 'device_id', 'event_id', 'entity_id', 'parents', 'revision', 'updated_at', 'rule', 'scope']
function validateStageProgress(action: Record<string, unknown>) {
  const rows = action.stage_progress
  if (!Array.isArray(rows) || !rows.length || rows.length > GAME_LIMITS.freezeTargets) fail()
  let previous = '', current = false
  const ids = new Set<string>()
  for (const row of rows) {
    const { stage_id, progress_event_id } = exact(row, ['stage_id', 'progress_event_id'])
    if (!identity(stage_id) || stage_id <= previous || !uuid(progress_event_id) || ids.has(progress_event_id)) fail()
    ids.add(progress_event_id)
    if (progress_event_id === action.progress_event_id && action.progress_entity_id === 'stage:' + stage_id) current = true
    previous = stage_id
  }
  if (!current) fail()
}

export function validateGameEvent(value: unknown): asserts value is GameEvent {
  const e = exact(value, ['version', 'header', 'action']), raw = e.header as Record<string, unknown>
  const project = raw?.scope === 'project'
  const h = exact(raw, project ? [...COMMON, 'project_id', 'stage_id', 'bootstrap_id', 'metadata_event_id', 'stage_event_ids'] : [...COMMON, 'entity_type'])
  if (!(e.version === 1 || (e.version === 5 || e.version === 7 || e.version === 8 || e.version === 9 || e.version === 10 || e.version === 11 || e.version === 12 || e.version === 13 || e.version === 14 || e.version === 15 || e.version === 16 || e.version === 18 || e.version === 19) && h.scope === 'account'
    && ['genesis','adopt_local'].includes(String((e.action as Record<string,unknown>)?.kind))
    || project && h.rule === 'native-game-v1' && e.version === 24 && (e.action as Record<string, unknown>)?.kind === 'writing'
    || h.scope === 'account' && h.rule === 'native-game-v1' && (
    e.version === 25 && (e.action as Record<string, unknown>)?.kind === 'local_activity_day'
    || (e.version === 23 || e.version === 24) && ['reward','global_streak'].includes(String((e.action as Record<string, unknown>)?.kind))
    || e.version === 22 && ['auto_freeze','planned_day'].includes(String((e.action as Record<string, unknown>)?.kind))
    || (e.version === 20 || e.version === 21) && (e.action as Record<string, unknown>)?.kind === 'merge'
    || e.version === 2 && (e.action as Record<string, unknown>)?.kind === 'global_streak'
    || (e.version === 4 || e.version === 15 || e.version === 16 || e.version === 17) && (e.action as Record<string, unknown>)?.kind === 'inventory'
      && (e.action as Record<string, unknown>).operation === 'use'
    || e.version === 14 && (e.action as Record<string,unknown>)?.kind==='creative'
    || e.version === 13 && ['daily','challenge_focus'].includes(String((e.action as Record<string,unknown>)?.kind))
    || e.version === 12 && (e.action as Record<string,unknown>)?.kind === 'specialization'
    || e.version === 11 && ['session_start','session_cancel','session_finish','session_spark'].includes(String((e.action as Record<string,unknown>)?.kind))
    || e.version === 10 && (e.action as Record<string, unknown>)?.kind === 'weekly'
    || (e.version === 9 || e.version === 19) && (e.action as Record<string, unknown>)?.kind === 'bank'
    || e.version === 8 && (e.action as Record<string, unknown>)?.kind === 'quest'
    || e.version === 7 && (e.action as Record<string, unknown>)?.kind === 'award'
    || e.version === 6 && (e.action as Record<string, unknown>)?.kind === 'creative_surge'
    || e.version === 3 && (e.action as Record<string, unknown>)?.kind === 'skill'
  )) || !uuid(h.account_id) || !uuid(h.device_id) || !uuid(h.event_id) || !identity(h.entity_id) || !timestamp(h.updated_at) || !integer(h.revision, Number.MAX_SAFE_INTEGER) || Number(h.revision) < 1 || !['legacy-game-v1', 'native-game-v1', 'python-game-v1'].includes(String(h.rule))) fail()
  heads(h.parents)
  if (h.parents.includes(h.event_id)) fail()
  if (project) {
    heads(h.stage_event_ids)
    if (!identity(h.project_id) || h.stage_id !== null && !identity(h.stage_id) || !uuid(h.bootstrap_id) || !uuid(h.metadata_event_id) || (h.stage_id === null) !== (h.stage_event_ids.length === 0) || h.entity_id !== `game:${h.stage_id === null ? 'project' : `stage:${h.stage_id}`}:${h.event_id}`) fail()
  } else if (h.scope !== 'account' || h.entity_type !== 'account_game' || h.entity_id !== `game:${h.event_id}`) fail()
  if (!e.action || typeof e.action !== 'object' || Array.isArray(e.action)) fail()
  const a = e.action as Record<string, unknown>
  const genesis = a.kind === 'genesis', adoption = a.kind === 'adopt_local', resolution = a.kind === 'resolution'
  if (genesis ? h.parents.length !== 0 || h.revision !== 1 : !h.parents.length || Number(h.revision) < 2) fail()
  if ((genesis || adoption) !== (h.rule === 'legacy-game-v1')) fail()
  if (resolution || a.kind === 'merge') {
    if (a.kind === 'merge' && ((e.version !== 20 && e.version !== 21) || h.parents.length < 2)) fail()
    exact(a, ['kind', 'selected_event_id'])
    if (!uuid(a.selected_event_id) || !h.parents.includes(a.selected_event_id)) fail()
    return
  }
  if (!genesis && !adoption && h.parents.length !== 1) fail()
  if (a.kind === 'compensation') { exact(a, ['kind', 'target_action_id', 'reward']); if (!uuid(a.target_action_id)) fail(); reward(a.reward, true); return }
  if (project) {
    switch (a.kind) {
      case 'genesis': case 'adopt_local': exact(a, ['kind', 'base', 'completion_claimed']); streak(a.base); if (typeof a.completion_claimed !== 'boolean') fail(); break
      case 'writing': {
        const activity = e.version === 24
        const aggregate = activity && h.stage_id === null && Object.hasOwn(a, 'stage_progress')
        exact(a, ['kind', 'progress_event_id', 'progress_entity_id', 'fact', 'inspiration', 'writing_bonus', 'coin_coefficient', 'experience_coefficient', 'reward',
          ...(activity ? ['activity_threshold', 'rewards_enabled'] : []), ...(aggregate ? ['stage_progress'] : [])])
        if (activity && typeof a.rewards_enabled !== 'boolean') fail()
        if (activity && a.activity_threshold !== null && (!integer(a.activity_threshold, 1_000_000_000) || !a.activity_threshold)) fail()
        if (!uuid(a.progress_event_id)) fail()
        if (aggregate) validateStageProgress(a)
        else if (a.progress_entity_id !== (h.stage_id === null ? 'project' : `stage:${h.stage_id}`)) fail()
        const edited = activity && !!a.fact && Object.hasOwn(a.fact, 'edited_symbols')
        const f = exact(a.fact, ['entry_id', 'new_total', 'delta', 'unit', 'occurred_at', 'writing_time', 'writing_day', ...(edited ? ['edited_symbols'] : [])])
        const delta = amount(f.delta, activity)
        if (edited && (!integer(f.edited_symbols, 1_000_000_000) || !f.edited_symbols
          || BigInt(f.edited_symbols) * 1_000_000n < (delta < 0n ? -delta : delta))) fail()
        if (!identity(f.entry_id) || !['symbols', 'A4', 'author_list', 'ficbook_pages'].includes(String(f.unit)) || !day(f.writing_day) || !timestamp(f.occurred_at) || f.writing_time !== null
          || (activity ? !delta && !edited : delta <= 0n)) fail()
        amount(f.new_total); if (amount(a.inspiration) > 100000000n) fail(); amount(a.writing_bonus); amount(a.coin_coefficient); amount(a.experience_coefficient); reward(a.reward); break
      }
      case 'completion': exact(a, ['kind', 'completion_id', 'progress_event_id', 'progress_entity_id', 'total_symbols', 'reward']); if (!uuid(a.progress_event_id) || a.progress_entity_id !== (h.stage_id === null ? 'project' : `stage:${h.stage_id}`) || a.completion_id !== `completion:${canonical([h.project_id, h.stage_id])}`) fail(); amount(a.total_symbols); reward(a.reward); break
      case 'streak': exact(a, ['kind', 'writing_day', 'progress_event_ids', 'before', 'after', 'reward']); if (!day(a.writing_day)) fail(); heads(a.progress_event_ids, true); streak(a.before); streak(a.after); reward(a.reward); break
      case 'freeze': exact(a, ['kind', 'writing_day', 'account_action_id', 'before', 'after']); if (!day(a.writing_day) || !uuid(a.account_action_id)) fail(); streak(a.before); streak(a.after); break
      default: fail('game_action_unsupported')
    }
  } else {
    switch (a.kind) {
      case 'genesis': case 'adopt_local': exact(a, ['kind', 'base']); base(a.base, e.version); break
      case 'auto_freeze': case 'planned_day':
        if (e.version !== 22) fail()
        validateCalendarDay(a, h.event_id, h.parents[0]!)
        break
      case 'local_activity_day': {
        exact(a, ['kind', 'writing_day', 'utc_offset_minutes', 'rewards_enabled'])
        if (e.version !== 25 || !day(a.writing_day) || typeof a.rewards_enabled !== 'boolean'
          || !Number.isSafeInteger(a.utc_offset_minutes) || Math.abs(Number(a.utc_offset_minutes)) > 840) fail()
        // A custom writing day may still belong to yesterday before the writer's daily reset.
        const localTime = Date.parse(h.updated_at) + Number(a.utc_offset_minutes) * 60_000
        const elapsed = localTime - Date.parse(a.writing_day)
        if (!(elapsed >= 0 && elapsed < 2 * 86_400_000)) fail()
        break
      }
      case 'reward': {
        const keys = ['kind', 'reward_id', 'project_id', 'project_action_id', 'reward']
        if (e.version === 24) {
          keys.push('goal_symbols')
          amount(a.goal_symbols)
        }
        if (e.version === 23 || e.version === 24) {
          keys.push('streak_days', 'utc_offset_minutes')
          if (!integer(a.streak_days, GAME_LIMITS.days) || !Number.isSafeInteger(a.utc_offset_minutes)
            || Math.abs(Number(a.utc_offset_minutes)) > 840) fail()
        }
        exact(a, keys)
        if (!identity(a.project_id) || !uuid(a.project_action_id) || a.reward_id !== `reward:${a.project_action_id}`) fail()
        reward(a.reward)
        break
      }
      case 'challenge_focus':
        exact(a,['kind'])
        if (e.version!==13) fail()
        break
      case 'creative':
        exact(a,['kind','choice','success','resolved_at'])
        if (e.version!==14) fail()
        validateIdea(a)
        break
      case 'daily':
        exact(a,['kind','id'])
        if (e.version!==13 || !dailyId(a.id)) fail()
        break
      case 'specialization':
        exact(a,['kind','id','activate','at'])
        if (e.version!==12 || !specialtyKey(a.id) || !sessionTime(a.at) || typeof a.activate!=='boolean') fail()
        break
      case 'session_start':
        exact(a,['kind','session'])
        if (e.version!==11 || sessionRow(a.session).progress!=='0.000000') fail()
        break
      case 'session_cancel': case 'session_spark':
        exact(a,['kind'])
        if (e.version!==11) fail()
        break
      case 'session_finish':
        exact(a,['kind','at'])
        if (e.version!==11 || !sessionTime(a.at)) fail()
        break
      case 'weekly':
        if (e.version !== 10) fail()
        weekly(exact(a,['kind','key','week_start']))
        break
      case 'bank':
        if (e.version !== 9 && e.version !== 19) fail()
        validateBankAction(a)
        break
      case 'quest':
        exact(a,['kind','id','start','started_at'])
        if (e.version !== 8 || typeof a.id !== 'string' || !questCatalog.has(a.id) || typeof a.start !== 'boolean'
          || (a.start ? !timestamp(a.started_at) : a.started_at !== null)) fail()
        break
      case 'award':
        if (e.version !== 7) fail()
        validateAwardAction(a)
        break
      case 'creative_surge':
        exact(a, ['kind', 'before_inspiration'])
        if (e.version !== 6 || amount(a.before_inspiration) < 30_000_000n) fail()
        break
      case 'skill':
        exact(a, ['kind', 'skill_id', 'points', 'before_available'])
        if (e.version !== 3 || typeof a.skill_id !== 'string' || !['productivity','profitability','endurance'].includes(a.skill_id)
          || !integer(a.points, 10000) || !a.points || !integer(a.before_available)) fail()
        break
      case 'inventory': exact(a, ['kind', 'operation', 'category', 'item_id', 'count', 'unit_price', 'before_count', 'after_count', 'coins_delta', ...(e.version === 16 ? ['result'] : [])])
        if (e.version === 17 && (a.operation !== 'use' || a.category !== 'Предметы'
          || a.item_id !== 'Жетон новой цели' || a.count !== 1)) fail()
        if (e.version === 16) {
          if (a.operation !== 'use') fail()
          if (a.category === 'Предметы' && a.item_id === 'Лотерейный билет') {
            drawTotal(a.result)
            if ((a.result as unknown[]).length !== a.count) fail()
          } else if (a.category !== 'Зелья' || typeof a.item_id !== 'string'
            || typeof a.result !== 'string' || !sessionTime(a.result) || !timedEffect(a.item_id, a.result)) fail()
        }
        if ((a.operation === 'use' && e.version !== 4 && e.version !== 15 && e.version !== 16 && e.version !== 17) || !['buy', 'sell', 'use'].includes(String(a.operation)) || !identity(a.category) || !identity(a.item_id) || !integer(a.count, 10000) || Number(a.count) < 1 || !integer(a.before_count, 10000) || !integer(a.after_count, 10000) || a.after_count !== Number(a.before_count) + (a.operation === 'buy' ? Number(a.count) : -Number(a.count))) fail(); amount(a.unit_price); amount(a.coins_delta, true); break
      case 'global_streak': exact(a, ['kind', 'writing_day', 'project_action_ids', 'before', 'after', 'reward']); if (!day(a.writing_day)) fail(); heads(a.project_action_ids, e.version !== 2); if ((e.version === 23 || e.version === 24) && a.project_action_ids.length !== 1) fail(); streak(a.before); streak(a.after); reward(a.reward); if (e.version === 2) validateLoss(a); break
      case 'freeze': exact(a, ['kind', 'writing_day', 'project_id', 'project_action_id', 'before_count', 'after_count', 'before', 'after']); if (!day(a.writing_day) || !integer(a.before_count, 10000) || Number(a.before_count) < 1 || a.after_count !== Number(a.before_count) - 1) fail(); if (a.project_id === null ? a.project_action_id !== null || a.before === null || a.after === null : !identity(a.project_id) || !uuid(a.project_action_id) || a.before !== null || a.after !== null) fail(); if (a.project_id === null) { streak(a.before); streak(a.after) } break
      default: fail('game_action_unsupported')
    }
  }
}
export function frameGameEvent(event: GameEvent): Uint8Array {
  validateGameEvent(event)
  const payload = encoder.encode(canonical(event))
  if (payload.length + 20 > GAME_LIMITS.frameBytes) fail('game_resource_limit')
  const frame = new Uint8Array(20 + payload.length)
  frame.set(encoder.encode('WORTA-C1')); frame.set([1, GAME_CODEC[event.header.scope], 1, 0], 8)
  const view = new DataView(frame.buffer); view.setUint32(12, payload.length); view.setUint32(16, payload.length)
  frame.set(payload, 20); return frame
}
export function unframeGameEvent(frame: Uint8Array, scope: 'project' | 'account'): GameEvent {
  if (frame.length >= 20 && frame[11] !== 0 && ([GAME_CODEC[scope]] as number[]).includes(frame[9]!) && [1].includes(frame[10]!)) frame = normalizeAuthenticatedFrame(frame, [GAME_CODEC[scope]], [1], GAME_LIMITS.frameBytes-20)

  if (frame.length > GAME_LIMITS.frameBytes) fail('game_resource_limit')
  if (frame.length < 20 || !encoder.encode('WORTA-C1').every((b, i) => frame[i] === b) || frame[8] !== 1 || frame[9] !== GAME_CODEC[scope] || frame[10] !== 1 || frame[11] !== 0) fail('game_codec_unsupported')
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  if (view.getUint32(12) !== frame.length - 20 || view.getUint32(16) !== frame.length - 20) fail()
  let raw: string, event: unknown
  try { raw = decoder.decode(frame.subarray(20)); event = JSON.parse(raw) } catch { fail() }
  validateGameEvent(event)
  if (event.header.scope !== scope || canonical(event) !== raw!) fail()
  return event
}
