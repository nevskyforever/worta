import type { Node } from '@tiptap/pm/model'

// Search collapses whitespace. Recover the exact ProseMirror selection from
// the live document, even across formatting marks, hard breaks and paragraphs.
export function documentMatch(doc: Node, phrase: string) {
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

  let start = source.replace(/\s+/gu, ' ').indexOf(phrase)
  if (start < 0 || !phrase) return null
  let end = start + phrase.length
  for (const gap of source.matchAll(/\s{2,}/gu)) {
    if (gap.index >= end) break
    const extra = gap[0].length - 1
    if (gap.index < start) start += extra
    end += extra
  }
  const first = spans.find(span => start < span.end)
  const last = spans.find(span => end <= span.end)
  return first && last ? { from: start + first.delta, to: end + last.delta } : null
}
