import { validateTiptap } from '@/cloud/documentCodec'
import { canonical } from '@/cloud/projectMetadataCodec'
import { changes, mergeSequence } from './materialChanges'

type Node = { type: string; attrs?: Record<string, unknown>; text?: string; marks?: Node[]; content?: Node[] }

function attributes(base: Node, versions: Node[]) {
  const values = { ...base.attrs }
  for (const v of versions) {
    for (const k of Object.keys({ ...base.attrs, ...v.attrs })) {
      if (base.attrs?.[k] === v.attrs?.[k]) continue
      if (v.attrs && Object.hasOwn(v.attrs, k)) values[k] = v.attrs[k]
      else delete values[k]
    }
  }
  return Object.keys(values).length ? { attrs: values } : {}
}

function marks(base: Node, versions: Node[]): Node[] {
  const names = new Set([base, ...versions].flatMap((n) => n.marks?.map((m) => m.type) ?? []))
  return [...names].sort().flatMap((type) => {
    const get = (n: Node) => n.marks?.find((m) => m.type === type)
    const old = get(base),
      edits = versions.map(get)
    if (old && edits.some((m) => !m)) return []
    return [
      {
        type,
        ...attributes(
          old ?? { type },
          edits.filter((m): m is Node => !!m),
        ),
      },
    ]
  })
}

function inline(base: Node, versions: Node[]) {
  // Compare just the glyphs. Style changes on surviving glyphs are independent
  // of insertions and deletions. A hard break is distinct from a literal LF.
  const split = (n: Node) => {
    const chars: string[] = [],
      styles: Node[] = []
    for (const span of n.content ?? []) {
      if (span.type === 'hardBreak') {
        chars.push('')
        styles.push(span)
      } else if (span.type === 'text')
        for (const ch of span.text!) {
          chars.push(ch)
          styles.push(span)
        }
      else return null
    }
    return { chars, styles }
  }
  const old = split(base),
    variants = versions.map(split)
  if (!old || variants.some((v) => !v)) return null
  let previous: Node[] = [],
    style: Node[] = []
  const result: Node[] = []
  let last: Node[] | undefined
  const add = (ch: string, format: Node[]) => {
    const tail = result.at(-1)
    if (ch && tail?.type === 'text' && (last === format || canonical(last ?? []) === canonical(format))) tail.text += ch
    else
      result.push({
        ...(ch ? { type: 'text', text: ch } : { type: 'hardBreak' }),
        ...(format.length ? { marks: format } : {}),
      })
    last = format
    return ch
  }
  const empty: Node[] = []
  const merged = mergeSequence(
    old.chars,
    variants.map((v) => v!.chars),
    (i, positions) => {
      if (previous[0] !== old.styles[i] || variants.some((v, j) => previous[j + 1] !== v!.styles[positions[j]!])) {
        previous = [old.styles[i]!, ...variants.map((v, j) => v!.styles[positions[j]!]!)]
        style = marks(previous[0]!, previous.slice(1))
      }
      return add(old.chars[i]!, style)
    },
    (v, i) => add(variants[v]!.chars[i]!, variants[v]!.styles[i]!.marks ?? empty),
  )
  return merged ? result : null
}

// Neighbouring deletions and edits move a paragraph's index. Like Desktop,
// align by visible text without treating mark boundaries as different text.
function pairs(old: Node[], next: Node[]): [number, number][] | null {
  if (!old.length || !next.length) return []
  if (old.length === 1 && next.length === 1) return [[0, 0]]
  const width = next.length + 1,
    size = (old.length + 1) * width
  if (size > 262144) return null
  const sample = (n: Node) =>
    [
      ...(n.content ?? [])
        .map((span) => span.text ?? '')
        .join('')
        .slice(0, 128),
    ].slice(0, 64)
  const a = old.map(sample),
    b = next.map(sample)
  const scores = new Uint32Array(size),
    take = new Uint8Array(size)
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = next.length - 1; j >= 0; j--) {
      const k = i * width + j,
        l = a[i]!,
        r = b[j]!,
        min = Math.min(l.length, r.length)
      let head = 0,
        tail = 0
      while (head < min && l[head] === r[head]) head++
      while (tail < min && l[l.length - 1 - tail] === r[r.length - 1 - tail]) tail++
      const score =
        1 +
        Number(old[i]!.type === next[j]!.type) +
        Math.floor((32 * Math.max(head, tail)) / Math.max(1, l.length, r.length))
      const here = scores[k + width + 1]! + score,
        skip = Math.max(scores[k + 1]!, scores[k + width]!)
      scores[k] = Math.max(here, skip)
      take[k] = Number(here >= skip)
    }
  }
  const aligned: [number, number][] = []
  let i = 0,
    j = 0
  while (i < old.length && j < next.length) {
    const k = i * width + j
    if (take[k]) {
      aligned.push([i, j])
      i++
      j++
    } else if (scores[k + width]! >= scores[k + 1]!) i++
    else j++
  }
  return aligned
}

function blocks(base: Node, versions: Node[]): Node[] | null {
  const old = base.content ?? [],
    keys = old.map(canonical)
  const slots: (Node[] | null)[] = old.map(() => []),
    insertions = new Map<number, Node[][]>()
  for (const v of versions) {
    const next = v.content ?? []
    const script = changes(keys, next.map(canonical), false)
    if (!script) return null
    for (const { start, end, from, to } of script) {
      const aligned = pairs(old.slice(start, end), next.slice(from, to))
      if (!aligned) return null
      aligned.push([end - start, to - from])
      let left = start,
        right = from
      for (const [x, y] of aligned) {
        const i = start + x,
          j = from + y
        for (let k = left; k < i; k++) slots[k] = null
        if (j > right) {
          const runs = insertions.get(i) ?? [],
            run = next.slice(right, j)
          if (!runs.some((r) => canonical(r) === canonical(run))) runs.push(run)
          insertions.set(i, runs)
        }
        if (i < end) slots[i]?.push(next[j]!)
        left = i + 1
        right = j + 1
      }
    }
  }
  const result: Node[] = []
  for (let i = 0; i <= old.length; i++) {
    for (const run of insertions.get(i) ?? []) for (const value of run) result.push(value)
    const changed = slots[i]
    if (changed) {
      const item = node(old[i]!, changed)
      if (!item) return null
      result.push(item)
    }
  }
  if (!result.length)
    result.push(
      ['orderedList', 'bulletList'].includes(base.type)
        ? { type: 'listItem', content: [{ type: 'paragraph' }] }
        : { type: 'paragraph' },
    )
  return result
}

function node(base: Node, variants: Node[]): Node | null {
  if (!variants.length) return base
  const last = variants.at(-1)!
  if (variants.every((v) => v === last || canonical(v) === canonical(last))) return last
  const type = variants.filter((v) => v.type !== base.type).at(-1)?.type ?? base.type
  const content =
    type === 'horizontalRule'
      ? []
      : ['paragraph', 'heading', 'codeBlock'].includes(type)
        ? inline(base, variants)
        : blocks(base, variants)
  return content && { type, ...attributes(base, variants), ...(content.length ? { content } : {}) }
}

export function mergeDocument(
  base: Record<string, unknown>,
  versions: Record<string, unknown>[],
): Record<string, unknown> | null {
  try {
    for (const v of [base, ...versions]) validateTiptap(v)
    const key = canonical(base)
    const merged = node(base as Node, versions.filter((v) => canonical(v) !== key) as Node[])
    if (merged) validateTiptap(merged)
    return merged
  } catch {
    return null
  }
}
