// Mirror content_merge.rs for in-memory drafts over a newer verified head.
// Compare every change with the same base. Never compare two unrelated texts.
type Edit = { start: number; end: number; from: number; to: number }
export function changes<T>(a: T[], b: T[], text = true): Edit[] | null {
  let budget = 4_000_000
  const out: Edit[] = [],
    work: Edit[] = [{ start: 0, end: a.length, from: 0, to: b.length }]
  while (work.length) {
    let { start, end, from, to } = work.pop()!
    while (start < end && from < to && a[start] === b[from]) {
      start++
      from++
    }
    while (start < end && from < to && a[end - 1] === b[to - 1]) {
      end--
      to--
    }
    if (start === end || from === to) {
      if (start !== end || from !== to) out.push({ start, end, from, to })
      continue
    }
    const cols = to - from + 1,
      cells = (end - start + 1) * cols
    if (cells > budget) {
      if (end - start < 64 || to - from < 64) return null
      let i = -1,
        j = -1
      const probes = [4, 2, 6, 1, 7].map((part) => {
        const pos = start + Math.floor(((end - start - 32) * part) / 8)
        return { pos, anchor: a.slice(pos, pos + 32), mid: from + Math.floor(((to - from - 32) * part) / 8) }
      })
      search: for (let d = 0; d <= to - from; d++) {
        for (const { pos, anchor, mid } of probes) {
          for (const k of [mid + d, mid - d]) {
            if (k < from || k + 32 > to) continue
            if ((budget -= 32) < 0) return null
            if (anchor.every((t, l) => t === b[k + l])) {
              i = pos
              j = k
              break search
            }
          }
        }
      }
      if (j < 0) return null
      work.push({ start: i + 32, end, from: j + 32, to }, { start, end: i, from, to: j })
      continue
    }
    budget -= cells
    const lengths = new Uint32Array(cells)
    for (let i = end - 1; i >= start; i--) {
      for (let j = to - 1; j >= from; j--) {
        const k = (i - start) * cols + j - from
        lengths[k] = a[i] === b[j] ? 1 + lengths[k + cols + 1]! : Math.max(lengths[k + cols]!, lengths[k + 1]!)
      }
    }
    if (text && lengths[0]! * 2 < Math.min(end - start, to - from)) {
      out.push({ start, end, from, to })
      continue
    }
    let i = start,
      j = from
    while (i < end || j < to) {
      if (i < end && j < to && a[i] === b[j]) {
        i++
        j++
        continue
      }
      const s = i,
        t = j
      while (i < end || j < to) {
        if (i < end && j < to && a[i] === b[j]) break
        const k = (i - start) * cols + j - from
        if (j === to || (i < end && lengths[k + cols]! >= lengths[k + 1]!)) i++
        else j++
      }
      out.push({ start: s, end: i, from: t, to: j })
    }
  }
  return out
}

export function mergeSequence<T>(
  base: T[],
  versions: T[][],
  keep: (index: number, positions: number[]) => T = (i) => base[i]!,
  insert: (version: number, index: number) => T = (v, i) => versions[v]![i]!,
): T[] | null {
  const edits: (Edit & { v: number })[] = []
  for (const [v, variant] of versions.entries()) {
    const script = changes(base, variant)
    if (!script) return null
    for (const change of script) edits.push({ ...change, v })
  }
  edits.sort((a, b) => a.start - b.start || a.v - b.v)
  const result: T[] = [],
    shifts = versions.map(() => 0),
    positions = versions.map(() => 0)
  let cursor = 0,
    i = 0
  function retain(end: number) {
    for (; cursor < end; cursor++) {
      for (let k = 0; k < shifts.length; k++) positions[k] = cursor + shifts[k]!
      result.push(keep(cursor, positions))
    }
  }
  while (i < edits.length) {
    const first = i,
      start = edits[i]!.start
    retain(start)
    let end = start
    const replacements = new Set<number>()
    while (i < edits.length && (edits[i]!.start === start || edits[i]!.start < end)) {
      const e = edits[i++]!
      shifts[e.v] = shifts[e.v]! + e.to - e.from - (e.end - e.start)
      if (e.start !== e.end && e.from !== e.to) replacements.add(e.v)
      cursor = Math.max(cursor, e.end)
      if (e.from !== e.to) end = Math.max(end, e.end)
    }
    const group = edits.slice(first, i),
      winner = Math.max(...replacements)
    const seen: { start: number; run: T[] }[] = []
    for (const e of group) {
      const v = e.v
      let { from, to } = e
      if (replacements.size > 1 && v === winner) {
        const winning = group.filter((c) => c.v === v)
        if (winning[0] !== e) continue
        const last = winning.at(-1)!
        from -= e.start - start
        to = last.to + end - last.end
      } else if (from === to || (e.start !== e.end && winner !== v)) continue
      const run = versions[v]!.slice(from, to)
      if (
        e.start === e.end &&
        group.some(
          (c) =>
            c.start === e.start &&
            c.end === e.end &&
            c.to - c.from > run.length &&
            run.every((x, j) => x === versions[c.v]![c.from + j]),
        )
      )
        continue
      if (seen.some((s) => s.start === e.start && s.run.length === run.length && run.every((x, j) => x === s.run[j])))
        continue
      for (let j = from; j < to; j++) result.push(insert(v, j))
      seen.push({ start: e.start, run })
    }
  }
  retain(base.length)
  return result
}

export function mergeText(base: string, versions: string[]): string | null {
  const edits = versions.filter((t) => t !== base)
  if (edits.length < 2) return edits[0] ?? base
  return (
    mergeSequence(
      [...base],
      edits.map((t) => [...t]),
    )?.join('') ?? null
  )
}
