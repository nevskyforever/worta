import { validateGameEvent, type GameEvent } from '@/cloud/gameCodec'

interface Rank { time: string; sequence: number; id: string }
interface Node<T> { value: T; rank: Rank; revision: number }

function newer(a: Rank, b: Rank) {
  if (a.time !== b.time) return a.time > b.time
  if (a.sequence !== b.sequence) return a.sequence > b.sequence
  return a.id > b.id
}

/** One authenticated owner per history. Only a single tip can authorize a write. */
export class OnlineGameHistory<T> {
  private readonly nodes = new Map<string, Node<T>>()
  private readonly selected = new Map<string, string | undefined>()
  private readonly tips = new Set<string>()
  private readonly uses?: Map<string, number>
  private owner?: string

  constructor(events?: GameEvent[]) {
    // Account snapshots include the entire inventory. Release them as soon as
    // their last child has been validated, even on a long linear history.
    if (events) {
      this.uses = new Map()
      for (const {header} of events)
        for (const id of header.parents) this.uses.set(id, (this.uses.get(id) ?? 0) + 1)
    }
  }

  append(event: GameEvent, sequence: number, project: (parent: T | undefined) => T) {
    validateGameEvent(event)
    const {header: h, action} = event
    const owner = h.scope === 'account' ? h.account_id : JSON.stringify([h.account_id, h.project_id, h.stage_id])
    if (this.owner !== undefined && owner !== this.owner || this.selected.has(h.event_id)
      || !Number.isSafeInteger(sequence) || sequence < 1)
      throw new Error('unsupported_game_history')
    let revision = 0
    for (const id of h.parents) {
      const parent = this.nodes.get(id)
      if (!parent) throw new Error('unsupported_game_history')
      revision = Math.max(revision, parent.revision)
    }
    if (h.revision !== revision + 1) throw new Error('unsupported_game_history')
    const parentId = action.kind === 'resolution' ? action.selected_event_id
      : action.kind === 'adopt_local' ? undefined : h.parents[0]
    const parent = parentId ? this.nodes.get(parentId) : undefined
    const value = project(parent?.value)
    // A decision carries the selected action's date. Its own delivery time
    // must not eclipse a later edit from a device that was offline.
    const rank = action.kind === 'resolution' ? parent!.rank : { time: h.updated_at, sequence, id: h.event_id }
    this.owner = owner
    for (const id of h.parents) {
      this.tips.delete(id)
      if (this.uses) {
        const remaining = this.uses.get(id)! - 1
        this.uses.set(id, remaining)
        if (!remaining) this.nodes.delete(id)
      }
    }
    this.selected.set(h.event_id, parentId)
    this.nodes.set(h.event_id, {value, rank, revision: h.revision})
    this.tips.add(h.event_id)
    return { previous: parent?.value, value }
  }

  view() {
    let head: string | undefined
    for (const id of this.tips) {
      const rank = this.nodes.get(id)!.rank
      const current = head ? this.nodes.get(head)!.rank : undefined
      if (!head || !current || newer(rank, current) || rank.id === current.id && id > head) head = id
    }
    if (!head) return
    const lineage = new Set<string>()
    for (let id: string | undefined = head; id; id = this.selected.get(id)) lineage.add(id)
    return { value: this.nodes.get(head)!.value, pending: this.tips.size > 1, lineage }
  }
}
