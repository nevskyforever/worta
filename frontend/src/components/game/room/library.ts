import type { InjectionKey, Ref } from 'vue'
import type { ManuscriptJourney, ManuscriptsState } from '@/types/game'

// The scene uses fixed slots. The backend catalog can arrive in a different order.
export const relicSlots = [
  'ink_candle', 'plot_map', 'turning_quill', 'final_lamp',
  'first_binding', 'chapter_shelf', 'triple_map', 'finished_shelf',
] as const
export const shelfSize = 4

export const manuscriptNamesKey: InjectionKey<Readonly<Ref<ReadonlyMap<string, string>>>> = Symbol('manuscriptNames')

interface NamedOwner { id: string; name: string }

export function manuscriptNames(projects: (NamedOwner & { stages: NamedOwner[] })[]) {
  const names = new Map<string, string>()
  for (const project of projects) {
    names.set(`project:${project.id}`, project.name)
    for (const stage of project.stages) {
      names.set(`stage:${project.id}:${stage.id}`, `${project.name} — ${stage.name}`)
    }
  }
  return names
}

export interface CabinetBook extends ManuscriptJourney {
  title: string
  reached: number
  next?: number
  cover: number
}

export function cabinetBooks(state: ManuscriptsState, names: ReadonlyMap<string, string> | undefined,
  missingTitle: (number: number) => string): CabinetBook[] {
  const milestones = state.milestones.map(item => item.progress).sort((a, b) => a - b)
  let finished = 0
  return state.journeys.map((journey, index) => {
    const reached = Math.max(0, ...journey.received_milestones)
    return {
      ...journey, reached, next: milestones.find(progress => progress > reached),
      title: journey.owner_name || names?.get(journey.owner_key) || missingTitle(index + 1),
      cover: (reached === 100 ? finished++ : index) % shelfSize,
    }
  })
}

export function nightAtOpening(date: Date) {
  const hour = date.getHours()
  return hour >= 20 || hour < 7
}
