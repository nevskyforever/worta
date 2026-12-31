import { MapCodecError, mapNoteTexts, validateMap } from '@/cloud/mapCodec'
import contract from '@/cloud/mapCodecV1.contract.json'
import { mergeText } from './materialChanges'

type Row = Record<string, unknown>
type Snapshot = { data: Row; annotations?: Row }
type Items = Map<string, Row>
type Orders = Map<string, string[]>

class Ambiguous extends Error {}
function reject(): never { throw new Ambiguous() }

// Desktop orders unanchored ids by UTF-8 bytes, equivalent to code point order.
function compareIds(a: string, b: string) {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const diff = a.codePointAt(i)! - b.codePointAt(i)!
    if (diff) return diff
  }
  return a.length - b.length
}

// A longest increasing subsequence identifies unchanged siblings. Reapply
// only the moves and insertions from each branch, keeping prior independent moves.
function order(base: string[], versions: string[][], keep: Set<string>): string[] {
  const positions = new Map(base.map((id, i) => [id, i]))
  let result = base.filter(id => keep.has(id))
  for (const version of versions) {
    const ids = version.filter(id => keep.has(id))
    const tails: number[] = [], previous: (number | undefined)[] = []
    ids.forEach((id, i) => {
      const pos = positions.get(id)
      if (pos === undefined) return
      let low = 0, high = tails.length
      while (low < high) {
        const mid = (low + high) >>> 1
        if (positions.get(ids[tails[mid]!]!)! < pos) low = mid + 1
        else high = mid
      }
      previous[i] = tails[low - 1]
      tails[low] = i
    })
    const moved = new Set(ids)
    for (let i = tails.at(-1); i !== undefined; i = previous[i]) moved.delete(ids[i]!)
    if (!moved.size) continue
    const before = new Map<string, string[]>()
    let run: string[] = []
    for (const id of ids) {
      if (moved.has(id)) run.push(id)
      else if (run.length) { before.set(id, run); run = [] }
    }
    const next: string[] = []
    for (const id of result) {
      for (const added of before.get(id) ?? []) next.push(added)
      if (!moved.has(id)) next.push(id)
    }
    result = next.concat(run)
  }
  const present = new Set(result)
  return result.concat([...keep].filter(id => !present.has(id)).sort(compareIds))
}

function latest(base: unknown, versions: unknown[]) {
  let value = base
  for (const next of versions) {
    if (next !== base && JSON.stringify(next) !== JSON.stringify(base)) value = next
  }
  return value
}

function strings(base: unknown, versions: unknown[]) {
  const ids = (base ?? []) as string[]
  const lists = versions.map(row => (row ?? []) as string[])
  if ([ids, ...lists].some(list => new Set(list).size !== list.length)) return latest(base, versions)
  const old = new Set(ids)
  const keep = new Set(lists.flat().filter(id => !old.has(id) || lists.every(list => list.includes(id))))
  return order(ids, lists, keep)
}

const isRow = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v)
function fields(base: Row, versions: Row[]): Row {
  const keys = new Set(versions.flatMap(row => Object.keys(row)))
  const result: Row = {}
  for (const key of keys) {
    const old = base[key], values = versions.map(row => row[key])
    let value: unknown
    if (['topic', 'text', 'title', 'label'].includes(key) && typeof old === 'string'
      && values.every((v): v is string => typeof v === 'string')) {
      value = mergeText(old, values) ?? reject()
    } else if (key === 'tags' || key === 'icons') {
      value = strings(old, values)
    } else if (['arrows', 'summaries', 'nfprogressFloatingLinks', 'nfprogressFloatingItems', 'checklist'].includes(key)) {
      const index = (list: unknown) => new Map(((list ?? []) as Row[]).map(row => [row.id as string, row]))
      const before = index(old), inputs = values.map(index), rows = items(before, inputs)
      if (key === 'nfprogressFloatingItems') repairParents(rows, before, inputs, '')
      value = order([...before.keys()], inputs.map(rows => [...rows.keys()]), new Set(rows.keys())).map(id => rows.get(id))
    } else if (values.some(isRow) && (old === undefined || values.every(isRow))) {
      value = fields((old ?? {}) as Row, values.filter(isRow))
    } else {
      if ((key === 'note_id' || key === 'created_at') && values.some(v => v !== (old ?? values[0]))) reject()
      value = latest(old, values)
    }
    if (value !== undefined) result[key] = value
  }
  return result
}

