import type { Node } from '@tiptap/pm/model'

// Search collapses whitespace. Recover the exact ProseMirror selection from
// the live document, even across formatting marks, hard breaks and paragraphs.
export function documentMatch(doc: Node, phrase: string, matchedOffset?: number) {
  const spans: { end: number; delta: number }[] = []
  let source = ''
  let previousEnd = 0
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    if (source && pos !== previousEnd) source += ' '
    const delta = pos - source.length
    source += node.text
    spans.push({ end: source.length, delta })
    previousEnd = pos + node.nodeSize
  })

  const range = textMatchRange(source, phrase, matchedOffset)
  if (!range) return null
  const { start, end } = range
  const first = spans.find(span => start < span.end)
  const last = spans.find(span => end <= span.end)
  return first && last ? { from: start + first.delta, to: end + last.delta } : null
}

export function textMatchRange(source: string, phrase: string, matchedOffset?: number) {
  const collapsed = source.replace(/\s+/gu, ' ')
  const normalized = collapsed.trim()
  const index = matchedOffset === undefined ? normalized.indexOf(phrase) : matchedOffset
  // An edit may have shifted the hit since indexing. Never silently jump to a
  // different occurrence. Both the index and ProseMirror count UTF-16 units.
  if (!phrase || !Number.isSafeInteger(index) || index < 0 || !normalized.startsWith(phrase, index)) return null
  let start = index + (collapsed.startsWith(' ') ? 1 : 0)
  let end = start + phrase.length
  for (const gap of source.matchAll(/\s{2,}/gu)) {
    if (gap.index >= end) break
    const extra = gap[0].length - 1
    if (gap.index < start) start += extra
    end += extra
  }
  return { start, end }
}
