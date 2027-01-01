import { writingDayIsoDate } from '@/core/projects/calculations'
import { progressMicros, type ProgressFact } from '@/cloud/progressCodec'
import { writingActivity, type WritingActivitySource } from '@/core/statistics/writingActivity'
import type { BrowserCloudProjectRead } from './cloudRead'

export function writingDate(now: Date, start = '00:00:00') {
  return writingDayIsoDate(start, now)
}

// Missing or unresolved encrypted history cannot be counted as zero. Only a
// verified Web bootstrap can establish an empty owner without a progress chain.
export function webWritingActivity(ids: readonly string[], catalog: Readonly<Record<string, BrowserCloudProjectRead | null>>,
  today: string) {
  if (new Set(ids).size !== ids.length) return
  const projects: WritingActivitySource<ProgressFact>[] = []
  for (const id of ids) {
    const read = catalog[id]
    if (!read?.progress || read.projectId !== id || read.blockedGroups?.includes('activity')) return
    const chains = new Map<string | null, ProgressFact[]>()
    for (const chain of read.progress) {
      if (chain.project_id !== id || chain.conflicted || chain.migration || chains.has(chain.stage_id)) return
      chains.set(chain.stage_id, chain.entries)
    }
    const allowEmpty = read.planHead && !read.nativeBootstrap
    const stages: WritingActivitySource<ProgressFact>['stages'][number][] = []
    for (const {header, stage} of read.structure?.stages ?? []) {
      const entries = chains.get(header.entity_id)
      if (!stage || (!entries && !allowEmpty)) return
      stages.push({id: header.entity_id, name: stage.name, progress_entries: entries ?? []})
      chains.delete(header.entity_id)
    }
    const root = chains.get(null)
    chains.delete(null)
    if (chains.size || (!stages.length && !root && !allowEmpty)) return
    projects.push({id, name: read.metadata.name, stages, progress_entries: root ?? []})
  }
  return writingActivity(projects, today, fact => progressMicros(fact.delta))
}

interface DayChain {
  stage_id: string | null
  entries: readonly Pick<ProgressFact, 'writing_day' | 'delta'>[]
}

// As in nativeTodaySummary, corrections offset other entries in this project
// (including its other stages) but never reduce another project's contribution.
export function projectDaySymbols(chains: readonly DayChain[], stages: readonly string[], day: string) {
  const owners = new Set<string | null>(stages.length ? stages : [null])
  let net = 0n
  for (const chain of chains) {
    if (!owners.has(chain.stage_id)) continue
    for (const entry of chain.entries) {
      if (entry.writing_day === day) net += progressMicros(entry.delta)
    }
  }
  return net > 0n ? net : 0n
}