function items(base: Items, versions: Items[]): Items {
  const result: Items = new Map()
  const ids = new Set(versions.flatMap(rows => [...rows.keys()]))
  for (const id of ids) {
    const original = base.get(id), rows = versions.map(v => v.get(id)).filter(isRow)
    if (original && rows.length !== versions.length) continue // A deleted old node stays deleted.
    result.set(id, fields(original ?? {}, rows))
  }
  return result
}

const parent = (row: Row) => (row.parentId ?? '') as string
function repairParents(rows: Items, old: Items, versions: Items[], root: string) {
  const edges = new Map<string, string>(), rank = new Map<string, number>(), promoted = new Map<string, string>()
  for (const [id, row] of rows) {
    let target = parent(row)
    const removed: string[] = []
    while (target && !rows.has(target)) {
      if (promoted.has(target)) { target = promoted.get(target)!; break }
      removed.push(target)
      target = old.has(target) ? parent(old.get(target)!) : root
    }
    for (const key of removed) promoted.set(key, target)
    if (!old.has(id) || parent(old.get(id)!) !== target) {
      versions.forEach((version, i) => {
        if (version.has(id) && parent(version.get(id)!) === parent(row)) rank.set(id, i)
      })
    }
    edges.set(id, target)
  }
  const done = new Set<string>()
  for (const id of [...rows.keys()].sort(compareIds)) {
    const path = new Set<string>()
    let current = id
    while (current && !done.has(current)) {
      if (path.has(current)) {
        const cycle = new Set<string>()
        while (!cycle.has(current)) { cycle.add(current); current = edges.get(current)! }
        // Undo only the oldest competing move, preserving all other subtrees.
        const pivot = [...cycle].filter(id => rank.has(id))
          .sort((a, b) => rank.get(a)! - rank.get(b)! || compareIds(a, b))[0] ?? reject()
        const prior = old.has(pivot) ? parent(old.get(pivot)!) : root
        edges.set(pivot, !prior || done.has(prior) ? prior : root)
        break
      }
      path.add(current)
      current = edges.get(current)!
    }
    for (const key of path) done.add(key)
  }
  for (const [id, target] of edges) {
    if (target) rows.get(id)!.parentId = target
    else delete rows.get(id)!.parentId
  }
}

function read(snapshot: Snapshot) {
  if (snapshot.annotations === undefined) mapNoteTexts(snapshot.data)
  else validateMap(snapshot.data, snapshot.annotations)
  const data = { ...snapshot.data }, nodes: Items = new Map(), children: Orders = new Map()
  const root = data.nodeData as Row, free = (data.freeNodes ?? []) as Row[]
  const ids = (list: Row[]) => list.map(row => row.id as string)
  children.set('', ids(free))
  const pending = [root, ...free].map(row => ({ row, owner: '' }))
  while (pending.length) {
    const { row, owner } = pending.pop()!
    const { children: list, ...node } = row, id = node.id as string
    if (owner) node.parentId = owner
    nodes.set(id, node)
    children.set(id, ids(list as Row[]))
    for (const child of list as Row[]) pending.push({ row: child, owner: id })
  }
  data.nodeData = root.id
  if (data.freeNodes) data.freeNodes = []
  // Positions are specific to a snapshot. Carry stable identities through the merge.
  if (data.summaries) data.summaries = (data.summaries as Row[]).map(row => {
    if (row.nfprogressFreeSelf) return row
    const siblings = children.get(row.parent as string)!
    return { ...row, start: siblings[Number(row.start)], end: siblings[Number(row.end)] }
  })
  if (data.nfprogressFloatingLinks) data.nfprogressFloatingLinks = (data.nfprogressFloatingLinks as Row[])
    .map(row => ({ ...row, from: [row.fromType, row.from], to: [row.toType, row.to] }))
  const annotations = new Map(Object.entries(snapshot.annotations ?? {}) as [string, Row][])
  return { data, children, nodes, annotations }
}

