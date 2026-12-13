import { writingDayIsoDate } from '@/core/projects/calculations'
import { progressMicros, type ProgressFact } from '@/cloud/progressCodec'

export function writingDate(now: Date, start = '00:00:00') {
  return writingDayIsoDate(start, now)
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
