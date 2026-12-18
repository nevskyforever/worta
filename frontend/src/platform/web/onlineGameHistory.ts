import { validateGameEvent, type GameEvent } from '@/cloud/gameCodec'
import type { AccountDelta, AccountMerge } from '@/cloud/gameMerge'

const MAX_MERGE_BYTES = 64 * 1024 * 1024 // game_sync::MAX_HISTORY_BYTES
interface Rank { time: string; sequence: number; id: string }
interface Node<T> { value: T; rank: Rank; revision: number }
interface Link { revision: number; parents: string[]; archived?: Set<string> }

function effectiveLink({header, action}: GameEvent): Link {
  const {revision, parents} = header
  if (action.kind === 'resolution') return {revision, parents:[action.selected_event_id]}
  if (action.kind === 'adopt_local' && (header.scope !== 'account' || parents.length !== 1)) return {revision, parents:[]}
  return {revision, parents}
}

// Walk both sides in descending revision order. A selected path takes
// precedence when the two meet, so large common prefixes are never rescanned.
function missing(links: Map<string, Link>, head: Link, selected: string, version: number) {
  if (!Number.isSafeInteger(head.revision) || head.revision > links.size + 1) throw new Error('unsupported_game_history')
  const frontier = new Map<number, Map<string, boolean>>()
  let outstanding = 0
  function visit(id: string, covered: boolean, child: number) {
    const revision = links.get(id)?.revision
    if (!revision || revision >= child || !Number.isSafeInteger(revision) || revision < 1)
      throw new Error('unsupported_game_history')
    const row = frontier.get(revision) ?? new Map<string, boolean>()
    const previous = row.get(id)
    if (previous === undefined && !covered) outstanding++
    if (previous === false && covered) outstanding--
    row.set(id, previous || covered)
    frontier.set(revision, row)
  }
  for (const id of head.parents) visit(id, id === selected, head.revision)
  const result: string[] = []
  for (let revision = head.revision - 1; outstanding > 0 && revision > 0; revision--) {
    const row = frontier.get(revision)
    if (!row) continue
    for (const [id, covered] of row) {
      const {parents} = links.get(id)!
      if (!covered) {
        outstanding--
        // A v21 merge uses only the selected snapshot as its baseline. Other
        // roots contribute no balances, only their verified descendants do.
        if (parents.length) result.push(id)
        else if (version !== 21) throw new Error('unsupported_game_history')
      }
      for (const parent of parents) visit(parent, covered, revision)
    }
    frontier.delete(revision)
  }
  if (outstanding) throw new Error('unsupported_game_history')
  return result
}

function newer(a: Rank, b: Rank) {
  if (a.time !== b.time) return a.time > b.time
  if (a.sequence !== b.sequence) return a.sequence > b.sequence
  return a.id > b.id
}

/** One authenticated owner per history. Only a single tip can authorize a write. */
export class OnlineGameHistory<T> {
  private readonly nodes = new Map<string, Node<T>>()
  private readonly links = new Map<string, Link>()
  private readonly deltas = new Map<string, AccountDelta | null>()
  private mergeBytes = 0
  private readonly needed?: Set<string>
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
      // Only a side branch of a merge needs its changes retained. This plan
      // never authorizes an event; append checks the actual parents below.
      this.needed = new Set()
      if (events.some(e => e.action.kind === 'merge')) {
        const links = new Map(events.map(e => [e.header.event_id, effectiveLink(e)]))
        for (const {header, action, version} of events) if (action.kind === 'merge') {
          for (const id of missing(links, header, action.selected_event_id, version)) this.needed.add(id)
        }
      }
    }
  }

  append(event: GameEvent, sequence: number, project: (parent: T | undefined, merge?: AccountMerge) => T,
    difference?: (before: T, after: T) => AccountDelta) {
    validateGameEvent(event)
    const {header: h, action} = event
    const owner = h.scope === 'account' ? h.account_id : JSON.stringify([h.account_id, h.project_id, h.stage_id])
    if (this.owner !== undefined && owner !== this.owner || this.links.has(h.event_id)
      || !Number.isSafeInteger(sequence) || sequence < 1)
      throw new Error('unsupported_game_history')
    let revision = 0
    for (const id of h.parents) {
      const parent = this.nodes.get(id)
      if (!parent) throw new Error('unsupported_game_history')
      revision = Math.max(revision, parent.revision)
    }
    if (h.revision !== revision + 1) throw new Error('unsupported_game_history')
    const link = effectiveLink(event)
    const decision = action.kind === 'resolution' || action.kind === 'merge'
    const parentId = decision ? action.selected_event_id : link.parents[0]
    const parent = parentId ? this.nodes.get(parentId) : undefined
    let merge: AccountMerge | undefined
    if (action.kind === 'merge') {
      if (!difference) throw new Error('unsupported_game_history')
      merge = { changes: [], archived: new Set() }
      const ids = missing(this.links, link, action.selected_event_id, event.version)
      // Only omit actions archived on the incoming paths. The selected
      // projection may already contain that same action legitimately.
      const archived = new Set<string>()
      for (const id of ids) {
        const excluded = this.links.get(id)!.archived
        if (excluded) for (const skipped of excluded) archived.add(skipped)
      }
      for (const id of ids) {
        const delta = this.deltas.get(id)
        // A prior merge or resolution only records ancestry and has no delta.
        if (delta === undefined) throw new Error('unsupported_game_history')
        if (delta && !archived.has(id)) merge.changes.push(delta)
      }
    }
    const value = project(action.kind === 'adopt_local' ? undefined : parent?.value, merge)
    if (merge?.archived.size) link.archived = merge.archived
    if (parent && difference && (!this.needed || this.needed.has(h.event_id))) {
      const delta = decision ? null : difference(parent.value, value)
      const bytes = delta ? delta.bytes + h.event_id.length : 0
      if (this.mergeBytes + bytes > MAX_MERGE_BYTES) throw new Error('game_resource_limit')
      this.mergeBytes += bytes
      this.deltas.set(h.event_id, delta)
    }
    // A decision carries the selected action's date. Its own delivery time
    // must not eclipse a later edit from a device that was offline.
    const rank = decision ? parent!.rank : { time: h.updated_at, sequence, id: h.event_id }
    this.owner = owner
    for (const id of h.parents) {
      this.tips.delete(id)
      if (this.uses) {
        const remaining = this.uses.get(id)! - 1
        this.uses.set(id, remaining)
        if (!remaining) this.nodes.delete(id)
      }
    }
    this.links.set(h.event_id, link)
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
    const stack = [head]
    while (stack.length) {
      const id = stack.pop()!
      if (lineage.has(id)) continue
      lineage.add(id)
      stack.push(...this.links.get(id)!.parents)
    }
    return { value: this.nodes.get(head)!.value, pending: this.tips.size > 1, lineage }
  }
}