// Keep promoted children in the deleted parent's slot, preserving their order.
function promote(children: Orders, live: Items) {
  for (const [owner, ids] of children) {
    if ((owner && !live.has(owner)) || ids.every(id => live.has(id))) continue
    const stack = [...ids].reverse(), order: string[] = []
    while (stack.length) {
      const id = stack.pop()!
      if (live.has(id)) order.push(id)
      else for (const child of [...(children.get(id) ?? [])].reverse()) stack.push(child)
    }
    children.set(owner, order)
  }
}

function references(data: Row, nodes: Items, orders: Orders) {
  if (data.arrows) data.arrows = (data.arrows as Row[]).filter(row => nodes.has(row.from as string) && nodes.has(row.to as string))
  if (data.nfprogressFloatingLinks) {
    const floating = new Set(((data.nfprogressFloatingItems ?? []) as Row[]).map(row => row.id))
    data.nfprogressFloatingLinks = (data.nfprogressFloatingLinks as Row[]).filter(row => {
      for (const key of ['from', 'to']) {
        const [type, id] = row[key] as [string, string]
        if (type === 'node' ? !nodes.has(id) : !floating.has(id)) return false
        row[key + 'Type'] = type
        row[key] = id
      }
      return true
    })
  }
  if (data.summaries) {
    const pos = new Map<string, { owner: string; i: number }>()
    for (const [owner, ids] of orders) ids.forEach((id, i) => pos.set(id, { owner, i }))
    data.summaries = (data.summaries as Row[]).filter(row => {
      if (!nodes.has(row.parent as string)) return false
      if (row.nfprogressFreeSelf) return true
      const a = pos.get(row.start as string), b = pos.get(row.end as string)
      if (!a || !b || a.owner !== row.parent || b.owner !== row.parent) reject()
      row.start = Math.min(a.i, b.i)
      row.end = Math.max(a.i, b.i)
      return true
    })
  }
}

// The caller supplies verified versions in chronological order. Never mutate
// a verified snapshot or the open draft if a safe result cannot be built.
export function mergeMap(base: Snapshot, versions: Snapshot[]): Snapshot | null {
  try {
    const before = read(base), inputs = versions.map(read), root = before.data.nodeData as string
    if (!inputs.length || inputs.some(v => v.data.nodeData !== root)) return null
    const data = fields(before.data, inputs.map(v => v.data))
    const trees = inputs.map(v => v.nodes), nodes = items(before.nodes, trees)
    if (nodes.size > contract.limits.nodes) return null
    repairParents(nodes, before.nodes, trees, root)
    for (const input of inputs) promote(input.children, nodes)
    const children = new Map<string, Set<string>>(), orders: Orders = new Map()
    for (const [id, row] of nodes) {
      if (id === root) continue
      const key = parent(row)
      if (!children.has(key)) children.set(key, new Set())
      children.get(key)!.add(id)
    }
    for (const [key, ids] of children) {
      orders.set(key, order(before.children.get(key) ?? [], inputs.map(v => v.children.get(key) ?? []), ids))
    }
    references(data, nodes, orders)
    function assemble(id: string, depth: number): Row {
      if (depth > contract.limits.depth) reject()
      const row = nodes.get(id) ?? reject()
      nodes.delete(id)
      delete row.parentId
      row.children = (orders.get(id) ?? []).map(child => assemble(child, depth + 1))
      return row
    }
    data.nodeData = assemble(root, 0)
    if (orders.has('')) data.freeNodes = orders.get('')!.map(id => assemble(id, 0))
    if (nodes.size) return null
    if (versions.some(v => v.annotations === undefined)) {
      // The map editor does not edit annotations. materialAuthor regenerates
      // them against the fresh server snapshot, including newly added notes.
      mapNoteTexts(data)
      return { data }
    }
    const annotations = Object.fromEntries(items(before.annotations, inputs.map(v => v.annotations)))
    validateMap(data, annotations)
    return { data, annotations }
  } catch (error) {
    if (error instanceof Ambiguous || error instanceof MapCodecError) return null
    throw error
  }
}
