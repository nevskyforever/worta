import { writingDayIsoDate } from '@/core/projects/calculations'

interface WritingTotals {
  /** Existing dashboard count: each project's positive net, summed per day. */
  symbols: number
  net: number
  added: number
  removed: number
  edited: number
  activity: number
}

export interface WritingActivityStage extends WritingTotals {
  id: string
  name: string
  activeDays: number
}

export interface WritingActivityProject extends WritingActivityStage {
  stages: WritingActivityStage[]
}

export interface WritingActivityDay extends WritingTotals {
  day: string
  projects: WritingActivityProject[]
}

export interface WritingActivitySummary extends WritingTotals {
  days: WritingActivityDay[]
  activeDays: number
  projects: WritingActivityProject[]
}

interface ActivityEntry {
  writing_day?: string
  created_at?: string | null
  edited_symbols?: number
}

interface Owner<T> {
  id: string
  name: string
  progress_entries: readonly T[]
}

export interface WritingActivitySource<T> extends Owner<T> {
  stages: readonly Owner<T>[]
}

const scale = 1_000_000
const symbols = (micros: bigint) => Number(micros) / scale
export const symbolMicros = (value: number) => BigInt(Math.round(value * scale))

function empty() {
  return { added: 0n, removed: 0n, activity: 0n, symbols: 0n }
}
type Volume = ReturnType<typeof empty>

function add(target: Volume, source: Volume) {
  target.added += source.added
  target.removed += source.removed
  target.activity += source.activity
  target.symbols += source.symbols
}

function totals(volume: Volume): WritingTotals {
  const { added, removed, activity } = volume
  const edited = activity - added - removed
  return {
    added: symbols(added), removed: symbols(removed), net: symbols(added - removed),
    activity: symbols(activity), edited: symbols(edited > 0n ? edited : 0n), symbols: symbols(volume.symbols),
  }
}

// Match daily_goals::WritingDay. Saved dates and migrated local dates are
// already adjusted. Only older native UTC timestamps need the day boundary.
function dayOf(entry: ActivityEntry, startTime?: string) {
  if (entry.writing_day) return entry.writing_day
  const created = entry.created_at
  if (!created?.endsWith('Z')) return created?.slice(0, 10)
  const instant = new Date(created)
  return Number.isFinite(instant.getTime()) ? writingDayIsoDate(startTime, instant) : undefined
}

function ownerVolumes<T extends ActivityEntry>(owner: Owner<T>, days: ReadonlyMap<string, unknown>,
  deltaMicros: (row: T) => bigint, startTime?: string) {
  const volumes = new Map<string, Volume>()
  for (const entry of owner.progress_entries) {
    const day = dayOf(entry, startTime)
    if (!day || !days.has(day)) continue
    const delta = deltaMicros(entry)
    const change = delta < 0n ? -delta : delta
    const edited = entry.edited_symbols ? symbolMicros(entry.edited_symbols) : 0n
    if (!change && !edited) continue
    const row = volumes.get(day) ?? empty()
    if (delta > 0n) row.added += delta
    else row.removed -= delta
    // A replacement may include both a length change and a same-length edit.
    row.activity += edited > change ? edited : change
    volumes.set(day, row)
  }
  return volumes
}

/** One pass over active entries. A staged project has no extra root contribution. */
export function writingActivity<T extends ActivityEntry>(projects: readonly WritingActivitySource<T>[], today: string,
  deltaMicros: (row: T) => bigint, startTime?: string): WritingActivityDay[] {
  const end = Date.parse(today + 'T00:00:00Z')
  const days = new Map<string, { total: Volume; projects: WritingActivityProject[] }>()
  for (let offset = 29; offset >= 0; offset--) {
    const day = new Date(end - offset * 86_400_000).toISOString().slice(0, 10)
    days.set(day, {total: empty(), projects: []})
  }
  for (const project of projects) {
    const projectDays = new Map<string, { total: Volume; stages: WritingActivityStage[] }>()
    for (const owner of project.stages.length ? project.stages : [project]) {
      for (const [day, volume] of ownerVolumes(owner, days, deltaMicros, startTime)) {
        const row = projectDays.get(day) ?? {total: empty(), stages: [] as WritingActivityStage[]}
        add(row.total, volume)
        if (project.stages.length) {
          volume.symbols = volume.added > volume.removed ? volume.added - volume.removed : 0n
          row.stages.push({id: owner.id, name: owner.name, activeDays: 1, ...totals(volume)})
        }
        projectDays.set(day, row)
      }
    }
    for (const [day, {total, stages}] of projectDays) {
      const row = days.get(day)!
      total.symbols = total.added > total.removed ? total.added - total.removed : 0n
      add(row.total, total)
      row.projects.push({id: project.id, name: project.name, stages, activeDays: 1, ...totals(total)})
    }
  }
  return Array.from(days, ([day, row]) => ({day, ...totals(row.total), projects: row.projects}))
}

function summarize(rows: readonly WritingTotals[]) {
  const volume = empty()
  let activeDays = 0
  for (const row of rows) {
    if (row.activity > 0) activeDays++
    add(volume, { added: symbolMicros(row.added), removed: symbolMicros(row.removed),
      activity: symbolMicros(row.activity), symbols: symbolMicros(row.symbols) })
  }
  return { ...totals(volume), activeDays }
}

function byOwner<T extends WritingActivityStage>(rows: T[]) {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const group = groups.get(row.id)
    if (group) group.push(row)
    else groups.set(row.id, [row])
  }
  return Array.from(groups, ([id, group]) => ({
    owner: { id, name: group[0]!.name, ...summarize(group) }, group,
  })).sort((a, b) => b.owner.activity - a.owner.activity)
}

export function writingActivitySummary(history: readonly WritingActivityDay[], period: 7 | 30): WritingActivitySummary {
  const days = history.slice(-period)
  const projects = byOwner(days.flatMap(day => day.projects)).map(({group, owner}) => ({
    ...owner, stages: byOwner(group.flatMap(row => row.stages)).map(stage => stage.owner),
  }))
  return { days, ...summarize(days), projects }
}
