import type { InjectionKey, Ref } from 'vue'
import type { ManuscriptJourney, ManuscriptsState } from '@/types/game'

// The scene uses fixed slots. The backend catalog can arrive in a different order.
export const relicSlots = [
  'ink_candle', 'plot_map', 'turning_quill', 'final_lamp',
  'first_binding', 'chapter_shelf', 'triple_map', 'finished_shelf',
] as const
export const booksPerShelf = 8
export const shelfSize = booksPerShelf * 2

interface ManuscriptSource { title: string; coverUrl?: string }
type ManuscriptCatalog = ReadonlyMap<string, ManuscriptSource>
export const manuscriptNamesKey: InjectionKey<Readonly<Ref<ManuscriptCatalog>>> = Symbol('manuscriptNames')

interface NamedOwner { id: string; name: string }

// Both adapters supply in-memory raster data. Never load a remote path from an imported save.
export function isProjectCover(image: unknown): image is string {
  return typeof image === 'string' && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]/i.test(image)
}

export function manuscriptNames(projects: (NamedOwner & { stages: NamedOwner[]; cover_image?: string | null })[]) {
  const names = new Map<string, ManuscriptSource>()
  for (const project of projects) {
    const coverUrl = isProjectCover(project.cover_image) ? project.cover_image : undefined
    names.set(`project:${project.id}`, { title: project.name, coverUrl })
    for (const stage of project.stages) {
      names.set(`stage:${project.id}:${stage.id}`, { title: `${project.name} — ${stage.name}`, coverUrl })
    }
  }
  return names
}

export interface CabinetBook extends ManuscriptJourney {
  title: string
  reached: number
  next?: number
  cover: number
  coverUrl?: string
}

export function cabinetBooks(state: ManuscriptsState, names: ManuscriptCatalog | undefined,
  missingTitle: (number: number) => string): CabinetBook[] {
  const milestones = state.milestones.map(item => item.progress).sort((a, b) => a - b)
  let finished = 0
  return state.journeys.map((journey, index) => {
    const reached = Math.max(0, ...journey.received_milestones)
    const source = names?.get(journey.owner_key)
    return {
      ...journey, reached, next: milestones.find(progress => progress > reached),
      title: journey.owner_name || source?.title || missingTitle(index + 1),
      cover: (reached === 100 ? finished++ : index) % 4,
      coverUrl: source?.coverUrl,
    }
  })
}

export function nightAtOpening(date: Date) {
  const hour = date.getHours()
  return hour >= 20 || hour < 7
}
